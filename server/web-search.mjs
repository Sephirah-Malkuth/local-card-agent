import { DEFAULT_LIMITS, WEB_SEARCH_AUTH_MODES } from '../shared/constants.js';
import { safeFetch } from './net-guard.mjs';
import { WorkspaceError } from './user-workspace.mjs';

const activeSearchControllers = new Set();

export function abortAllSearchRequests() {
  for (const ctrl of activeSearchControllers) {
    try {
      ctrl.abort('SERVER_EXIT');
    } catch {
      // ignore
    }
  }
  activeSearchControllers.clear();
}

const MAX_SEARCH_RESPONSE_BYTES = 512 * 1024;

function redactSearchSecret(text, secret) {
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

async function readResponseTextBounded(resp, maxBytes = MAX_SEARCH_RESPONSE_BYTES) {
  if (!resp.body || typeof resp.body.getReader !== 'function') {
    const raw = await resp.text().catch(() => '');
    return raw.slice(0, maxBytes);
  }
  const reader = resp.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
      const remain = maxBytes - total;
      if (remain <= 0) {
        await reader.cancel().catch(() => {});
        break;
      }
      if (buf.length > remain) {
        chunks.push(buf.subarray(0, remain));
        total += remain;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(buf);
      total += buf.length;
    }
  } finally {
    reader.releaseLock?.();
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseValidatedSearchUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw new WorkspaceError('搜索端点 URL 格式无效，请在设置中检查搜索引擎地址。', 400, 'INVALID_SEARCH_URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new WorkspaceError('搜索端点仅支持 http:// 或 https:// 协议。', 400, 'INVALID_SEARCH_URL');
  }
  return parsed;
}

function normalizeSearchResults(payload, maxResults) {
  let rawItems = [];
  if (Array.isArray(payload)) {
    rawItems = payload;
  } else if (Array.isArray(payload?.results)) {
    rawItems = payload.results;
  } else if (Array.isArray(payload?.organic)) {
    rawItems = payload.organic;
  } else if (Array.isArray(payload?.web?.results)) {
    rawItems = payload.web.results;
  } else if (Array.isArray(payload?.data)) {
    rawItems = payload.data;
  } else if (Array.isArray(payload?.items)) {
    rawItems = payload.items;
  }

  const normalized = [];
  for (const item of rawItems.slice(0, maxResults)) {
    if (!item || typeof item !== 'object') continue;
    const title = String(item.title ?? item.name ?? '').trim().slice(0, 200);
    const url = String(item.url ?? item.link ?? item.href ?? '').trim().slice(0, 300);
    const snippet = String(
      item.content ?? item.snippet ?? item.description ?? item.text ?? item.body ?? '',
    ).trim().slice(0, 1200);
    if (!title && !snippet && !url) continue;
    normalized.push({ title, url, snippet });
  }

  const answer = typeof payload?.answer === 'string' ? payload.answer.trim().slice(0, 1500) : '';
  return { answer, items: normalized };
}

function formatTruncatedOutput({ query, answer, items, fallbackRawText }) {
  const parts = [`搜索关键词：${query}`];
  if (answer) {
    parts.push(`摘要：${answer}`);
  }
  if (items.length > 0) {
    items.forEach((item, idx) => {
      parts.push(`${idx + 1}. ${item.title || '(无标题)'}${item.url ? ` (${item.url})` : ''}\n   ${item.snippet || ''}`);
    });
  } else if (fallbackRawText) {
    parts.push(fallbackRawText);
  } else {
    parts.push('（未返回匹配的搜索结果）');
  }

  const fullText = parts.join('\n\n');
  const maxChars = DEFAULT_LIMITS.WEB_SEARCH_MAX_CHARS;
  if (fullText.length > maxChars) {
    return {
      text: `${fullText.slice(0, maxChars)}\n\n...[搜索结果已按安全上限截断，共 ${fullText.length} 字符]`,
      truncated: true,
    };
  }
  return { text: fullText, truncated: false };
}

const ALLOWED_AUTH_MODES = new Set(Object.values(WEB_SEARCH_AUTH_MODES));

function resolveSearchAuthMode(rawMode) {
  if (rawMode === undefined || rawMode === null || String(rawMode).trim() === '') {
    return WEB_SEARCH_AUTH_MODES.BEARER;
  }
  const normalized = String(rawMode).trim().toLowerCase();
  if (!ALLOWED_AUTH_MODES.has(normalized)) {
    throw new WorkspaceError(
      `不支持的搜索密钥传递方式："${rawMode}"（仅支持 bearer / x-api-key / body）。`,
      400,
      'INVALID_SEARCH_AUTH_MODE',
    );
  }
  return normalized;
}

/**
 * Executes an opt-in user-configured web search request via transient in-memory apiKey.
 * Strict redlines:
 * - apiKey is NEVER written to disk and NEVER logged.
 * - apiKey is sent via ONE explicit authMode channel (bearer / x-api-key / body) only.
 * - All outbound targets & redirect hops pass `safeFetch` SSRF validation.
 * - All errors are redacted before returning to client.
 * - Response content is strictly truncated to WEB_SEARCH_MAX_CHARS (8000) to avoid context blowup.
 */
export async function executeWebSearchProxy(
  body = {},
  { fetchImpl = globalThis.fetch, lookupImpl, policy, allowlist } = {},
) {
  const endpointUrl = String(body.endpointUrl || '').trim();
  const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
  const query = String(body.query || '').trim();
  const method = String(body.method || 'POST').trim().toUpperCase() === 'GET' ? 'GET' : 'POST';
  const authMode = resolveSearchAuthMode(body.authMode);
  const queryParam = String(body.queryParam || 'q').trim() || 'q';
  const maxResults = Math.max(
    1,
    Math.min(DEFAULT_LIMITS.WEB_SEARCH_MAX_RESULTS, Number(body.maxResults) || DEFAULT_LIMITS.WEB_SEARCH_DEFAULT_RESULTS),
  );

  if (!endpointUrl) {
    throw new WorkspaceError('请先在设置中配置搜索引擎 URL。', 400, 'MISSING_SEARCH_URL');
  }
  if (!query) {
    throw new WorkspaceError('web_search 缺少搜索关键词 query。', 400, 'EMPTY_QUERY');
  }

  const parsedUrl = parseValidatedSearchUrl(endpointUrl);

  const headers = {
    Accept: 'application/json, text/plain;q=0.9',
  };

  let targetUrl = parsedUrl.toString();
  const fetchOpts = { method, headers };
  const hasQueryPlaceholder = /(?:\{query\}|%7bquery%7d)/i.test(targetUrl);
  const effectiveMethod = method === 'GET' || hasQueryPlaceholder ? 'GET' : 'POST';

  if (effectiveMethod === 'GET' && authMode === WEB_SEARCH_AUTH_MODES.BODY && apiKey) {
    throw new WorkspaceError(
      '搜索密钥传递方式 "body" 仅适用于 POST JSON 请求；当前为 GET 请求（或包含 {query} 模板），请改选 Bearer Header 或 X-API-Key Header。',
      400,
      'INVALID_SEARCH_AUTH_MODE',
    );
  }

  if (apiKey) {
    if (authMode === WEB_SEARCH_AUTH_MODES.BEARER) {
      headers.Authorization = `Bearer ${apiKey}`;
    } else if (authMode === WEB_SEARCH_AUTH_MODES.X_API_KEY) {
      headers['X-API-Key'] = apiKey;
    }
  }

  if (effectiveMethod === 'GET') {
    if (hasQueryPlaceholder) {
      targetUrl = targetUrl.replace(/(?:\{query\}|%7bquery%7d)/gi, encodeURIComponent(query));
    } else {
      parsedUrl.searchParams.set(queryParam, query);
      targetUrl = parsedUrl.toString();
    }
    fetchOpts.method = 'GET';
  } else {
    headers['Content-Type'] = 'application/json';
    fetchOpts.body = JSON.stringify({
      query,
      max_results: maxResults,
      ...(apiKey && authMode === WEB_SEARCH_AUTH_MODES.BODY ? { api_key: apiKey } : {}),
    });
  }

  const controller = new AbortController();
  activeSearchControllers.add(controller);
  const timer = setTimeout(() => {
    if (!controller.signal.aborted) {
      controller.abort('WEB_SEARCH_TIMEOUT');
    }
  }, DEFAULT_LIMITS.WEB_SEARCH_TIMEOUT_MS);
  fetchOpts.signal = controller.signal;

  try {
    const resp = await safeFetch(targetUrl, fetchOpts, {
      fetchImpl,
      lookupImpl,
      policy,
      allowlist,
    });
    const rawText = await readResponseTextBounded(resp, MAX_SEARCH_RESPONSE_BYTES);

    if (!resp.ok) {
      const safeErr = redactSearchSecret(rawText.slice(0, 300), apiKey);
      throw new WorkspaceError(
        `搜索接口返回 HTTP ${resp.status}${safeErr ? `：${safeErr}` : ''}`,
        resp.status >= 400 && resp.status < 600 ? resp.status : 502,
        'WEB_SEARCH_UPSTREAM_ERROR',
      );
    }

    let parsedJson = null;
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      parsedJson = null;
    }

    const { answer, items } = parsedJson ? normalizeSearchResults(parsedJson, maxResults) : { answer: '', items: [] };
    const safeAnswer = redactSearchSecret(answer, apiKey);
    const safeItems = items.map((it) => ({
      title: redactSearchSecret(it.title, apiKey),
      url: redactSearchSecret(it.url, apiKey),
      snippet: redactSearchSecret(it.snippet, apiKey),
    }));
    const formatted = formatTruncatedOutput({
      query,
      answer: safeAnswer,
      items: safeItems,
      fallbackRawText: parsedJson ? '' : redactSearchSecret(rawText.slice(0, DEFAULT_LIMITS.WEB_SEARCH_MAX_CHARS), apiKey),
    });

    return {
      ok: true,
      query,
      resultCount: safeItems.length,
      truncated: formatted.truncated,
      results: safeItems,
      text: redactSearchSecret(formatted.text, apiKey),
    };
  } catch (error) {
    if (error instanceof WorkspaceError) throw error;
    if (controller.signal.aborted && controller.signal.reason === 'WEB_SEARCH_TIMEOUT') {
      throw new WorkspaceError('联网搜索超时（15 秒），请检查搜索引擎地址或网络。', 504, 'WEB_SEARCH_TIMEOUT');
    }
    const safeMsg = redactSearchSecret(error?.message || '联网搜索请求失败', apiKey);
    throw new WorkspaceError(`联网搜索失败：${safeMsg}`, 502, 'WEB_SEARCH_ERROR');
  } finally {
    clearTimeout(timer);
    activeSearchControllers.delete(controller);
  }
}
