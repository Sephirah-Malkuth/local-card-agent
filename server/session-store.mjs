import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  DEFAULT_LIMITS,
  DEFAULT_WORKSPACE_ID,
  IMAGE_DATA_URL_RE,
  LCA_MEDIA_REF_PREFIX,
  normalizeTokenUsage,
} from '../shared/constants.js';
import {
  WorkspaceError,
  atomicWriteFile,
  ensureWorkspaceDirs,
  fileExists,
  validateSessionId,
  validateWorkspaceId,
  withCardLock,
} from './user-workspace.mjs';

const SAFE_MEDIA_ID_RE = /^m_[a-f0-9]{16,32}\.(png|jpg|webp)$/;
const MIME_TO_EXT = Object.freeze({
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
});
const EXT_TO_MIME = Object.freeze({
  png: 'image/png',
  jpg: 'image/jpeg',
  webp: 'image/webp',
});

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

async function externalizeImagePart(dirs, part) {
  const rawUrl = typeof part?.image_url === 'string'
    ? part.image_url
    : String(part?.image_url?.url || '');
  const trimmed = rawUrl.trim();
  const name = String(part?.name || 'image').slice(0, 120);

  if (trimmed.startsWith(LCA_MEDIA_REF_PREFIX)) {
    const mediaId = trimmed.slice(LCA_MEDIA_REF_PREFIX.length);
    if (SAFE_MEDIA_ID_RE.test(mediaId)) {
      const imgObj = { url: `${LCA_MEDIA_REF_PREFIX}${mediaId}` };
      if (part?.image_url && typeof part.image_url === 'object' && typeof part.image_url.detail === 'string') {
        imgObj.detail = part.image_url.detail;
      }
      return {
        type: 'image_url',
        image_url: imgObj,
        mediaId,
        name,
        mimeType: String(part?.mimeType || EXT_TO_MIME[mediaId.split('.').pop()] || 'image/png'),
        byteLength: Number(part?.byteLength) || 0,
        ...(Number(part?.width) > 0 ? { width: Number(part.width) } : {}),
        ...(Number(part?.height) > 0 ? { height: Number(part.height) } : {}),
      };
    }
    return { type: 'text', text: `[图片附件: ${name}]` };
  }

  const m = IMAGE_DATA_URL_RE.exec(trimmed);
  if (!m) {
    return { type: 'text', text: `[图片附件: ${name}]` };
  }

  const mimeLower = m[1].toLowerCase();
  const ext = MIME_TO_EXT[mimeLower] || 'png';
  const buf = Buffer.from(m[2].replace(/\s+/g, ''), 'base64');
  const maxAllowed = Math.ceil(DEFAULT_LIMITS.MULTIMODAL_IMAGE_MAX_BYTES * 1.5);
  if (buf.length === 0 || buf.length > maxAllowed) {
    return { type: 'text', text: `[图片附件体积超限未落盘: ${name}]` };
  }

  const hash = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 20);
  const mediaId = `m_${hash}.${ext}`;
  const mediaDir = path.join(dirs.sessionsDir, 'media');
  const targetPath = path.join(mediaDir, mediaId);
  if (!(await fileExists(targetPath))) {
    await writeBinaryAtomic(targetPath, buf);
  }

  return {
    type: 'image_url',
    image_url: { url: `${LCA_MEDIA_REF_PREFIX}${mediaId}` },
    mediaId,
    name,
    mimeType: EXT_TO_MIME[ext] || 'image/png',
    byteLength: buf.length,
    ...(Number(part?.width) > 0 ? { width: Number(part.width) } : {}),
    ...(Number(part?.height) > 0 ? { height: Number(part.height) } : {}),
  };
}

async function sanitizeMessageContent(dirs, content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return String(content ?? '');

  const outParts = [];
  let hasImageRef = false;
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'text') {
      const txt = String(part.text ?? '');
      if (txt) outParts.push({ type: 'text', text: txt });
    } else if (part.type === 'image_url') {
      const stored = await externalizeImagePart(dirs, part);
      if (stored.type === 'image_url') hasImageRef = true;
      outParts.push(stored);
    }
  }

  if (!hasImageRef) {
    return outParts
      .filter((p) => p.type === 'text' && p.text)
      .map((p) => p.text)
      .join('\n');
  }
  return outParts;
}

function makeSessionId() {
  const ts = Date.now().toString(36);
  const rand = crypto.randomBytes(4).toString('hex');
  return `s_${ts}_${rand}`;
}

async function sanitizeMessages(dirs, messages) {
  if (!Array.isArray(messages)) return [];
  const sliced = messages.slice(-DEFAULT_LIMITS.MAX_SESSION_MESSAGES);
  const out = [];
  for (const msg of sliced) {
    const content = await sanitizeMessageContent(dirs, msg?.content);
    out.push({
      role: String(msg?.role || 'user'),
      content,
      ts: Number(msg?.ts) || Date.now(),
      meta: msg?.meta && typeof msg.meta === 'object' ? {
        kind: msg.meta.kind ? String(msg.meta.kind) : undefined,
        stepIndex: typeof msg.meta.stepIndex === 'number' ? msg.meta.stepIndex : undefined,
        toolCalls: Array.isArray(msg.meta.toolCalls) ? msg.meta.toolCalls : undefined,
        toolResults: Array.isArray(msg.meta.toolResults) ? msg.meta.toolResults : undefined,
        abortedBySentinel: Boolean(msg.meta.abortedBySentinel),
      } : undefined,
    });
  }
  return out;
}

function sanitizeLastUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const norm = normalizeTokenUsage(raw, raw.source || 'upstream');
  if (!norm) return null;
  return {
    ...norm,
    model: typeof raw.model === 'string' ? raw.model.slice(0, 120) : '',
    channel: typeof raw.channel === 'string' ? raw.channel.slice(0, 32) : '',
    messageCount: Number.isFinite(Number(raw.messageCount)) ? Math.max(0, Math.floor(Number(raw.messageCount))) : 0,
    updatedAt: Number(raw.updatedAt) || Date.now(),
  };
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
    lastUsage: data.lastUsage ? sanitizeLastUsage(data.lastUsage) : null,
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
    lastUsage: null,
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
      session.messages = await sanitizeMessages(dirs, patch.messages);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'lastUsage')) {
      session.lastUsage = sanitizeLastUsage(patch.lastUsage);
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

/**
 * Reads a persisted session media attachment back as a base64 data URL (strictly sandboxed by mediaId format).
 */
export async function readSessionMedia(userCtx, workspaceId = DEFAULT_WORKSPACE_ID, mediaId) {
  const safeMediaId = String(mediaId || '').trim();
  if (!SAFE_MEDIA_ID_RE.test(safeMediaId)) {
    throw new WorkspaceError('非法的媒体引用 ID', 400, 'INVALID_MEDIA_ID');
  }
  const dirs = await ensureWorkspaceDirs(userCtx, workspaceId);
  const targetPath = path.join(dirs.sessionsDir, 'media', safeMediaId);
  try {
    const buf = await fs.readFile(targetPath);
    const ext = safeMediaId.split('.').pop();
    const mimeType = EXT_TO_MIME[ext] || 'image/png';
    return {
      mediaId: safeMediaId,
      mimeType,
      byteLength: buf.length,
      dataUrl: `data:${mimeType};base64,${buf.toString('base64')}`,
    };
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new WorkspaceError('媒体附件不存在或已清理', 404, 'MEDIA_NOT_FOUND');
    }
    throw error;
  }
}
