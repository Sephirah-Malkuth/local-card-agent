import {
  CONTEXT_WINDOW_PRESETS,
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  DEFAULT_WORKSPACE_ID,
  PERMISSION_MODES,
  extractPlainTextFromMessageContent,
  inferModelContextWindow,
  normalizeTokenUsage,
  resolveEnabledTools,
} from '../shared/constants.js';
import { estimateImageTokens } from './attachment-upload.js';
import { buildBaseSystemPrompt } from './prompt-assembler.js';
import { listPresetPromptEntries } from './st-bridge.js';
import { getActiveApiSchemeSummary, getSettings, getSubagentPoolDescriptors, updateSettings } from './storage.js';

const RING_RADIUS = 7.5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;
let cachedBasePromptKey = '';
let cachedBasePromptTokens = 0;

function getCachedBaseSystemPromptTokens(params) {
  const poolSig = (params.subagentPool || [])
    .map((p) => `${p?.id || ''}:${p?.name || ''}:${p?.model || ''}:${p?.specialty || ''}`)
    .join('|');
  const key = [
    params.workspaceId,
    params.twInstalled ? '1' : '0',
    params.permissionMode,
    (params.enabledTools || []).join(','),
    poolSig,
    params.enableBuiltinChecklist ? '1' : '0',
    params.customSystemPrompt || '',
  ].join('\u0000');
  if (key === cachedBasePromptKey) {
    return cachedBasePromptTokens;
  }
  const baseSystemPrompt = buildBaseSystemPrompt(params);
  cachedBasePromptKey = key;
  cachedBasePromptTokens = estimateTextTokens(baseSystemPrompt);
  return cachedBasePromptTokens;
}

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

function estimateSingleMessageTokens(msg) {
  if (!msg) return 0;
  if (typeof msg.content === 'string') {
    return estimateTextTokens(msg.content) + 4;
  }
  if (Array.isArray(msg.content)) {
    let sum = 4;
    for (const part of msg.content) {
      if (!part || typeof part !== 'object') continue;
      if (part.type === 'text') {
        sum += estimateTextTokens(part.text);
      } else if (part.type === 'image_url') {
        sum += estimateImageTokens(part.width, part.height, part.byteLength);
      }
    }
    return sum;
  }
  return estimateTextTokens(extractPlainTextFromMessageContent(msg.content)) + 4;
}

export function resolveContextWindowLimit(settings, modelId = '') {
  const s = settings || getSettings();
  const autoMode = s?.contextWindowAuto !== false;
  const resolvedModel = String(modelId || getActiveApiSchemeSummary()?.model || '').trim();
  const detectedModelWindow = inferModelContextWindow(resolvedModel);

  if (autoMode) {
    if (detectedModelWindow) {
      return {
        limitTokens: detectedModelWindow,
        limitSource: 'auto_model',
        detectedModelWindow,
        modelId: resolvedModel,
      };
    }
    return {
      limitTokens: Number(s?.contextWindowTokens) || DEFAULT_CONTEXT_WINDOW_TOKENS,
      limitSource: 'auto_default',
      detectedModelWindow: null,
      modelId: resolvedModel,
    };
  }

  return {
    limitTokens: Number(s?.contextWindowTokens) || DEFAULT_CONTEXT_WINDOW_TOKENS,
    limitSource: 'manual',
    detectedModelWindow,
    modelId: resolvedModel,
  };
}

/**
 * Computes current context token usage:
 * - Automatically detects model context window limit when `contextWindowAuto` is enabled.
 * - Prefers real upstream `usage` (`promptTokens` / `completionTokens` / `totalTokens`)
 *   persisted in session metadata + live delta for unsent draft/attachments/extra messages.
 * - Smoothly falls back to 4-category character heuristic estimation when upstream `usage` is absent.
 */
export function estimateContextUsage({
  sessionMessages = [],
  lastUsage = null,
  modelId = '',
  draftText = '',
  attachments = [],
  settings = null,
  presetEntries = null,
  workspaceId = '',
  twInstalled = false,
  hasActiveSession = true,
} = {}) {
  const s = settings || getSettings();
  const windowInfo = resolveContextWindowLimit(s, modelId);
  const limitTokens = windowInfo.limitTokens;

  const permMode = s?.permissionMode || PERMISSION_MODES.WORKSPACE_AUTO;
  const allowSubagent = s?.subagent?.enabled !== false;
  const enableWebSearch = Boolean(s?.webSearch?.enabled && String(s?.webSearch?.endpointUrl || '').trim());
  const enabledTools = resolveEnabledTools({
    allowSubagent,
    enableWebSearch,
    permissionMode: permMode,
  });
  const subagentPool = getSubagentPoolDescriptors(s);
  const systemTokens = getCachedBaseSystemPromptTokens({
    workspaceId: workspaceId || s?.activeWorkspaceId || DEFAULT_WORKSPACE_ID,
    twInstalled: Boolean(twInstalled),
    enabledTools,
    subagentPool,
    isSubagent: false,
    permissionMode: permMode,
    customSystemPrompt: s?.customSystemPrompt || '',
    enableBuiltinChecklist: Boolean(s?.enableBuiltinChecklist),
  });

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
    historyTokens += estimateSingleMessageTokens(m);
  }

  const draftTokens = estimateTextTokens(draftText);
  let attachmentTokens = 0;
  for (const att of (attachments || [])) {
    attachmentTokens += Number(att?.tokens) || estimateTextTokens(att?.content || '');
  }

  const baselineTokens = systemTokens + presetTokens;
  const pendingInputTokens = draftTokens + attachmentTokens;
  const inSession = hasActiveSession !== false;

  const normalizedReal = inSession && lastUsage
    ? normalizeTokenUsage(lastUsage, lastUsage.source || 'upstream')
    : null;
  const isRealUsage = Boolean(normalizedReal && normalizedReal.totalTokens > 0);

  let extraHistoryTokens = 0;
  if (isRealUsage && Number.isFinite(Number(lastUsage?.messageCount))) {
    const recordedCount = Math.max(0, Math.floor(Number(lastUsage.messageCount)));
    if (msgList.length > recordedCount) {
      for (let i = recordedCount; i < msgList.length; i += 1) {
        extraHistoryTokens += estimateSingleMessageTokens(msgList[i]);
      }
    }
  }

  const estimatedTotalTokens = baselineTokens + historyTokens + pendingInputTokens;
  const realPromptTokens = isRealUsage ? normalizedReal.promptTokens : 0;
  const realCompletionTokens = isRealUsage ? normalizedReal.completionTokens : 0;
  const realTotalTokens = isRealUsage ? normalizedReal.totalTokens : 0;

  // Outside an active session (e.g. Home after exiting a chat), do NOT count idle system/preset baseline
  // into the live ring reading; stay cleanly at 0 unless the user types a draft or adds attachments.
  const totalTokens = !inSession
    ? pendingInputTokens
    : (isRealUsage
      ? (realTotalTokens + extraHistoryTokens + pendingInputTokens)
      : estimatedTotalTokens);

  const ratio = Math.max(0, Math.min(1, totalTokens / Math.max(1, limitTokens)));
  const percent = Math.min(999, (totalTokens / Math.max(1, limitTokens)) * 100);
  const level = percent >= 85 ? 'danger' : (percent >= 65 ? 'warn' : 'normal');

  return {
    hasActiveSession: inSession,
    isRealUsage,
    usageSource: !inSession ? 'idle' : (isRealUsage ? normalizedReal.source : 'heuristic'),
    realPromptTokens,
    realCompletionTokens,
    realTotalTokens,
    extraHistoryTokens,
    baselineTokens,
    systemTokens,
    presetTokens,
    presetCount,
    historyTokens: inSession ? historyTokens : 0,
    messageCount: inSession ? msgList.length : 0,
    draftTokens,
    attachmentTokens,
    attachmentCount: (attachments || []).length,
    totalTokens,
    limitTokens,
    limitSource: windowInfo.limitSource,
    detectedModelWindow: windowInfo.detectedModelWindow,
    modelId: windowInfo.modelId,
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

/**
 * Updates a ring button in-place without tearing down SVG DOM on every keystroke.
 * Falls back cleanly to innerHTML in minimal non-SVG test DOMs.
 */
export function updateContextRingButton(btn, ratio = 0, level = 'normal') {
  if (!btn) return;
  const clamped = Math.max(0, Math.min(1, Number(ratio) || 0));
  const visualRatio = clamped > 0 ? Math.max(0.04, clamped) : 0;
  const offset = (RING_CIRCUMFERENCE * (1 - visualRatio)).toFixed(2);
  const strokeColor = level === 'danger'
    ? 'var(--lca-danger)'
    : (level === 'warn' ? 'var(--lca-warn)' : 'var(--lca-accent)');

  const doc = globalThis.document;
  if (doc && typeof doc.createElementNS === 'function') {
    if (!btn._lcaRingProgressCircle) {
      const SVG_NS = 'http://www.w3.org/2000/svg';
      const svg = doc.createElementNS(SVG_NS, 'svg');
      svg.setAttribute('class', 'lca-svg lca-ring-svg');
      svg.setAttribute('viewBox', '0 0 20 20');
      svg.setAttribute('fill', 'none');
      svg.setAttribute('aria-hidden', 'true');

      const track = doc.createElementNS(SVG_NS, 'circle');
      track.setAttribute('cx', '10');
      track.setAttribute('cy', '10');
      track.setAttribute('r', String(RING_RADIUS));
      track.setAttribute('stroke', 'var(--lca-border-strong)');
      track.setAttribute('stroke-width', '2');

      const prog = doc.createElementNS(SVG_NS, 'circle');
      prog.setAttribute('cx', '10');
      prog.setAttribute('cy', '10');
      prog.setAttribute('r', String(RING_RADIUS));
      prog.setAttribute('stroke-width', '2.2');
      prog.setAttribute('stroke-linecap', 'round');
      prog.setAttribute('stroke-dasharray', RING_CIRCUMFERENCE.toFixed(2));
      prog.setAttribute('transform', 'rotate(-90 10 10)');

      svg.append(track, prog);
      btn.replaceChildren(svg);
      btn._lcaRingProgressCircle = prog;
    }
    btn._lcaRingProgressCircle.setAttribute('stroke', strokeColor);
    btn._lcaRingProgressCircle.setAttribute('stroke-dashoffset', offset);
    return;
  }

  btn.innerHTML = buildContextRingSvgMarkup(ratio, level);
}

export function renderContextPopoverContent(containerEl, usage, { onWindowChanged, onCompactSession = null } = {}) {
  containerEl.innerHTML = '';

  const inSession = usage.hasActiveSession !== false;

  const head = document.createElement('div');
  head.className = 'lca-popover-head';
  const title = document.createElement('span');
  title.textContent = !inSession
    ? '上下文（未在会话中）'
    : (usage.isRealUsage ? '上下文与真实 Token 用量' : '上下文与 Token 估算');

  const badges = document.createElement('div');
  badges.className = 'lca-row';
  badges.style.gap = '4px';

  const srcBadge = document.createElement('span');
  srcBadge.className = `lca-pill ${usage.isRealUsage ? 'is-ok' : ''}`;
  srcBadge.textContent = !inSession ? '已退出会话' : (usage.isRealUsage ? '真实 usage' : '字符估算');

  const pct = document.createElement('span');
  pct.className = `lca-pill ${usage.level === 'danger' ? 'is-danger' : (usage.level === 'warn' ? 'is-warn' : 'is-accent')}`;
  pct.textContent = `${usage.percent < 1 && usage.totalTokens > 0 ? '<1' : usage.percent.toFixed(1)}%`;

  badges.append(srcBadge, pct);
  head.append(title, badges);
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
  barFill.style.width = `${usage.totalTokens > 0 ? Math.max(2, Math.min(100, usage.percent)) : 0}%`;
  barTrack.appendChild(barFill);

  summary.append(bigNum, barTrack);
  containerEl.appendChild(summary);

  const rows = !inSession
    ? [
        ['当前会话上下文', '未进入会话 (0 tok)'],
        [`待发草稿 + 附件 (${usage.attachmentCount} 项)`, `${(usage.draftTokens + usage.attachmentTokens).toLocaleString('en-US')} tok`],
        [`新会话基底参考（系统 + 预设 ${usage.presetCount} 项）`, `约 ${(usage.baselineTokens ?? (usage.systemTokens + usage.presetTokens)).toLocaleString('en-US')} tok`],
      ]
    : (usage.isRealUsage
      ? [
          ['上游真实输入 (prompt)', `${usage.realPromptTokens.toLocaleString('en-US')} tok`],
          ['上游真实输出 (completion)', `${usage.realCompletionTokens.toLocaleString('en-US')} tok`],
          ['最近一轮总计 (total)', `${usage.realTotalTokens.toLocaleString('en-US')} tok`],
          [
            `待发草稿 + 附件 (${usage.attachmentCount} 项)`,
            `${(usage.draftTokens + usage.attachmentTokens + usage.extraHistoryTokens).toLocaleString('en-US')} tok`,
          ],
        ]
      : [
          ['系统规则 + 工具协议', `${usage.systemTokens.toLocaleString('en-US')} tok`],
          [`已选预设破限 (${usage.presetCount} 项)`, `${usage.presetTokens.toLocaleString('en-US')} tok`],
          [`当前会话历史 (${usage.messageCount} 条)`, `${usage.historyTokens.toLocaleString('en-US')} tok`],
          [`草稿 + 附件 (${usage.attachmentCount} 项)`, `${(usage.draftTokens + usage.attachmentTokens).toLocaleString('en-US')} tok`],
        ]);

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

  // High occupancy quick compact action (>=80%)
  if (usage.percent >= 80 && typeof onCompactSession === 'function') {
    const warnBox = document.createElement('div');
    warnBox.className = 'lca-callout is-warn';
    warnBox.style.margin = '6px 8px 2px';
    warnBox.style.padding = '7px 9px';
    const msg = document.createElement('div');
    msg.style.marginBottom = '6px';
    msg.textContent = '上下文占比已达 80% 以上，建议让 Agent 生成阶段摘要以便开新会话无损续写。';
    const compactBtn = document.createElement('button');
    compactBtn.type = 'button';
    compactBtn.className = 'lca-btn is-sm is-primary';
    compactBtn.textContent = '一键请求阶段摘要压缩';
    compactBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      onCompactSession();
    });
    warnBox.append(msg, compactBtn);
    containerEl.appendChild(warnBox);
  }

  // Context window switcher: Auto (model-aware) + 32K / 64K / 128K / 200K / 1M
  const capWrap = document.createElement('div');
  capWrap.className = 'lca-ctx-cap-row';
  const capLabel = document.createElement('span');
  capLabel.className = 'lca-muted';
  capLabel.style.fontSize = '11.5px';
  capLabel.textContent = '窗口上限';
  capWrap.appendChild(capLabel);

  const pills = document.createElement('div');
  pills.className = 'lca-row';
  pills.style.gap = '4px';

  const isAutoActive = usage.limitSource !== 'manual';
  const autoBtn = document.createElement('button');
  autoBtn.type = 'button';
  autoBtn.className = `lca-ctx-cap-btn ${isAutoActive ? 'is-active' : ''}`;
  autoBtn.textContent = usage.detectedModelWindow
    ? `自动(${formatTokenCount(usage.detectedModelWindow)})`
    : '自动';
  autoBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    updateSettings({ contextWindowAuto: true });
    onWindowChanged?.({ auto: true });
  });
  pills.appendChild(autoBtn);

  for (const preset of CONTEXT_WINDOW_PRESETS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `lca-ctx-cap-btn ${!isAutoActive && usage.limitTokens === preset.value ? 'is-active' : ''}`;
    btn.textContent = preset.label;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      updateSettings({ contextWindowAuto: false, contextWindowTokens: preset.value });
      onWindowChanged?.({ auto: false, value: preset.value });
    });
    pills.appendChild(btn);
  }
  capWrap.appendChild(pills);
  containerEl.appendChild(capWrap);

  const foot = document.createElement('div');
  foot.className = 'lca-ctx-note';
  if (!inSession) {
    foot.textContent = `当前未在会话中，环形读数已归零；新建或进入会话后将自动统计上下文（当前窗口上限 ${formatTokenCount(usage.limitTokens)}）。`;
  } else if (usage.isRealUsage) {
    foot.textContent = `已接入上游真实 usage（来源：${usage.usageSource}）；${usage.limitSource === 'auto_model' ? `已按模型「${usage.modelId}」自动识别窗口上限。` : '可随时切换自动或手动上限。'}`;
  } else {
    foot.textContent = `当前尚未收到上游 usage，已平滑回退字符估算（约 3 字符 ≈ 1 tok）；${usage.limitSource === 'auto_model' ? `已按模型「${usage.modelId}」自动匹配 ${formatTokenCount(usage.limitTokens)} 窗口。` : '完成一轮对话后将自动优先显示真实用量。'}`;
  }
  containerEl.appendChild(foot);
}
