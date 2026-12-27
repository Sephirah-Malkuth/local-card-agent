import {
  TOOL_NAMES,
  extractPlainTextFromMessageContent,
} from '../../shared/constants.js';
import { parseAssistantTurn } from '../../shared/tool-protocol.js';
import { createIcon } from '../icons.js';
import { getLibsSafe } from '../st-bridge.js';

let showdownConverter = null;

export function renderSafeMarkdownHtml(markdownText) {
  const libs = getLibsSafe();
  const raw = String(markdownText || '');
  let html;
  if (libs.showdown?.Converter) {
    if (!showdownConverter) {
      showdownConverter = new libs.showdown.Converter({
        tables: true,
        simplifiedAutoLink: true,
        strikethrough: true,
        tasklists: true,
        openLinksInNewWindow: true,
      });
    }
    html = showdownConverter.makeHtml(raw);
  } else {
    const escaped = raw
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
    html = `<p>${escaped.replace(/\n/g, '<br>')}</p>`;
  }

  if (libs.DOMPurify?.sanitize) {
    return libs.DOMPurify.sanitize(html);
  }
  // Safe fallback if DOMPurify unavailable outside ST runtime (strictly text-escaped, preserves line breaks)
  const div = document.createElement('div');
  div.textContent = raw;
  return div.innerHTML.replace(/\n/g, '<br>');
}

/**
 * Cycle-safe, BigInt-safe, bounded JSON serializer so huge or circular MVU objects
 * never throw TypeError or freeze mobile WebView.
 */
export function safeJsonPreview(value, maxChars = 6000, maxDepth = 6) {
  const seen = new WeakSet();
  let budget = maxChars + 200;

  function cloneBounded(val, depth) {
    if (budget <= 0) return '[...已截断]';
    if (val === null || val === undefined) return val;
    const t = typeof val;
    if (t === 'bigint') return `${val.toString()}n`;
    if (t === 'string') {
      const slice = val.length > 800 ? `${val.slice(0, 800)}...(len=${val.length})` : val;
      budget -= slice.length + 4;
      return slice;
    }
    if (t === 'number' || t === 'boolean') {
      budget -= 8;
      return val;
    }
    if (t !== 'object') return `[${t}]`;
    if (seen.has(val)) return '[Circular]';
    if (depth >= maxDepth) return Array.isArray(val) ? `[Array(${val.length})]` : '[Object]';
    seen.add(val);
    if (Array.isArray(val)) {
      const out = [];
      const cap = Math.min(val.length, 40);
      for (let i = 0; i < cap; i += 1) {
        if (budget <= 0) {
          out.push(`...(+${val.length - i} items)`);
          break;
        }
        out.push(cloneBounded(val[i], depth + 1));
      }
      if (val.length > cap && budget > 0) {
        out.push(`...(+${val.length - cap} items)`);
      }
      return out;
    }
    const keys = Object.keys(val);
    const out = {};
    const cap = Math.min(keys.length, 60);
    for (let i = 0; i < cap; i += 1) {
      if (budget <= 0) {
        out.__truncated__ = `+${keys.length - i} keys`;
        break;
      }
      const k = keys[i];
      budget -= k.length + 4;
      out[k] = cloneBounded(val[k], depth + 1);
    }
    if (keys.length > cap && budget > 0) {
      out.__truncated__ = `+${keys.length - cap} keys`;
    }
    return out;
  }

  try {
    const serialized = JSON.stringify(cloneBounded(value, 0), null, 2) || '';
    return serialized.length > maxChars
      ? `${serialized.slice(0, maxChars)}\n...(已截断)`
      : serialized;
  } catch {
    return String(value ?? '').slice(0, maxChars);
  }
}

export function updateBubbleContentIncremental(bubbleEl, markdownText) {
  const safeHtml = renderSafeMarkdownHtml(markdownText);
  const { morphdom } = getLibsSafe();
  if (typeof morphdom === 'function') {
    const template = document.createElement('div');
    template.className = bubbleEl.className;
    template.innerHTML = safeHtml;
    morphdom(bubbleEl, template);
  } else {
    bubbleEl.innerHTML = safeHtml;
  }
}

export function estimateTokens(text) {
  return Math.max(1, Math.ceil(String(text || '').length / 3));
}

export function makeStepPill({ name, target, status = 'ok', durationMs, args, outputText }) {
  const details = document.createElement('details');
  details.className = 'lca-step-pill';

  const summary = document.createElement('summary');
  const left = document.createElement('div');
  left.className = 'lca-step-summary-left';

  let statusIndicator;
  if (status === 'running') {
    statusIndicator = document.createElement('span');
    statusIndicator.className = 'lca-halo-dot';
    statusIndicator.title = '执行中';
  } else if (status === 'error') {
    statusIndicator = createIcon('alert');
    statusIndicator.style.color = 'var(--lca-danger)';
  } else {
    statusIndicator = createIcon('check');
    statusIndicator.style.color = 'var(--lca-ok)';
  }

  const nameSpan = document.createElement('span');
  nameSpan.className = 'lca-step-name';
  nameSpan.textContent = name;

  const targetSpan = document.createElement('span');
  targetSpan.className = 'lca-step-target';
  targetSpan.textContent = target || '';

  left.append(statusIndicator, nameSpan, targetSpan);

  const right = document.createElement('span');
  right.className = 'lca-muted';
  right.textContent = typeof durationMs === 'number' ? `${durationMs}ms` : '';

  summary.append(left, right);
  details.appendChild(summary);

  const body = document.createElement('div');
  body.className = 'lca-step-body';
  const parts = [];
  if (args && Object.keys(args).length > 0) {
    const compactArgs = {};
    for (const [k, v] of Object.entries(args)) {
      const str = typeof v === 'string' ? v : JSON.stringify(v);
      compactArgs[k] = str.length > 300 ? `${str.slice(0, 300)}... (${str.length} chars)` : v;
    }
    parts.push(`参数:\n${JSON.stringify(compactArgs, null, 2)}`);
  }
  if (outputText) {
    parts.push(`结果:\n${outputText.slice(0, 2000)}`);
  }
  body.textContent = parts.join('\n\n') || '(无详细输出)';
  details.appendChild(body);
  return details;
}

export function renderSessionMessageList(messagesEl, msgs, {
  preserveScroll = false,
  isNearBottom,
  scrollToBottom,
} = {}) {
  const wasNearBottom = typeof isNearBottom === 'function' ? isNearBottom() : true;
  const prevScrollTop = messagesEl.scrollTop;

  // Remember any tool step pills the user had expanded so completion refresh doesn't slam them shut
  const openPillKeys = new Set();
  const existingPills = messagesEl.querySelectorAll('.lca-step-pill');
  for (let idx = 0; idx < existingPills.length; idx += 1) {
    const p = existingPills[idx];
    if (p.open) {
      const key = p.getAttribute('data-step-key');
      if (key) openPillKeys.add(key);
    }
  }

  messagesEl.innerHTML = '';
  const list = Array.isArray(msgs) ? msgs : [];

  if (list.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'lca-empty-state';
    const title = document.createElement('div');
    title.style.fontWeight = '600';
    title.style.color = 'var(--lca-text)';
    title.style.marginBottom = '6px';
    title.textContent = '准备就绪 · 纯对话写卡模式';
    const hint = document.createElement('div');
    hint.textContent =
      '直接输入你的写卡或改文件指令（例如：“在 src/ 下创建一个角色状态栏测试 HTML，然后读取并修改其中标题”）。所有工具调用均在当前账号隔离工作区执行，绝不污染酒馆主聊天。';
    empty.append(title, hint);
    messagesEl.appendChild(empty);
    return;
  }

  const frag = document.createDocumentFragment();
  for (let i = 0; i < list.length; i += 1) {
    const msg = list[i];
    const kind = msg?.meta?.kind;

    // Skip internal tool_result / format_correction user turns; they are attached to preceding tool pills
    if (kind === 'tool_result' || kind === 'format_correction') {
      continue;
    }

    if (kind === 'compaction_summary') {
      const archivedCount = Number(msg?.meta?.archivedCount) || 0;
      const modeLabel = msg?.meta?.compactionMode === 'llm' ? '智能摘要' : '本地摘要';
      const pill = document.createElement('details');
      pill.className = 'lca-step-pill';
      pill.setAttribute('data-step-key', `compact:${i}`);
      if (openPillKeys.has(`compact:${i}`)) pill.open = true;
      const summary = document.createElement('summary');
      const dot = document.createElement('span');
      dot.className = 'lca-status-dot is-ok';
      const titleEl = document.createElement('span');
      titleEl.style.fontWeight = '500';
      titleEl.textContent = `已归档 ${archivedCount} 条早期消息并压缩上下文（${modeLabel}）`;
      summary.append(dot, titleEl);
      const body = document.createElement('div');
      body.className = 'lca-step-body';
      const pre = document.createElement('pre');
      pre.textContent = extractPlainTextFromMessageContent(msg.content);
      body.appendChild(pre);
      pill.append(summary, body);
      frag.appendChild(pill);
      continue;
    }

    if (msg.role === 'user') {
      const wrap = document.createElement('div');
      wrap.className = 'lca-msg is-user';
      const bubble = document.createElement('div');
      bubble.className = 'lca-bubble';
      bubble.textContent = extractPlainTextFromMessageContent(msg.content);
      wrap.appendChild(bubble);
      frag.appendChild(wrap);
      continue;
    }

    if (msg.role === 'assistant') {
      const wrap = document.createElement('div');
      wrap.className = 'lca-msg is-assistant';

      const parsed = parseAssistantTurn(msg.content, { allowedTools: Object.values(TOOL_NAMES) });
      if (parsed.prose) {
        const bubble = document.createElement('div');
        bubble.className = 'lca-bubble';
        updateBubbleContentIncremental(bubble, parsed.prose);
        wrap.appendChild(bubble);
      }

      const toolCalls = msg.meta?.toolCalls || parsed.toolCalls;
      if (Array.isArray(toolCalls) && toolCalls.length > 0) {
        // Pair with the following tool_result message if present
        const nextMsg = list[i + 1];
        const resultsById = new Map(
          (nextMsg?.meta?.kind === 'tool_result' ? nextMsg.meta.toolResults || [] : []).map((r) => [r.id, r]),
        );
        const group = document.createElement('div');
        group.className = 'lca-steps-group';
        for (const call of toolCalls) {
          const res = resultsById.get(call.id);
          const target = call.args?.path || call.args?.find_regex || call.args?.query || call.args?.subcommand || call.args?.scope || '';
          const pill = makeStepPill({
            name: call.name,
            target,
            status: res ? (res.ok ? 'ok' : 'error') : 'ok',
            durationMs: res?.durationMs,
            args: call.args,
            outputText: res?.error || res?.summary || '',
          });
          const stepKey = `${i}:${call.id}:${call.name}`;
          pill.setAttribute('data-step-key', stepKey);
          if (openPillKeys.has(stepKey) || openPillKeys.has(`live:${call.id}:${call.name}`)) {
            pill.open = true;
          }
          group.appendChild(pill);
        }
        wrap.appendChild(group);
      } else if (!parsed.prose && msg.content.trim()) {
        const bubble = document.createElement('div');
        bubble.className = 'lca-bubble';
        updateBubbleContentIncremental(bubble, msg.content);
        wrap.appendChild(bubble);
      }

      frag.appendChild(wrap);
    }
  }

  messagesEl.appendChild(frag);
  if (preserveScroll && !wasNearBottom) {
    messagesEl.scrollTop = prevScrollTop;
  } else {
    scrollToBottom?.(true);
  }
}

export function openStrictConfirmModal(container, call, {
  signal = null,
  isDestroyed = () => false,
  onRegisterCancel = null,
} = {}) {
  if (isDestroyed() || signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    const overlay = document.createElement('div');
    overlay.className = 'lca-confirm-modal';

    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        finish(false);
      }
    };

    const finish = (decision) => {
      if (settled) return;
      settled = true;
      document.removeEventListener('keydown', onKeyDown, true);
      signal?.removeEventListener?.('abort', finishFalse);
      onRegisterCancel?.(null, finishFalse);
      overlay.remove();
      resolve(decision);
    };
    const finishFalse = () => finish(false);
    onRegisterCancel?.(finishFalse, finishFalse);
    document.addEventListener('keydown', onKeyDown, true);
    signal?.addEventListener?.('abort', finishFalse, { once: true });

    const dialog = document.createElement('div');
    dialog.className = 'lca-confirm-dialog';

    const title = document.createElement('div');
    title.className = 'lca-card-title';
    title.textContent = `严格模式确认：执行 ${call.name}`;

    const pre = document.createElement('pre');
    pre.className = 'lca-code-box';
    const previewArgs = {};
    for (const [k, v] of Object.entries(call.args || {})) {
      const s = typeof v === 'string' ? v : JSON.stringify(v);
      previewArgs[k] = s.length > 400 ? `${s.slice(0, 400)}... (${s.length} chars)` : v;
    }
    pre.textContent = JSON.stringify(previewArgs, null, 2);

    const row = document.createElement('div');
    row.className = 'lca-row';
    row.style.justifyContent = 'flex-end';

    const rejectBtn = document.createElement('button');
    rejectBtn.type = 'button';
    rejectBtn.className = 'lca-btn is-sm is-danger';
    rejectBtn.textContent = '拒绝';
    rejectBtn.addEventListener('click', () => finish(false));

    const okBtn = document.createElement('button');
    okBtn.type = 'button';
    okBtn.className = 'lca-btn is-sm is-primary';
    okBtn.textContent = '允许执行';
    okBtn.addEventListener('click', () => finish(true));

    row.append(rejectBtn, okBtn);
    dialog.append(title, pre, row);
    overlay.appendChild(dialog);
    container.appendChild(overlay);
  });
}
