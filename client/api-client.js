import { API_BASE, DEFAULT_WORKSPACE_ID } from '../shared/constants.js';
import { getRequestHeadersSafe } from './st-bridge.js';

async function requestJson(method, pathSuffix, body = undefined, signal = undefined) {
  const opts = {
    method,
    headers: getRequestHeadersSafe(),
    signal,
  };
  if (body !== undefined) {
    opts.body = JSON.stringify(body);
  }

  const resp = await fetch(`${API_BASE}${pathSuffix}`, opts);
  const text = await resp.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }

  if (!resp.ok) {
    const errMsg = data?.error || `HTTP ${resp.status}${text ? `: ${text.slice(0, 160)}` : ''}`;
    const err = new Error(errMsg);
    err.status = resp.status;
    err.code = data?.code || 'API_ERROR';
    throw err;
  }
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

export function deleteSession(workspaceId = DEFAULT_WORKSPACE_ID, sessionId) {
  const qs = encodeURIComponent(workspaceId);
  return requestJson('DELETE', `/sessions/${encodeURIComponent(sessionId)}?workspaceId=${qs}`);
}

export function executeTool(workspaceId = DEFAULT_WORKSPACE_ID, name, args = {}, signal = undefined) {
  return requestJson('POST', '/tools/execute', { workspaceId, name, args }, signal);
}

export function fetchCustomModels({ baseUrl, apiKey = '' }, signal = undefined) {
  return requestJson('POST', '/llm/models', { baseUrl, apiKey }, signal);
}
