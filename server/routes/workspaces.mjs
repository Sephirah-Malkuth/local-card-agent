import fs from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_WORKSPACE_ID } from '../../shared/constants.js';
import {
  WorkspaceError,
  ensureWorkspaceDirs,
  fileExists,
  validateWorkspaceId,
  withCardLock,
} from '../user-workspace.mjs';
import {
  invalidateWorkspaceSessionSummaryCache,
  readSessionSummaryCached,
} from '../session-store.mjs';

async function inspectWorkspaceSummary(userCtx, workspaceId) {
  const cardDir = path.join(userCtx.cardsRoot, workspaceId);
  const srcDir = path.join(cardDir, 'src');
  const sessionsDir = path.join(cardDir, '.sessions');
  const metaPath = path.join(cardDir, '.meta.json');

  const [cardStat, srcEntries, sessionFiles, hasNextMd, metaRaw, hasOriginalBackup] = await Promise.all([
    fs.stat(cardDir).catch(() => null),
    fs.readdir(srcDir, { withFileTypes: true }).catch(() => []),
    fs.readdir(sessionsDir).catch(() => []),
    fileExists(path.join(cardDir, 'NEXT.md')),
    fs.readFile(metaPath, 'utf8').catch(() => ''),
    fileExists(path.join(cardDir, '.backups', 'original.png')),
  ]);

  let meta = null;
  try {
    meta = metaRaw ? JSON.parse(metaRaw) : null;
  } catch {
    meta = null;
  }

  let activeSessionCount = 0;
  let archivedSessionCount = 0;
  let lastUpdatedAt = cardStat ? Math.round(cardStat.mtimeMs) : 0;

  for (const name of sessionFiles) {
    if (!name.endsWith('.json') || name.includes('.tmp.') || name.includes('.archive.')) continue;
    try {
      const summary = await readSessionSummaryCached(path.join(sessionsDir, name), workspaceId);
      if (summary.archived) archivedSessionCount += 1;
      else activeSessionCount += 1;
      const ts = Number(summary.updatedAt) || 0;
      if (ts > lastUpdatedAt) lastUpdatedAt = ts;
    } catch {
      // Ignore malformed session files
    }
  }

  let stAvatarExists = null;
  if (meta?.stAvatar && userCtx.charactersDir) {
    const safeAvatarName = path.basename(String(meta.stAvatar));
    if (safeAvatarName && safeAvatarName === meta.stAvatar) {
      stAvatarExists = await fileExists(path.join(userCtx.charactersDir, safeAvatarName));
    }
  }

  return {
    id: workspaceId,
    isSandbox: workspaceId === DEFAULT_WORKSPACE_ID,
    cardName: meta?.cardName || '',
    origin: meta?.origin || (workspaceId === DEFAULT_WORKSPACE_ID ? 'sandbox' : 'workspace'),
    stAvatar: meta?.stAvatar || null,
    stAvatarExists,
    boundWorldName: meta?.boundWorldName || null,
    hasOriginalBackup,
    lastSyncAt: meta?.lastSyncAt || null,
    sessionCount: activeSessionCount,
    archivedSessionCount,
    totalSessionCount: activeSessionCount + archivedSessionCount,
    srcEntryCount: srcEntries.filter((e) => !e.name.startsWith('.')).length,
    hasNextMd,
    lastUpdatedAt,
  };
}

export async function listUserWorkspaces(userCtx) {
  await ensureWorkspaceDirs(userCtx, DEFAULT_WORKSPACE_ID);
  const entries = await fs.readdir(userCtx.cardsRoot, { withFileTypes: true }).catch((err) => {
    if (err?.code === 'ENOENT') return [];
    throw err;
  });

  const ids = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    try {
      ids.push(validateWorkspaceId(entry.name));
    } catch {
      // Skip invalid directory names
    }
  }

  const summaries = await Promise.all(ids.map((id) => inspectWorkspaceSummary(userCtx, id)));
  summaries.sort((a, b) => {
    if (b.lastUpdatedAt !== a.lastUpdatedAt) return b.lastUpdatedAt - a.lastUpdatedAt;
    if (a.isSandbox !== b.isSandbox) return a.isSandbox ? -1 : 1;
    return a.id.localeCompare(b.id);
  });
  return summaries;
}

export async function createBlankWorkspace(userCtx, rawWorkspaceId) {
  const raw = String(rawWorkspaceId ?? '').trim();
  if (!raw) {
    throw new WorkspaceError('请输入工作区 ID（仅限字母、数字、下划线或短横线）。', 400, 'INVALID_WORKSPACE_ID');
  }
  const safeId = validateWorkspaceId(raw);
  const cardDir = path.join(userCtx.cardsRoot, safeId);
  if (await fileExists(cardDir)) {
    throw new WorkspaceError(`工作区 "${safeId}" 已存在`, 409, 'WORKSPACE_EXISTS');
  }
  await ensureWorkspaceDirs(userCtx, safeId);
  return inspectWorkspaceSummary(userCtx, safeId);
}

/**
 * Safely deletes a user-owned card workspace inside `<userRoot>/local-card-agent/cards/<id>/`.
 * - NEVER deletes built-in `_sandbox` workspace.
 * - NEVER follows symlinks or touches SillyTavern's `characters/` or `worlds/`.
 * - Runs under per-card async lock with pure non-blocking `fs/promises`.
 */
export async function deleteWorkspace(userCtx, rawWorkspaceId) {
  const safeId = validateWorkspaceId(rawWorkspaceId);
  if (safeId === DEFAULT_WORKSPACE_ID) {
    throw new WorkspaceError(
      `默认写卡区 "${DEFAULT_WORKSPACE_ID}" 为内置工作区不可整目录删除（可单独删除其内部会话）。`,
      400,
      'CANNOT_DELETE_SANDBOX',
    );
  }

  return withCardLock(`${userCtx.handle}:${safeId}`, async () => {
    const cardsRoot = path.resolve(userCtx.cardsRoot);
    const targetDir = path.join(cardsRoot, safeId);

    let targetLstat;
    try {
      targetLstat = await fs.lstat(targetDir);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        throw new WorkspaceError(`工作区不存在："${safeId}"`, 404, 'WORKSPACE_NOT_FOUND');
      }
      throw err;
    }

    if (targetLstat.isSymbolicLink()) {
      throw new WorkspaceError(`检测到符号链接越权路径，拒绝删除："${safeId}"`, 403, 'SYMLINK_ESCAPE');
    }
    if (!targetLstat.isDirectory()) {
      throw new WorkspaceError(`目标不是有效工作区目录："${safeId}"`, 400, 'INVALID_WORKSPACE');
    }

    const [realCardsRoot, realTarget] = await Promise.all([
      fs.realpath(cardsRoot),
      fs.realpath(targetDir),
    ]);
    if (path.dirname(realTarget) !== realCardsRoot || path.basename(realTarget) !== safeId) {
      throw new WorkspaceError(`目标目录超出隔离工作区范围："${safeId}"`, 403, 'PATH_TRAVERSAL');
    }

    let cardName = '';
    try {
      const metaRaw = await fs.readFile(path.join(realTarget, '.meta.json'), 'utf8');
      const meta = JSON.parse(metaRaw);
      if (typeof meta?.cardName === 'string') cardName = meta.cardName;
    } catch {
      // ignore missing/corrupt meta
    }

    await fs.rm(realTarget, { recursive: true, force: true });
    invalidateWorkspaceSessionSummaryCache(targetDir);
    if (realTarget !== targetDir) {
      invalidateWorkspaceSessionSummaryCache(realTarget);
    }

    return {
      deleted: true,
      workspaceId: safeId,
      cardName,
    };
  });
}

export function registerWorkspaceRoutes(router) {
  router.get('/workspaces', async (req, res, next) => {
    try {
      const workspaces = await listUserWorkspaces(req.lcaUser);
      res.json({
        ok: true,
        defaultWorkspaceId: DEFAULT_WORKSPACE_ID,
        workspaces,
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/workspaces', async (req, res, next) => {
    try {
      const workspaceId = req.body?.workspaceId ?? req.body?.id ?? '';
      const workspace = await createBlankWorkspace(req.lcaUser, workspaceId);
      res.status(201).json({ ok: true, workspace });
    } catch (error) {
      next(error);
    }
  });

  router.delete('/workspaces/:workspaceId', async (req, res, next) => {
    try {
      const result = await deleteWorkspace(req.lcaUser, req.params.workspaceId);
      res.json({ ok: true, ...result });
    } catch (error) {
      next(error);
    }
  });
}
