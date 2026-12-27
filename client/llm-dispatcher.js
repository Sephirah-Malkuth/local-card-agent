import {
  API_BASE,
  CHANNEL_MODES,
  DEFAULT_LIMITS,
  formatReasoningEffortUnsupportedHint,
  mergeTokenUsage,
  normalizeTokenUsage,
  pickExplicitLlmParams,
} from '../shared/constants.js';
import { PROTOCOL_MARKERS, createSentinelScanner } from '../shared/tool-protocol.js';
import { buildSseSkeleton } from './diagnostics.js';
import { buildStGeneratePayload, getRequestHeadersSafe } from './st-bridge.js';

/**
 * Simple async concurrency semaphore (used to enforce serial=1 on ST channel
 * and default=2 on custom independent API channel).
 */
export function createConcurrencyLimiter(maxConcurrent = 1) {
  let limit = Math.max(1, Number(maxConcurrent) || 1);
  let active = 0;
  const queue = [];

  function setLimit(nextLimit) {
    limit = Math.max(1, Number(nextLimit) || 1);
    drain();
  }

  function drain() {
    while (active < limit && queue.length > 0) {
      const next = queue.shift();
      if (next.cancelled) continue;
      active += 1;
      next.wake();
    }
  }

  async function run(fn, signal = null) {
    if (signal?.aborted) {
      throw new DOMException('请求已取消', 'AbortError');
    }
    if (active >= limit) {
      await new Promise((resolve, reject) => {
        const entry = {
          cancelled: false,
          wake: () => {
            signal?.removeEventListener?.('abort', onAbort);
            resolve();
          },
        };
        const onAbort = () => {
          entry.cancelled = true;
          const idx = queue.indexOf(entry);
          if (idx >= 0) queue.splice(idx, 1);
          reject(new DOMException('请求已取消', 'AbortError'));
        };
        signal?.addEventListener?.('abort', onAbort, { once: true });
        queue.push(entry);
      });
    } else {
      active += 1;
    }
    try {
      return await fn();
    } finally {
      active -= 1;
      drain();
    }
  }

  return {
    run,
    setLimit,
    getActiveCount: () => active,
    getPendingCount: () => queue.length,
  };
}

/**
 * Extracts normalized upstream token usage across LCA proxy, OpenAI, Anthropic, and Gemini SSE payloads.
 */
export function extractUsageFromSsePayload(obj) {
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

/**
 * Extracts text/reasoning deltas across OpenAI, Anthropic, Gemini, ST, and LCA proxy SSE payloads.
 */
export function extractSsePayloadDelta(obj) {
  if (!obj || typeof obj !== 'object') {
    return { content: '', reasoning: '', done: false, error: null, errorCode: null, suggestedReasoningEffort: null, abortedBySentinel: false, usage: null };
  }
  const usage = extractUsageFromSsePayload(obj);

  // LCA custom proxy normalized format
  if (obj.type === 'delta') {
    return { content: String(obj.delta || ''), reasoning: '', done: false, error: null, errorCode: null, suggestedReasoningEffort: null, abortedBySentinel: false, usage };
  }
  if (obj.type === 'reasoning') {
    return { content: '', reasoning: String(obj.delta || ''), done: false, error: null, errorCode: null, suggestedReasoningEffort: null, abortedBySentinel: false, usage };
  }
  if (obj.type === 'usage') {
    return { content: '', reasoning: '', done: false, error: null, errorCode: null, suggestedReasoningEffort: null, abortedBySentinel: false, usage };
  }
  if (obj.type === 'done') {
    return { content: '', reasoning: '', done: true, error: null, errorCode: null, suggestedReasoningEffort: null, abortedBySentinel: Boolean(obj.abortedBySentinel), usage };
  }
  if (obj.type === 'error') {
    const errMsg = typeof obj.error === 'string'
      ? obj.error
      : (obj.error?.message || (obj.error && typeof obj.error === 'object' ? JSON.stringify(obj.error) : '上游错误'));
    return {
      content: '',
      reasoning: '',
      done: true,
      error: String(errMsg || '上游错误'),
      errorCode: obj.code ? String(obj.code) : (obj.error?.type ? String(obj.error.type) : null),
      suggestedReasoningEffort: obj.suggestedReasoningEffort ? String(obj.suggestedReasoningEffort) : null,
      alternateReasoningEffort: obj.alternateReasoningEffort ? String(obj.alternateReasoningEffort) : null,
      failedReasoningEffort: obj.failedReasoningEffort ? String(obj.failedReasoningEffort) : null,
      abortedBySentinel: false,
      usage,
    };
  }

  // OpenAI / OpenRouter / DeepSeek / Custom / ST normalized SSE
  if (Array.isArray(obj.choices) && obj.choices.length > 0) {
    const choice = obj.choices[0];
    const delta = choice.delta || choice.message || {};
    let content = '';
    let reasoning = '';
    if (typeof delta.content === 'string') {
      content = delta.content;
    } else if (Array.isArray(delta.content)) {
      for (const p of delta.content) {
        if (!p || typeof p !== 'object') continue;
        const txt = typeof p.text === 'string'
          ? p.text
          : (typeof p.thinking === 'string' ? p.thinking : '');
        if (!txt) continue;
        if (p.thought || p.type === 'thinking' || p.type === 'reasoning') {
          reasoning += txt;
        } else {
          content += txt;
        }
      }
    } else if (typeof choice.text === 'string') {
      content = choice.text;
    }
    const directReasoning = typeof delta.reasoning_content === 'string'
      ? delta.reasoning_content
      : (typeof delta.reasoning === 'string'
        ? delta.reasoning
        : (typeof delta.thinking === 'string'
          ? delta.thinking
          : (typeof delta.thought === 'string'
            ? delta.thought
            : (typeof choice.reasoning_content === 'string'
              ? choice.reasoning_content
              : (typeof choice.reasoning === 'string' ? choice.reasoning : '')))));
    if (directReasoning) {
      reasoning += directReasoning;
    }
    return { content, reasoning, done: false, error: null, errorCode: null, suggestedReasoningEffort: null, abortedBySentinel: false, usage };
  }

  // Anthropic SSE
  if (obj.type === 'content_block_delta' && obj.delta) {
    if (obj.delta.type === 'text_delta') {
      return { content: String(obj.delta.text || ''), reasoning: '', done: false, error: null, errorCode: null, suggestedReasoningEffort: null, abortedBySentinel: false, usage };
    }
    if (obj.delta.type === 'thinking_delta') {
      return { content: '', reasoning: String(obj.delta.thinking || ''), done: false, error: null, errorCode: null, suggestedReasoningEffort: null, abortedBySentinel: false, usage };
    }
  }
  if (Array.isArray(obj.content)) {
    let text = '';
    let reasoning = '';
    for (const part of obj.content) {
      if (!part || typeof part !== 'object') continue;
      if (part.type === 'text' && typeof part.text === 'string') {
        text += part.text;
      } else if (part.type === 'thinking') {
        const th = typeof part.thinking === 'string' ? part.thinking : (typeof part.text === 'string' ? part.text : '');
        if (th) reasoning += th;
      }
    }
    if (text || reasoning) {
      return { content: text, reasoning, done: false, error: null, errorCode: null, suggestedReasoningEffort: null, abortedBySentinel: false, usage };
    }
  }

  // Gemini / MakerSuite SSE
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
      return { content, reasoning, done: false, error: null, errorCode: null, suggestedReasoningEffort: null, abortedBySentinel: false, usage };
    }
  }

  if (obj.error) {
    const msg = typeof obj.error === 'string' ? obj.error : (obj.error.message || JSON.stringify(obj.error));
    return { content: '', reasoning: '', done: true, error: msg, errorCode: null, suggestedReasoningEffort: null, abortedBySentinel: false, usage };
  }

  return { content: '', reasoning: '', done: false, error: null, errorCode: null, suggestedReasoningEffort: null, abortedBySentinel: false, usage };
}

function makeUpstreamError(
  message,
  {
    code = null,
    suggestedReasoningEffort = null,
    alternateReasoningEffort = null,
    failedReasoningEffort = null,
    status = null,
  } = {},
) {
  const err = new Error(message);
  if (code) err.code = code;
  if (suggestedReasoningEffort) err.suggestedReasoningEffort = suggestedReasoningEffort;
  if (alternateReasoningEffort) err.alternateReasoningEffort = alternateReasoningEffort;
  if (failedReasoningEffort) err.failedReasoningEffort = failedReasoningEffort;
  if (status) err.status = status;
  return err;
}

/**
 * Consumes an HTTP Response (SSE or JSON fallback) with real-time sentinel abort protection
 * and multi-vendor upstream token usage extraction.
 */
async function consumeStreamResponse(response, internalController, { onDelta, onReasoning, onSseFrameSample }) {
  const scanner = createSentinelScanner(PROTOCOL_MARKERS.WAIT_TOOL_SENTINEL);
  let fullReasoning = '';
  let abortedBySentinel = false;
  let capturedUsage = null;
  let sampledFrames = 0;
  let chunkCount = 0;

  const contentType = String(response.headers?.get?.('content-type') || '').toLowerCase();

  // Non-streaming JSON fallback
  if (contentType.includes('application/json')) {
    const json = await response.json();
    if (onSseFrameSample && sampledFrames < 2) {
      sampledFrames += 1;
      onSseFrameSample(buildSseSkeleton(json));
    }
    const extracted = extractSsePayloadDelta(json);
    if (extracted.usage) {
      capturedUsage = mergeTokenUsage(capturedUsage, extracted.usage);
    }
    if (extracted.error) {
      throw makeUpstreamError(extracted.error, {
        code: extracted.errorCode,
        suggestedReasoningEffort: extracted.suggestedReasoningEffort,
        alternateReasoningEffort: extracted.alternateReasoningEffort,
        failedReasoningEffort: extracted.failedReasoningEffort,
      });
    }
    if (extracted.reasoning) {
      fullReasoning += extracted.reasoning;
      onReasoning?.(extracted.reasoning, fullReasoning);
    }
    const pushRes = scanner.push(extracted.content);
    const fin = scanner.finish();
    const text = fin.fullText;
    if (pushRes.newDelta || fin.tailDelta) {
      onDelta?.(pushRes.newDelta + fin.tailDelta, text);
    }
    return {
      text,
      reasoning: fullReasoning,
      abortedBySentinel: fin.hitSentinel,
      usage: capturedUsage,
      chunkCount: 1,
    };
  }

  if (!response.body || typeof response.body.getReader !== 'function') {
    const rawText = await response.text();
    const pushRes = scanner.push(rawText);
    const fin = scanner.finish();
    if (pushRes.newDelta || fin.tailDelta) {
      onDelta?.(pushRes.newDelta + fin.tailDelta, fin.fullText);
    }
    return { text: fin.fullText, reasoning: '', abortedBySentinel: fin.hitSentinel, usage: null };
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let sseBuffer = '';
  let rawFallbackBuf = '';
  let sawAnySseData = false;
  let streamDone = false;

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

    let parsed;
    try {
      parsed = JSON.parse(dataStr);
    } catch {
      return;
    }
    chunkCount += 1;

    if (onSseFrameSample && sampledFrames < 2) {
      sampledFrames += 1;
      onSseFrameSample(buildSseSkeleton(parsed));
    }

    const extracted = extractSsePayloadDelta(parsed);
    if (extracted.usage) {
      capturedUsage = mergeTokenUsage(capturedUsage, extracted.usage);
    }
    if (extracted.error) {
      throw makeUpstreamError(extracted.error, {
        code: extracted.errorCode,
        suggestedReasoningEffort: extracted.suggestedReasoningEffort,
        alternateReasoningEffort: extracted.alternateReasoningEffort,
        failedReasoningEffort: extracted.failedReasoningEffort,
      });
    }
    if (extracted.reasoning) {
      fullReasoning += extracted.reasoning;
      onReasoning?.(extracted.reasoning, fullReasoning);
    }
    if (extracted.content) {
      const scan = scanner.push(extracted.content);
      if (scan.newDelta) {
        onDelta?.(scan.newDelta, scan.cleanSoFar);
      }
      if (scan.hitSentinel) {
        abortedBySentinel = true;
        internalController.abort('LCA_SENTINEL_HIT');
        streamDone = true;
        return;
      }
    }
    if (extracted.done) {
      if (extracted.abortedBySentinel) {
        abortedBySentinel = true;
      }
      streamDone = true;
    }
  };

  try {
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
      const chunkStr = decoder.decode(value, { stream: true });
      sseBuffer += chunkStr;
      if (!sawAnySseData && rawFallbackBuf.length < 262_144) {
        rawFallbackBuf += chunkStr;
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
  } catch (error) {
    if (!abortedBySentinel && internalController.signal.reason !== 'LCA_SENTINEL_HIT') {
      throw error;
    }
    abortedBySentinel = true;
  }

  // Fallback when a proxy sends non-streaming JSON without application/json content-type
  if (!sawAnySseData && rawFallbackBuf.trim().startsWith('{')) {
    let fallbackJson = null;
    try {
      fallbackJson = JSON.parse(rawFallbackBuf.trim());
    } catch {
      fallbackJson = null;
    }
    if (fallbackJson) {
      if (onSseFrameSample && sampledFrames < 2) {
        sampledFrames += 1;
        onSseFrameSample(buildSseSkeleton(fallbackJson));
      }
      const extracted = extractSsePayloadDelta(fallbackJson);
      if (extracted.usage) {
        capturedUsage = mergeTokenUsage(capturedUsage, extracted.usage);
      }
      if (extracted.error) {
        throw makeUpstreamError(extracted.error, {
          code: extracted.errorCode,
          suggestedReasoningEffort: extracted.suggestedReasoningEffort,
          alternateReasoningEffort: extracted.alternateReasoningEffort,
          failedReasoningEffort: extracted.failedReasoningEffort,
        });
      }
      if (extracted.reasoning) {
        fullReasoning += extracted.reasoning;
        onReasoning?.(extracted.reasoning, fullReasoning);
      }
      if (extracted.content) {
        const scan = scanner.push(extracted.content);
        if (scan.newDelta) onDelta?.(scan.newDelta, scan.cleanSoFar);
        if (scan.hitSentinel) abortedBySentinel = true;
      }
    }
  }

  const finished = scanner.finish();
  if (finished.tailDelta) {
    onDelta?.(finished.tailDelta, finished.fullText);
  }

  return {
    text: finished.fullText,
    reasoning: fullReasoning,
    abortedBySentinel: abortedBySentinel || finished.hitSentinel,
    usage: capturedUsage,
    chunkCount,
  };
}

/**
 * Unified LLM dispatcher supporting both ST-compatible window.fetch channel
 * and custom independent API Server Plugin proxy channel.
 * Designed so Phase 3 sub-agents reuse the exact same scheduler & concurrency limits.
 */
export function createLlmDispatcher({ fetchImpl, customConcurrency, diagnostics } = {}) {
  const stLimiter = createConcurrencyLimiter(DEFAULT_LIMITS.ST_CHANNEL_CONCURRENCY);
  const customLimiter = createConcurrencyLimiter(
    customConcurrency || DEFAULT_LIMITS.CUSTOM_CHANNEL_CONCURRENCY,
  );

  function getFetch() {
    if (typeof fetchImpl === 'function') return fetchImpl;
    // IMPORTANT: invoke globalThis.fetch (`window.fetch`) directly so ST browser-level
    // jailbreak extensions wrapping `window.fetch` naturally intercept ST-channel calls.
    return (...args) => globalThis.fetch(...args);
  }

  async function runCompletion({
    channel = CHANNEL_MODES.ST,
    profile = null,
    stProfile = null,
    stParams = null,
    stModelOverride = '',
    messages = [],
    onDelta,
    onReasoning,
    signal: externalSignal,
  }) {
    const limiter = channel === CHANNEL_MODES.CUSTOM ? customLimiter : stLimiter;

    return limiter.run(async () => {
      if (externalSignal?.aborted) {
        const abortErr = new DOMException('请求已取消', 'AbortError');
        throw abortErr;
      }

      const startedAt = Date.now();
      const endpoint = channel === CHANNEL_MODES.CUSTOM
        ? `${API_BASE}/llm/stream`
        : '/api/backends/chat-completions/generate';
      const sseFrames = [];
      let respStatus = null;
      let respContentType = '';
      let requestedReasoningEffort = '';
      let requestedModel = '';
      let requestedIncludeReasoning = undefined;

      const internalController = new AbortController();
      const onExternalAbort = () => {
        internalController.abort(externalSignal?.reason || 'USER_ABORT');
      };
      externalSignal?.addEventListener?.('abort', onExternalAbort, { once: true });

      try {
        const doFetch = getFetch();
        let response;

        if (channel === CHANNEL_MODES.CUSTOM) {
          if (!profile || !profile.baseUrl || !profile.model) {
            throw new Error('请先在设置面板中配置完整的自定义 API（Base URL 与模型名）。');
          }
          const explicitParams = pickExplicitLlmParams(
            profile.params && typeof profile.params === 'object' ? profile.params : profile,
          );
          requestedReasoningEffort = explicitParams.reasoningEffort || '';
          requestedModel = String(profile.model || '');
          const customBody = {
            baseUrl: profile.baseUrl,
            apiKey: profile.apiKey || '',
            model: profile.model,
            messages,
            ...explicitParams,
          };
          response = await doFetch(endpoint, {
            method: 'POST',
            headers: getRequestHeadersSafe(),
            body: JSON.stringify(customBody),
            signal: internalController.signal,
          });
        } else if (channel === CHANNEL_MODES.ST_PROFILE) {
          if (!stProfile || !stProfile.source) {
            throw new Error('未找到所选的酒馆连接配置（可能已在酒馆「插头」中被删除），请在设置中重新选择或切回「跟随酒馆当前 API」。');
          }
          // Native ST Connection Profile passthrough: dispatches through window.fetch('/api/backends/chat-completions/generate')
          // with that profile's own secret_id / custom_auth / api-url / proxy preset, passing through 双马尾 interceptors
          // while NEVER mutating SillyTavern's global connection settings.
          const stOverrides = {
            ...(stProfile.params && typeof stProfile.params === 'object' ? stProfile.params : {}),
            ...(stProfile.modelOverride ? { stModelOverride: stProfile.modelOverride } : {}),
            connectionProfile: stProfile,
          };
          requestedReasoningEffort = pickExplicitLlmParams(stOverrides).reasoningEffort || '';
          const payload = buildStGeneratePayload(messages, stOverrides);
          requestedModel = String(payload.model || stProfile.effectiveModel || stProfile.model || stProfile.source || '');
          requestedIncludeReasoning = typeof payload.include_reasoning === 'boolean'
            ? payload.include_reasoning
            : undefined;
          response = await doFetch(endpoint, {
            method: 'POST',
            headers: getRequestHeadersSafe(),
            body: JSON.stringify(payload),
            signal: internalController.signal,
          });
        } else {
          // ST-compatible channel (follow ST active settings): strictly NO dryRun, NO type:'quiet',
          // NO body.tools, and NO default inference overrides unless explicitly set by user.
          const stOverrides = {
            ...(stParams || {}),
            ...(stModelOverride ? { stModelOverride } : {}),
          };
          requestedReasoningEffort = pickExplicitLlmParams(stOverrides).reasoningEffort || '';
          const payload = buildStGeneratePayload(messages, stOverrides);
          requestedModel = String(payload.model || '');
          requestedIncludeReasoning = typeof payload.include_reasoning === 'boolean'
            ? payload.include_reasoning
            : undefined;
          response = await doFetch(endpoint, {
            method: 'POST',
            headers: getRequestHeadersSafe(),
            body: JSON.stringify(payload),
            signal: internalController.signal,
          });
        }

        respStatus = response.status;
        respContentType = String(response.headers?.get?.('content-type') || '');

        if (!response.ok) {
          const errText = await response.text().catch(() => '');
          const effortCheck = formatReasoningEffortUnsupportedHint(
            response.status,
            errText,
            requestedReasoningEffort,
          );
          const baseMsg = `模型接口返回 HTTP ${response.status}${errText ? `：${errText.slice(0, 300)}` : ''}`;
          throw makeUpstreamError(
            effortCheck.isUnsupported ? `${baseMsg}\n${effortCheck.hint}` : baseMsg,
            {
              status: response.status,
              code: effortCheck.isUnsupported ? effortCheck.code : null,
              suggestedReasoningEffort: effortCheck.isUnsupported ? effortCheck.suggestedEffort : null,
              alternateReasoningEffort: effortCheck.isUnsupported ? effortCheck.alternateEffort : null,
              failedReasoningEffort: effortCheck.isUnsupported ? effortCheck.effort : null,
            },
          );
        }

        const result = await consumeStreamResponse(response, internalController, {
          onDelta,
          onReasoning,
          onSseFrameSample: (frame) => sseFrames.push(frame),
        });

        diagnostics?.recordRequest({
          channel,
          method: 'POST',
          endpoint,
          model: requestedModel,
          reasoningEffort: requestedReasoningEffort || null,
          includeReasoning: requestedIncludeReasoning,
          status: respStatus,
          contentType: respContentType,
          durationMs: Date.now() - startedAt,
          ok: true,
          abortedBySentinel: result.abortedBySentinel,
          streamChars: result.text?.length || 0,
          reasoningChars: result.reasoning?.length || 0,
          chunkCount: result.chunkCount || 0,
          usage: result.usage || null,
          sseFrames,
        });

        return result;
      } catch (error) {
        const abortedByUser = Boolean(externalSignal?.aborted);
        diagnostics?.recordRequest({
          channel,
          method: 'POST',
          endpoint,
          model: requestedModel,
          reasoningEffort: requestedReasoningEffort || null,
          includeReasoning: requestedIncludeReasoning,
          status: respStatus ?? error?.status ?? null,
          code: error?.code || null,
          contentType: respContentType,
          durationMs: Date.now() - startedAt,
          ok: false,
          abortedByUser,
          sseFrames,
          error: abortedByUser ? '用户手动停止' : (error?.message || String(error)),
        });
        if (!abortedByUser) {
          diagnostics?.recordError('llm-dispatcher', error);
        }
        throw error;
      } finally {
        externalSignal?.removeEventListener?.('abort', onExternalAbort);
      }
    }, externalSignal);
  }

  return {
    runCompletion,
    setCustomConcurrency: (n) => customLimiter.setLimit(
      Math.max(1, Math.min(DEFAULT_LIMITS.CUSTOM_CHANNEL_MAX_CONCURRENCY, Number(n) || 2)),
    ),
  };
}
