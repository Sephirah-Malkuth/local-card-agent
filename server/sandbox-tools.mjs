import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile as execFileCb } from 'node:child_process';
import { promisify } from 'node:util';
import {
  DEFAULT_LIMITS,
  DEFAULT_WORKSPACE_ID,
  RESERVED_CARD_DIRS,
  TOOL_NAMES,
  TW_CARD_ALLOWED_SUBCOMMANDS,
} from '../shared/constants.js';
import {
  WorkspaceError,
  assertSafePath,
  atomicWriteFile,
  ensureWorkspaceDirs,
  fileExists,
} from './user-workspace.mjs';
import { validateCardStructure } from './png-card.mjs';

const execFile = promisify(execFileCb);

const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.ico', '.bmp', '.avif',
  '.mp3', '.wav', '.ogg', '.mp4', '.webm', '.zip', '.gz', '.tar', '.7z',
  '.pdf', '.woff', '.woff2', '.ttf', '.otf', '.exe', '.dll', '.so',
]);

const SKIP_DIRS = new Set([
  ...RESERVED_CARD_DIRS,
  '.git',
  'node_modules',
  '__pycache__',
]);

/** Per-card async mutex preventing concurrent tw_card.py / destructive overlaps */
const cardLocks = new Map();

export async function withCardLock(lockKey, taskFn) {
  const prev = cardLocks.get(lockKey) || Promise.resolve();
  let release;
  const next = new Promise((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => next);
  cardLocks.set(lockKey, chained);

  await prev;
  try {
    return await taskFn();
  } finally {
    release();
    if (cardLocks.get(lockKey) === chained) {
      cardLocks.delete(lockKey);
    }
  }
}

function isLikelyBinaryBuffer(buf) {
  const len = Math.min(buf.length, 4096);
  for (let i = 0; i < len; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

async function resolveScopeRoot(userCtx, workspaceId, scope = 'card') {
  const dirs = await ensureWorkspaceDirs(userCtx, workspaceId);
  if (scope === 'tw') {
    return { scope: 'tw', baseDir: dirs.twWorkspaceDir, dirs };
  }
  if (scope === 'card') {
    return { scope: 'card', baseDir: dirs.cardDir, dirs };
  }
  throw new WorkspaceError(`不支持的 scope："${scope}"（仅支持 card 或 tw）`, 400, 'INVALID_SCOPE');
}

export async function toolListFiles(userCtx, workspaceId, args = {}) {
  const scope = args.scope || 'card';
  const maxDepth = Math.max(1, Math.min(8, Number(args.max_depth) || 4));
  const { baseDir } = await resolveScopeRoot(userCtx, workspaceId, scope);
  const { absPath: startDir } = await assertSafePath(baseDir, args.path || '', {
    allowMissing: false,
    forbidReserved: scope === 'card',
  });

  const entries = [];
  let truncated = false;

  async function walk(currentDir, depth) {
    if (entries.length >= DEFAULT_LIMITS.LIST_MAX_ENTRIES) {
      truncated = true;
      return;
    }
    const dirItems = await fs.readdir(currentDir, { withFileTypes: true });
    dirItems.sort((a, b) => a.name.localeCompare(b.name));

    for (const item of dirItems) {
      if (entries.length >= DEFAULT_LIMITS.LIST_MAX_ENTRIES) {
        truncated = true;
        return;
      }
      if (SKIP_DIRS.has(item.name)) continue;
      if (item.isSymbolicLink()) continue;

      const fullPath = path.join(currentDir, item.name);
      const relPath = path.relative(baseDir, fullPath).replace(/\\/g, '/');

      if (item.isDirectory()) {
        entries.push({ path: `${relPath}/`, type: 'dir' });
        if (depth < maxDepth) {
          await walk(fullPath, depth + 1);
        }
      } else if (item.isFile()) {
        const stat = await fs.stat(fullPath).catch(() => null);
        entries.push({
          path: relPath,
          type: 'file',
          size: stat ? stat.size : 0,
        });
      }
    }
  }

  const startStat = await fs.stat(startDir);
  if (!startStat.isDirectory()) {
    throw new WorkspaceError(`目标不是目录："${args.path || '.'}"`, 400, 'NOT_A_DIRECTORY');
  }

  await walk(startDir, 1);

  return {
    scope,
    path: args.path || '',
    entries,
    count: entries.length,
    truncated,
  };
}

export async function toolReadFile(userCtx, workspaceId, args = {}) {
  const scope = args.scope || 'card';
  const startLine = Math.max(1, Number(args.start_line) || 1);
  const lineCount = Math.max(
    1,
    Math.min(DEFAULT_LIMITS.READ_MAX_LINES, Number(args.line_count) || DEFAULT_LIMITS.READ_DEFAULT_LINES),
  );
  const { baseDir } = await resolveScopeRoot(userCtx, workspaceId, scope);
  const { absPath, relPath } = await assertSafePath(baseDir, args.path, {
    allowMissing: false,
    forbidReserved: scope === 'card',
  });

  const stat = await fs.stat(absPath);
  if (!stat.isFile()) {
    throw new WorkspaceError(`目标不是文件："${relPath}"`, 400, 'NOT_A_FILE');
  }
  const ext = path.extname(absPath).toLowerCase();
  if (BINARY_EXTENSIONS.has(ext)) {
    throw new WorkspaceError(`拒绝读取二进制文件："${relPath}"`, 400, 'BINARY_FILE');
  }

  // Cap single file load to avoid OOM on mobile Termux (4MB hard safety ceiling for text)
  if (stat.size > 4 * 1024 * 1024) {
    throw new WorkspaceError(`文件超过 4MB 文本安全上限（${stat.size} 字节）："${relPath}"`, 400, 'FILE_TOO_LARGE');
  }

  const rawBuf = await fs.readFile(absPath);
  if (isLikelyBinaryBuffer(rawBuf)) {
    throw new WorkspaceError(`文件内容包含二进制空字节，拒绝按文本读取："${relPath}"`, 400, 'BINARY_FILE');
  }

  const text = rawBuf.toString('utf8').replace(/\r\n?/g, '\n');
  const allLines = text.length === 0 ? [] : text.split('\n');
  const totalLines = allLines.length;

  const startIdx = Math.min(startLine - 1, totalLines);
  const maxEndIdx = Math.min(totalLines, startIdx + lineCount);

  const selectedLines = [];
  let bytesUsed = 0;
  let truncatedByBytes = false;

  for (let i = startIdx; i < maxEndIdx; i += 1) {
    const lineStr = allLines[i];
    const lineBytes = Buffer.byteLength(lineStr, 'utf8') + 1;
    if (selectedLines.length > 0 && bytesUsed + lineBytes > DEFAULT_LIMITS.READ_MAX_BYTES) {
      truncatedByBytes = true;
      break;
    }
    selectedLines.push(lineStr);
    bytesUsed += lineBytes;
  }

  const endLine = startIdx + selectedLines.length;
  return {
    scope,
    path: relPath,
    start_line: selectedLines.length > 0 ? startIdx + 1 : startLine,
    end_line: endLine,
    total_lines: totalLines,
    has_more: endLine < totalLines,
    truncated_by_bytes: truncatedByBytes,
    content: selectedLines.join('\n'),
  };
}

export async function toolWriteFile(userCtx, workspaceId, args = {}) {
  const { dirs } = await resolveScopeRoot(userCtx, workspaceId, 'card');
  const { absPath, relPath } = await assertSafePath(dirs.cardDir, args.path, {
    allowMissing: true,
    forbidReserved: true,
  });
  if (!relPath) {
    throw new WorkspaceError('write_file 必须指定具体文件路径', 400, 'EMPTY_PATH');
  }

  const content = typeof args.content === 'string' ? args.content : String(args.content ?? '');
  const existed = await fileExists(absPath);
  await atomicWriteFile(absPath, content);

  return {
    path: relPath,
    created: !existed,
    bytes_written: Buffer.byteLength(content, 'utf8'),
    line_count: content.length === 0 ? 0 : content.replace(/\r\n?/g, '\n').split('\n').length,
    touched_file: relPath,
  };
}

export async function toolEditFile(userCtx, workspaceId, args = {}) {
  const { dirs } = await resolveScopeRoot(userCtx, workspaceId, 'card');
  const { absPath, relPath } = await assertSafePath(dirs.cardDir, args.path, {
    allowMissing: false,
    forbidReserved: true,
  });

  const oldText = String(args.old_text ?? '');
  const newText = String(args.new_text ?? '');
  const replaceAll = Boolean(args.replace_all);

  if (!oldText) {
    throw new WorkspaceError('edit_file 的 old_text 不能为空', 400, 'EMPTY_OLD_TEXT');
  }

  const rawBuf = await fs.readFile(absPath);
  if (isLikelyBinaryBuffer(rawBuf)) {
    throw new WorkspaceError(`拒绝编辑二进制文件："${relPath}"`, 400, 'BINARY_FILE');
  }

  const original = rawBuf.toString('utf8');
  const hasCrlf = original.includes('\r\n');
  const normalizedOriginal = original.replace(/\r\n/g, '\n');
  const normalizedOld = oldText.replace(/\r\n/g, '\n');
  const normalizedNew = newText.replace(/\r\n/g, '\n');

  const parts = normalizedOriginal.split(normalizedOld);
  const occurrences = parts.length - 1;

  if (occurrences === 0) {
    throw new WorkspaceError(
      `在 "${relPath}" 中未找到完全匹配的 old_text，请先 read_file 核对原文后再试。`,
      400,
      'MATCH_NOT_FOUND',
    );
  }
  if (occurrences > 1 && !replaceAll) {
    throw new WorkspaceError(
      `在 "${relPath}" 中匹配到 ${occurrences} 处相同的 old_text。请提供更多上下文使其唯一，或显式设置 replace_all: true。`,
      400,
      'AMBIGUOUS_MATCH',
    );
  }

  let updated = replaceAll
    ? parts.join(normalizedNew)
    : `${parts[0]}${normalizedNew}${parts.slice(1).join(normalizedOld)}`;

  if (hasCrlf) {
    updated = updated.replace(/\n/g, '\r\n');
  }

  await atomicWriteFile(absPath, updated);
  return {
    path: relPath,
    replacements: replaceAll ? occurrences : 1,
    bytes_written: Buffer.byteLength(updated, 'utf8'),
    line_count: updated.length === 0 ? 0 : updated.replace(/\r\n?/g, '\n').split('\n').length,
    touched_file: relPath,
  };
}

export async function toolSearchFiles(userCtx, workspaceId, args = {}) {
  const scope = args.scope || 'card';
  const query = String(args.query || '').trim();
  if (!query) {
    throw new WorkspaceError('search_files 缺少非空 query', 400, 'EMPTY_QUERY');
  }

  const { baseDir } = await resolveScopeRoot(userCtx, workspaceId, scope);
  const { absPath: startDir } = await assertSafePath(baseDir, args.path || '', {
    allowMissing: false,
    forbidReserved: scope === 'card',
  });

  const lowerQuery = query.toLowerCase();
  const matches = [];
  let scannedFiles = 0;
  let truncated = false;
  let timedOut = false;
  const deadline = Date.now() + DEFAULT_LIMITS.SEARCH_TIMEOUT_MS;

  async function walk(currentDir) {
    if (timedOut || truncated) return;
    if (Date.now() > deadline) {
      timedOut = true;
      return;
    }

    const dirItems = await fs.readdir(currentDir, { withFileTypes: true });
    dirItems.sort((a, b) => a.name.localeCompare(b.name));

    for (const item of dirItems) {
      if (timedOut || truncated) return;
      if (Date.now() > deadline) {
        timedOut = true;
        return;
      }
      if (SKIP_DIRS.has(item.name) || item.isSymbolicLink()) continue;

      const fullPath = path.join(currentDir, item.name);
      if (item.isDirectory()) {
        await walk(fullPath);
        continue;
      }
      if (!item.isFile()) continue;

      const ext = path.extname(item.name).toLowerCase();
      if (BINARY_EXTENSIONS.has(ext)) continue;

      scannedFiles += 1;
      if (scannedFiles > DEFAULT_LIMITS.SEARCH_MAX_FILES) {
        truncated = true;
        return;
      }

      const stat = await fs.stat(fullPath).catch(() => null);
      if (!stat || stat.size > 1024 * 1024) continue;

      const buf = await fs.readFile(fullPath).catch(() => null);
      if (!buf || isLikelyBinaryBuffer(buf)) continue;

      const relPath = path.relative(baseDir, fullPath).replace(/\\/g, '/');
      const lines = buf.toString('utf8').replace(/\r\n?/g, '\n').split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        if (lines[i].toLowerCase().includes(lowerQuery)) {
          matches.push({
            path: relPath,
            line: i + 1,
            text: lines[i].slice(0, 240),
          });
          if (matches.length >= DEFAULT_LIMITS.SEARCH_MAX_RESULTS) {
            truncated = true;
            return;
          }
        }
      }
    }
  }

  await walk(startDir);

  return {
    scope,
    query,
    matches,
    scanned_files: scannedFiles,
    truncated,
    timed_out: timedOut,
  };
}

function validateTwCardExtraArgs(rawArgsJson) {
  let parsed = [];
  if (Array.isArray(rawArgsJson)) {
    parsed = rawArgsJson;
  } else if (typeof rawArgsJson === 'string' && rawArgsJson.trim()) {
    try {
      parsed = JSON.parse(rawArgsJson);
    } catch {
      throw new WorkspaceError('run_tw_card 的 args_json 必须是合法的 JSON 字符串数组', 400, 'INVALID_ARGS');
    }
  }
  if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === 'string')) {
    throw new WorkspaceError('run_tw_card 的 args_json 必须是字符串数组', 400, 'INVALID_ARGS');
  }
  if (parsed.length > 20) {
    throw new WorkspaceError('run_tw_card 参数数量过多（最多 20 个）', 400, 'INVALID_ARGS');
  }
  for (const arg of parsed) {
    if (arg.includes('\0') || arg.includes('..') || path.isAbsolute(arg)) {
      throw new WorkspaceError(`run_tw_card 参数包含不允许的路径或字符："${arg}"`, 403, 'UNSAFE_ARG');
    }
  }
  return parsed;
}

async function runNodeCardCheckFallback(dirs, subcommand, reasonNote) {
  const cardJsonPath = path.join(dirs.srcDir, 'card.json');
  const raw = await fs.readFile(cardJsonPath, 'utf8');
  const cardMeta = JSON.parse(raw);
  const firstMes = await fs.readFile(path.join(dirs.srcDir, 'greetings', '000-first_mes.md'), 'utf8').catch(() => '');
  const description = await fs.readFile(path.join(dirs.srcDir, 'description.md'), 'utf8').catch(() => '');
  const wbMetaRaw = await fs.readFile(path.join(dirs.srcDir, 'worldbook', 'meta.json'), 'utf8').catch(() => '');
  let characterBook;
  if (wbMetaRaw) {
    const wbMeta = JSON.parse(wbMetaRaw);
    const entries = [];
    for (const row of wbMeta.entries || []) {
      const entryContent = await fs.readFile(path.join(dirs.srcDir, row.file), 'utf8').catch(() => '');
      entries.push({ ...(row.entry || {}), content: entryContent });
    }
    characterBook = {
      name: wbMeta.name || '',
      description: wbMeta.description || '',
      extensions: wbMeta.extensions || {},
      entries,
    };
  }

  const candidate = {
    spec: cardMeta.spec || 'chara_card_v3',
    spec_version: cardMeta.spec_version || '3.0',
    data: {
      ...cardMeta,
      description,
      first_mes: firstMes,
      ...(characterBook ? { character_book: characterBook } : {}),
    },
  };
  const validation = validateCardStructure(candidate);
  return {
    subcommand,
    engine: 'node-fallback',
    exit_code: validation.valid ? 0 : 1,
    stdout: JSON.stringify({
      ...validation,
      fallbackReason: reasonNote,
      termuxHint: '手机 Termux 如需完整 Python tw_card.py 工具链，可选运行 pkg install python。',
    }, null, 2),
    stderr: validation.valid ? '' : validation.errors.join('\n'),
  };
}

export async function toolRunTwCard(userCtx, workspaceId, args = {}) {
  const subcommand = String(args.subcommand || '').trim();
  if (!TW_CARD_ALLOWED_SUBCOMMANDS.includes(subcommand)) {
    throw new WorkspaceError(
      `不允许的 tw_card.py 子命令："${subcommand}"，仅允许：${TW_CARD_ALLOWED_SUBCOMMANDS.join(', ')}`,
      403,
      'DISALLOWED_SUBCOMMAND',
    );
  }

  const extraArgs = validateTwCardExtraArgs(args.args_json);
  const dirs = await ensureWorkspaceDirs(userCtx, workspaceId);
  const twCardScript = path.join(
    dirs.twWorkspaceDir,
    '.agents',
    'skills',
    'sillytavern-card-pipeline',
    'scripts',
    'tw_card.py',
  );
  const hasTwCardScript = await fileExists(twCardScript);
  const hasSrcCardJson = await fileExists(path.join(dirs.srcDir, 'card.json'));

  if (!hasTwCardScript) {
    if ((subcommand === 'check' || subcommand === 'inspect') && hasSrcCardJson) {
      return withCardLock(`${userCtx.handle}:${dirs.workspaceId}`, () =>
        runNodeCardCheckFallback(dirs, subcommand, '未安装 tw_card.py，已自动降级为纯 Node.js 结构校验'));
    }
    throw new WorkspaceError(
      '当前用户工作区尚未安装官方 TavernWeave 工具链（缺少 tw_card.py）。请在引导或首页「TW 工作区」一键拉取官方 TW 后再调用。',
      409,
      'TW_WORKSPACE_MISSING',
    );
  }

  const lockKey = `${userCtx.handle}:${dirs.workspaceId}`;
  return withCardLock(lockKey, async () => {
    try {
      const { stdout, stderr } = await execFile(
        'python3',
        [twCardScript, subcommand, ...extraArgs],
        {
          cwd: dirs.cardDir,
          timeout: DEFAULT_LIMITS.TW_CARD_TIMEOUT_MS,
          maxBuffer: 2 * 1024 * 1024,
          shell: false,
        },
      );
      return {
        subcommand,
        engine: 'python3',
        exit_code: 0,
        stdout: String(stdout || '').slice(0, 16000),
        stderr: String(stderr || '').slice(0, 4000),
      };
    } catch (error) {
      const missingPython = error?.code === 'ENOENT' || /not found|ENOENT/i.test(String(error?.message || ''));
      if (missingPython && (subcommand === 'check' || subcommand === 'inspect') && hasSrcCardJson) {
        return runNodeCardCheckFallback(dirs, subcommand, '当前环境未安装 python3，已自动使用纯 Node.js 轻量校验兜底');
      }
      const code = typeof error?.code === 'number' ? error.code : 1;
      const timedOut = Boolean(error?.killed);
      return {
        subcommand,
        engine: 'python3',
        exit_code: code,
        timed_out: timedOut,
        stdout: String(error?.stdout || '').slice(0, 16000),
        stderr: String(error?.stderr || error?.message || '').slice(0, 4000),
      };
    }
  });
}

export async function executeSandboxTool(userCtx, workspaceId = DEFAULT_WORKSPACE_ID, toolName, args = {}) {
  switch (toolName) {
    case TOOL_NAMES.LIST_FILES:
      return toolListFiles(userCtx, workspaceId, args);
    case TOOL_NAMES.READ_FILE:
      return toolReadFile(userCtx, workspaceId, args);
    case TOOL_NAMES.WRITE_FILE:
      return toolWriteFile(userCtx, workspaceId, args);
    case TOOL_NAMES.EDIT_FILE:
      return toolEditFile(userCtx, workspaceId, args);
    case TOOL_NAMES.SEARCH_FILES:
      return toolSearchFiles(userCtx, workspaceId, args);
    case TOOL_NAMES.RUN_TW_CARD:
      return toolRunTwCard(userCtx, workspaceId, args);
    case TOOL_NAMES.INSPECT_ST_CONTEXT:
      return {
        note: 'inspect_st_context 由前端直接读取 SillyTavern.getContext() 执行。',
      };
    default:
      throw new WorkspaceError(`未知或禁止执行的工具："${toolName}"`, 403, 'DISALLOWED_TOOL');
  }
}
