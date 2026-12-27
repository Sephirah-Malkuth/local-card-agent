import { API_BASE, DEFAULT_WORKSPACE_ID } from '../shared/constants.js';
import { getRequestHeadersSafe } from './st-bridge.js';

let apiDiagnosticsSink = null;

/**
 * Registers the workbench diagnostics collector so ALL backend API failures
 * (TW pull/update, card import/apply/export, /llm/models, session persistence, etc.)
 * are captured into the redacted diagnostic report instead of disappearing into UI toasts.
 */
export function setApiDiagnosticsSink(sink) {
  apiDiagnosticsSink = sink && typeof sink === 'object' ? sink : null;
}

function shouldRecordSuccessEndpoint(method, pathSuffix) {
  const m = String(method || 'GET').toUpperCase();
  const clean = String(pathSuffix || '').split('?')[0];
  if (m === 'GET') {
    return /\/export(?:-zip)?$/.test(clean);
  }
  if (m === 'DELETE') {
    return /^\/workspaces\/[^/]+$/.test(clean);
  }
  return /\/(?:apply|import-from-st|create-blank|upload|restore|archive|models)$|^\/tw\/(?:pull|update|check|rollback)/.test(clean);
}

function recordPluginApiOutcome({ method, pathSuffix, status = null, contentType = '', durationMs = 0, ok = false, code = null, error = null }) {
  if (!apiDiagnosticsSink) return;
  const cleanPath = String(pathSuffix || '').split('?')[0];
  if (!ok || shouldRecordSuccessEndpoint(method, pathSuffix)) {
    apiDiagnosticsSink.recordRequest?.({
      channel: 'plugin-api',
      method,
      endpoint: `${API_BASE}${pathSuffix}`,
      status,
      contentType,
      durationMs,
      ok,
      code,
      error: error ? (error.message || String(error)) : null,
    });
  }
  if (!ok && error) {
    apiDiagnosticsSink.recordError?.(`api:${method} ${cleanPath}`, error);
  }
}

async function requestJson(method, pathSuffix, body = undefined, signal = undefined) {
  const startedAt = Date.now();
  const opts = {
    method,
    headers: getRequestHeadersSafe(),
    signal,
  };
  if (body !== undefined) {
    opts.body = JSON.stringify(body);
  }

  let resp;
  try {
    resp = await fetch(`${API_BASE}${pathSuffix}`, opts);
  } catch (netErr) {
    if (netErr?.name !== 'AbortError') {
      recordPluginApiOutcome({
        method,
        pathSuffix,
        status: null,
        durationMs: Date.now() - startedAt,
        ok: false,
        code: 'NETWORK_ERROR',
        error: netErr,
      });
    }
    throw netErr;
  }

  const contentType = String(resp.headers?.get?.('content-type') || '');
  const text = await resp.text();
  let data = null;
  let parseFailed = false;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
    parseFailed = Boolean(text && text.trim());
  }

  if (!resp.ok) {
    const errMsg = data?.error || `HTTP ${resp.status}${text ? `: ${text.slice(0, 160)}` : ''}`;
    const err = new Error(errMsg);
    err.status = resp.status;
    err.code = data?.code || 'API_ERROR';
    err.data = data;
    recordPluginApiOutcome({
      method,
      pathSuffix,
      status: resp.status,
      contentType,
      durationMs: Date.now() - startedAt,
      ok: false,
      code: err.code,
      error: err,
    });
    throw err;
  }
  if (parseFailed) {
    const err = new Error('服务端返回了非 JSON 响应（可能酒馆登录态已失效或 Server Plugin 路由异常）。');
    err.status = resp.status;
    err.code = 'INVALID_JSON_RESPONSE';
    recordPluginApiOutcome({
      method,
      pathSuffix,
      status: resp.status,
      contentType,
      durationMs: Date.now() - startedAt,
      ok: false,
      code: err.code,
      error: err,
    });
    throw err;
  }
  recordPluginApiOutcome({
    method,
    pathSuffix,
    status: resp.status,
    contentType,
    durationMs: Date.now() - startedAt,
    ok: true,
  });
  return data;
}

export function getHealth(signal) {
  return requestJson('GET', '/health', undefined, signal);
}

export function listWorkspaces() {
  return requestJson('GET', '/workspaces');
}

export function createWorkspace(workspaceId) {
  return requestJson('POST', '/workspaces', { workspaceId });
}

export function deleteWorkspace(workspaceId) {
  return requestJson('DELETE', `/workspaces/${encodeURIComponent(workspaceId)}`);
}

export function listSessions(workspaceId = DEFAULT_WORKSPACE_ID, { includeArchived = false } = {}) {
  const params = new URLSearchParams({ workspaceId });
  if (includeArchived) params.set('includeArchived', '1');
  return requestJson('GET', `/sessions?${params.toString()}`);
}

export function listAllSessions({ includeArchived = false, limit = 50 } = {}) {
  const params = new URLSearchParams({
    scope: 'all',
    limit: String(limit),
  });
  if (includeArchived) params.set('includeArchived', '1');
  return requestJson('GET', `/sessions?${params.toString()}`);
}

export function createSession(workspaceId = DEFAULT_WORKSPACE_ID, title = '写卡对话') {
  return requestJson('POST', '/sessions', { workspaceId, title });
}

export function getSession(workspaceId = DEFAULT_WORKSPACE_ID, sessionId) {
  const qs = encodeURIComponent(workspaceId);
  return requestJson('GET', `/sessions/${encodeURIComponent(sessionId)}?workspaceId=${qs}`);
}

export function updateSessionMeta(workspaceId = DEFAULT_WORKSPACE_ID, sessionId, patch = {}) {
  return requestJson('POST', `/sessions/${encodeURIComponent(sessionId)}/meta`, {
    workspaceId,
    ...patch,
  });
}

export function persistSessionStep(workspaceId = DEFAULT_WORKSPACE_ID, sessionId, patch) {
  return requestJson('POST', `/sessions/${encodeURIComponent(sessionId)}/step`, {
    workspaceId,
    ...patch,
  });
}

export function archiveSessionMessages(workspaceId = DEFAULT_WORKSPACE_ID, sessionId, payload = {}, signal = undefined) {
  return requestJson('POST', `/sessions/${encodeURIComponent(sessionId)}/archive`, {
    workspaceId,
    ...payload,
  }, signal);
}

export function getSessionMedia(workspaceId = DEFAULT_WORKSPACE_ID, sessionId, mediaId, signal = undefined) {
  const qs = encodeURIComponent(workspaceId);
  return requestJson('GET', `/sessions/${encodeURIComponent(sessionId)}/media/${encodeURIComponent(mediaId)}?workspaceId=${qs}`, undefined, signal);
}

export function deleteSession(workspaceId = DEFAULT_WORKSPACE_ID, sessionId) {
  const qs = encodeURIComponent(workspaceId);
  return requestJson('DELETE', `/sessions/${encodeURIComponent(sessionId)}?workspaceId=${qs}`);
}

export function executeTool(workspaceId = DEFAULT_WORKSPACE_ID, name, args = {}, signal = undefined) {
  return requestJson('POST', '/tools/execute', { workspaceId, name, args }, signal);
}

export function executeWebSearch(payload, signal = undefined) {
  return requestJson('POST', '/tools/web-search', payload, signal);
}

export function fetchCustomModels({ baseUrl, apiKey = '' }, signal = undefined) {
  return requestJson('POST', '/llm/models', { baseUrl, apiKey }, signal);
}

// ── Phase 2 & 4: Official TW Pull & Dual-Track Update ──

export function getTwStatus() {
  return requestJson('GET', '/tw/status');
}

export function pullTw(signal = undefined) {
  return requestJson('POST', '/tw/pull', {}, signal);
}

export function directUpdateTw(signal = undefined) {
  return requestJson('POST', '/tw/update/direct', {}, signal);
}

export function stageSmartUpdateTw(signal = undefined) {
  return requestJson('POST', '/tw/update/smart-stage', {}, signal);
}

export function applySmartUpdateTw() {
  return requestJson('POST', '/tw/update/smart-apply', {});
}

export function rollbackTw() {
  return requestJson('POST', '/tw/update/rollback', {});
}

export function checkTw() {
  return requestJson('POST', '/tw/check', {});
}

// ── Phase 2: Card Library, Lazy Diff, Checkpoints & In-Place Hot Writeback ──

export function listStCharacters() {
  return requestJson('GET', '/cards/st-characters');
}

export function readStWorldbook(worldName) {
  return requestJson('GET', `/cards/st-worldbook?name=${encodeURIComponent(worldName || '')}`);
}

export function importCardFromSt({ avatar, workspaceId = '' }) {
  return requestJson('POST', '/cards/import-from-st', { avatar, workspaceId });
}

export function createBlankCard({ workspaceId = '', name, creator = '', description = '', firstMes = '', worldName = '' }) {
  return requestJson('POST', '/cards/create-blank', {
    workspaceId,
    name,
    creator,
    description,
    firstMes,
    worldName,
  });
}

export function getCardDetails(workspaceId = DEFAULT_WORKSPACE_ID) {
  return requestJson('GET', `/cards/${encodeURIComponent(workspaceId)}`);
}

export function getCardDiffSummary(workspaceId = DEFAULT_WORKSPACE_ID) {
  return requestJson('GET', `/cards/${encodeURIComponent(workspaceId)}/diff`);
}

export function getCardFileDiff(workspaceId = DEFAULT_WORKSPACE_ID, filePath) {
  return requestJson(
    'GET',
    `/cards/${encodeURIComponent(workspaceId)}/diff/file?path=${encodeURIComponent(filePath || '')}`,
  );
}

export function revertCardFileDiff(workspaceId = DEFAULT_WORKSPACE_ID, filePath) {
  return requestJson(
    'POST',
    `/cards/${encodeURIComponent(workspaceId)}/diff/revert-file`,
    { path: filePath },
  );
}

export function checkCard(workspaceId = DEFAULT_WORKSPACE_ID) {
  return requestJson('POST', `/cards/${encodeURIComponent(workspaceId)}/check`, {});
}

export function simulateCardWorldbook(workspaceId = DEFAULT_WORKSPACE_ID, sampleText = '') {
  return requestJson('POST', `/cards/${encodeURIComponent(workspaceId)}/simulate-worldbook`, {
    sampleText,
  });
}

export function listCardQuickTargets(workspaceId = DEFAULT_WORKSPACE_ID) {
  return requestJson('GET', `/cards/${encodeURIComponent(workspaceId)}/quick-targets`);
}

function parseDownloadFilename(contentDisposition, fallbackName) {
  const disp = String(contentDisposition || '');
  const utf8Match = /filename\*=UTF-8''([^;]+)/i.exec(disp);
  if (utf8Match) {
    try {
      return decodeURIComponent(utf8Match[1].trim());
    } catch {
      // Fall through to ASCII fallback
    }
  }
  const asciiMatch = /filename="([^"]+)"/i.exec(disp);
  return asciiMatch ? asciiMatch[1] : fallbackName;
}

export async function downloadCardExport(workspaceId = DEFAULT_WORKSPACE_ID, format = 'png') {
  const startedAt = Date.now();
  const fmt = String(format || 'png').trim().toLowerCase();
  const pathSuffix = `/cards/${encodeURIComponent(workspaceId)}/export?format=${encodeURIComponent(fmt)}`;
  const headers = getRequestHeadersSafe();
  delete headers['Content-Type'];
  let resp;
  try {
    resp = await fetch(`${API_BASE}${pathSuffix}`, {
      method: 'GET',
      headers,
    });
  } catch (netErr) {
    if (netErr?.name !== 'AbortError') {
      recordPluginApiOutcome({
        method: 'GET',
        pathSuffix,
        status: null,
        durationMs: Date.now() - startedAt,
        ok: false,
        code: 'NETWORK_ERROR',
        error: netErr,
      });
    }
    throw netErr;
  }
  const contentType = String(resp.headers?.get?.('content-type') || '');
  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    let msg = `导出失败（HTTP ${resp.status}）`;
    let code = 'EXPORT_ERROR';
    let data = null;
    try {
      const parsed = JSON.parse(text);
      data = parsed;
      if (parsed?.error) msg = parsed.error;
      if (parsed?.code) code = parsed.code;
    } catch {
      if (text) msg = `${msg}：${text.slice(0, 140)}`;
    }
    const err = new Error(msg);
    err.status = resp.status;
    err.code = code;
    err.data = data;
    recordPluginApiOutcome({
      method: 'GET',
      pathSuffix,
      status: resp.status,
      contentType,
      durationMs: Date.now() - startedAt,
      ok: false,
      code,
      error: err,
    });
    throw err;
  }
  const blob = await resp.blob();
  const defaultSuffix = fmt === 'zip' ? '-src.zip' : (fmt === 'json' ? '.json' : '.png');
  const filename = parseDownloadFilename(
    resp.headers?.get?.('content-disposition'),
    `${workspaceId}${defaultSuffix}`,
  );
  const rawWarnings = Number.parseInt(String(resp.headers?.get?.('x-lca-lint-warnings') || '0'), 10);
  const warningCount = Number.isFinite(rawWarnings) && rawWarnings > 0 ? rawWarnings : 0;
  recordPluginApiOutcome({
    method: 'GET',
    pathSuffix,
    status: resp.status,
    contentType,
    durationMs: Date.now() - startedAt,
    ok: true,
  });
  return { blob, filename, format: fmt, warningCount };
}

export async function downloadCardSrcZip(workspaceId = DEFAULT_WORKSPACE_ID, { includePng = false } = {}) {
  if (!includePng) {
    return downloadCardExport(workspaceId, 'zip');
  }
  const headers = getRequestHeadersSafe();
  delete headers['Content-Type'];
  const resp = await fetch(`${API_BASE}/cards/${encodeURIComponent(workspaceId)}/export-zip?includePng=1`, {
    method: 'GET',
    headers,
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    let msg = `导出源码包失败（HTTP ${resp.status}）`;
    let code = 'EXPORT_ERROR';
    try {
      const parsed = JSON.parse(text);
      if (parsed?.error) msg = parsed.error;
      if (parsed?.code) code = parsed.code;
    } catch {
      if (text) msg = `${msg}：${text.slice(0, 140)}`;
    }
    const err = new Error(msg);
    err.status = resp.status;
    err.code = code;
    throw err;
  }
  const blob = await resp.blob();
  const filename = parseDownloadFilename(
    resp.headers?.get?.('content-disposition'),
    `${workspaceId}-src.zip`,
  );
  return { blob, filename, format: 'zip', warningCount: 0 };
}

export function applyCardToSt(workspaceId = DEFAULT_WORKSPACE_ID, { resolution = '', newCardName = '' } = {}) {
  return requestJson('POST', `/cards/${encodeURIComponent(workspaceId)}/apply`, {
    resolution,
    newCardName,
  });
}

export function uploadCardAsset(workspaceId = DEFAULT_WORKSPACE_ID, payload = {}) {
  return requestJson('POST', `/cards/${encodeURIComponent(workspaceId)}/upload`, payload);
}

export function listCardCheckpoints(workspaceId = DEFAULT_WORKSPACE_ID) {
  return requestJson('GET', `/cards/${encodeURIComponent(workspaceId)}/checkpoints`);
}

export function createCardCheckpoint(workspaceId = DEFAULT_WORKSPACE_ID, label = '手动检查点') {
  return requestJson('POST', `/cards/${encodeURIComponent(workspaceId)}/checkpoints`, { label });
}

export function restoreCardCheckpoint(workspaceId = DEFAULT_WORKSPACE_ID, checkpointId) {
  return requestJson(
    'POST',
    `/cards/${encodeURIComponent(workspaceId)}/checkpoints/${encodeURIComponent(checkpointId)}/restore`,
    {},
  );
}
