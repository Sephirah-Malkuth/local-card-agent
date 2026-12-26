import { toUpstreamLlmParams } from '../shared/constants.js';
import { PROTOCOL_MARKERS, createSentinelScanner } from '../shared/tool-protocol.js';
import { WorkspaceError } from './user-workspace.mjs';

const MODELS_FETCH_TIMEOUT_MS = 15_000;
const activeControllers = new Set();

export function abortAllProxyRequests() {
  for (const ctrl of activeControllers) {
    try {
      ctrl.abort('SERVER_EXIT');
    } catch {
      // ignore
    }
  }
  activeControllers.clear();
}

function redactSecret(text, secret) {
  let str = String(text || '');
  if (secret && secret.length >= 4) {
    str = str.split(secret).join('[REDACTED]');
  }
  str = str.replace(
    /(https?:\/\/)([^\s/@"'`<>]+@)?([^\s/?#"'`<>]+)([^\s?#"'`<>]*)(\?[^\s#"'`<>]*)?/gi,
    (_m, proto, _creds, host, pathname, query) => `${proto}${host}${pathname || ''}${query ? '?[REDACTED_QUERY]' : ''}`,
  );
  str = str.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 [REDACTED]');
  str = str.replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '[REDACTED_KEY]');
  return str;
}

function parseValidatedHttpUrl(baseUrl) {
  let parsed;
  try {
    parsed = new URL(String(baseUrl || '').trim());
  } catch {
    throw new WorkspaceError('自定义 API 地址格式无效，请检查 Base URL。', 400, 'INVALID_BASE_URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new WorkspaceError('自定义 API 地址仅支持 http:// 或 https:// 协议。', 400, 'INVALID_BASE_URL');
  }
  return parsed;
}

function resolveChatCompletionsEndpoint(baseUrl) {
  const parsed = parseValidatedHttpUrl(baseUrl);
  const trimmedPath = parsed.pathname.replace(/\/+$/, '');
  if (trimmedPath.endsWith('/chat/completions')) {
    return parsed.toString();
  }
  parsed.pathname = `${trimmedPath}/chat/completions`;
  return parsed.toString();
}

export function resolveModelsEndpoints(baseUrl) {
  const parsed = parseValidatedHttpUrl(baseUrl);
  const trimmedPath = parsed.pathname.replace(/\/+$/, '');

  const buildWithPath = (nextPath) => {
    const u = new URL(parsed.toString());
    u.pathname = nextPath;
    return u.toString();
  };

  if (trimmedPath.endsWith('/models')) {
    return [buildWithPath(trimmedPath)];
  }
  if (trimmedPath.endsWith('/chat/completions')) {
    return [buildWithPath(trimmedPath.replace(/\/chat\/completions$/, '/models'))];
  }
  if (!trimmedPath) {
    return [buildWithPath('/v1/models'), buildWithPath('/models')];
  }
  if (trimmedPath.endsWith('/v1')) {
    return [buildWithPath(`${trimmedPath}/models`)];
  }
  return [buildWithPath(`${trimmedPath}/models`), buildWithPath(`${trimmedPath}/v1/models`)];
}

function parseModelsResponsePayload(payload) {
  let list = [];
  if (Array.isArray(payload)) {
    list = payload;
  } else if (Array.isArray(payload?.data)) {
    list = payload.data;
  } else if (Array.isArray(payload?.models)) {
    list = payload.models;
  } else if (Array.isArray(payload?.data?.models)) {
    list = payload.data.models;
  }

  const byId = new Map();
  for (const item of list) {
    let id = '';
    let label = '';
    let ownedBy = '';
    if (typeof item === 'string') {
      id = item.trim();
      label = id;
    } else if (item && typeof item === 'object') {
      const rawId = item.id ?? item.model ?? item.name ?? '';
      id = String(rawId).trim();
      const displayName = String(item.display_name ?? item.displayName ?? item.label ?? '').trim();
      ownedBy = typeof item.owned_by === 'string' ? item.owned_by.trim() : '';
      label = displayName && displayName !== id ? `${id} (${displayName})` : id;
    }
    if (!id || byId.has(id)) continue;
    const entry = { id, label: label || id };
    if (ownedBy) entry.ownedBy = ownedBy;
    byId.set(id, entry);
  }

  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Fetches upstream OpenAI-compatible `/models` via transient in-memory apiKey.
 * Strict redlines:
 * - apiKey is NEVER written to disk and NEVER logged.
 * - All errors are redacted before returning to client.
 * - 15s AbortSignal timeout to protect single-threaded ST server.
 */
export async function fetchCustomModelsProxy(body) {
  const baseUrl = String(body?.baseUrl || '').trim();
  const apiKey = typeof body?.apiKey === 'string' ? body.apiKey.trim() : '';

  if (!baseUrl) {
    throw new WorkspaceError('请先填写自定义 API 的 Base URL。', 400, 'MISSING_BASE_URL');
  }

  const candidates = resolveModelsEndpoints(baseUrl);
  const headers = {
    Accept: 'application/json',
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const controller = new AbortController();
  activeControllers.add(controller);
  const timer = setTimeout(() => {
    if (!controller.signal.aborted) {
      controller.abort('MODELS_FETCH_TIMEOUT');
    }
  }, MODELS_FETCH_TIMEOUT_MS);

  let lastStatus = 502;
  let lastErrorText = '';

  try {
    for (let i = 0; i < candidates.length; i += 1) {
      const endpointUrl = candidates[i];
      const resp = await fetch(endpointUrl, {
        method: 'GET',
        headers,
        signal: controller.signal,
      });

      if (!resp.ok) {
        lastStatus = resp.status;
        const rawErr = await resp.text().catch(() => '');
        lastErrorText = redactSecret(rawErr.slice(0, 300), apiKey);
        // Only try fallback candidate on 404/405
        if ((resp.status === 404 || resp.status === 405) && i + 1 < candidates.length) {
          continue;
        }
        throw new WorkspaceError(
          `拉取模型列表失败（HTTP ${resp.status}）${lastErrorText ? `：${lastErrorText}` : ''}`,
          resp.status >= 400 && resp.status < 600 ? resp.status : 502,
          'UPSTREAM_MODELS_ERROR',
        );
      }

      const rawText = await resp.text();
      let json;
      try {
        json = JSON.parse(rawText);
      } catch {
        if (i + 1 < candidates.length) {
          continue;
        }
        throw new WorkspaceError('上游 /models 接口返回了非 JSON 内容，请检查 Base URL 或手动输入模型名。', 502, 'INVALID_MODELS_RESPONSE');
      }

      const models = parseModelsResponsePayload(json);
      return {
        ok: true,
        models,
        count: models.length,
      };
    }

    throw new WorkspaceError(
      `拉取模型列表失败（HTTP ${lastStatus}）${lastErrorText ? `：${lastErrorText}` : ''}`,
      lastStatus >= 400 && lastStatus < 600 ? lastStatus : 502,
      'UPSTREAM_MODELS_ERROR',
    );
  } catch (error) {
    if (error instanceof WorkspaceError) {
      throw error;
    }
    if (controller.signal.aborted && controller.signal.reason === 'MODELS_FETCH_TIMEOUT') {
      throw new WorkspaceError('拉取模型列表超时（15 秒），请检查网络或手动输入模型名。', 504, 'MODELS_FETCH_TIMEOUT');
    }
    const safeMsg = redactSecret(error?.message || '拉取模型列表失败', apiKey);
    throw new WorkspaceError(`拉取模型列表失败：${safeMsg}`, 502, 'UPSTREAM_MODELS_ERROR');
  } finally {
    clearTimeout(timer);
    activeControllers.delete(controller);
  }
}

function writeSseEvent(res, payload) {
  if (res.writableEnded || res.destroyed) return;
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function extractDeltaFromOpenAiChunk(obj) {
  const choice = obj?.choices?.[0];
  if (!choice) return { content: '', reasoning: '' };
  const delta = choice.delta || choice.message || {};
  return {
    content: typeof delta.content === 'string' ? delta.content : '',
    reasoning: typeof delta.reasoning_content === 'string'
      ? delta.reasoning_content
      : (typeof delta.reasoning === 'string' ? delta.reasoning : ''),
  };
}

/**
 * Streams a custom OpenAI-compatible Chat Completion request using transient in-memory apiKey.
 * Strict redlines:
 * - apiKey is NEVER written to disk and NEVER logged.
 * - NEVER attaches `tools` or `response_format` (unified plain-text tool protocol).
 * - Immediately aborts upstream on WAIT_TOOL_SENTINEL hit or client disconnect.
 */
export async function streamCustomLlmProxy(req, res, body) {
  const baseUrl = String(body?.baseUrl || '').trim();
  const apiKey = typeof body?.apiKey === 'string' ? body.apiKey.trim() : '';
  const model = String(body?.model || '').trim();
  const messages = Array.isArray(body?.messages) ? body.messages : [];

  if (!baseUrl || !model || messages.length === 0) {
    res.status(400).json({ ok: false, error: '缺少必填参数：baseUrl、model 或 messages' });
    return;
  }

  let endpointUrl;
  try {
    endpointUrl = resolveChatCompletionsEndpoint(baseUrl);
  } catch (error) {
    res.status(400).json({ ok: false, error: error.message });
    return;
  }

  const upstreamPayload = {
    model,
    messages: messages.map((m) => ({
      role: String(m?.role || 'user'),
      content: typeof m?.content === 'string' ? m.content : String(m?.content ?? ''),
    })),
    stream: true,
    ...toUpstreamLlmParams(body?.params && typeof body.params === 'object' ? { ...body.params, ...body } : body),
  };

  const headers = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const controller = new AbortController();
  activeControllers.add(controller);

  const onClientClose = () => {
    if (!controller.signal.aborted) {
      controller.abort('CLIENT_DISCONNECTED');
    }
  };
  req.on('close', onClientClose);

  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (typeof res.flushHeaders === 'function') {
    res.flushHeaders();
  }

  const scanner = createSentinelScanner(PROTOCOL_MARKERS.WAIT_TOOL_SENTINEL);
  let abortedBySentinel = false;

  try {
    const upstreamResp = await fetch(endpointUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(upstreamPayload),
      signal: controller.signal,
    });

    if (!upstreamResp.ok) {
      const errText = await upstreamResp.text().catch(() => '');
      const safeErr = redactSecret(errText.slice(0, 500), apiKey);
      writeSseEvent(res, {
        type: 'error',
        status: upstreamResp.status,
        error: `上游接口返回 HTTP ${upstreamResp.status}${safeErr ? `：${safeErr}` : ''}`,
      });
      res.end();
      return;
    }

    const contentType = String(upstreamResp.headers.get('content-type') || '').toLowerCase();
    // Handle non-streaming JSON fallback gracefully if a proxy ignores stream: true
    if (contentType.includes('application/json')) {
      const json = await upstreamResp.json();
      const { content, reasoning } = extractDeltaFromOpenAiChunk(json);
      if (reasoning) {
        writeSseEvent(res, { type: 'reasoning', delta: reasoning });
      }
      const step = scanner.push(content);
      const done = scanner.finish();
      const textToEmit = step.newDelta + done.tailDelta;
      if (textToEmit) {
        writeSseEvent(res, { type: 'delta', delta: textToEmit });
      }
      writeSseEvent(res, { type: 'done', abortedBySentinel: done.hitSentinel });
      res.end();
      return;
    }

    if (!upstreamResp.body) {
      writeSseEvent(res, { type: 'error', error: '上游响应体为空' });
      res.end();
      return;
    }

    const reader = upstreamResp.body.getReader();
    const decoder = new TextDecoder();
    let sseBuffer = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      sseBuffer += decoder.decode(value, { stream: true });

      const lines = sseBuffer.split(/\r?\n/);
      sseBuffer = lines.pop() || '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith('data:')) continue;
        const dataStr = trimmed.slice(5).trim();
        if (dataStr === '[DONE]') {
          break;
        }
        let parsedChunk;
        try {
          parsedChunk = JSON.parse(dataStr);
        } catch {
          continue;
        }
        const { content, reasoning } = extractDeltaFromOpenAiChunk(parsedChunk);
        if (reasoning) {
          writeSseEvent(res, { type: 'reasoning', delta: reasoning });
        }
        if (content) {
          const scan = scanner.push(content);
          if (scan.newDelta) {
            writeSseEvent(res, { type: 'delta', delta: scan.newDelta });
          }
          if (scan.hitSentinel) {
            abortedBySentinel = true;
            controller.abort('LCA_SENTINEL_HIT');
            break;
          }
        }
      }

      if (abortedBySentinel) {
        await reader.cancel().catch(() => {});
        break;
      }
    }

    const finished = scanner.finish();
    if (finished.tailDelta) {
      writeSseEvent(res, { type: 'delta', delta: finished.tailDelta });
    }
    writeSseEvent(res, { type: 'done', abortedBySentinel: abortedBySentinel || finished.hitSentinel });
    res.end();
  } catch (error) {
    if (abortedBySentinel || controller.signal.reason === 'LCA_SENTINEL_HIT') {
      const finished = scanner.finish();
      if (finished.tailDelta) {
        writeSseEvent(res, { type: 'delta', delta: finished.tailDelta });
      }
      writeSseEvent(res, { type: 'done', abortedBySentinel: true });
      res.end();
      return;
    }
    if (controller.signal.aborted) {
      res.end();
      return;
    }
    const safeMsg = redactSecret(error?.message || '自定义 API 请求失败', apiKey);
    writeSseEvent(res, { type: 'error', error: safeMsg });
    res.end();
  } finally {
    req.off('close', onClientClose);
    activeControllers.delete(controller);
  }
}
