import { DEFAULT_LIMITS } from '../shared/constants.js';
import { WorkspaceError, resolveUserContext } from './user-workspace.mjs';
import { abortAllProxyRequests } from './llm-proxy.mjs';
import { abortAllSearchRequests } from './web-search.mjs';
import { abortAllTwRequests } from './tw-updater.mjs';
import { registerHealthRoutes } from './routes/health.mjs';
import { registerWorkspaceRoutes } from './routes/workspaces.mjs';
import { registerSessionRoutes } from './routes/sessions.mjs';
import { registerToolRoutes } from './routes/tools.mjs';
import { registerLlmRoutes } from './routes/llm.mjs';
import { registerTwRoutes } from './routes/tw.mjs';
import { registerCardRoutes } from './routes/cards.mjs';

function readJsonBodyFallback(req) {
  if (req.readableEnded || req.complete) {
    return Promise.resolve({});
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on('data', (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > DEFAULT_LIMITS.MAX_JSON_BODY_BYTES) {
        chunks.length = 0;
        fail(new WorkspaceError('请求体超过大小限制（4MB）', 413, 'PAYLOAD_TOO_LARGE'));
        // Drain remaining incoming bytes without destroying the socket so HTTP 413 JSON flushes cleanly
        if (typeof req.resume === 'function') req.resume();
        return;
      }
      chunks.push(buf);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new WorkspaceError('无效的 JSON 请求体', 400, 'INVALID_JSON'));
      }
    });

    req.on('error', (err) => fail(err));
    req.on('aborted', () => fail(new WorkspaceError('客户端中止了请求体传输', 499, 'REQUEST_ABORTED')));
  });
}

async function ensureJsonBodyMiddleware(req, res, next) {
  const method = String(req.method || 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    next();
    return;
  }
  if (req.body && typeof req.body === 'object') {
    next();
    return;
  }
  const contentType = String(req.headers?.['content-type'] || '').toLowerCase();
  const contentLength = String(req.headers?.['content-length'] ?? '').trim();
  if (
    !contentType.includes('application/json')
    || (method === 'DELETE' && (contentLength === '0' || !contentLength))
  ) {
    req.body = {};
    next();
    return;
  }
  try {
    req.body = await readJsonBodyFallback(req);
    next();
  } catch (error) {
    next(error);
  }
}

function requireUserContextMiddleware(req, res, next) {
  try {
    req.lcaUser = resolveUserContext(req);
    next();
  } catch (error) {
    next(error);
  }
}

function errorHandlerMiddleware(error, _req, res, _next) {
  if (res.headersSent) {
    if (!res.writableEnded) res.end();
    return;
  }
  const rawStatus = error instanceof WorkspaceError
    ? error.statusCode
    : Number(error?.statusCode ?? error?.status);
  const status = Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599 ? rawStatus : 500;
  const code = error instanceof WorkspaceError
    ? error.code
    : (status === 413 ? 'PAYLOAD_TOO_LARGE' : (status === 400 ? 'BAD_REQUEST' : 'INTERNAL_ERROR'));
  const payload = {
    ok: false,
    code,
    error: error?.message || '服务端内部错误',
  };
  if (error?.details && typeof error.details === 'object') {
    Object.assign(payload, error.details);
  }
  res.status(status).json(payload);
}

export async function init(router) {
  router.use(ensureJsonBodyMiddleware);
  router.use(requireUserContextMiddleware);

  registerHealthRoutes(router);
  registerWorkspaceRoutes(router);
  registerSessionRoutes(router);
  registerToolRoutes(router);
  registerLlmRoutes(router);
  registerTwRoutes(router);
  registerCardRoutes(router);

  router.use(errorHandlerMiddleware);
}

export async function exit() {
  abortAllProxyRequests();
  abortAllSearchRequests();
  abortAllTwRequests();
}
