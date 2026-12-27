import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { DEFAULT_LIMITS, DEFAULT_WORKSPACE_ID } from '../../shared/constants.js';
import {
  WorkspaceError,
  assertSafePath,
  atomicWriteFile,
  ensureWorkspaceDirs,
  fileExists,
  validateWorkspaceId,
  withCardLock,
} from '../user-workspace.mjs';
import {
  createMinimalPngBuffer,
  isPngBuffer,
  normalizeCardObject,
  parsePngChunks,
  readCardFromPngBuffer,
  readCardMetadataFromPngFile,
  validateCardStructure,
  writeCardToPngBuffer,
} from '../png-card.mjs';
import {
  createCheckpoint,
  listCheckpoints,
  restoreCheckpoint,
  savePermanentOriginalBackup,
} from '../checkpoints.mjs';
import {
  convertCharacterBookToStWorldInfo,
  convertStWorldInfoToCharacterBook,
  mergeExternalWorldIntoCard,
} from './worldbook-codec.mjs';
import {
  compileSrcToCard,
  readCardMeta,
  readJsonOptional,
  slugifyFilePart,
  syncBaselineFromSrc,
  unpackCardToSrc,
  writeCardMeta,
} from './src-codec.mjs';
import { getWorkspaceDiffSummary } from './diff-engine.mjs';
import {
  lintCardWorkspace,
  lintCompiledCard,
  lintWorkspaceManifestLinks,
} from './card-linter.mjs';

function sha256(bufOrStr) {
  return crypto.createHash('sha256').update(bufOrStr).digest('hex');
}

function makeWorkspaceIdFromName(rawName, prefix = 'card') {
  const ascii = String(rawName || '')
    .normalize('NFKD')
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 36);
  const suffix = crypto.randomBytes(3).toString('hex');
  const base = ascii ? `${ascii}_${suffix}` : `${prefix}_${suffix}`;
  return validateWorkspaceId(base);
}

function sanitizeAvatarFileName(cardName) {
  const stem = String(cardName || 'New_Card')
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_')
    .replace(/^\.+|\.+$/g, '')
    .slice(0, 64) || 'New_Card';
  return `${stem}.png`;
}

function isSafeFlatWorldName(worldName) {
  const s = String(worldName || '').trim();
  if (!s || s === '.' || s === '..') return false;
  if (s.includes('/') || s.includes('\\') || s.includes('\0') || s.includes('..')) return false;
  return true;
}

// ── ST Character & Worldbook Read-Only Listing ──

function assertCharactersDirAvailable(userCtx) {
  if (!userCtx.charactersDir) {
    throw new WorkspaceError('当前酒馆用户上下文未提供角色卡目录（directories.characters）', 500, 'MISSING_CHARACTERS_DIR');
  }
  return userCtx.charactersDir;
}

// Lightweight per-directory PNG character metadata cache keyed by `(mtimeMs, size)`
// to avoid reading & parsing full multi-MB PNG buffers on every card-library open.
const MAX_CACHED_DIRS = 16;
const stCharactersMetaCache = new Map(); // charactersDir -> Map<avatar, { mtimeMs, size, valid, meta }>

export function clearStCharactersCache(charactersDir = '') {
  if (charactersDir) {
    stCharactersMetaCache.delete(charactersDir);
  } else {
    stCharactersMetaCache.clear();
  }
}

export async function listStCharacters(userCtx, { _onParseFile = null } = {}) {
  if (!userCtx.charactersDir) return [];
  const entries = await fs.readdir(userCtx.charactersDir, { withFileTypes: true }).catch((err) => {
    if (err?.code === 'ENOENT') return [];
    throw err;
  });

  // Batch-read external worldbook names in a single readdir syscall instead of N path probes
  const worldFileSet = new Set();
  if (userCtx.worldsDir) {
    const worldEntries = await fs.readdir(userCtx.worldsDir, { withFileTypes: true }).catch(() => []);
    for (const we of worldEntries) {
      if ((we.isFile() || we.isSymbolicLink()) && we.name.toLowerCase().endsWith('.json')) {
        worldFileSet.add(we.name);
      }
    }
  }

  let dirCache = stCharactersMetaCache.get(userCtx.charactersDir);
  if (!dirCache) {
    if (stCharactersMetaCache.size >= MAX_CACHED_DIRS) {
      const oldestKey = stCharactersMetaCache.keys().next().value;
      stCharactersMetaCache.delete(oldestKey);
    }
    dirCache = new Map();
    stCharactersMetaCache.set(userCtx.charactersDir, dirCache);
  }

  const pngFiles = entries.filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.png'));
  const presentAvatars = new Set(pngFiles.map((e) => e.name));
  // Prune deleted files from cache
  for (const cachedAvatar of dirCache.keys()) {
    if (!presentAvatars.has(cachedAvatar)) {
      dirCache.delete(cachedAvatar);
    }
  }

  const results = [];

  for (const entry of pngFiles) {
    const absPath = path.join(userCtx.charactersDir, entry.name);
    try {
      const stat = await fs.stat(absPath);
      const mtimeMs = Math.round(stat.mtimeMs);
      const size = stat.size;
      const cached = dirCache.get(entry.name);

      let meta;
      if (cached && cached.mtimeMs === mtimeMs && cached.size === size) {
        if (!cached.valid) continue;
        meta = cached.meta;
      } else {
        try {
          if (typeof _onParseFile === 'function') _onParseFile(entry.name);
          const parsed = await readCardMetadataFromPngFile(absPath);
          meta = {
            name: parsed.name || entry.name.replace(/\.png$/i, ''),
            spec: parsed.primarySpec,
            creator: parsed.creator || '',
            version: parsed.version || '',
            boundWorld: parsed.boundWorld || '',
            embeddedWorldEntries: parsed.embeddedWorldEntries || 0,
          };
          dirCache.set(entry.name, { mtimeMs, size, valid: true, meta });
        } catch {
          dirCache.set(entry.name, { mtimeMs, size, valid: false, meta: null });
          continue;
        }
      }

      const boundWorld = meta.boundWorld || '';
      const hasExternalWorld = Boolean(
        boundWorld && isSafeFlatWorldName(boundWorld) && worldFileSet.has(`${boundWorld}.json`),
      );

      results.push({
        avatar: entry.name,
        name: meta.name,
        spec: meta.spec,
        creator: meta.creator,
        version: meta.version,
        boundWorld,
        hasExternalWorld,
        embeddedWorldEntries: meta.embeddedWorldEntries,
        size,
        updatedAt: mtimeMs,
      });
    } catch {
      // Skip unreadable files cleanly
    }
  }

  results.sort((a, b) => b.updatedAt - a.updatedAt || a.name.localeCompare(b.name));
  return results;
}

export async function readStWorldbookSummary(userCtx, worldName) {
  const cleanName = String(worldName || '').trim();
  if (!cleanName || !userCtx.worldsDir) {
    return { found: false, name: cleanName, entries: [] };
  }
  if (!isSafeFlatWorldName(cleanName)) {
    throw new WorkspaceError(`非法的世界书名称："${cleanName}"`, 403, 'PATH_TRAVERSAL');
  }
  const safeCheck = await assertSafePath(userCtx.worldsDir, `${cleanName}.json`, { allowMissing: true });
  if (!(await fileExists(safeCheck.absPath))) {
    return { found: false, name: cleanName, entries: [] };
  }
  const raw = await fs.readFile(safeCheck.absPath, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new WorkspaceError(`外部世界书 JSON 解析失败：${cleanName}.json`, 422, 'INVALID_WORLDBOOK_JSON');
  }
  const book = convertStWorldInfoToCharacterBook(parsed, cleanName);
  return {
    found: true,
    name: cleanName,
    entryCount: book.entries.length,
    entries: book.entries.slice(0, 80).map((e) => ({
      id: e.id,
      comment: e.comment,
      keys: e.keys,
      constant: e.constant,
      enabled: e.enabled,
      position: e.extensions?.position ?? e.position,
      depth: e.extensions?.depth,
      charLength: e.content.length,
      preview: e.content.replace(/\s+/g, ' ').trim().slice(0, 160),
    })),
  };
}

// ── Card Library Dual Starting Points ──

/**
 * Starting Point 1: Import an existing SillyTavern character card into an isolated card workspace.
 * - Permanent read-only `.backups/original.png` backup (never overwritten)
 * - Auto-merges bound ST external worldbook (`worlds/<world>.json`) into `src/worldbook/`
 */
export async function importCardFromSt(userCtx, { avatar, workspaceId = '' } = {}) {
  const charactersDir = assertCharactersDirAvailable(userCtx);
  const rawAvatar = String(avatar || '').trim();
  if (!rawAvatar || !rawAvatar.toLowerCase().endsWith('.png') || rawAvatar.includes('/') || rawAvatar.includes('\\')) {
    throw new WorkspaceError('请选择有效的酒馆角色卡 PNG 文件名', 400, 'INVALID_AVATAR');
  }

  const { absPath: stCardPath } = await assertSafePath(charactersDir, rawAvatar, { allowMissing: false });
  const pngBuffer = await fs.readFile(stCardPath);
  const stCardHash = sha256(pngBuffer);
  const { primarySpec, card: rawCard } = await readCardFromPngBuffer(pngBuffer);

  const boundWorldName = String(rawCard.data?.extensions?.world || rawCard.worldbook || '').trim();
  let worldJsonText = null;
  let stWorldHash = null;
  let mergedCard = rawCard;
  let worldMergeInfo = { mergedFromExternalWorld: false, externalEntryCount: 0, preservedEmbeddedCount: 0 };

  if (boundWorldName && userCtx.worldsDir && isSafeFlatWorldName(boundWorldName)) {
    const worldSafe = await assertSafePath(userCtx.worldsDir, `${boundWorldName}.json`, { allowMissing: true });
    if (await fileExists(worldSafe.absPath)) {
      worldJsonText = await fs.readFile(worldSafe.absPath, 'utf8');
      stWorldHash = sha256(worldJsonText);
      let parsedWorld;
      try {
        parsedWorld = JSON.parse(worldJsonText);
      } catch {
        throw new WorkspaceError(`绑定外部世界书 JSON 损坏：${boundWorldName}.json`, 422, 'INVALID_WORLDBOOK_JSON');
      }
      const merged = mergeExternalWorldIntoCard(rawCard, parsedWorld, boundWorldName);
      mergedCard = merged.card;
      worldMergeInfo = {
        mergedFromExternalWorld: true,
        externalEntryCount: merged.externalEntryCount,
        preservedEmbeddedCount: merged.preservedEmbeddedCount,
        totalEntryCount: merged.totalEntryCount,
      };
    }
  }

  const safeWsId = workspaceId
    ? validateWorkspaceId(workspaceId)
    : makeWorkspaceIdFromName(mergedCard.data?.name || rawAvatar.replace(/\.png$/i, ''), 'card');

  if (workspaceId) {
    const existingMeta = await readCardMeta(path.join(userCtx.cardsRoot, safeWsId));
    if (existingMeta?.stAvatar && existingMeta.stAvatar !== rawAvatar) {
      throw new WorkspaceError(
        `工作区 "${safeWsId}" 已绑定角色卡 "${existingMeta.stAvatar}"，请换一个工作区 ID 以防原卡备份错配`,
        409,
        'WORKSPACE_EXISTS',
      );
    }
  }

  const dirs = await ensureWorkspaceDirs(userCtx, safeWsId);

  return withCardLock(`${userCtx.handle}:${dirs.workspaceId}`, async () => {
    await savePermanentOriginalBackup(userCtx, dirs.workspaceId, {
      cardPngBuffer: pngBuffer,
      worldJsonText,
      worldName: boundWorldName,
      stAvatar: rawAvatar,
    });

    const extractedFiles = await unpackCardToSrc(dirs.srcDir, mergedCard);
    await syncBaselineFromSrc(dirs.cardDir);

    const meta = {
      schemaVersion: 1,
      workspaceId: dirs.workspaceId,
      origin: 'st_import',
      cardName: mergedCard.data?.name || rawAvatar.replace(/\.png$/i, ''),
      primarySpec,
      stAvatar: rawAvatar,
      boundWorldName,
      lastSyncAt: Date.now(),
      lastSyncStCardHash: stCardHash,
      lastSyncStWorldHash: stWorldHash,
      worldMergeInfo,
    };
    await writeCardMeta(dirs.cardDir, meta);

    const cpRes = await createCheckpoint(userCtx, dirs.workspaceId, {
      reason: 'import_baseline',
      label: `入库初始快照 (${meta.cardName})`,
      stCardBuffer: pngBuffer,
      stWorldText: worldJsonText,
    });

    return {
      ok: true,
      workspaceId: dirs.workspaceId,
      meta,
      extractedFileCount: extractedFiles.length,
      checkpointId: cpRes.checkpoint.id,
      worldMergeInfo,
    };
  });
}

/**
 * Starting Point 2: Create a brand-new blank CCV3 character card workspace from scratch.
 */
export async function createBlankCardWorkspace(userCtx, {
  workspaceId = '',
  name = '未命名新角色',
  creator = '',
  description = '',
  firstMes = '',
  worldName = '',
} = {}) {
  const cardName = String(name || '未命名新角色').trim().slice(0, 80) || '未命名新角色';
  const safeWsId = workspaceId
    ? validateWorkspaceId(workspaceId)
    : makeWorkspaceIdFromName(cardName, 'newcard');

  const cardDir = path.join(userCtx.cardsRoot, safeWsId);
  if (await fileExists(path.join(cardDir, 'src', 'card.json'))) {
    throw new WorkspaceError(`工作区 "${safeWsId}" 已包含角色卡源码，请换一个工作区 ID`, 409, 'WORKSPACE_EXISTS');
  }

  const dirs = await ensureWorkspaceDirs(userCtx, safeWsId);
  const resolvedWorldName = String(worldName || `${cardName} World`).trim();

  const blankCard = normalizeCardObject({
    spec: 'chara_card_v3',
    spec_version: '3.0',
    data: {
      name: cardName,
      description: String(description || `# ${cardName}\n\n在此编写角色设定、背景故事与外貌特征。`),
      personality: '',
      scenario: '',
      first_mes: String(firstMes || `（${cardName} 的默认开场白，待完善）`),
      mes_example: '',
      creator_notes: '由 本地Agent写卡器 (local-card-agent) 从零新建。',
      system_prompt: '',
      post_history_instructions: '',
      alternate_greetings: [],
      tags: [],
      creator: String(creator || ''),
      character_version: '1.0',
      extensions: {
        world: resolvedWorldName,
      },
      character_book: {
        name: resolvedWorldName,
        description: '',
        extensions: {},
        entries: [],
      },
    },
  });

  return withCardLock(`${userCtx.handle}:${dirs.workspaceId}`, async () => {
    const backupsDir = path.join(dirs.cardDir, '.backups');
    await fs.mkdir(backupsDir, { recursive: true });
    const placeholderPng = await createMinimalPngBuffer();
    await fs.writeFile(path.join(backupsDir, 'cover.png'), placeholderPng);

    const extractedFiles = await unpackCardToSrc(dirs.srcDir, blankCard);
    await syncBaselineFromSrc(dirs.cardDir);

    const meta = {
      schemaVersion: 1,
      workspaceId: dirs.workspaceId,
      origin: 'blank',
      cardName,
      primarySpec: 'ccv3',
      stAvatar: null,
      boundWorldName: resolvedWorldName,
      lastSyncAt: null,
      lastSyncStCardHash: null,
      lastSyncStWorldHash: null,
    };
    await writeCardMeta(dirs.cardDir, meta);

    const cpRes = await createCheckpoint(userCtx, dirs.workspaceId, {
      reason: 'blank_init',
      label: `空白卡初始骨架 (${cardName})`,
    });

    return {
      ok: true,
      workspaceId: dirs.workspaceId,
      meta,
      extractedFileCount: extractedFiles.length,
      checkpointId: cpRes.checkpoint.id,
    };
  });
}

// ── Card Structural Validation & Zero-Token Static Pre-Check ──

export async function checkCardWorkspace(userCtx, workspaceId = DEFAULT_WORKSPACE_ID) {
  return lintCardWorkspace(userCtx, workspaceId);
}

// ── Conflict 3-Choice & In-Place Hot Writeback to SillyTavern ──

async function findUniqueAvatarName(charactersDir, preferredName) {
  const baseFile = sanitizeAvatarFileName(preferredName);
  const stem = baseFile.replace(/\.png$/i, '');
  let candidate = baseFile;
  let counter = 2;
  while (await fileExists(path.join(charactersDir, candidate))) {
    candidate = `${stem}_${counter}.png`;
    counter += 1;
  }
  return candidate;
}

async function resolveCoverBuffer(dirs, existingStPngBuf = null) {
  // User-uploaded custom cover takes highest priority (never overwrites permanent original.png!)
  const customCoverPath = path.join(dirs.cardDir, '.backups', 'custom-cover.png');
  if (await fileExists(customCoverPath)) return fs.readFile(customCoverPath);
  if (Buffer.isBuffer(existingStPngBuf)) return existingStPngBuf;
  const origPath = path.join(dirs.cardDir, '.backups', 'original.png');
  if (await fileExists(origPath)) return fs.readFile(origPath);
  const coverPath = path.join(dirs.cardDir, '.backups', 'cover.png');
  if (await fileExists(coverPath)) return fs.readFile(coverPath);
  return createMinimalPngBuffer();
}

async function writeBinaryAtomic(filePath, buf) {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `${path.basename(filePath)}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`,
  );
  try {
    await fs.writeFile(tmpPath, buf);
    await fs.rename(tmpPath, filePath);
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

/**
 * Applies `cards/<workspaceId>/src/` back to SillyTavern in-place (zero duplicate copies),
 * with automatic rolling checkpoint, external worldbook sync, and 3-choice conflict handling.
 */
export async function applyCardToSt(userCtx, workspaceId = DEFAULT_WORKSPACE_ID, options = {}) {
  const charactersDir = assertCharactersDirAvailable(userCtx);
  const dirs = await ensureWorkspaceDirs(userCtx, workspaceId);
  const resolution = String(options.resolution || '').trim(); // '' | 'overwrite_src_from_st' | 'overwrite_st_from_src' | 'save_as_new'

  return withCardLock(`${userCtx.handle}:${dirs.workspaceId}`, async () => {
    const meta = (await readCardMeta(dirs.cardDir)) || {
      schemaVersion: 1,
      workspaceId: dirs.workspaceId,
      origin: 'blank',
      cardName: dirs.workspaceId,
      stAvatar: null,
      boundWorldName: '',
      lastSyncAt: null,
      lastSyncStCardHash: null,
      lastSyncStWorldHash: null,
    };

    // Check ST external modifications when bound to an existing ST card
    let existingStPngBuf = null;
    let currentStCardHash = null;
    let existingStWorldText = null;
    let currentStWorldHash = null;

    if (meta.stAvatar) {
      const stCardSafe = await assertSafePath(charactersDir, meta.stAvatar, { allowMissing: true });
      if (await fileExists(stCardSafe.absPath)) {
        existingStPngBuf = await fs.readFile(stCardSafe.absPath);
        currentStCardHash = sha256(existingStPngBuf);
      }
      if (meta.boundWorldName && userCtx.worldsDir && isSafeFlatWorldName(meta.boundWorldName)) {
        const stWorldSafe = await assertSafePath(userCtx.worldsDir, `${meta.boundWorldName}.json`, { allowMissing: true });
        if (await fileExists(stWorldSafe.absPath)) {
          existingStWorldText = await fs.readFile(stWorldSafe.absPath, 'utf8');
          currentStWorldHash = sha256(existingStWorldText);
        }
      }

      const cardChangedExternally = Boolean(
        meta.lastSyncStCardHash && currentStCardHash && currentStCardHash !== meta.lastSyncStCardHash,
      );
      const worldChangedExternally = Boolean(
        meta.lastSyncStWorldHash && currentStWorldHash && currentStWorldHash !== meta.lastSyncStWorldHash,
      );

      // Conflict Choice 1: Overwrite src/ from latest SillyTavern card & worldbook
      if (resolution === 'overwrite_src_from_st') {
        if (!existingStPngBuf) {
          throw new WorkspaceError(`酒馆原卡文件不存在：${meta.stAvatar}`, 404, 'ST_CARD_MISSING');
        }
        const cpRes = await createCheckpoint(userCtx, dirs.workspaceId, {
          reason: 'before_overwrite_src_from_st',
          label: '拉取酒馆最新覆盖源码前快照',
          stCardBuffer: existingStPngBuf,
          stWorldText: existingStWorldText,
        });
        const { card: latestCard } = await readCardFromPngBuffer(existingStPngBuf);
        let mergedLatest = latestCard;
        if (existingStWorldText && meta.boundWorldName) {
          let parsedWorld;
          try {
            parsedWorld = JSON.parse(existingStWorldText);
          } catch {
            throw new WorkspaceError(`酒馆端世界书 JSON 损坏：${meta.boundWorldName}.json`, 422, 'INVALID_WORLDBOOK_JSON');
          }
          mergedLatest = mergeExternalWorldIntoCard(latestCard, parsedWorld, meta.boundWorldName).card;
        }
        await unpackCardToSrc(dirs.srcDir, mergedLatest);
        await syncBaselineFromSrc(dirs.cardDir);

        meta.cardName = mergedLatest.data?.name || meta.cardName;
        meta.lastSyncAt = Date.now();
        meta.lastSyncStCardHash = currentStCardHash;
        meta.lastSyncStWorldHash = currentStWorldHash;
        meta.hasCustomCover = false;
        await fs.unlink(path.join(dirs.cardDir, '.backups', 'custom-cover.png')).catch(() => {});
        await writeCardMeta(dirs.cardDir, meta);

        return {
          ok: true,
          action: 'overwrote_src_from_st',
          workspaceId: dirs.workspaceId,
          stAvatar: meta.stAvatar,
          boundWorldName: meta.boundWorldName || null,
          checkpointId: cpRes.checkpoint.id,
          cardName: meta.cardName,
        };
      }

      // Return HTTP 409 CONFLICT if external changes exist and caller hasn't chosen a resolution
      if ((cardChangedExternally || worldChangedExternally) && resolution !== 'overwrite_st_from_src' && resolution !== 'save_as_new') {
        const err = new WorkspaceError(
          '检测到酒馆端的角色卡或绑定世界书在你上次同步后被外部修改过，请选择处理方式。',
          409,
          'ST_CONFLICT',
        );
        err.details = {
          conflict: {
            cardChangedExternally,
            worldChangedExternally,
            stAvatar: meta.stAvatar,
            boundWorldName: meta.boundWorldName || null,
            choices: [
              { id: 'overwrite_src_from_st', label: '① 以酒馆最新覆盖当前源码（先自动备份当前源码）' },
              { id: 'overwrite_st_from_src', label: '② 以当前源码覆盖酒馆（先自动备份酒馆现状）' },
              { id: 'save_as_new', label: '③ 另存为一张新的酒馆角色卡（不覆盖原卡）' },
            ],
          },
        };
        throw err;
      }
    }

    // Compile & run zero-token static pre-check (blocks missing manifest files, syntax-broken regex, & invalid schema)
    const manifestIssues = await lintWorkspaceManifestLinks(dirs.srcDir);
    const compiledCard = await compileSrcToCard(dirs.srcDir);
    const validation = lintCompiledCard(compiledCard, { extraIssues: manifestIssues });
    if (!validation.valid) {
      throw new WorkspaceError(`角色卡校验未通过，拒绝写回酒馆：${validation.errors.join('；')}`, 400, 'CARD_VALIDATION_FAILED');
    }

    // Create rolling checkpoint BEFORE modifying ST (including ST pre-apply snapshot!)
    const cpRes = await createCheckpoint(userCtx, dirs.workspaceId, {
      reason: resolution === 'overwrite_st_from_src' ? 'conflict_overwrite_st' : (resolution === 'save_as_new' ? 'save_as_new' : 'before_apply'),
      label: resolution === 'overwrite_st_from_src'
        ? '冲突覆盖酒馆前自动备份'
        : (resolution === 'save_as_new' ? '另存为新卡前快照' : `热回写前自动备份 (${compiledCard.data.name})`),
      stCardBuffer: existingStPngBuf,
      stWorldText: existingStWorldText,
    });

    // Determine target avatar & worldbook
    let targetAvatar;
    let targetWorldName = String(
      compiledCard.data?.extensions?.world || meta.boundWorldName || '',
    ).trim();
    if (targetWorldName && !isSafeFlatWorldName(targetWorldName)) {
      throw new WorkspaceError(`非法的绑定世界书名称："${targetWorldName}"（禁止包含路径分隔符或 ..）`, 400, 'INVALID_WORLD_NAME');
    }
    let action = 'in_place_update';
    let renamedCardInSrc = false;
    let renamedWorldInSrc = false;

    if (resolution === 'save_as_new' || !meta.stAvatar) {
      const requestedName = String(options.newCardName || compiledCard.data.name || dirs.workspaceId).trim();
      if (resolution === 'save_as_new' && requestedName && requestedName !== compiledCard.data.name) {
        compiledCard.data.name = requestedName;
        compiledCard.name = requestedName;
        renamedCardInSrc = true;
      }
      targetAvatar = await findUniqueAvatarName(charactersDir, requestedName);
      if (resolution === 'save_as_new' && targetWorldName && userCtx.worldsDir) {
        const candidateSafe = await assertSafePath(userCtx.worldsDir, `${targetWorldName}.json`, { allowMissing: true });
        if (await fileExists(candidateSafe.absPath)) {
          targetWorldName = `${targetWorldName}_${Date.now().toString(36).slice(-4)}`;
          compiledCard.data.extensions.world = targetWorldName;
          if (compiledCard.data.character_book) {
            compiledCard.data.character_book.name = targetWorldName;
          }
          renamedWorldInSrc = true;
        }
      }
      action = resolution === 'save_as_new' ? 'saved_as_new' : 'created_in_st';
    } else {
      // In-place overwrite — ZERO duplicates!
      targetAvatar = meta.stAvatar;
      action = resolution === 'overwrite_st_from_src' ? 'conflict_overwrote_st' : 'in_place_update';
    }

    // Keep PNG extensions.world in sync with targetWorldName when bound
    if (targetWorldName && !compiledCard.data.extensions.world) {
      compiledCard.data.extensions.world = targetWorldName;
    }

    // Sync renamed name/worldName back into src/ before updating baseline so subsequent in-place updates stay consistent
    if (renamedCardInSrc || renamedWorldInSrc) {
      const cardJsonPath = path.join(dirs.srcDir, 'card.json');
      const cardMetaObj = await readJsonOptional(cardJsonPath, null);
      if (cardMetaObj && typeof cardMetaObj === 'object') {
        if (renamedCardInSrc) cardMetaObj.name = compiledCard.data.name;
        if (renamedWorldInSrc) {
          cardMetaObj.extensions = {
            ...(cardMetaObj.extensions && typeof cardMetaObj.extensions === 'object' ? cardMetaObj.extensions : {}),
            world: targetWorldName,
          };
        }
        await atomicWriteFile(cardJsonPath, JSON.stringify(cardMetaObj, null, 2));
      }
      if (renamedWorldInSrc) {
        const wbMetaPath = path.join(dirs.srcDir, 'worldbook', 'meta.json');
        const wbMetaObj = await readJsonOptional(wbMetaPath, null);
        if (wbMetaObj && typeof wbMetaObj === 'object') {
          wbMetaObj.name = targetWorldName;
          await atomicWriteFile(wbMetaPath, JSON.stringify(wbMetaObj, null, 2));
        }
      }
    }

    const targetCardSafe = await assertSafePath(charactersDir, targetAvatar, { allowMissing: true });
    const customCoverPath = path.join(dirs.cardDir, '.backups', 'custom-cover.png');
    const hadCustomCover = await fileExists(customCoverPath);
    const coverBuf = await resolveCoverBuffer(dirs, action === 'in_place_update' || action === 'conflict_overwrote_st' ? existingStPngBuf : null);
    const outPngBuf = writeCardToPngBuffer(coverBuf, compiledCard);
    await writeBinaryAtomic(targetCardSafe.absPath, outPngBuf);
    const newStCardHash = sha256(outPngBuf);

    // Once a custom uploaded cover is applied to ST, archive it as workspace cover.png and clear the override flag
    // so future native cover edits in SillyTavern are not overwritten by stale custom-cover.png
    if (hadCustomCover) {
      await writeBinaryAtomic(path.join(dirs.cardDir, '.backups', 'cover.png'), coverBuf);
      await fs.unlink(customCoverPath).catch(() => {});
    }

    // Sync bound external worldbook in-place if worldsDir available and card has worldbook entries (or already bound)
    let worldUpdated = false;
    let newStWorldHash = null;
    const hasEntries = Array.isArray(compiledCard.data.character_book?.entries) && compiledCard.data.character_book.entries.length > 0;
    if (targetWorldName && userCtx.worldsDir && (hasEntries || existingStWorldText !== null)) {
      await fs.mkdir(userCtx.worldsDir, { recursive: true });
      const worldSafe = await assertSafePath(userCtx.worldsDir, `${targetWorldName}.json`, { allowMissing: true });
      const stWorldJson = JSON.stringify(
        convertCharacterBookToStWorldInfo(compiledCard.data.character_book || { entries: [] }),
        null,
        2,
      );
      await atomicWriteFile(worldSafe.absPath, stWorldJson);
      newStWorldHash = sha256(stWorldJson);
      worldUpdated = true;
    }

    // Refresh baseline & sync metadata
    await syncBaselineFromSrc(dirs.cardDir);
    const updatedMeta = {
      ...meta,
      cardName: compiledCard.data.name,
      stAvatar: targetAvatar,
      boundWorldName: targetWorldName,
      hasCustomCover: false,
      lastSyncAt: Date.now(),
      lastSyncStCardHash: newStCardHash,
      lastSyncStWorldHash: newStWorldHash,
    };
    await writeCardMeta(dirs.cardDir, updatedMeta);

    return {
      ok: true,
      action,
      workspaceId: dirs.workspaceId,
      cardName: compiledCard.data.name,
      stAvatar: targetAvatar,
      boundWorldName: targetWorldName || null,
      worldUpdated,
      checkpointId: cpRes.checkpoint.id,
      warnings: validation.warnings,
      refreshHint: {
        avatar: targetAvatar,
        worldName: worldUpdated ? targetWorldName : null,
      },
    };
  });
}

/**
 * Restores a workspace's `src/` to a rolling checkpoint or permanent original backup.
 */
export async function restoreCardCheckpoint(userCtx, workspaceId = DEFAULT_WORKSPACE_ID, checkpointId) {
  const dirs = await ensureWorkspaceDirs(userCtx, workspaceId);
  return withCardLock(`${userCtx.handle}:${dirs.workspaceId}`, async () => {
    return restoreCheckpoint(userCtx, dirs.workspaceId, checkpointId, {
      onRestoreOriginal: async (cardDirs) => {
        const origPngPath = path.join(cardDirs.cardDir, '.backups', 'original.png');
        const origWorldPath = path.join(cardDirs.cardDir, '.backups', 'original-world.json');
        const origMeta = await readJsonOptional(path.join(cardDirs.cardDir, '.backups', 'original-meta.json'), {});
        const pngBuf = await fs.readFile(origPngPath);
        const { card } = await readCardFromPngBuffer(pngBuf);
        let restoredCard = card;
        if (await fileExists(origWorldPath)) {
          const worldRaw = await fs.readFile(origWorldPath, 'utf8');
          restoredCard = mergeExternalWorldIntoCard(card, JSON.parse(worldRaw), origMeta?.worldName || '').card;
        }
        const files = await unpackCardToSrc(cardDirs.srcDir, restoredCard);
        await fs.unlink(path.join(cardDirs.cardDir, '.backups', 'custom-cover.png')).catch(() => {});
        const curMeta = await readCardMeta(cardDirs.cardDir);
        if (curMeta) {
          curMeta.hasCustomCover = false;
          await writeCardMeta(cardDirs.cardDir, curMeta);
        }
        return { restoredFileCount: files.length };
      },
    });
  });
}

export async function getCardWorkspaceDetails(userCtx, workspaceId = DEFAULT_WORKSPACE_ID) {
  const dirs = await ensureWorkspaceDirs(userCtx, workspaceId);
  const [meta, diff, cpInfo] = await Promise.all([
    readCardMeta(dirs.cardDir),
    getWorkspaceDiffSummary(userCtx, dirs.workspaceId),
    listCheckpoints(userCtx, dirs.workspaceId),
  ]);
  return {
    workspaceId: dirs.workspaceId,
    meta,
    diff,
    checkpoints: cpInfo,
  };
}

// ── Sandboxed Card Cover / Workspace Asset Direct Upload (P1-3) ──

const ALLOWED_ASSET_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg',
  '.json', '.txt', '.md', '.css', '.html', '.htm', '.js',
]);

function detectBinaryImageType(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return '';
  if (isPngBuffer(buf)) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }
  if (buf.subarray(0, 6).toString('ascii') === 'GIF87a' || buf.subarray(0, 6).toString('ascii') === 'GIF89a') {
    return 'image/gif';
  }
  return '';
}

function decodeUploadBase64(dataBase64, dataUrl) {
  let raw = typeof dataBase64 === 'string' ? dataBase64.trim() : '';
  let declaredMime = '';
  if (!raw && typeof dataUrl === 'string' && dataUrl.trim().startsWith('data:')) {
    const commaIdx = dataUrl.indexOf(',');
    if (commaIdx > 5) {
      const header = dataUrl.slice(5, commaIdx);
      declaredMime = header.split(';')[0].trim().toLowerCase();
      raw = dataUrl.slice(commaIdx + 1).trim();
    }
  }
  if (!raw) {
    throw new WorkspaceError('缺少上传文件内容（需要 dataBase64 或 dataUrl）', 400, 'MISSING_UPLOAD_DATA');
  }
  const cleaned = raw.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/=]+$/.test(cleaned)) {
    throw new WorkspaceError('上传文件 Base64 编码格式无效', 400, 'INVALID_BASE64');
  }
  // Quick pre-check before allocating full decoded buffer
  const approxBytes = Math.floor((cleaned.length * 3) / 4);
  if (approxBytes > DEFAULT_LIMITS.ASSET_UPLOAD_MAX_BYTES + 16) {
    throw new WorkspaceError(
      `上传文件超过体积上限（${(DEFAULT_LIMITS.ASSET_UPLOAD_MAX_BYTES / (1024 * 1024)).toFixed(1)} MB）`,
      413,
      'ASSET_TOO_LARGE',
    );
  }
  const buf = Buffer.from(cleaned, 'base64');
  if (buf.length === 0) {
    throw new WorkspaceError('上传文件内容为空', 400, 'EMPTY_UPLOAD');
  }
  if (buf.length > DEFAULT_LIMITS.ASSET_UPLOAD_MAX_BYTES) {
    throw new WorkspaceError(
      `上传文件超过体积上限（${(DEFAULT_LIMITS.ASSET_UPLOAD_MAX_BYTES / (1024 * 1024)).toFixed(1)} MB）`,
      413,
      'ASSET_TOO_LARGE',
    );
  }
  return { buf, declaredMime };
}

/**
 * Sandboxed upload route handler for:
 * - mode: 'cover' -> replaces card cover PNG in `.backups/custom-cover.png` (preserving permanent `.backups/original.png`)
 * - mode: 'asset' -> writes image/text asset under `src/assets/` (or caller-specified safe relative path inside cardDir)
 */
export async function uploadCardWorkspaceAsset(userCtx, workspaceId = DEFAULT_WORKSPACE_ID, options = {}) {
  const dirs = await ensureWorkspaceDirs(userCtx, workspaceId);
  const mode = String(options.mode || 'asset').trim().toLowerCase();
  if (mode !== 'cover' && mode !== 'asset') {
    throw new WorkspaceError(`不支持的上传模式："${mode}"（仅支持 cover 或 asset）`, 400, 'INVALID_UPLOAD_MODE');
  }

  const { buf, declaredMime } = decodeUploadBase64(options.dataBase64, options.dataUrl);
  const detectedImgMime = detectBinaryImageType(buf);
  const fileHash = sha256(buf);

  return withCardLock(`${userCtx.handle}:${dirs.workspaceId}`, async () => {
    if (mode === 'cover') {
      if (detectedImgMime !== 'image/png') {
        throw new WorkspaceError('角色卡封面仅支持有效的 PNG 图像', 400, 'INVALID_COVER_PNG');
      }
      // Validate PNG chunk structure without touching permanent original.png
      parsePngChunks(buf, { verifyCrc: false });
      const coverPath = path.join(dirs.cardDir, '.backups', 'custom-cover.png');
      await writeBinaryAtomic(coverPath, buf);

      const meta = (await readCardMeta(dirs.cardDir)) || {
        schemaVersion: 1,
        workspaceId: dirs.workspaceId,
        origin: 'blank',
        cardName: dirs.workspaceId,
        stAvatar: null,
        boundWorldName: '',
      };
      meta.hasCustomCover = true;
      meta.customCoverUpdatedAt = Date.now();
      meta.customCoverHash = fileHash;
      await writeCardMeta(dirs.cardDir, meta);

      return {
        ok: true,
        mode: 'cover',
        workspaceId: dirs.workspaceId,
        coverUpdated: true,
        size: buf.length,
        mimeType: 'image/png',
        sha256: fileHash,
      };
    }

    // mode === 'asset': strictly sandboxed inside cardDir (forbidReserved blocks .backups/.sessions/.checkpoints/.baseline/.meta.json)
    const rawTarget = String(options.targetPath || '').trim();
    let relCandidate = rawTarget;
    if (!relCandidate) {
      const rawName = path.basename(String(options.filename || 'asset.png').replace(/\\/g, '/'));
      const ext = path.extname(rawName).toLowerCase() || (detectedImgMime === 'image/png' ? '.png' : '.bin');
      const stem = slugifyFilePart(rawName.slice(0, rawName.length - path.extname(rawName).length), 'asset');
      const safeDir = String(options.targetDir || 'src/assets').trim().replace(/^\/+|\/+$/g, '') || 'src/assets';
      relCandidate = `${safeDir}/${stem}${ext}`;
    }

    const extLower = path.extname(relCandidate).toLowerCase();
    if (!ALLOWED_ASSET_EXTS.has(extLower)) {
      throw new WorkspaceError(`不支持上传该扩展名资产："${extLower || '(无)'}"`, 400, 'DISALLOWED_ASSET_EXT');
    }

    // If claiming to be PNG/JPG/WebP/GIF, verify magic bytes match
    if (['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(extLower)) {
      const expectedMime = extLower === '.jpg' || extLower === '.jpeg'
        ? 'image/jpeg'
        : `image/${extLower.slice(1)}`;
      if (detectedImgMime !== expectedMime) {
        throw new WorkspaceError(`文件内容与扩展名 ${extLower} 不匹配（图片魔数校验未通过）`, 400, 'INVALID_IMAGE_BYTES');
      }
    }

    const safe = await assertSafePath(dirs.cardDir, relCandidate, {
      allowMissing: true,
      forbidReserved: true,
    });
    if (!safe.relPath) {
      throw new WorkspaceError('目标资产路径不能为空', 400, 'INVALID_ASSET_PATH');
    }

    await writeBinaryAtomic(safe.absPath, buf);

    return {
      ok: true,
      mode: 'asset',
      workspaceId: dirs.workspaceId,
      path: safe.relPath,
      size: buf.length,
      mimeType: detectedImgMime || declaredMime || String(options.mimeType || 'application/octet-stream'),
      sha256: fileHash,
    };
  });
}
