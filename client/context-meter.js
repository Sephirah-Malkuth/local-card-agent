import {
  CONTEXT_WINDOW_PRESETS,
  DEFAULT_CONTEXT_WINDOW_TOKENS,
} from '../shared/constants.js';
import { listPresetPromptEntries } from './st-bridge.js';
import { getSettings, updateSettings } from './storage.js';

const BASE_SYSTEM_AND_PROTOCOL_TOKENS = 1250;
const RING_RADIUS = 7.5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

export function estimateTextTokens(text) {
  const len = String(text || '').length;
  if (!len) return 0;
  return Math.max(1, Math.ceil(len / 3));
}

export function formatTokenCount(num) {
  const n = Math.max(0, Math.round(Number(num) || 0));
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`;
  if (n >= 10_000) return `${(n / 1000).toFixed(1)}k`;
  return n.toLocaleString('en-US');
}

/**
 * Computes a live heuristic breakdown of current context token usage:
 * - systemTokens: TW base system prompt + tool protocol definition
 * - presetTokens: currently checked ST jailbreak preset prompts
 * - historyTokens: all messages in the active session
 * - draftTokens: current textarea text + attached @ / uploaded files
 */
export function estimateContextUsage({
  sessionMessages = [],
  draftText = '',
  attachments = [],
  settings = null,
  presetEntries = null,
} = {}) {
  const s = settings || getSettings();
  const limitTokens = Number(s?.contextWindowTokens) || DEFAULT_CONTEXT_WINDOW_TOKENS;

  const systemTokens = BASE_SYSTEM_AND_PROTOCOL_TOKENS;

  const selectedIds = new Set(s?.selectedPresetPromptIds || []);
  let presetTokens = 0;
  let presetCount = 0;
  if (selectedIds.size > 0) {
    const entries = Array.isArray(presetEntries) ? presetEntries : listPresetPromptEntries();
    for (const entry of entries) {
      if (entry && selectedIds.has(entry.identifier)) {
        presetTokens += estimateTextTokens(entry.content);
        presetCount += 1;
      }
    }
  }

  let historyTokens = 0;
  const msgList = Array.isArray(sessionMessages) ? sessionMessages : [];
  for (const m of msgList) {
    if (m && typeof m.content === 'string') {
      historyTokens += estimateTextTokens(m.content) + 4;
    }
  }

  let draftTokens = estimateTextTokens(draftText);
  let attachmentTokens = 0;
  for (const att of (attachments || [])) {
    attachmentTokens += Number(att?.tokens) || estimateTextTokens(att?.content || '');
  }

  const totalTokens = systemTokens + presetTokens + historyTokens + draftTokens + attachmentTokens;
  const ratio = Math.max(0, Math.min(1, totalTokens / Math.max(1, limitTokens)));
  const percent = Math.min(999, (totalTokens / Math.max(1, limitTokens)) * 100);
  const level = percent >= 85 ? 'danger' : (percent >= 65 ? 'warn' : 'normal');

  return {
    systemTokens,
    presetTokens,
    presetCount,
    historyTokens,
    messageCount: msgList.length,
    draftTokens,
    attachmentTokens,
    attachmentCount: (attachments || []).length,
    totalTokens,
    limitTokens,
    ratio,
    percent,
    level,
  };
}

export function buildContextRingSvgMarkup(ratio = 0, level = 'normal') {
  const clamped = Math.max(0, Math.min(1, Number(ratio) || 0));
  const visualRatio = clamped > 0 ? Math.max(0.04, clamped) : 0;
  const offset = (RING_CIRCUMFERENCE * (1 - visualRatio)).toFixed(2);
  const strokeColor = level === 'danger'
    ? 'var(--lca-danger)'
    : (level === 'warn' ? 'var(--lca-warn)' : 'var(--lca-accent)');

  return `<svg class="lca-svg lca-ring-svg" viewBox="0 0 20 20" fill="none" aria-hidden="true">
    <circle cx="10" cy="10" r="${RING_RADIUS}" stroke="var(--lca-border-strong)" stroke-width="2" />
    <circle cx="10" cy="10" r="${RING_RADIUS}" stroke="${strokeColor}" stroke-width="2.2" stroke-linecap="round"
      stroke-dasharray="${RING_CIRCUMFERENCE.toFixed(2)}" stroke-dashoffset="${offset}"
      transform="rotate(-90 10 10)" />
  </svg>`;
}

export function renderContextPopoverContent(containerEl, usage, { onWindowChanged } = {}) {
  containerEl.innerHTML = '';

  const head = document.createElement('div');
  head.className = 'lca-popover-head';
  const title = document.createElement('span');
  title.textContent = '上下文与总 Token 估算';
  const pct = document.createElement('span');
  pct.className = `lca-pill ${usage.level === 'danger' ? 'is-danger' : (usage.level === 'warn' ? 'is-warn' : 'is-accent')}`;
  pct.textContent = `${usage.percent < 1 && usage.totalTokens > 0 ? '<1' : usage.percent.toFixed(1)}%`;
  head.append(title, pct);
  containerEl.appendChild(head);

  const summary = document.createElement('div');
  summary.className = 'lca-ctx-summary';

  const bigNum = document.createElement('div');
  bigNum.className = 'lca-ctx-total';
  bigNum.textContent = `${usage.totalTokens.toLocaleString('en-US')} / ${formatTokenCount(usage.limitTokens)} tok`;

  const barTrack = document.createElement('div');
  barTrack.className = 'lca-ctx-bar-track';
  const barFill = document.createElement('div');
  barFill.className = `lca-ctx-bar-fill is-${usage.level}`;
  barFill.style.width = `${Math.max(2, Math.min(100, usage.percent))}%`;
  barTrack.appendChild(barFill);

  summary.append(bigNum, barTrack);
  containerEl.appendChild(summary);

  const rows = [
    ['系统规则 + 工具协议', `${usage.systemTokens.toLocaleString('en-US')} tok`],
    [`已选预设破限 (${usage.presetCount} 项)`, `${usage.presetTokens.toLocaleString('en-US')} tok`],
    [`当前会话历史 (${usage.messageCount} 条)`, `${usage.historyTokens.toLocaleString('en-US')} tok`],
    [`草稿 + 附件 (${usage.attachmentCount} 项)`, `${(usage.draftTokens + usage.attachmentTokens).toLocaleString('en-US')} tok`],
  ];

  const list = document.createElement('div');
  list.className = 'lca-ctx-breakdown';
  for (const [label, val] of rows) {
    const r = document.createElement('div');
    r.className = 'lca-ctx-row';
    const l = document.createElement('span');
    l.textContent = label;
    const v = document.createElement('span');
    v.className = 'lca-ctx-val';
    v.textContent = val;
    r.append(l, v);
    list.appendChild(r);
  }
  containerEl.appendChild(list);

  // Reference context window switcher (32K / 64K / 128K / 200K / 1M)
  const capWrap = document.createElement('div');
  capWrap.className = 'lca-ctx-cap-row';
  const capLabel = document.createElement('span');
  capLabel.className = 'lca-muted';
  capLabel.style.fontSize = '11.5px';
  capLabel.textContent = '参考上限';
  capWrap.appendChild(capLabel);

  const pills = document.createElement('div');
  pills.className = 'lca-row';
  pills.style.gap = '4px';
  for (const preset of CONTEXT_WINDOW_PRESETS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `lca-ctx-cap-btn ${usage.limitTokens === preset.value ? 'is-active' : ''}`;
    btn.textContent = preset.label;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      updateSettings({ contextWindowTokens: preset.value });
      onWindowChanged?.(preset.value);
    });
    pills.appendChild(btn);
  }
  capWrap.appendChild(pills);
  containerEl.appendChild(capWrap);

  const foot = document.createElement('div');
  foot.className = 'lca-ctx-note';
  foot.textContent = '按字符启发式估算（约 3 字符 ≈ 1 tok）；上游真实 usage 精确回传与按模型自动识别窗口上限已记入修正清单。';
  containerEl.appendChild(foot);
}
