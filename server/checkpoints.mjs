import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { DEFAULT_LIMITS, DEFAULT_WORKSPACE_ID } from '../shared/constants.js';
import {
  WorkspaceError,
  atomicWriteFile,
  ensureWorkspaceDirs,
  fileExists,
} from './user-workspace.mjs';

const SAFE_CP_ID_RE = /^cp_[a-zA-Z0-9_-]{4,64}$/;

function makeCheckpointId() {
  const ts = Date.now().toString(36);
  const rand = crypto.randomBytes(3).toString('hex');
  return `cp_${ts}_${rand}`;
}

async function copyDirRecursive(srcDir, destDir) {
  await fs.mkdir(destDir, { recursive: true });
  const items = await fs.readdir(srcDir, { withFileTypes: true }).catch((err) => {
    if (err?.code === 'ENOENT') return [];
    throw err;
  });
  let fileCount = 0;
  for (const item of items) {
    if (item.isSymbolicLink() || item.name.includes('.tmp.')) continue;
    const srcPath = path.join(srcDir, item.name);
    const destPath = path.join(destDir, item.name);
    if (item.isDirectory()) {
      fileCount += await copyDirRecursive(srcPath, destPath);
    } else if (item.isFile()) {
      await fs.copyFile(srcPath, destPath);
      fileCount += 1;
    }
  }
  return fileCount;
}

async function computeDirHash(rootDir, baseDir = rootDir, parts = []) {
  const items = await fs.readdir(rootDir, { withFileTypes: true }).catch(() => []);
  items.sort((a, b) => a.name.localeCompare(b.name));
  for (const item of items) {
    if (item.isSymbolicLink() || item.name.includes('.tmp.')) continue;
    const abs = path.join(rootDir, item.name);
    if (item.isDirectory()) {
      await computeDirHash(abs, baseDir, parts);
    } else if (item.isFile()) {
      const rel = path.relative(baseDir, abs).replace(/\\/g, '/');
      const buf = await fs.readFile(abs);
      const h = crypto.createHash('sha256').update(buf).digest('hex');
      parts.push(`${rel}:${h}`);
    }
  }
  return crypto.createHash('sha256').update(parts.join('\n')).digest('hex');
}

/**
 * Permanently writes the read-only original card PNG (and external worldbook if present).
 * Strict invariant: NEVER overwrites an existing `.backups/original.png`!
 */
export async function savePermanentOriginalBackup(userCtx, workspaceId, {
  cardPngBuffer,
  worldJsonText = null,
  worldName = '',
  stAvatar = '',
} = {}) {
  const dirs = await ensureWorkspaceDirs(userCtx, workspaceId);
  const backupsDir = path.join(dirs.cardDir, '.backups');
  await fs.mkdir(backupsDir, { recursive: true });

  const originalPngPath = path.join(backupsDir, 'original.png');
  const alreadyExists = await fileExists(originalPngPath);
  if (alreadyExists) {
    return { preservedExisting: true, path: originalPngPath };
  }

  if (Buffer.isBuffer(cardPngBuffer)) {
    const tmpPath = path.join(backupsDir, `original.png.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`);
    try {
      await fs.writeFile(tmpPath, cardPngBuffer);
      await fs.rename(tmpPath, originalPngPath);
    } catch (err) {
      await fs.unlink(tmpPath).catch(() => {});
      throw err;
    }
  }

  if (typeof worldJsonText === 'string' && worldJsonText.length > 0) {
    const worldPath = path.join(backupsDir, 'original-world.json');
    if (!(await fileExists(worldPath))) {
      await atomicWriteFile(worldPath, worldJsonText);
    }
  }

  const metaPath = path.join(backupsDir, 'original-meta.json');
  if (!(await fileExists(metaPath))) {
    await atomicWriteFile(metaPath, JSON.stringify({
      createdAt: Date.now(),
      stAvatar,
      worldName,
      hasExternalWorld: Boolean(worldJsonText),
      readOnly: true,
    }, null, 2));
  }

  return { preservedExisting: false, path: originalPngPath };
}

async function readCheckpointMetas(checkpointsDir) {
  const entries = await fs.readdir(checkpointsDir, { withFileTypes: true }).catch((err) => {
    if (err?.code === 'ENOENT') return [];
    throw err;
  });

  const list = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !SAFE_CP_ID_RE.test(entry.name)) continue;
    const metaPath = path.join(checkpointsDir, entry.name, 'meta.json');
    try {
      const raw = await fs.readFile(metaPath, 'utf8');
      const meta = JSON.parse(raw);
      list.push({
        id: entry.name,
        createdAt: Number(meta.createdAt) || 0,
        reason: String(meta.reason || 'manual'),
        label: String(meta.label || entry.name),
        fileCount: Number(meta.fileCount) || 0,
        srcHash: meta.srcHash || '',
        hasStSnapshot: Boolean(meta.hasStSnapshot),
      });
    } catch {
      // Skip malformed checkpoint folder
    }
  }
  return list;
}

/**
 * Enforces the rolling cap (default 10 checkpoints per card), evicting oldest beyond limit.
 * Never touches `.backups/original.png`.
 */
export async function enforceRollingCheckpointLimit(checkpointsDir, maxKeep = DEFAULT_LIMITS.MAX_CHECKPOINTS_PER_CARD) {
  const metas = await readCheckpointMetas(checkpointsDir);
  if (metas.length <= maxKeep) return [];

  metas.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  const toDelete = metas.slice(0, metas.length - maxKeep);
  const evictedIds = [];

  for (const cp of toDelete) {
    await fs.rm(path.join(checkpointsDir, cp.id), { recursive: true, force: true }).catch(() => {});
    evictedIds.push(cp.id);
  }
  return evictedIds;
}

/**
 * Creates a rolling checkpoint snapshot of `cards/<workspaceId>/src/` (plus optional ST pre-apply snapshot).
 */
export async function createCheckpoint(userCtx, workspaceId = DEFAULT_WORKSPACE_ID, {
  reason = 'manual',
  label = '',
  stCardBuffer = null,
  stWorldText = null,
  maxKeep = DEFAULT_LIMITS.MAX_CHECKPOINTS_PER_CARD,
} = {}) {
  const dirs = await ensureWorkspaceDirs(userCtx, workspaceId);
  const checkpointsDir = path.join(dirs.cardDir, '.checkpoints');
  await fs.mkdir(checkpointsDir, { recursive: true });

  const id = makeCheckpointId();
  const cpDir = path.join(checkpointsDir, id);
  const cpSrcDir = path.join(cpDir, 'src');

  const fileCount = await copyDirRecursive(dirs.srcDir, cpSrcDir);
  const srcHash = await computeDirHash(cpSrcDir);

  let hasStSnapshot = false;
  if (Buffer.isBuffer(stCardBuffer) || typeof stWorldText === 'string') {
    const stSnapDir = path.join(cpDir, 'st-snapshot');
    await fs.mkdir(stSnapDir, { recursive: true });
    if (Buffer.isBuffer(stCardBuffer)) {
      await fs.writeFile(path.join(stSnapDir, 'card.png'), stCardBuffer);
      hasStSnapshot = true;
    }
    if (typeof stWorldText === 'string') {
      await atomicWriteFile(path.join(stSnapDir, 'world.json'), stWorldText);
      hasStSnapshot = true;
    }
  }

  const meta = {
    id,
    createdAt: Date.now(),
    reason: String(reason || 'manual'),
    label: String(label || reason || '自动检查点').slice(0, 80),
    fileCount,
    srcHash,
    hasStSnapshot,
  };
  await atomicWriteFile(path.join(cpDir, 'meta.json'), JSON.stringify(meta, null, 2));

  const evictedIds = await enforceRollingCheckpointLimit(checkpointsDir, maxKeep);
  return { checkpoint: meta, evictedIds };
}

export async function listCheckpoints(userCtx, workspaceId = DEFAULT_WORKSPACE_ID) {
  const dirs = await ensureWorkspaceDirs(userCtx, workspaceId);
  const checkpointsDir = path.join(dirs.cardDir, '.checkpoints');
  const backupsDir = path.join(dirs.cardDir, '.backups');

  const [metas, hasOriginalBackup, originalMetaRaw] = await Promise.all([
    readCheckpointMetas(checkpointsDir),
    fileExists(path.join(backupsDir, 'original.png')),
    fs.readFile(path.join(backupsDir, 'original-meta.json'), 'utf8').catch(() => ''),
  ]);

  metas.sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));

  let originalMeta = null;
  try {
    originalMeta = originalMetaRaw ? JSON.parse(originalMetaRaw) : null;
  } catch {
    originalMeta = null;
  }

  return {
    workspaceId: dirs.workspaceId,
    maxCheckpoints: DEFAULT_LIMITS.MAX_CHECKPOINTS_PER_CARD,
    hasOriginalBackup,
    originalMeta,
    checkpoints: metas,
  };
}

/**
 * Restores `cards/<workspaceId>/src/` to a saved rolling checkpoint (or `'original'` via callback).
 * Automatically creates a safety checkpoint of current `src/` before restoring.
 */
export async function restoreCheckpoint(userCtx, workspaceId = DEFAULT_WORKSPACE_ID, checkpointId, {
  onRestoreOriginal = null,
} = {}) {
  const dirs = await ensureWorkspaceDirs(userCtx, workspaceId);

  if (checkpointId === 'original') {
    const originalPng = path.join(dirs.cardDir, '.backups', 'original.png');
    if (!(await fileExists(originalPng))) {
      throw new WorkspaceError('当前工作区没有永久原卡备份（仅从酒馆入库的卡拥有原卡备份）', 404, 'ORIGINAL_BACKUP_MISSING');
    }
    if (typeof onRestoreOriginal !== 'function') {
      throw new WorkspaceError('缺少原卡备份恢复处理器', 500, 'INTERNAL_ERROR');
    }
    const safety = await createCheckpoint(userCtx, workspaceId, {
      reason: 'before_restore_original',
      label: '还原原卡备份前自动快照',
    });
    const restored = await onRestoreOriginal(dirs);
    return {
      ok: true,
      restoredFrom: 'original',
      safetyCheckpointId: safety.checkpoint.id,
      ...restored,
    };
  }

  if (!SAFE_CP_ID_RE.test(String(checkpointId || ''))) {
    throw new WorkspaceError(`非法的检查点 ID："${checkpointId}"`, 400, 'INVALID_CHECKPOINT_ID');
  }

  const cpSrcDir = path.join(dirs.cardDir, '.checkpoints', checkpointId, 'src');
  if (!(await fileExists(cpSrcDir))) {
    throw new WorkspaceError(`检查点不存在或已淘汰：${checkpointId}`, 404, 'CHECKPOINT_NOT_FOUND');
  }

  const safety = await createCheckpoint(userCtx, workspaceId, {
    reason: 'before_restore',
    label: `回滚至 ${checkpointId} 前自动快照`,
  });

  // Stage copy into sibling temp dir first so partial copy failures never wipe live src/
  const tmpRestoreDir = path.join(dirs.cardDir, `.src-restore-tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  const oldBackupDir = path.join(dirs.cardDir, `.src-prev-tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  let restoredFileCount = 0;
  try {
    restoredFileCount = await copyDirRecursive(cpSrcDir, tmpRestoreDir);
    const hadSrc = await fileExists(dirs.srcDir);
    if (hadSrc) {
      await fs.rename(dirs.srcDir, oldBackupDir);
    }
    try {
      await fs.rename(tmpRestoreDir, dirs.srcDir);
    } catch (swapErr) {
      if (hadSrc) {
        await fs.rename(oldBackupDir, dirs.srcDir).catch(() => {});
      }
      throw swapErr;
    }
    if (hadSrc) {
      await fs.rm(oldBackupDir, { recursive: true, force: true }).catch(() => {});
    }
  } catch (err) {
    await fs.rm(tmpRestoreDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }

  return {
    ok: true,
    restoredFrom: checkpointId,
    restoredFileCount,
    safetyCheckpointId: safety.checkpoint.id,
  };
}
