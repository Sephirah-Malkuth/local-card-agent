import {
  detectModelProvider,
  formatReasoningEffortUnsupportedHint,
  isClaudeNoSamplingModel,
  mergeTokenUsage,
  normalizeLlmParams,
  normalizeMessageContentForUpstream,
  normalizeTokenUsage,
  toUpstreamLlmParams,
} from '../shared/constants.js';
import { PROTOCOL_MARKERS, createSentinelScanner } from '../shared/tool-protocol.js';
import { assertSafeOutboundUrl, safeFetch } from './net-guard.mjs';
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
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret && encoded.length >= 4) {
      str = str.split(encoded).join('[REDACTED]');
    }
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

function removeListenerSafe(emitter, event, fn) {
  if (!emitter || !fn) return;
  if (typeof emitter.off === 'function') emitter.off(event, fn);
  else if (typeof emitter.removeListener === 'function') emitter.removeListener(event, fn);
}

/**
 * Fetches upstream OpenAI-compatible `/models` via transient in-memory apiKey.
 * Strict redlines:
 * - apiKey is NEVER written to disk and NEVER logged.
 * - All errors are redacted before returning to client.
 * - 15s AbortSignal timeout + client-disconnect abort to protect single-threaded ST server.
 */
export async function fetchCustomModelsProxy(body, { req = null, res = null } = {}) {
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

  const onDisconnect = () => {
    if ((!res || !res.writableEnded) && !controller.signal.aborted) {
      controller.abort('CLIENT_DISCONNECTED');
    }
  };
  if (typeof res?.on === 'function') res.on('close', onDisconnect);
  if (typeof req?.on === 'function') req.on('aborted', onDisconnect);

  let lastStatus = 502;
  let lastErrorText = '';

  try {
    for (let i = 0; i < candidates.length; i += 1) {
      const endpointUrl = candidates[i];
      const resp = await safeFetch(endpointUrl, {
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
    removeListenerSafe(res, 'close', onDisconnect);
    removeListenerSafe(req, 'aborted', onDisconnect);
    activeControllers.delete(controller);
  }
}

function writeSseEvent(res, payload) {
  if (res.writableEnded || res.destroyed) return;
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function extractTextParts(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value
      .filter((part) => part && typeof part === 'object' && typeof part.text === 'string' && !part.thought)
      .map((part) => part.text)
      .join('');
  }
  return '';
}

function extractDeltaFromOpenAiChunk(obj) {
  if (!obj || typeof obj !== 'object') {
    return { content: '', reasoning: '', error: null };
  }
  if (obj.error) {
    const errMsg = typeof obj.error === 'string'
      ? obj.error
      : (obj.error.message || JSON.stringify(obj.error));
    return { content: '', reasoning: '', error: String(errMsg || '上游返回错误') };
  }
  const choice = obj?.choices?.[0];
  if (choice) {
    const delta = choice.delta || choice.message || {};
    const content = extractTextParts(delta.content)
      || (typeof choice.text === 'string' ? choice.text : '');
    const reasoning = typeof delta.reasoning_content === 'string'
      ? delta.reasoning_content
      : (typeof delta.reasoning === 'string' ? delta.reasoning : '');
    return { content, reasoning, error: null };
  }
  // Anthropic SSE / JSON fallback when proxied through custom endpoint
  if (obj.type === 'content_block_delta' && obj.delta) {
    if (obj.delta.type === 'text_delta') {
      return { content: String(obj.delta.text || ''), reasoning: '', error: null };
    }
    if (obj.delta.type === 'thinking_delta') {
      return { content: '', reasoning: String(obj.delta.thinking || ''), error: null };
    }
  }
  if (Array.isArray(obj.content)) {
    return { content: extractTextParts(obj.content), reasoning: '', error: null };
  }
  // Gemini SSE / JSON fallback
  if (Array.isArray(obj.candidates) && obj.candidates.length > 0) {
    const parts = obj.candidates[0]?.content?.parts;
    if (Array.isArray(parts)) {
      let content = '';
      let reasoning = '';
      for (const part of parts) {
        if (typeof part?.text !== 'string') continue;
        if (part.thought) reasoning += part.text;
        else content += part.text;
      }
      return { content, reasoning, error: null };
    }
  }
  return { content: '', reasoning: '', error: null };
}

function extractUsageFromChunk(obj) {
  if (!obj || typeof obj !== 'object') return null;
  let found = null;
  if (obj.usage) {
    found = mergeTokenUsage(found, normalizeTokenUsage(obj.usage));
  }
  if (obj.message?.usage) {
    found = mergeTokenUsage(found, normalizeTokenUsage(obj.message.usage, 'anthropic'));
  }
  if (obj.usageMetadata) {
    found = mergeTokenUsage(found, normalizeTokenUsage(obj.usageMetadata, 'gemini'));
  }
  if (obj.x_groq?.usage) {
    found = mergeTokenUsage(found, normalizeTokenUsage(obj.x_groq.usage, 'openai'));
  }
  return found;
}

function isStreamOptionsRejection(status, errText) {
  if (Number(status) !== 400) return false;
  return /stream_options|include_usage/i.test(String(errText || ''));
}

function isNativeThinkingKeyRejection(status, errText) {
  if (Number(status) !== 400) return false;
  const s = String(errText || '');
  return /\b(thinkingConfig|thinking)\b/i.test(s)
    && /unknown|unrecognized|extra|not allowed|invalid field|unexpected|additional properties/i.test(s);
}

/**
 * Streams a custom OpenAI-compatible Chat Completion request using transient in-memory apiKey.
 * Strict redlines:
 * - apiKey is NEVER written to disk and NEVER logged.
 * - NEVER attaches `tools` or `response_format` (unified plain-text tool protocol).
 * - Preserves `content: string` for text messages & multimodal arrays when images exist.
 * - Enforces Claude 4.7+ sampling guard & cross-provider reasoning mapping.
 * - Safely requests `stream_options.include_usage` with automatic 400 fallback & extracts real `usage`.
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
    await assertSafeOutboundUrl(endpointUrl);
  } catch (error) {
    const status = error instanceof WorkspaceError ? error.statusCode : 400;
    const code = error instanceof WorkspaceError ? error.code : 'INVALID_BASE_URL';
    res.status(status).json({ ok: false, code, error: error.message });
    return;
  }

  const mergedParamsInput = body?.params && typeof body.params === 'object'
    ? { ...body.params, ...body }
    : body;
  const normalizedParams = normalizeLlmParams(mergedParamsInput);
  const provider = detectModelProvider(model, { baseUrl });
  const disableSampling = isClaudeNoSamplingModel(model);

  const upstreamPayload = {
    model,
    messages: messages.map((m) => ({
      role: String(m?.role || 'user'),
      content: normalizeMessageContentForUpstream(m?.content),
    })),
    stream: true,
    ...toUpstreamLlmParams(mergedParamsInput, {
      disableSampling,
      provider,
      model,
      includeProviderReasoning: true,
    }),
  };

  if (body?.includeUsage !== false) {
    upstreamPayload.stream_options = { include_usage: true };
  }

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
    // In Node 18+/20+, `req` emits 'close' as soon as the POST body finishes reading (before res ends).
    // Only abort upstream if the response itself closes prematurely before `res.end()`.
    if (!res.writableEnded && !controller.signal.aborted) {
      controller.abort('CLIENT_DISCONNECTED');
    }
  };
  if (typeof res.on === 'function') {
    res.on('close', onClientClose);
  }
  const onReqAborted = () => {
    if (!res.writableEnded && !controller.signal.aborted) {
      controller.abort('CLIENT_DISCONNECTED');
    }
  };
  if (typeof req.on === 'function') {
    req.on('aborted', onReqAborted);
  }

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
  let capturedUsage = null;

  try {
    let upstreamResp = await safeFetch(endpointUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(upstreamPayload),
      signal: controller.signal,
    });

    // Seamless retry on HTTP 400 if an older proxy rejects optional `stream_options` or provider-native thinking keys
    for (let retry = 0; retry < 2 && !upstreamResp.ok && upstreamResp.status === 400; retry += 1) {
      const errText = await upstreamResp.text().catch(() => '');
      let patched = false;
      if (upstreamPayload.stream_options && isStreamOptionsRejection(upstreamResp.status, errText)) {
        delete upstreamPayload.stream_options;
        patched = true;
      } else if (
        (upstreamPayload.thinking || upstreamPayload.thinkingConfig)
        && isNativeThinkingKeyRejection(upstreamResp.status, errText)
      ) {
        delete upstreamPayload.thinking;
        delete upstreamPayload.thinkingConfig;
        patched = true;
      }
      if (!patched) {
        // Not a retriable optional field — emit clear redacted error (with high-tier reasoning downgrade hint if applicable)
        const safeErr = redactSecret(errText.slice(0, 500), apiKey);
        const effortCheck = formatReasoningEffortUnsupportedHint(
          upstreamResp.status,
          safeErr,
          normalizedParams.reasoningEffort,
        );
        const finalMsg = effortCheck.isUnsupported
          ? `上游接口返回 HTTP ${upstreamResp.status}${safeErr ? `：${safeErr}` : ''}\n${effortCheck.hint}`
          : `上游接口返回 HTTP ${upstreamResp.status}${safeErr ? `：${safeErr}` : ''}`;
        writeSseEvent(res, {
          type: 'error',
          status: upstreamResp.status,
          ...(effortCheck.isUnsupported
            ? {
                code: effortCheck.code,
                suggestedReasoningEffort: effortCheck.suggestedEffort,
                alternateReasoningEffort: effortCheck.alternateEffort,
                failedReasoningEffort: effortCheck.effort,
              }
            : {}),
          error: finalMsg,
        });
        res.end();
        return;
      }
      upstreamResp = await safeFetch(endpointUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(upstreamPayload),
        signal: controller.signal,
      });
    }

    if (!upstreamResp.ok) {
      const errText = await upstreamResp.text().catch(() => '');
      const safeErr = redactSecret(errText.slice(0, 500), apiKey);
      const effortCheck = formatReasoningEffortUnsupportedHint(
        upstreamResp.status,
        safeErr,
        normalizedParams.reasoningEffort,
      );
      const finalMsg = effortCheck.isUnsupported
        ? `上游接口返回 HTTP ${upstreamResp.status}${safeErr ? `：${safeErr}` : ''}\n${effortCheck.hint}`
        : `上游接口返回 HTTP ${upstreamResp.status}${safeErr ? `：${safeErr}` : ''}`;
      writeSseEvent(res, {
        type: 'error',
        status: upstreamResp.status,
        ...(effortCheck.isUnsupported
          ? {
              code: effortCheck.code,
              suggestedReasoningEffort: effortCheck.suggestedEffort,
              alternateReasoningEffort: effortCheck.alternateEffort,
              failedReasoningEffort: effortCheck.effort,
            }
          : {}),
        error: finalMsg,
      });
      res.end();
      return;
    }

    const contentType = String(upstreamResp.headers.get('content-type') || '').toLowerCase();
    // Handle non-streaming JSON fallback gracefully if a proxy ignores stream: true
    if (contentType.includes('application/json')) {
      const json = await upstreamResp.json();
      capturedUsage = mergeTokenUsage(capturedUsage, extractUsageFromChunk(json));
      const { content, reasoning, error: upstreamErr } = extractDeltaFromOpenAiChunk(json);
      if (upstreamErr) {
        writeSseEvent(res, { type: 'error', error: redactSecret(upstreamErr.slice(0, 500), apiKey) });
        res.end();
        return;
      }
      if (reasoning) {
        writeSseEvent(res, { type: 'reasoning', delta: reasoning });
      }
      const step = scanner.push(content);
      const done = scanner.finish();
      const textToEmit = step.newDelta + done.tailDelta;
      if (textToEmit) {
        writeSseEvent(res, { type: 'delta', delta: textToEmit });
      }
      writeSseEvent(res, {
        type: 'done',
        abortedBySentinel: done.hitSentinel,
        ...(capturedUsage ? { usage: capturedUsage } : {}),
      });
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
    let rawFallbackBuf = '';
    let sawAnySseData = false;
    let streamDone = false;
    let streamError = null;

    const processLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith('data:')) return;
      sawAnySseData = true;
      const dataStr = trimmed.slice(5).trim();
      if (!dataStr) return;
      if (dataStr === '[DONE]') {
        streamDone = true;
        return;
      }
      let parsedChunk;
      try {
        parsedChunk = JSON.parse(dataStr);
      } catch {
        return;
      }
      const chunkUsage = extractUsageFromChunk(parsedChunk);
      if (chunkUsage) {
        capturedUsage = mergeTokenUsage(capturedUsage, chunkUsage);
      }
      const { content, reasoning, error: chunkErr } = extractDeltaFromOpenAiChunk(parsedChunk);
      if (chunkErr) {
        streamError = redactSecret(chunkErr.slice(0, 500), apiKey);
        streamDone = true;
        return;
      }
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
          streamDone = true;
          controller.abort('LCA_SENTINEL_HIT');
        }
      }
    };

    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        const tailDecoded = decoder.decode();
        if (tailDecoded) {
          sseBuffer += tailDecoded;
          if (!sawAnySseData && rawFallbackBuf.length < 262_144) {
            rawFallbackBuf += tailDecoded;
          }
        }
        if (sseBuffer.trim()) {
          for (const tailLine of sseBuffer.split(/\r?\n/)) {
            processLine(tailLine);
            if (streamDone) break;
          }
        }
        break;
      }
      const decoded = decoder.decode(value, { stream: true });
      sseBuffer += decoded;
      if (!sawAnySseData && rawFallbackBuf.length < 262_144) {
        rawFallbackBuf += decoded;
      }

      const lines = sseBuffer.split(/\r?\n/);
      sseBuffer = lines.pop() || '';

      for (const line of lines) {
        processLine(line);
        if (streamDone) break;
      }

      if (streamDone) {
        await reader.cancel().catch(() => {});
        break;
      }
    }

    // Fallback when a proxy sends non-streaming JSON with text/plain or text/event-stream content-type
    if (!sawAnySseData && !streamError && rawFallbackBuf.trim().startsWith('{')) {
      try {
        const fallbackJson = JSON.parse(rawFallbackBuf.trim());
        capturedUsage = mergeTokenUsage(capturedUsage, extractUsageFromChunk(fallbackJson));
        const { content, reasoning, error: fbErr } = extractDeltaFromOpenAiChunk(fallbackJson);
        if (fbErr) {
          streamError = redactSecret(fbErr.slice(0, 500), apiKey);
        } else {
          if (reasoning) writeSseEvent(res, { type: 'reasoning', delta: reasoning });
          if (content) {
            const scan = scanner.push(content);
            if (scan.newDelta) writeSseEvent(res, { type: 'delta', delta: scan.newDelta });
            if (scan.hitSentinel) abortedBySentinel = true;
          }
        }
      } catch {
        // Not valid JSON; proceed to emit done
      }
    }

    if (streamError) {
      writeSseEvent(res, { type: 'error', error: streamError });
      res.end();
      return;
    }

    const finished = scanner.finish();
    if (finished.tailDelta) {
      writeSseEvent(res, { type: 'delta', delta: finished.tailDelta });
    }
    writeSseEvent(res, {
      type: 'done',
      abortedBySentinel: abortedBySentinel || finished.hitSentinel,
      ...(capturedUsage ? { usage: capturedUsage } : {}),
    });
    res.end();
  } catch (error) {
    if (abortedBySentinel || controller.signal.reason === 'LCA_SENTINEL_HIT') {
      const finished = scanner.finish();
      if (finished.tailDelta) {
        writeSseEvent(res, { type: 'delta', delta: finished.tailDelta });
      }
      writeSseEvent(res, {
        type: 'done',
        abortedBySentinel: true,
        ...(capturedUsage ? { usage: capturedUsage } : {}),
      });
      res.end();
      return;
    }
    if (controller.signal.aborted) {
      if (!res.writableEnded) res.end();
      return;
    }
    if (error instanceof WorkspaceError) {
      writeSseEvent(res, {
        type: 'error',
        status: error.statusCode,
        code: error.code,
        error: redactSecret(error.message, apiKey),
      });
      res.end();
      return;
    }
    const safeMsg = redactSecret(error?.message || '自定义 API 请求失败', apiKey);
    writeSseEvent(res, { type: 'error', error: safeMsg });
    res.end();
  } finally {
    removeListenerSafe(res, 'close', onClientClose);
    removeListenerSafe(req, 'aborted', onReqAborted);
    activeControllers.delete(controller);
  }
}
