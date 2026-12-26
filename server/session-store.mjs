import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { DEFAULT_LIMITS, DEFAULT_WORKSPACE_ID } from '../shared/constants.js';
import {
  WorkspaceError,
  atomicWriteFile,
  ensureWorkspaceDirs,
  validateSessionId,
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

export async function listSessions(userCtx, workspaceId = DEFAULT_WORKSPACE_ID) {
  const dirs = await ensureWorkspaceDirs(userCtx, workspaceId);
  const names = await fs.readdir(dirs.sessionsDir);
  const summaries = [];

  for (const name of names) {
    if (!name.endsWith('.json') || name.includes('.tmp.')) continue;
    const fullPath = path.join(dirs.sessionsDir, name);
    try {
      const raw = await fs.readFile(fullPath, 'utf8');
      const data = JSON.parse(raw);
      summaries.push({
        id: data.id,
        workspaceId: data.workspaceId || dirs.workspaceId,
        title: data.title || '未命名会话',
        status: data.status || 'idle',
        stepCount: Number(data.stepCount) || 0,
        messageCount: Array.isArray(data.messages) ? data.messages.length : 0,
        touchedFiles: Array.isArray(data.touchedFiles) ? data.touchedFiles : [],
        canResume: Boolean(data.resumeState?.canResume),
        createdAt: data.createdAt || 0,
        updatedAt: data.updatedAt || 0,
      });
    } catch {
      // Skip corrupted session file without breaking listing
    }
  }

  summaries.sort((a, b) => b.updatedAt - a.updatedAt);
  return summaries;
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

export async function getSession(userCtx, workspaceId = DEFAULT_WORKSPACE_ID, sessionId) {
  const { filePath } = await sessionFilePath(userCtx, workspaceId, sessionId);
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new WorkspaceError(`会话不存在：${sessionId}`, 404, 'SESSION_NOT_FOUND');
    }
    throw error;
  }
}

export async function persistSessionStep(userCtx, workspaceId = DEFAULT_WORKSPACE_ID, sessionId, patch = {}) {
  const { filePath } = await sessionFilePath(userCtx, workspaceId, sessionId);
  let session;
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    session = JSON.parse(raw);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new WorkspaceError(`会话不存在：${sessionId}`, 404, 'SESSION_NOT_FOUND');
    }
    throw error;
  }

  if (typeof patch.title === 'string' && patch.title.trim()) {
    session.title = patch.title.trim().slice(0, 80);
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
}

export async function deleteSession(userCtx, workspaceId = DEFAULT_WORKSPACE_ID, sessionId) {
  const { filePath } = await sessionFilePath(userCtx, workspaceId, sessionId);
  try {
    await fs.unlink(filePath);
    return { deleted: true, sessionId };
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new WorkspaceError(`会话不存在：${sessionId}`, 404, 'SESSION_NOT_FOUND');
    }
    throw error;
  }
}
