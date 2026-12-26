import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { execFile as execFileCb } from 'node:child_process';
import { promisify } from 'node:util';
import { Readable } from 'node:stream';
import { DEFAULT_LIMITS, TW_OFFICIAL } from '../shared/constants.js';
import { WorkspaceError, atomicWriteFile, fileExists } from './user-workspace.mjs';

const execFile = promisify(execFileCb);

const FRONT_DOOR_BEGIN_RE = /^<!-- tavernweave-host-front-door:begin version=([^\s]+) -->\s*$/m;
const FRONT_DOOR_END_MARKER = '<!-- tavernweave-host-front-door:end -->';

/**
 * Pure async gzip decompression with hard output byte cap (zero sync gunzipSync, zip-bomb safe).
 */
export async function gunzipBufferAsync(gzipBuffer, maxOutputBytes = DEFAULT_LIMITS.TW_TARBALL_MAX_BYTES) {
  return new Promise((resolve, reject) => {
    const gunzip = zlib.createGunzip();
    const chunks = [];
    let total = 0;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      gunzip.destroy();
      reject(err);
    };

    gunzip.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxOutputBytes) {
        fail(new WorkspaceError(`解压后的归档体积超出安全上限（${Math.round(maxOutputBytes / 1024 / 1024)}MB）`, 413, 'ARCHIVE_TOO_LARGE'));
        return;
      }
      chunks.push(chunk);
    });

    gunzip.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });

    gunzip.on('error', (err) => {
      fail(new WorkspaceError(`归档 gzip 解压失败：${err?.message || err}`, 400, 'INVALID_GZIP'));
    });

    Readable.from([gzipBuffer]).pipe(gunzip);
  });
}

function readTarString(buf, start, length) {
  const slice = buf.subarray(start, start + length);
  const nullIdx = slice.indexOf(0);
  const clean = nullIdx === -1 ? slice : slice.subarray(0, nullIdx);
  return clean.toString('utf8');
}

function readTarSize(buf, start, length) {
  const first = buf[start];
  // Base-256 GNU binary size encoding
  if ((first & 0x80) !== 0) {
    let val = 0;
    for (let i = start + 1; i < start + length; i += 1) {
      val = val * 256 + buf[i];
    }
    return val;
  }
  const str = readTarString(buf, start, length).trim();
  if (!str) return 0;
  const parsed = Number.parseInt(str, 8);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function parsePaxRecords(dataBuf) {
  const records = {};
  let offset = 0;
  while (offset < dataBuf.length) {
    const spaceIdx = dataBuf.indexOf(0x20, offset);
    if (spaceIdx === -1) break;
    const lenStr = dataBuf.subarray(offset, spaceIdx).toString('ascii').trim();
    const recordLen = Number.parseInt(lenStr, 10);
    if (!Number.isFinite(recordLen) || recordLen <= 0 || offset + recordLen > dataBuf.length) {
      break;
    }
    const recordBuf = dataBuf.subarray(spaceIdx + 1, offset + recordLen);
    // Strip trailing '\n'
    const cleanRec = recordBuf[recordBuf.length - 1] === 0x0a
      ? recordBuf.subarray(0, recordBuf.length - 1)
      : recordBuf;
    const eqIdx = cleanRec.indexOf(0x3d);
    if (eqIdx > 0) {
      const key = cleanRec.subarray(0, eqIdx).toString('utf8');
      const value = cleanRec.subarray(eqIdx + 1).toString('utf8');
      records[key] = value;
    }
    offset += recordLen;
  }
  return records;
}

/**
 * Pure JS POSIX ustar + PAX ('x'/'g') + GNU LongName ('L') tar parser.
 * Zero npm deps, zero child process `tar`, strictly ignores symlinks & special device nodes.
 */
export function parseTarBuffer(tarBuf) {
  const entries = [];
  let offset = 0;
  let globalPax = {};
  let nextPax = null;
  let nextGnuLongName = null;

  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512);
    // Two consecutive zero blocks mark end-of-archive
    let allZero = true;
    for (let i = 0; i < 512; i += 1) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const rawName = readTarString(header, 0, 100);
    const rawPrefix = readTarString(header, 345, 155);
    const typeFlagByte = header[156];
    const typeFlag = typeFlagByte === 0 ? '0' : String.fromCharCode(typeFlagByte);
    let size = readTarSize(header, 124, 12);

    const isMetaHeader = typeFlag === 'x' || typeFlag === 'g' || typeFlag === 'L';
    const activePax = isMetaHeader ? null : { ...globalPax, ...(nextPax || {}) };
    if (activePax && activePax.size !== undefined) {
      const paxSize = Number.parseInt(activePax.size, 10);
      if (Number.isFinite(paxSize) && paxSize >= 0) {
        size = paxSize;
      }
    }

    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > tarBuf.length) {
      throw new WorkspaceError('tar 归档内容被截断', 400, 'INVALID_TAR');
    }
    const contentBuf = tarBuf.subarray(dataStart, dataEnd);
    const paddedSize = Math.ceil(size / 512) * 512;
    offset = dataStart + paddedSize;

    if (typeFlag === 'x') {
      nextPax = parsePaxRecords(contentBuf);
      continue;
    }
    if (typeFlag === 'g') {
      globalPax = { ...globalPax, ...parsePaxRecords(contentBuf) };
      continue;
    }
    if (typeFlag === 'L') {
      nextGnuLongName = contentBuf.toString('utf8').replace(/\0+$/, '');
      continue;
    }

    nextPax = null;
    const fullPath = nextGnuLongName || activePax?.path || (rawPrefix ? `${rawPrefix}/${rawName}` : rawName);
    nextGnuLongName = null;

    // Strictly skip symlinks ('1', '2'), directories ('5'), device/FIFO nodes; keep regular files only
    if (typeFlag !== '0') {
      continue;
    }

    entries.push({
      rawPath: fullPath,
      content: Buffer.from(contentBuf),
    });
  }

  return entries;
}

/**
 * Maps an archive entry path to a safe TW workspace relative path, or returns null if excluded.
 * - Strips top-level GitHub archive prefix (e.g. `TavernWeave-main/`)
 * - Strictly rejects path traversal (`..`), absolute paths, null bytes, and `cards/` / `.sessions/`
 * - Extracts only required TW files (`.agents/skills/`, `AGENTS.md`, `LICENSE`, manifests, rules, host-adapters)
 */
export function mapAllowedTwRelativePath(rawArchivePath, { hasDotAgentsSkills = true } = {}) {
  const cleaned = String(rawArchivePath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!cleaned || cleaned.includes('\0')) return null;

  // Strip single leading GitHub archive folder (`TavernWeave-main/...`)
  const firstSlash = cleaned.indexOf('/');
  const rel = firstSlash > 0 ? cleaned.slice(firstSlash + 1) : cleaned;
  if (!rel || rel.startsWith('/') || /^[a-zA-Z]:/.test(rel)) return null;

  const segments = rel.split('/').filter(Boolean);
  if (segments.length === 0 || segments.some((s) => s === '..' || s === '.')) {
    return null;
  }

  // Never allow archive files to target user cards or sessions
  const top = segments[0];
  if (top === 'cards' || top === '.sessions' || top === '.git' || top === 'node_modules') {
    return null;
  }

  if (rel === 'AGENTS.md' || rel === 'LICENSE' || rel === 'tavernweave-install-manifest.json' || rel === '.tavernweave-language.json' || rel === 'plugin.json') {
    return rel;
  }
  if (rel.startsWith('.agents/skills/')) {
    return rel;
  }
  // Handle upstream layout where skills live under top-level `skills/`
  if (rel.startsWith('skills/') && !hasDotAgentsSkills) {
    return `.agents/${rel}`;
  }
  if (rel.startsWith('host-adapters/') || rel.startsWith('rules/')) {
    return rel;
  }

  return null;
}

export function extractFrontDoorVersion(agentsMdText) {
  if (!agentsMdText) return null;
  const match = FRONT_DOOR_BEGIN_RE.exec(String(agentsMdText));
  return match ? match[1] : null;
}

/**
 * Merges incoming official AGENTS.md front-door block while strictly preserving user custom sections
 * outside `<!-- tavernweave-host-front-door:begin ... -->` ... `<!-- tavernweave-host-front-door:end -->`.
 */
export function mergeAgentsMdPreservingUserContent(existingText, incomingText) {
  const incoming = String(incomingText || '').replace(/\r\n?/g, '\n');
  const existing = String(existingText || '').replace(/\r\n?/g, '\n');

  if (!existing.trim()) {
    return incoming;
  }

  const inBegin = FRONT_DOOR_BEGIN_RE.exec(incoming);
  const inEndIdx = incoming.indexOf(FRONT_DOOR_END_MARKER);
  const incomingBlock = inBegin && inEndIdx > inBegin.index
    ? incoming.slice(inBegin.index, inEndIdx + FRONT_DOOR_END_MARKER.length)
    : incoming.trim();

  const exBegin = FRONT_DOOR_BEGIN_RE.exec(existing);
  const exEndIdx = existing.indexOf(FRONT_DOOR_END_MARKER);

  if (exBegin && exEndIdx > exBegin.index) {
    const before = existing.slice(0, exBegin.index);
    const after = existing.slice(exEndIdx + FRONT_DOOR_END_MARKER.length);
    return `${before}${incomingBlock}${after}`;
  }

  // Existing file has no TW markers — keep all user custom content below the official front-door block
  return `${incomingBlock}\n\n${existing}`;
}

async function copyDirAsync(srcDir, destDir) {
  await fs.mkdir(destDir, { recursive: true });
  const items = await fs.readdir(srcDir, { withFileTypes: true }).catch((err) => {
    if (err?.code === 'ENOENT') return [];
    throw err;
  });
  for (const item of items) {
    if (item.isSymbolicLink()) continue;
    const srcPath = path.join(srcDir, item.name);
    const destPath = path.join(destDir, item.name);
    if (item.isDirectory()) {
      await copyDirAsync(srcPath, destPath);
    } else if (item.isFile()) {
      await fs.copyFile(srcPath, destPath);
    }
  }
}

async function collectFileHashes(rootDir, baseDir = rootDir, out = new Map()) {
  const items = await fs.readdir(rootDir, { withFileTypes: true }).catch((err) => {
    if (err?.code === 'ENOENT') return [];
    throw err;
  });
  for (const item of items) {
    if (item.isSymbolicLink() || item.name.startsWith('.tmp.')) continue;
    const abs = path.join(rootDir, item.name);
    if (item.isDirectory()) {
      await collectFileHashes(abs, baseDir, out);
    } else if (item.isFile()) {
      const rel = path.relative(baseDir, abs).replace(/\\/g, '/');
      const buf = await fs.readFile(abs);
      const hash = crypto.createHash('sha256').update(buf).digest('hex');
      out.set(rel, { hash, size: buf.length });
    }
  }
  return out;
}

async function countSkillsAsync(twWorkspaceDir) {
  const skillsDir = path.join(twWorkspaceDir, '.agents', 'skills');
  const entries = await fs.readdir(skillsDir, { withFileTypes: true }).catch(() => []);
  let count = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (await fileExists(path.join(skillsDir, entry.name, 'SKILL.md'))) {
      count += 1;
    }
  }
  return count;
}

export async function getTwStatus(userCtx) {
  const twDir = userCtx.twWorkspaceDir;
  const backupDir = path.join(userCtx.pluginRoot, '.tw-backup');
  const stagingDir = path.join(userCtx.pluginRoot, 'tw-staging');
  const agentsPath = path.join(twDir, 'AGENTS.md');
  const twCardPath = path.join(twDir, '.agents', 'skills', 'sillytavern-card-pipeline', 'scripts', 'tw_card.py');
  const checkClientPath = path.join(twDir, '.agents', 'skills', 'consult-tavernweave-library', 'scripts', 'check-client.mjs');
  const metaPath = path.join(twDir, '.lca-tw-meta.json');

  const [hasAgentsMd, hasTwCardPy, hasCheckClient, skillCount, backupAvailable, stagingAvailable, agentsText, metaRaw] = await Promise.all([
    fileExists(agentsPath),
    fileExists(twCardPath),
    fileExists(checkClientPath),
    countSkillsAsync(twDir),
    fileExists(path.join(backupDir, 'AGENTS.md')),
    fileExists(path.join(stagingDir, 'AGENTS.md')),
    fs.readFile(agentsPath, 'utf8').catch(() => ''),
    fs.readFile(metaPath, 'utf8').catch(() => ''),
  ]);

  let meta = null;
  try {
    meta = metaRaw ? JSON.parse(metaRaw) : null;
  } catch {
    meta = null;
  }

  return {
    installed: hasAgentsMd && (hasTwCardPy || skillCount > 0),
    hasAgentsMd,
    hasTwCardPy,
    hasCheckClient,
    skillCount,
    frontDoorVersion: extractFrontDoorVersion(agentsText),
    lastUpdatedAt: meta?.updatedAt || null,
    lastTrack: meta?.track || null,
    backupAvailable,
    stagingAvailable,
    repo: TW_OFFICIAL.REPO,
    repoUrl: TW_OFFICIAL.REPO_URL,
    license: TW_OFFICIAL.LICENSE,
  };
}

/**
 * Self-check for an extracted TW workspace (runs `check-client.mjs` asynchronously if present).
 */
export async function runTwSelfCheck(twWorkspaceDir) {
  const agentsPath = path.join(twWorkspaceDir, 'AGENTS.md');
  const skillsDir = path.join(twWorkspaceDir, '.agents', 'skills');
  const twCardPath = path.join(skillsDir, 'sillytavern-card-pipeline', 'scripts', 'tw_card.py');
  const checkClientPath = path.join(skillsDir, 'consult-tavernweave-library', 'scripts', 'check-client.mjs');

  const [hasAgentsMd, hasTwCardPy, hasCheckClient, skillCount] = await Promise.all([
    fileExists(agentsPath),
    fileExists(twCardPath),
    fileExists(checkClientPath),
    countSkillsAsync(twWorkspaceDir),
  ]);

  const errors = [];
  const warnings = [];
  let checkClientResult = null;

  if (!hasAgentsMd) errors.push('缺少 AGENTS.md');
  if (skillCount === 0) errors.push('缺少 .agents/skills/*/SKILL.md 技能目录');
  if (!hasTwCardPy) warnings.push('未检测到 tw_card.py（将自动使用纯 Node.js PNG 校验兜底）');

  if (hasCheckClient && errors.length === 0) {
    try {
      const { stdout } = await execFile(
        process.execPath,
        [checkClientPath, '--root', skillsDir, '--instructions', agentsPath],
        { timeout: 15_000, maxBuffer: 2 * 1024 * 1024, shell: false },
      );
      checkClientResult = JSON.parse(String(stdout || '{}'));
      const rootCheck = checkClientResult?.roots?.[0];
      const criticalIssues = new Set([
        'missing-skills',
        'missing-pipeline-files',
        'guide-files-do-not-match-own-manifest',
      ]);
      for (const issue of rootCheck?.issues || []) {
        if (criticalIssues.has(issue) || String(issue).startsWith('invalid-marker')) {
          errors.push(`check-client 校验失败：${issue}`);
        } else {
          warnings.push(`check-client 提示：${issue}`);
        }
      }
      if (Array.isArray(checkClientResult?.frontDoors) && checkClientResult.frontDoors.includes('invalid')) {
        errors.push('AGENTS.md 标记区块格式异常');
      }
    } catch (err) {
      errors.push(`check-client.mjs 执行失败：${err?.stderr || err?.message || err}`);
    }
  }

  return {
    ok: errors.length === 0,
    skillCount,
    hasAgentsMd,
    hasTwCardPy,
    hasCheckClient,
    errors,
    warnings,
    checkClientResult,
  };
}

async function fetchOfficialTwTarball({ fetchImpl = globalThis.fetch, tarballUrl = '', tarballBuffer = null } = {}) {
  if (Buffer.isBuffer(tarballBuffer)) {
    return { buffer: tarballBuffer, sourceUrl: 'in-memory-buffer' };
  }

  const urls = tarballUrl ? [tarballUrl] : TW_OFFICIAL.TARBALL_URLS;
  let lastError = null;

  for (const url of urls) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort('TW_FETCH_TIMEOUT'), DEFAULT_LIMITS.TW_FETCH_TIMEOUT_MS);
    try {
      const resp = await fetchImpl(url, {
        method: 'GET',
        headers: {
          Accept: 'application/gzip, application/octet-stream, */*',
          'User-Agent': 'local-card-agent/0.4',
        },
        redirect: 'follow',
        signal: controller.signal,
      });

      if (!resp.ok) {
        lastError = new WorkspaceError(`拉取官方 TavernWeave 归档失败（HTTP ${resp.status}）`, 502, 'TW_FETCH_FAILED');
        continue;
      }

      const arrayBuf = await resp.arrayBuffer();
      const buf = Buffer.from(arrayBuf);
      if (buf.length > DEFAULT_LIMITS.TW_TARBALL_MAX_BYTES) {
        throw new WorkspaceError('下载的 TW 归档超出体积安全限制', 413, 'ARCHIVE_TOO_LARGE');
      }
      return { buffer: buf, sourceUrl: url };
    } catch (err) {
      lastError = err instanceof WorkspaceError
        ? err
        : new WorkspaceError(`拉取官方 TavernWeave 网络失败：${err?.message || err}`, 502, 'TW_FETCH_FAILED');
    } finally {
      clearTimeout(timer);
    }
  }

  throw lastError || new WorkspaceError('无法连接 GitHub 官方 TavernWeave 仓库', 502, 'TW_FETCH_FAILED');
}

async function extractTwArchiveToDir(gzipBuffer, targetDir) {
  const tarBuf = await gunzipBufferAsync(gzipBuffer);
  const rawEntries = parseTarBuffer(tarBuf);

  // Detect whether archive already uses `.agents/skills/` or top-level `skills/`
  const hasDotAgentsSkills = rawEntries.some((e) => {
    const clean = String(e.rawPath || '').replace(/\\/g, '/');
    const firstSlash = clean.indexOf('/');
    const rel = firstSlash > 0 ? clean.slice(firstSlash + 1) : clean;
    return rel.startsWith('.agents/skills/');
  });

  await fs.mkdir(targetDir, { recursive: true });
  const extractedFiles = [];
  let rulesFallbackAgentsMd = null;

  for (const entry of rawEntries) {
    const mapped = mapAllowedTwRelativePath(entry.rawPath, { hasDotAgentsSkills });
    if (!mapped) continue;

    if (mapped === 'rules/AGENTS.md') {
      rulesFallbackAgentsMd = entry.content;
    }

    const destPath = path.join(targetDir, mapped);
    const resolvedTarget = path.resolve(targetDir);
    const resolvedDest = path.resolve(destPath);
    const relCheck = path.relative(resolvedTarget, resolvedDest);
    if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
      continue;
    }

    await fs.mkdir(path.dirname(resolvedDest), { recursive: true });
    await fs.writeFile(resolvedDest, entry.content);
    extractedFiles.push(mapped);
  }

  // Fallback: if repo ships front-door at `rules/AGENTS.md` without top-level `AGENTS.md`
  if (!extractedFiles.includes('AGENTS.md') && rulesFallbackAgentsMd) {
    await fs.writeFile(path.join(targetDir, 'AGENTS.md'), rulesFallbackAgentsMd);
    extractedFiles.push('AGENTS.md');
  }

  return extractedFiles;
}

/**
 * Track 1 (Default, 0 Token): Direct pull / deterministic update from official `LiarMTTT/TavernWeave`.
 * - Backs up current `tw-workspace/` to `.tw-backup/` before replacement
 * - Preserves user custom content in `AGENTS.md` outside TW markers
 * - Runs async self-check (`check-client.mjs` if available) and auto-rolls back on failure
 * - NEVER touches `cards/` or `.sessions/`
 */
export async function pullOrDirectUpdateTw(userCtx, options = {}) {
  const { fetchImpl, tarballUrl, tarballBuffer, simulateSelfCheckFail = false } = options;
  const twDir = userCtx.twWorkspaceDir;
  const backupDir = path.join(userCtx.pluginRoot, '.tw-backup');
  const tmpExtractDir = path.join(userCtx.pluginRoot, `.tw-tmp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);

  await fs.mkdir(userCtx.pluginRoot, { recursive: true });

  const hadExistingTw = await fileExists(path.join(twDir, 'AGENTS.md'));
  const existingAgentsMd = hadExistingTw
    ? await fs.readFile(path.join(twDir, 'AGENTS.md'), 'utf8').catch(() => '')
    : '';

  const { buffer: gzipBuf, sourceUrl } = await fetchOfficialTwTarball({
    fetchImpl,
    tarballUrl,
    tarballBuffer,
  });

  try {
    const extractedFiles = await extractTwArchiveToDir(gzipBuf, tmpExtractDir);
    if (extractedFiles.length === 0) {
      throw new WorkspaceError('下载的归档中未找到有效的 TavernWeave 规则或技能文件', 422, 'TW_ARCHIVE_EMPTY');
    }

    // Preserve user custom content outside TW front-door markers in AGENTS.md
    const incomingAgentsPath = path.join(tmpExtractDir, 'AGENTS.md');
    if (hadExistingTw && (await fileExists(incomingAgentsPath))) {
      const incomingText = await fs.readFile(incomingAgentsPath, 'utf8');
      const merged = mergeAgentsMdPreservingUserContent(existingAgentsMd, incomingText);
      await atomicWriteFile(incomingAgentsPath, merged);
    }

    // Backup existing TW workspace before swapping
    if (hadExistingTw) {
      await fs.rm(backupDir, { recursive: true, force: true });
      await copyDirAsync(twDir, backupDir);
    }

    // Replace tw-workspace atomically (never touches cards/ or .sessions/)
    await fs.rm(twDir, { recursive: true, force: true });
    await copyDirAsync(tmpExtractDir, twDir);

    // Run self-check (auto-rollback on failure)
    const selfCheck = simulateSelfCheckFail
      ? { ok: false, errors: ['模拟自检失败（测试自动回滚）'], warnings: [] }
      : await runTwSelfCheck(twDir);

    if (!selfCheck.ok) {
      let rolledBack = false;
      if (hadExistingTw && (await fileExists(path.join(backupDir, 'AGENTS.md')))) {
        await fs.rm(twDir, { recursive: true, force: true });
        await copyDirAsync(backupDir, twDir);
        rolledBack = true;
      } else {
        await fs.rm(twDir, { recursive: true, force: true });
        await fs.mkdir(twDir, { recursive: true });
      }
      const err = new WorkspaceError(
        `TW 自检未通过${rolledBack ? '，已自动回滚至更新前备份' : ''}：${selfCheck.errors.join('；')}`,
        422,
        'TW_SELF_CHECK_FAILED',
      );
      err.details = { rolledBack, selfCheck };
      throw err;
    }

    const updatedAgentsMd = await fs.readFile(path.join(twDir, 'AGENTS.md'), 'utf8').catch(() => '');
    const version = extractFrontDoorVersion(updatedAgentsMd);

    await atomicWriteFile(
      path.join(twDir, '.lca-tw-meta.json'),
      JSON.stringify({
        updatedAt: Date.now(),
        track: hadExistingTw ? 'direct_update' : 'initial_pull',
        version,
        extractedCount: extractedFiles.length,
        source: TW_OFFICIAL.REPO,
      }, null, 2),
    );

    const status = await getTwStatus(userCtx);
    return {
      ok: true,
      track: hadExistingTw ? 'direct_update' : 'initial_pull',
      extractedCount: extractedFiles.length,
      version,
      backupCreated: hadExistingTw,
      selfCheck,
      sourceUrl: sourceUrl === 'in-memory-buffer' ? 'buffer' : TW_OFFICIAL.REPO_URL,
      status,
    };
  } finally {
    await fs.rm(tmpExtractDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Manual rollback to `.tw-backup/`.
 */
export async function rollbackTwFromBackup(userCtx) {
  const twDir = userCtx.twWorkspaceDir;
  const backupDir = path.join(userCtx.pluginRoot, '.tw-backup');
  if (!(await fileExists(path.join(backupDir, 'AGENTS.md')))) {
    throw new WorkspaceError('当前没有可回滚的 TW 备份（.tw-backup 不存在）', 404, 'TW_BACKUP_MISSING');
  }
  await fs.rm(twDir, { recursive: true, force: true });
  await copyDirAsync(backupDir, twDir);
  const status = await getTwStatus(userCtx);
  return { ok: true, rolledBack: true, status };
}

/**
 * Track 2 (Smart Agent Update): Downloads official TW into an isolated staging directory
 * (`tw-staging/`) and computes file-level diff against current `tw-workspace/` so the user
 * can start a dedicated one-time Agent migration session (after explicit Token cost confirmation).
 */
export async function stageTwSmartUpdate(userCtx, options = {}) {
  const { fetchImpl, tarballUrl, tarballBuffer } = options;
  const twDir = userCtx.twWorkspaceDir;
  const stagingDir = path.join(userCtx.pluginRoot, 'tw-staging');

  await fs.mkdir(userCtx.pluginRoot, { recursive: true });
  const { buffer: gzipBuf } = await fetchOfficialTwTarball({ fetchImpl, tarballUrl, tarballBuffer });

  await fs.rm(stagingDir, { recursive: true, force: true });
  const extractedFiles = await extractTwArchiveToDir(gzipBuf, stagingDir);
  if (extractedFiles.length === 0) {
    await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    throw new WorkspaceError('下载的新版 TW 归档不包含有效文件', 422, 'TW_ARCHIVE_EMPTY');
  }

  const [currentHashes, stagingHashes, currentAgents, stagingAgents] = await Promise.all([
    collectFileHashes(twDir),
    collectFileHashes(stagingDir),
    fs.readFile(path.join(twDir, 'AGENTS.md'), 'utf8').catch(() => ''),
    fs.readFile(path.join(stagingDir, 'AGENTS.md'), 'utf8').catch(() => ''),
  ]);

  const added = [];
  const modified = [];
  const removed = [];

  for (const [rel, info] of stagingHashes.entries()) {
    if (rel === '.lca-tw-meta.json') continue;
    const prev = currentHashes.get(rel);
    if (!prev) added.push(rel);
    else if (prev.hash !== info.hash) modified.push(rel);
  }
  for (const rel of currentHashes.keys()) {
    if (rel === '.lca-tw-meta.json') continue;
    if (!stagingHashes.has(rel)) removed.push(rel);
  }

  added.sort();
  modified.sort();
  removed.sort();

  const currentVersion = extractFrontDoorVersion(currentAgents);
  const incomingVersion = extractFrontDoorVersion(stagingAgents);

  const suggestedPrompt = [
    '【TW Agent 智能更新迁移任务】',
    `官方 TavernWeave 新版已拉取至隔离暂存目录（当前版本：${currentVersion || '未知'} → 新版：${incomingVersion || '未知'}）。`,
    `变更统计：新增 ${added.length} 项、修改 ${modified.length} 项、移除 ${removed.length} 项。`,
    modified.length > 0 ? `重点修改文件（前 15 项）：\n${modified.slice(0, 15).map((f) => `- ${f}`).join('\n')}` : '',
    added.length > 0 ? `重点新增文件（前 10 项）：\n${added.slice(0, 10).map((f) => `- ${f}`).join('\n')}` : '',
    '',
    '请你先只读检查当前 `scope: tw` 中的 `AGENTS.md` 与主要技能差异，总结本次版本升级对当前工作区写卡规范与已有角色卡源码的影响，给出安全迁移清单；确认无误后提示我点击「应用暂存新版」完成落盘。',
  ].filter(Boolean).join('\n');

  return {
    ok: true,
    track: 'smart_stage',
    currentVersion,
    incomingVersion,
    extractedCount: extractedFiles.length,
    summary: {
      addedCount: added.length,
      modifiedCount: modified.length,
      removedCount: removed.length,
      added: added.slice(0, 50),
      modified: modified.slice(0, 50),
      removed: removed.slice(0, 50),
    },
    suggestedPrompt,
  };
}

/**
 * Promotes verified `tw-staging/` to `tw-workspace/` (with backup, marker merge, and self-check rollback).
 */
export async function applyStagedTwUpdate(userCtx) {
  const twDir = userCtx.twWorkspaceDir;
  const stagingDir = path.join(userCtx.pluginRoot, 'tw-staging');
  const backupDir = path.join(userCtx.pluginRoot, '.tw-backup');

  if (!(await fileExists(path.join(stagingDir, 'AGENTS.md')))) {
    throw new WorkspaceError('没有可应用的 TW 暂存新版（请先执行 Agent 智能更新拉取）', 404, 'TW_STAGING_MISSING');
  }

  const hadExisting = await fileExists(path.join(twDir, 'AGENTS.md'));
  const existingAgents = hadExisting
    ? await fs.readFile(path.join(twDir, 'AGENTS.md'), 'utf8').catch(() => '')
    : '';

  if (hadExisting) {
    const incomingAgents = await fs.readFile(path.join(stagingDir, 'AGENTS.md'), 'utf8');
    const merged = mergeAgentsMdPreservingUserContent(existingAgents, incomingAgents);
    await atomicWriteFile(path.join(stagingDir, 'AGENTS.md'), merged);

    await fs.rm(backupDir, { recursive: true, force: true });
    await copyDirAsync(twDir, backupDir);
  }

  await fs.rm(twDir, { recursive: true, force: true });
  await copyDirAsync(stagingDir, twDir);

  const selfCheck = await runTwSelfCheck(twDir);
  if (!selfCheck.ok) {
    if (hadExisting && (await fileExists(path.join(backupDir, 'AGENTS.md')))) {
      await fs.rm(twDir, { recursive: true, force: true });
      await copyDirAsync(backupDir, twDir);
    }
    throw new WorkspaceError(`暂存新版自检失败，已自动回滚：${selfCheck.errors.join('；')}`, 422, 'TW_SELF_CHECK_FAILED');
  }

  const updatedAgents = await fs.readFile(path.join(twDir, 'AGENTS.md'), 'utf8').catch(() => '');
  const version = extractFrontDoorVersion(updatedAgents);
  await atomicWriteFile(
    path.join(twDir, '.lca-tw-meta.json'),
    JSON.stringify({
      updatedAt: Date.now(),
      track: 'smart_update',
      version,
      source: TW_OFFICIAL.REPO,
    }, null, 2),
  );

  await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
  const status = await getTwStatus(userCtx);
  return { ok: true, track: 'smart_update', version, selfCheck, status };
}
