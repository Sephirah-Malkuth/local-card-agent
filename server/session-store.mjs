import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { DEFAULT_LIMITS, DEFAULT_WORKSPACE_ID } from '../shared/constants.js';
import {
  WorkspaceError,
  atomicWriteFile,
  ensureWorkspaceDirs,
  validateSessionId,
  validateWorkspaceId,
  withCardLock,
} from './user-workspace.mjs';

function makeSessionId() {
  const ts = Date.now().toString(36);
  const rand = crypto.randomBytes(4).toString('hex');
  return `s_${ts}_${rand}`;
}

function sanitizeMessages(messages) {
  if (!Array.isArray(messages)) return [];
  return messages.slice(-DEFAULT_LIMITS.MAX_SESSION_MESSAGES).map((msg) => ({
    role: String(msg?.role || 'user'),
    content: typeof msg?.content === 'string' ? msg.content : String(msg?.content ?? ''),
    ts: Number(msg?.ts) || Date.now(),
    meta: msg?.meta && typeof msg.meta === 'object' ? {
      kind: msg.meta.kind ? String(msg.meta.kind) : undefined,
      stepIndex: typeof msg.meta.stepIndex === 'number' ? msg.meta.stepIndex : undefined,
      toolCalls: Array.isArray(msg.meta.toolCalls) ? msg.meta.toolCalls : undefined,
      toolResults: Array.isArray(msg.meta.toolResults) ? msg.meta.toolResults : undefined,
      abortedBySentinel: Boolean(msg.meta.abortedBySentinel),
    } : undefined,
  }));
}

async function sessionFilePath(userCtx, workspaceId, sessionId) {
  const dirs = await ensureWorkspaceDirs(userCtx, workspaceId);
  const safeSessionId = validateSessionId(sessionId);
  return {
    dirs,
    sessionId: safeSessionId,
    filePath: path.join(dirs.sessionsDir, `${safeSessionId}.json`),
  };
}

function buildSessionSummary(data, fallbackWorkspaceId) {
  return {
    id: data.id,
    workspaceId: data.workspaceId || fallbackWorkspaceId,
    title: data.title || '未命名会话',
    status: data.status || 'idle',
    archived: Boolean(data.archived),
    stepCount: Number(data.stepCount) || 0,
    messageCount: Array.isArray(data.messages) ? data.messages.length : 0,
    touchedFiles: Array.isArray(data.touchedFiles) ? data.touchedFiles : [],
    canResume: Boolean(data.resumeState?.canResume),
    createdAt: data.createdAt || 0,
    updatedAt: data.updatedAt || 0,
  };
}

async function readSessionsFromDir(sessionsDir, workspaceId, { includeArchived = false } = {}) {
  const names = await fs.readdir(sessionsDir).catch((err) => {
    if (err?.code === 'ENOENT') return [];
    throw err;
  });
  const summaries = [];

  for (const name of names) {
    if (!name.endsWith('.json') || name.includes('.tmp.')) continue;
    const fullPath = path.join(sessionsDir, name);
    try {
      const raw = await fs.readFile(fullPath, 'utf8');
      const data = JSON.parse(raw);
      const summary = buildSessionSummary(data, workspaceId);
      if (!includeArchived && summary.archived) continue;
      summaries.push(summary);
    } catch {
      // Skip corrupted session file without breaking listing
    }
  }
  return summaries;
}

export async function listSessions(userCtx, workspaceId = DEFAULT_WORKSPACE_ID, options = {}) {
  const dirs = await ensureWorkspaceDirs(userCtx, workspaceId);
  const summaries = await readSessionsFromDir(dirs.sessionsDir, dirs.workspaceId, {
    includeArchived: Boolean(options.includeArchived),
  });
  summaries.sort((a, b) => b.updatedAt - a.updatedAt);
  return summaries;
}

export async function listAllRecentSessions(userCtx, { includeArchived = false, limit = 50 } = {}) {
  const entries = await fs.readdir(userCtx.cardsRoot, { withFileTypes: true }).catch((err) => {
    if (err?.code === 'ENOENT') return [];
    throw err;
  });

  const allSummaries = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    let safeWsId;
    try {
      safeWsId = validateWorkspaceId(entry.name);
    } catch {
      continue;
    }
    const sessionsDir = path.join(userCtx.cardsRoot, safeWsId, '.sessions');
    const items = await readSessionsFromDir(sessionsDir, safeWsId, { includeArchived });
    allSummaries.push(...items);
  }

  allSummaries.sort((a, b) => b.updatedAt - a.updatedAt);
  const maxItems = Math.max(1, Math.min(200, Number(limit) || 50));
  return allSummaries.slice(0, maxItems);
}

export async function createSession(userCtx, workspaceId = DEFAULT_WORKSPACE_ID, options = {}) {
  const id = options.id ? validateSessionId(options.id) : makeSessionId();
  const { dirs, filePath } = await sessionFilePath(userCtx, workspaceId, id);
  const now = Date.now();
  const session = {
    version: 1,
    id,
    workspaceId: dirs.workspaceId,
    title: String(options.title || '写卡对话').slice(0, 80),
    status: 'idle',
    archived: false,
    stepCount: 0,
    messages: [],
    steps: [],
    touchedFiles: [],
    resumeState: null,
    createdAt: now,
    updatedAt: now,
  };
  await atomicWriteFile(filePath, JSON.stringify(session, null, 2));
  return session;
}

function parseSessionJsonSafe(raw, sessionId) {
  try {
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error('session root is not object');
    }
    return data;
  } catch {
    throw new WorkspaceError(`会话文件损坏无法解析：${sessionId}`, 422, 'CORRUPTED_SESSION');
  }
}

export async function getSession(userCtx, workspaceId = DEFAULT_WORKSPACE_ID, sessionId) {
  const { filePath, sessionId: safeId } = await sessionFilePath(userCtx, workspaceId, sessionId);
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const data = parseSessionJsonSafe(raw, safeId);
    if (typeof data.archived !== 'boolean') {
      data.archived = false;
    }
    return data;
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new WorkspaceError(`会话不存在：${sessionId}`, 404, 'SESSION_NOT_FOUND');
    }
    throw error;
  }
}

export async function updateSessionMeta(userCtx, workspaceId = DEFAULT_WORKSPACE_ID, sessionId, patch = {}) {
  const { dirs, sessionId: safeId, filePath } = await sessionFilePath(userCtx, workspaceId, sessionId);
  return withCardLock(`${userCtx.handle}:session:${dirs.workspaceId}:${safeId}`, async () => {
    let session;
    try {
      const raw = await fs.readFile(filePath, 'utf8');
      session = parseSessionJsonSafe(raw, safeId);
    } catch (error) {
      if (error?.code === 'ENOENT') {
        throw new WorkspaceError(`会话不存在：${sessionId}`, 404, 'SESSION_NOT_FOUND');
      }
      throw error;
    }

    let changed = false;
    if (typeof patch.title === 'string') {
      const trimmed = patch.title.trim();
      if (!trimmed) {
        throw new WorkspaceError('会话标题不能为空', 400, 'INVALID_TITLE');
      }
      session.title = trimmed.slice(0, 80);
      changed = true;
    }
    if (typeof patch.archived === 'boolean') {
      session.archived = patch.archived;
      changed = true;
    }
    if (typeof session.archived !== 'boolean') {
      session.archived = false;
    }

    if (changed) {
      session.updatedAt = Date.now();
      await atomicWriteFile(filePath, JSON.stringify(session, null, 2));
    }
    return session;
  });
}

export async function persistSessionStep(userCtx, workspaceId = DEFAULT_WORKSPACE_ID, sessionId, patch = {}) {
  const { dirs, sessionId: safeId, filePath } = await sessionFilePath(userCtx, workspaceId, sessionId);
  return withCardLock(`${userCtx.handle}:session:${dirs.workspaceId}:${safeId}`, async () => {
    let session;
    try {
      const raw = await fs.readFile(filePath, 'utf8');
      session = parseSessionJsonSafe(raw, safeId);
    } catch (error) {
      if (error?.code === 'ENOENT') {
        throw new WorkspaceError(`会话不存在：${sessionId}`, 404, 'SESSION_NOT_FOUND');
      }
      throw error;
    }

    if (typeof patch.title === 'string' && patch.title.trim()) {
      session.title = patch.title.trim().slice(0, 80);
    }
    if (typeof patch.archived === 'boolean') {
      session.archived = patch.archived;
    } else if (typeof session.archived !== 'boolean') {
      session.archived = false;
    }
    if (typeof patch.status === 'string') {
      session.status = patch.status;
    }
    if (typeof patch.stepCount === 'number' && Number.isFinite(patch.stepCount)) {
      session.stepCount = patch.stepCount;
    }
    if (Array.isArray(patch.messages)) {
      session.messages = sanitizeMessages(patch.messages);
    }
    if (patch.appendStep && typeof patch.appendStep === 'object') {
      if (!Array.isArray(session.steps)) session.steps = [];
      session.steps.push({
        ...patch.appendStep,
        ts: Number(patch.appendStep.ts) || Date.now(),
      });
      if (session.steps.length > 200) {
        session.steps = session.steps.slice(-200);
      }
    }
    if (Array.isArray(patch.touchedFiles)) {
      const merged = new Set([...(session.touchedFiles || []), ...patch.touchedFiles.map(String)]);
      session.touchedFiles = [...merged].slice(0, 500);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'resumeState')) {
      session.resumeState = patch.resumeState
        ? {
            canResume: Boolean(patch.resumeState.canResume),
            reason: String(patch.resumeState.reason || ''),
            stepIndex: Number(patch.resumeState.stepIndex) || 0,
            updatedAt: Date.now(),
          }
        : null;
    }

    session.updatedAt = Date.now();
    await atomicWriteFile(filePath, JSON.stringify(session, null, 2));
    return session;
  });
}

export async function deleteSession(userCtx, workspaceId = DEFAULT_WORKSPACE_ID, sessionId) {
  const { dirs, sessionId: safeId, filePath } = await sessionFilePath(userCtx, workspaceId, sessionId);
  return withCardLock(`${userCtx.handle}:session:${dirs.workspaceId}:${safeId}`, async () => {
    try {
      await fs.unlink(filePath);
      return { deleted: true, sessionId: safeId };
    } catch (error) {
      if (error?.code === 'ENOENT') {
        throw new WorkspaceError(`会话不存在：${sessionId}`, 404, 'SESSION_NOT_FOUND');
      }
      throw error;
    }
  });
}
