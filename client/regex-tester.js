import { DEFAULT_LIMITS } from '../shared/constants.js';

const VALID_REGEX_FLAG_RE = /^[dgimsuvy]*$/;

function utf8ByteLength(text) {
  const s = String(text ?? '');
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(s).length;
  }
  return s.length * 2;
}

/**
 * Parses either a SillyTavern regex literal (`/pattern/flags`) or raw pattern + optional flags.
 * Strictly validates flags and syntax without ever executing the regex on the main thread.
 */
export function parseRegexInput(rawFindRegex, explicitFlags = '') {
  const raw = String(rawFindRegex ?? '');
  if (!raw) {
    return { ok: false, code: 'EMPTY_REGEX', error: 'find_regex 不能为空。' };
  }

  let pattern = raw;
  let literalFlags = '';

  // Support ST `/pattern/flags` literal form (handling escaped `\/` inside the pattern)
  if (raw.startsWith('/')) {
    let lastUnescapedSlash = -1;
    for (let i = raw.length - 1; i >= 1; i -= 1) {
      if (raw[i] === '/') {
        let backslashes = 0;
        for (let b = i - 1; b >= 1 && raw[b] === '\\'; b -= 1) {
          backslashes += 1;
        }
        if (backslashes % 2 === 0) {
          lastUnescapedSlash = i;
          break;
        }
      }
    }
    if (lastUnescapedSlash > 0) {
      const candidateFlags = raw.slice(lastUnescapedSlash + 1);
      if (/^[a-zA-Z]*$/.test(candidateFlags)) {
        pattern = raw.slice(1, lastUnescapedSlash);
        literalFlags = candidateFlags;
      }
    }
  }

  const trimmedExplicit = String(explicitFlags ?? '').trim();
  const rawFlags = trimmedExplicit !== '' ? trimmedExplicit : literalFlags;

  if (!VALID_REGEX_FLAG_RE.test(rawFlags)) {
    return {
      ok: false,
      code: 'INVALID_REGEX_FLAGS',
      error: `正则表达式标志包含非法字符："${rawFlags}"（仅允许 d, g, i, m, s, u, v, y）。`,
    };
  }

  const seenFlags = new Set();
  for (const ch of rawFlags) {
    if (seenFlags.has(ch)) {
      return {
        ok: false,
        code: 'INVALID_REGEX_FLAGS',
        error: `正则表达式标志包含重复字符："${ch}"。`,
      };
    }
    seenFlags.add(ch);
  }

  // Compile-only syntax check (no execution on main thread)
  try {
    // eslint-disable-next-line no-new
    new RegExp(pattern, rawFlags);
  } catch (err) {
    return {
      ok: false,
      code: 'INVALID_REGEX_SYNTAX',
      error: `正则表达式语法错误：${err?.message || String(err)}`,
    };
  }

  return { ok: true, pattern, flags: rawFlags };
}

/**
 * Self-contained ephemeral Web Worker script source.
 * Protects against zero-width match infinite loops (e.g. start-of-line anchors or optional patterns)
 * and caps match list & output size.
 */
export function buildRegexWorkerSource() {
  return `
self.onmessage = function (ev) {
  var started = Date.now();
  try {
    var data = ev.data || {};
    var pattern = String(data.pattern || '');
    var flags = String(data.flags || '');
    var sampleText = String(data.sampleText || '');
    var replaceString = typeof data.replaceString === 'string' ? data.replaceString : '';
    var maxMatches = Math.max(1, Math.min(50, Number(data.maxMatches) || 20));
    var maxOutputChars = Math.max(256, Number(data.maxOutputChars) || 16384);

    var re = new RegExp(pattern, flags);
    var isGlobalOrSticky = flags.indexOf('g') !== -1 || flags.indexOf('y') !== -1;
    var matches = [];
    var totalMatches = 0;

    if (isGlobalOrSticky) {
      var guardLimit = sampleText.length + 1024;
      var iter = 0;
      var m;
      while ((m = re.exec(sampleText)) !== null) {
        totalMatches += 1;
        if (matches.length < maxMatches) {
          matches.push({
            index: m.index,
            text: m[0].length > 500 ? (m[0].slice(0, 500) + '...') : m[0],
            groups: m.slice(1).map(function (g) {
              if (g === undefined) return null;
              return g.length > 300 ? (g.slice(0, 300) + '...') : g;
            }),
          });
        }
        // Defend against zero-width match infinite loops (e.g. /.*/g, /^/gm)
        if (m[0].length === 0) {
          if (re.lastIndex >= sampleText.length) break;
          re.lastIndex += 1;
        }
        iter += 1;
        if (iter > guardLimit) break;
      }
    } else {
      var single = re.exec(sampleText);
      if (single !== null) {
        totalMatches = 1;
        matches.push({
          index: single.index,
          text: single[0].length > 500 ? (single[0].slice(0, 500) + '...') : single[0],
          groups: single.slice(1).map(function (g) {
            if (g === undefined) return null;
            return g.length > 300 ? (g.slice(0, 300) + '...') : g;
          }),
        });
      }
    }

    var replaceRe = new RegExp(pattern, flags);
    var replacedFull = sampleText.replace(replaceRe, replaceString);
    var changed = replacedFull !== sampleText;
    var truncated = replacedFull.length > maxOutputChars;
    var replacedText = truncated
      ? (replacedFull.slice(0, maxOutputChars) + '\\n...[替换结果超过 ' + maxOutputChars + ' 字上限已截断]')
      : replacedFull;

    self.postMessage({
      ok: true,
      pattern: pattern,
      flags: flags,
      match_count: totalMatches,
      matches: matches,
      matches_truncated: totalMatches > matches.length,
      replaced_text: replacedText,
      changed: changed,
      truncated: truncated,
      duration_ms: Date.now() - started,
    });
  } catch (err) {
    self.postMessage({
      ok: false,
      code: 'REGEX_RUNTIME_ERROR',
      error: (err && err.message) ? String(err.message) : String(err),
      duration_ms: Date.now() - started,
    });
  }
};
`;
}

/**
 * Executes regex match & replace inside an ephemeral Blob Web Worker with:
 * - Hard 1000ms ReDoS timeout -> `worker.terminate()`
 * - Instant `AbortSignal` termination -> `worker.terminate()`
 * - Strict refusal to fall back onto the main thread when CSP/environment blocks Worker creation.
 */
export async function runRegexInSandboxWorker(
  {
    find_regex = '',
    replace_string = '',
    sample_text = '',
    flags = '',
    max_matches = DEFAULT_LIMITS.REGEX_TEST_DEFAULT_MAX_MATCHES,
  } = {},
  {
    timeoutMs = DEFAULT_LIMITS.REGEX_TEST_TIMEOUT_MS,
    signal = null,
    WorkerCtor = globalThis.Worker,
    BlobCtor = globalThis.Blob,
    URLCtor = globalThis.URL,
  } = {},
) {
  const startedAt = Date.now();
  if (signal?.aborted) {
    throw new DOMException('正则测试已中止', 'AbortError');
  }

  const parsed = parseRegexInput(find_regex, flags);
  if (!parsed.ok) {
    return {
      ok: false,
      code: parsed.code,
      error: parsed.error,
      duration_ms: Date.now() - startedAt,
    };
  }

  const sampleText = String(sample_text ?? '');
  const sampleBytes = utf8ByteLength(sampleText);
  if (sampleBytes > DEFAULT_LIMITS.REGEX_TEST_MAX_SAMPLE_BYTES) {
    return {
      ok: false,
      code: 'SAMPLE_TOO_LARGE',
      error: `测试样本文本超过 ${Math.round(DEFAULT_LIMITS.REGEX_TEST_MAX_SAMPLE_BYTES / 1024)}KB 上限（当前约 ${Math.ceil(sampleBytes / 1024)}KB），请精简样本后再测试。`,
      duration_ms: Date.now() - startedAt,
    };
  }

  const replaceString = typeof replace_string === 'string' ? replace_string : '';
  const maxMatches = Math.max(
    1,
    Math.min(DEFAULT_LIMITS.REGEX_TEST_MAX_MATCHES, Number(max_matches) || DEFAULT_LIMITS.REGEX_TEST_DEFAULT_MAX_MATCHES),
  );

  // HARD SECURITY RULE: NEVER fall back to main thread execution when Worker/Blob is unavailable or blocked by CSP.
  if (
    typeof WorkerCtor !== 'function'
    || typeof BlobCtor !== 'function'
    || typeof URLCtor?.createObjectURL !== 'function'
  ) {
    return {
      ok: false,
      code: 'WORKER_UNAVAILABLE',
      error: '当前环境不支持 Blob Web Worker，为防止 ReDoS 卡死酒馆主线程已拒绝在主线程执行正则测试。',
      duration_ms: Date.now() - startedAt,
    };
  }

  let blobUrl = '';
  let worker = null;
  try {
    const blob = new BlobCtor([buildRegexWorkerSource()], { type: 'application/javascript' });
    blobUrl = URLCtor.createObjectURL(blob);
    worker = new WorkerCtor(blobUrl);
  } catch (err) {
    if (blobUrl) {
      try { URLCtor.revokeObjectURL?.(blobUrl); } catch { /* ignore */ }
    }
    return {
      ok: false,
      code: 'WORKER_UNAVAILABLE',
      error: `无法创建沙盒 Web Worker（可能受 CSP 策略限制）：${err?.message || String(err)}。为防主线程卡死，绝不降级回主线程执行。`,
      duration_ms: Date.now() - startedAt,
    };
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal) {
        signal.removeEventListener?.('abort', onAbort);
      }
      if (worker) {
        try { worker.terminate?.(); } catch { /* ignore */ }
        worker = null;
      }
      if (blobUrl) {
        try { URLCtor.revokeObjectURL?.(blobUrl); } catch { /* ignore */ }
        blobUrl = '';
      }
    };

    const finishResolve = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new DOMException('正则沙盒测试已随任务中止', 'AbortError'));
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener?.('abort', onAbort, { once: true });
    }

    timer = setTimeout(() => {
      finishResolve({
        ok: false,
        code: 'REGEX_TIMEOUT',
        error: `正则执行超过 ${timeoutMs}ms 硬超时限制，可能存在灾难性回溯（ReDoS），已强制终止沙盒 Worker。`,
        pattern: parsed.pattern,
        flags: parsed.flags,
        duration_ms: Date.now() - startedAt,
      });
    }, Math.max(20, Number(timeoutMs) || DEFAULT_LIMITS.REGEX_TEST_TIMEOUT_MS));

    worker.onmessage = (ev) => {
      const payload = ev?.data;
      if (!payload || typeof payload !== 'object') {
        finishResolve({
          ok: false,
          code: 'WORKER_ERROR',
          error: '沙盒 Worker 返回了无效结果。',
          duration_ms: Date.now() - startedAt,
        });
        return;
      }
      finishResolve(payload);
    };

    worker.onerror = (errEv) => {
      const msg = errEv?.message || errEv?.error?.message || 'Worker 执行异常';
      finishResolve({
        ok: false,
        code: 'WORKER_ERROR',
        error: `沙盒 Worker 执行异常：${msg}`,
        duration_ms: Date.now() - startedAt,
      });
    };

    try {
      worker.postMessage({
        pattern: parsed.pattern,
        flags: parsed.flags,
        sampleText,
        replaceString,
        maxMatches,
        maxOutputChars: DEFAULT_LIMITS.REGEX_TEST_MAX_OUTPUT_CHARS,
      });
    } catch (err) {
      finishResolve({
        ok: false,
        code: 'WORKER_ERROR',
        error: `向沙盒 Worker 发送正则参数失败：${err?.message || String(err)}`,
        duration_ms: Date.now() - startedAt,
      });
    }
  });
}
