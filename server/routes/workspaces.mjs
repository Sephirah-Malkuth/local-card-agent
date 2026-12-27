import fs from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_WORKSPACE_ID } from '../../shared/constants.js';
import {
  WorkspaceError,
  ensureWorkspaceDirs,
  fileExists,
  validateWorkspaceId,
} from '../user-workspace.mjs';
import { readSessionSummaryCached } from '../session-store.mjs';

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

  return {
    id: workspaceId,
    isSandbox: workspaceId === DEFAULT_WORKSPACE_ID,
    cardName: meta?.cardName || '',
    origin: meta?.origin || (workspaceId === DEFAULT_WORKSPACE_ID ? 'sandbox' : 'workspace'),
    stAvatar: meta?.stAvatar || null,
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
}
