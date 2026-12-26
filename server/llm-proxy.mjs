import { PROTOCOL_MARKERS, createSentinelScanner } from '../shared/tool-protocol.js';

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
  const str = String(text || '');
  if (!secret || secret.length < 4) return str;
  return str.split(secret).join('[REDACTED]');
}

function resolveChatCompletionsEndpoint(baseUrl) {
  let parsed;
  try {
    parsed = new URL(String(baseUrl || '').trim());
  } catch {
    throw new Error('自定义 API 地址格式无效，请检查 Base URL。');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('自定义 API 地址仅支持 http:// 或 https:// 协议。');
  }

  const trimmedPath = parsed.pathname.replace(/\/+$/, '');
  if (trimmedPath.endsWith('/chat/completions')) {
    return parsed.toString();
  }
  parsed.pathname = `${trimmedPath}/chat/completions`;
  return parsed.toString();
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
  };

  if (typeof body.temperature === 'number' && Number.isFinite(body.temperature)) {
    upstreamPayload.temperature = body.temperature;
  }
  if (typeof body.topP === 'number' && Number.isFinite(body.topP)) {
    upstreamPayload.top_p = body.topP;
  }
  if (typeof body.maxTokens === 'number' && Number.isFinite(body.maxTokens) && body.maxTokens > 0) {
    upstreamPayload.max_tokens = Math.floor(body.maxTokens);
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
