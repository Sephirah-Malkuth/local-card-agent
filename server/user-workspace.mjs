import fs from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_WORKSPACE_ID,
  PLUGIN_ID,
  RESERVED_CARD_DIRS,
} from '../shared/constants.js';

export class WorkspaceError extends Error {
  constructor(message, statusCode = 400, code = 'WORKSPACE_ERROR') {
    super(message);
    this.name = 'WorkspaceError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

export function validateWorkspaceId(rawId = DEFAULT_WORKSPACE_ID) {
  const value = String(rawId || DEFAULT_WORKSPACE_ID).trim();
  if (!SAFE_ID_RE.test(value)) {
    throw new WorkspaceError(`非法的工作区 ID："${value}"`, 400, 'INVALID_WORKSPACE_ID');
  }
  return value;
}

export function validateSessionId(rawId) {
  const value = String(rawId || '').trim();
  if (!SAFE_ID_RE.test(value)) {
    throw new WorkspaceError(`非法的会话 ID："${value}"`, 400, 'INVALID_SESSION_ID');
  }
  return value;
}

/**
 * Resolve isolated directories from SillyTavern's authenticated req.user.directories.
 * Never falls back to global paths when req.user.directories.root is missing.
 */
export function resolveUserContext(req) {
  const directories = req?.user?.directories;
  const rawRoot = directories?.root;
  if (typeof rawRoot !== 'string' || !rawRoot.trim()) {
    throw new WorkspaceError(
      '未检测到有效的酒馆用户目录上下文（req.user.directories.root），拒绝执行以保障多用户隔离。',
      401,
      'MISSING_USER_CONTEXT',
    );
  }
  const userRoot = path.resolve(rawRoot);
  const pluginRoot = path.join(userRoot, PLUGIN_ID);
  return {
    handle: String(req?.user?.profile?.handle || 'default-user'),
    userRoot,
    pluginRoot,
    twWorkspaceDir: path.join(pluginRoot, 'tw-workspace'),
    cardsRoot: path.join(pluginRoot, 'cards'),
    charactersDir: typeof directories.characters === 'string' ? path.resolve(directories.characters) : '',
    worldsDir: typeof directories.worlds === 'string' ? path.resolve(directories.worlds) : '',
  };
}

export async function ensureWorkspaceDirs(userCtx, workspaceId = DEFAULT_WORKSPACE_ID) {
  const safeId = validateWorkspaceId(workspaceId);
  const cardDir = path.join(userCtx.cardsRoot, safeId);
  const srcDir = path.join(cardDir, 'src');
  const sessionsDir = path.join(cardDir, '.sessions');

  await fs.mkdir(userCtx.twWorkspaceDir, { recursive: true });
  await fs.mkdir(srcDir, { recursive: true });
  await fs.mkdir(sessionsDir, { recursive: true });

  return {
    workspaceId: safeId,
    cardDir,
    srcDir,
    sessionsDir,
    twWorkspaceDir: userCtx.twWorkspaceDir,
  };
}

function isInsideResolvedBase(baseDir, candidatePath) {
  const rel = path.relative(baseDir, candidatePath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

async function resolveRealOrNearestAncestor(targetPath) {
  let cursor = targetPath;
  const missingTail = [];

  // Walk upward until an existing path is found, then validate its realpath
  // to defeat symlink escapes even for not-yet-created files.
  while (true) {
    try {
      const realExisting = await fs.realpath(cursor);
      return path.join(realExisting, ...missingTail.reverse());
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        throw error;
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return targetPath;
      }
      missingTail.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

/**
 * Strictly validate that relPath stays inside baseDir (defeating ../, absolute paths,
 * null bytes, reserved internal dirs, and symlink escapes).
 */
export async function assertSafePath(baseDir, relPath = '', options = {}) {
  const { allowMissing = false, forbidReserved = false } = options;
  const raw = String(relPath ?? '').replace(/\\/g, '/').trim();

  if (raw.includes('\0')) {
    throw new WorkspaceError('路径包含非法空字节', 400, 'PATH_TRAVERSAL');
  }
  if (path.isAbsolute(raw) || /^[a-zA-Z]:/.test(raw) || raw.startsWith('/')) {
    throw new WorkspaceError(`禁止使用绝对路径："${raw}"`, 403, 'PATH_TRAVERSAL');
  }

  const cleanRel = raw === '.' ? '' : raw.replace(/^\/+/, '');
  const rawSegments = cleanRel ? cleanRel.split('/').filter(Boolean) : [];
  if (rawSegments.some((seg) => seg === '..')) {
    throw new WorkspaceError(`禁止路径穿越："${raw}"`, 403, 'PATH_TRAVERSAL');
  }
  const segments = rawSegments.filter((seg) => seg !== '.');

  if (forbidReserved && segments.length > 0 && RESERVED_CARD_DIRS.includes(segments[0])) {
    throw new WorkspaceError(`禁止访问或修改受保护内部目录："${segments[0]}"`, 403, 'PROTECTED_DIR');
  }

  const normalizedRel = segments.join('/');
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, normalizedRel);
  if (!isInsideResolvedBase(resolvedBase, resolvedTarget)) {
    throw new WorkspaceError(`路径超出允许沙箱范围："${raw}"`, 403, 'PATH_TRAVERSAL');
  }

  const realBase = await fs.realpath(resolvedBase);
  const realTarget = allowMissing
    ? await resolveRealOrNearestAncestor(resolvedTarget)
    : await fs.realpath(resolvedTarget).catch((err) => {
        if (err?.code === 'ENOENT') {
          throw new WorkspaceError(`文件或目录不存在："${normalizedRel || '.'}"`, 404, 'NOT_FOUND');
        }
        throw err;
      });

  if (!isInsideResolvedBase(realBase, realTarget)) {
    throw new WorkspaceError(`检测到符号链接越权路径："${raw}"`, 403, 'SYMLINK_ESCAPE');
  }

  const finalRel = path.relative(realBase, realTarget).replace(/\\/g, '/');
  const finalSegments = finalRel ? finalRel.split('/').filter(Boolean) : [];
  if (forbidReserved && finalSegments.length > 0 && RESERVED_CARD_DIRS.includes(finalSegments[0])) {
    throw new WorkspaceError(`禁止访问或修改受保护内部目录："${finalSegments[0]}"`, 403, 'PROTECTED_DIR');
  }

  return {
    absPath: realTarget,
    relPath: finalRel,
    realBase,
  };
}

export async function atomicWriteFile(filePath, content) {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmpName = `${path.basename(filePath)}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  const tmpPath = path.join(dir, tmpName);
  try {
    await fs.writeFile(tmpPath, content, 'utf8');
    await fs.rename(tmpPath, filePath);
  } catch (error) {
    await fs.unlink(tmpPath).catch(() => {});
    throw error;
  }
}

export async function fileExists(targetPath) {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

/** Per-resource async mutex preventing concurrent destructive overlaps across cards, sessions, and TW updates */
const asyncLocks = new Map();

export async function withCardLock(lockKey, taskFn) {
  const prev = asyncLocks.get(lockKey) || Promise.resolve();
  let release;
  const next = new Promise((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => next);
  asyncLocks.set(lockKey, chained);

  await prev;
  try {
    return await taskFn();
  } finally {
    release();
    if (asyncLocks.get(lockKey) === chained) {
      asyncLocks.delete(lockKey);
    }
  }
}
