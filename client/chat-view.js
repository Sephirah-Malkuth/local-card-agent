import {
  DEFAULT_LIMITS,
  DEFAULT_WORKSPACE_ID,
  PERMISSION_MODES,
  REASONING_EFFORT_OPTIONS,
  TOOL_NAMES,
} from '../shared/constants.js';
import {
  extractStreamingPreview,
  parseAssistantTurn,
} from '../shared/tool-protocol.js';
import { UPLOAD_ACCEPT_ATTR, readLocalFileAsAttachment } from './attachment-upload.js';
import {
  buildContextRingSvgMarkup,
  estimateContextUsage,
  formatTokenCount,
  renderContextPopoverContent,
} from './context-meter.js';
import { createChatChangeSummaryCard } from './diff-view.js';
import { ICON_MARKUP, createIcon } from './icons.js';
import {
  getLibsSafe,
  inspectStContextSnapshot,
  readMvuVariablesSnapshot,
} from './st-bridge.js';
import {
  getActiveApiSchemeSummary,
  getActiveCustomProfile,
  getActiveReasoningEffort,
  setActiveCustomProfileModel,
  setActiveReasoningEffort,
  updateProfileFetchedModels,
  updateSettings,
} from './storage.js';

let showdownConverter = null;

function renderSafeMarkdownHtml(markdownText) {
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
function safeJsonPreview(value, maxChars = 6000, maxDepth = 6) {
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

function updateBubbleContentIncremental(bubbleEl, markdownText) {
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

function estimateTokens(text) {
  return Math.max(1, Math.ceil(String(text || '').length / 3));
}

function makeStepPill({ name, target, status = 'ok', durationMs, args, outputText }) {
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

/**
 * Minimal Pure-Chat Workbench View:
 * - Compact session bar + resume banner
 * - Message list with AGY collapsible step pills
 * - Throttled (100ms + rAF) morphdom streaming updates on ONLY the trailing bubble
 * - Ultra-clean input bar: ONLY textarea + @ trigger + send/stop button
 */
export function createChatView(container, {
  apiClient,
  agentRunner,
  getSettings,
  getHealth,
  frontendInspector = null,
  showToolbar = true,
  onOpenSettings,
  onBackHome,
  onToggleIde = null,
  onSettingsChanged = null,
  onSessionArchived,
  onSessionMutated,
  onWorkspaceDiffChanged = null,
}) {
  let activeSession = null;
  let activeWorkspaceId = getSettings()?.activeWorkspaceId || DEFAULT_WORKSPACE_ID;
  let attachments = [];
  let atPopoverOpen = false;
  let atPopoverMode = 'root'; // 'root' | 'files' | 'recent' | 'model' | 'thinking' | 'context' | 'permission'
  let modelSearchQuery = '';
  let fetchingModels = false;
  let fetchModelsError = '';
  let activeModelsFetchCtrl = null;
  let liveStreamMsgEl = null;
  let liveStreamBubbleEl = null;
  let liveStepsContainer = null;
  let liveToolPills = new Map();
  let pendingStreamText = null;
  let throttleTimer = null;
  let rafId = null;
  let destroyed = false;
  let diffCardSeq = 0;
  let cancelPendingConfirmModal = null;

  // Build static chrome once
  container.innerHTML = '';

  const toolbar = document.createElement('div');
  toolbar.className = 'lca-chat-toolbar';
  const toolbarLeft = document.createElement('div');
  toolbarLeft.className = 'lca-chat-toolbar-left';

  const backHomeBtn = document.createElement('button');
  backHomeBtn.type = 'button';
  backHomeBtn.className = 'lca-mini-icon-btn';
  backHomeBtn.innerHTML = ICON_MARKUP.chevronLeft;
  backHomeBtn.title = '返回工作台首页';
  backHomeBtn.setAttribute('aria-label', '返回工作台首页');

  const sessionTitleEl = document.createElement('span');
  sessionTitleEl.className = 'lca-chat-session-title';
  sessionTitleEl.textContent = '写卡对话';

  const workspacePill = document.createElement('span');
  workspacePill.className = 'lca-pill';
  workspacePill.textContent = activeWorkspaceId;

  toolbarLeft.append(backHomeBtn, sessionTitleEl, workspacePill);

  const toolbarRight = document.createElement('div');
  toolbarRight.className = 'lca-row';
  toolbarRight.style.gap = '6px';

  let ideToggleBtn = null;
  if (typeof onToggleIde === 'function') {
    ideToggleBtn = document.createElement('button');
    ideToggleBtn.type = 'button';
    ideToggleBtn.className = 'lca-btn is-sm';
    ideToggleBtn.append(createIcon('code'), document.createTextNode('IDE'));
    ideToggleBtn.title = '切换至 IDE 视图（文件 / Diff / 检查点）';
    ideToggleBtn.addEventListener('click', () => {
      if (agentRunner.isRunning()) return;
      onToggleIde();
    });
    toolbarRight.appendChild(ideToggleBtn);
  }

  const archiveBtn = document.createElement('button');
  archiveBtn.type = 'button';
  archiveBtn.className = 'lca-mini-icon-btn';
  archiveBtn.innerHTML = ICON_MARKUP.archive;
  archiveBtn.title = '归档并关闭当前会话（可在首页筛选已归档找回）';
  toolbarRight.appendChild(archiveBtn);

  toolbar.append(toolbarLeft, toolbarRight);
  if (!showToolbar) {
    toolbar.style.display = 'none';
  }

  const resumeBanner = document.createElement('div');
  resumeBanner.className = 'lca-resume-banner';
  resumeBanner.style.display = 'none';
  const resumeText = document.createElement('span');
  const resumeBtn = document.createElement('button');
  resumeBtn.type = 'button';
  resumeBtn.className = 'lca-btn is-sm is-primary';
  resumeBtn.textContent = '继续执行';
  resumeBanner.append(resumeText, resumeBtn);

  const messagesEl = document.createElement('div');
  messagesEl.className = 'lca-messages';

  // Antigravity double-layer composer:
  // Top: borderless textarea (Enter = newline only; send strictly via button click)
  // Bottom: +/@ (upload attachment + @ mentions) + 5-tier Thinking selector + Shield permission toggle + Solid black circular white-arrow Send/Stop
  const composerWrap = document.createElement('div');
  composerWrap.className = 'lca-composer-wrap';

  const composerLimit = document.createElement('div');
  composerLimit.className = 'lca-composer-inner-limit';

  const atPopover = document.createElement('div');
  atPopover.className = 'lca-at-popover';
  atPopover.style.display = 'none';

  const attachChipsEl = document.createElement('div');
  attachChipsEl.className = 'lca-attach-chips';
  attachChipsEl.style.display = 'none';

  const hiddenUploadInput = document.createElement('input');
  hiddenUploadInput.type = 'file';
  hiddenUploadInput.accept = UPLOAD_ACCEPT_ATTR;
  hiddenUploadInput.style.display = 'none';
  hiddenUploadInput.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    hiddenUploadInput.value = '';
    if (!file || destroyed) return;
    const res = await readLocalFileAsAttachment(file);
    if (destroyed) return;
    if (!res.ok) {
      appendSystemNotice(res.error, true);
      return;
    }
    attachments.push(res.attachment);
    renderAttachments();
    textarea.focus();
  });

  const composerOuter = document.createElement('div');
  composerOuter.className = 'lca-double-composer-outer';
  const composer = document.createElement('div');
  composer.className = 'lca-double-composer-inner';

  const textarea = document.createElement('textarea');
  textarea.className = 'lca-composer-input';
  textarea.rows = 1;
  textarea.placeholder = '输入写卡指令，点 + 上传附件或 @ 引用（回车仅换行）...';

  const composerBar = document.createElement('div');
  composerBar.className = 'lca-composer-toolbar';
  const composerLeft = document.createElement('div');
  composerLeft.className = 'lca-composer-left';
  const composerRight = document.createElement('div');
  composerRight.className = 'lca-composer-right';

  const atBtn = document.createElement('button');
  atBtn.type = 'button';
  atBtn.className = 'lca-mini-icon-btn lca-at-btn';
  atBtn.title = '上传附件或使用 @ 快捷引用（文件 / 试玩 / 前端报错 / 世界书 / MVU）';
  atBtn.setAttribute('aria-label', '添加附件或 @ 引用');
  atBtn.innerHTML = ICON_MARKUP.plus;

  const modelBtn = document.createElement('button');
  modelBtn.type = 'button';
  modelBtn.className = 'lca-compact-trigger';
  const modelLabelSpan = document.createElement('span');
  modelLabelSpan.className = 'lca-compact-trigger-label';
  modelBtn.append(createIcon('spark'), modelLabelSpan, createIcon('chevronDown'));

  const thinkingBtn = document.createElement('button');
  thinkingBtn.type = 'button';
  thinkingBtn.className = 'lca-thinking-trigger';
  const thinkingLabelSpan = document.createElement('span');
  thinkingBtn.append(thinkingLabelSpan, createIcon('chevronDown'));

  const ctxBtn = document.createElement('button');
  ctxBtn.type = 'button';
  ctxBtn.className = 'lca-ctx-ring-btn';
  ctxBtn.setAttribute('aria-label', '查看上下文与总 Token');

  const permBtn = document.createElement('button');
  permBtn.type = 'button';
  permBtn.className = 'lca-mini-icon-btn';

  const sendBtn = document.createElement('button');
  sendBtn.type = 'button';
  sendBtn.className = 'lca-send-btn';
  sendBtn.setAttribute('aria-label', '发送');
  sendBtn.title = '点击发送（键盘回车仅换行）';
  sendBtn.innerHTML = ICON_MARKUP.arrowUp;

  composerLeft.append(atBtn, modelBtn, thinkingBtn);
  composerRight.append(ctxBtn, permBtn, sendBtn);
  composerBar.append(composerLeft, composerRight);
  composer.append(textarea, composerBar);
  composerOuter.appendChild(composer);
  composerLimit.append(atPopover, attachChipsEl, composerOuter, hiddenUploadInput);
  composerWrap.appendChild(composerLimit);

  container.append(toolbar, resumeBanner, messagesEl, composerWrap);

  function getWorkspaceId() {
    return activeSession?.workspaceId || activeWorkspaceId || getSettings()?.activeWorkspaceId || DEFAULT_WORKSPACE_ID;
  }

  function syncToolbarMeta() {
    const ws = getWorkspaceId();
    workspacePill.textContent = ws;
    sessionTitleEl.textContent = activeSession?.title || '写卡对话';
    archiveBtn.title = activeSession?.archived ? '恢复该会话为活跃状态' : '归档并关闭当前会话';
    archiveBtn.classList.toggle('is-active', Boolean(activeSession?.archived));
    archiveBtn.disabled = !activeSession || agentRunner.isRunning();
    syncComposerControls();
  }

  function syncComposerControls() {
    const scheme = getActiveApiSchemeSummary();
    const modelDisplay = scheme.model && scheme.model !== '未填模型' ? scheme.model : '选择模型';
    modelLabelSpan.textContent = modelDisplay;
    modelBtn.title = `当前模型：${modelDisplay}（点击拉取并选择模型）`;

    const effort = getActiveReasoningEffort();
    const opt = REASONING_EFFORT_OPTIONS.find((o) => o.value === (effort || ''));
    thinkingLabelSpan.textContent = opt?.shortLabel || (effort || 'AUTO');
    thinkingBtn.classList.toggle('is-explicit', Boolean(effort));
    thinkingBtn.title = `思考档位：${opt?.label || effort || 'AUTO'}（AUTO 默认不传入思考参数）`;

    const isStrict = getSettings()?.permissionMode === PERMISSION_MODES.STRICT;
    permBtn.innerHTML = isStrict ? ICON_MARKUP.shieldAlert : ICON_MARKUP.shieldCheck;
    permBtn.classList.toggle('is-warn', isStrict);
    permBtn.title = isStrict ? '读写权限：严格确认模式（点击切换）' : '读写权限：工作区自动放行（点击切换）';

    syncContextRing();
  }

  function syncContextRing() {
    const usage = estimateContextUsage({
      sessionMessages: activeSession?.messages || [],
      draftText: textarea.value || '',
      attachments,
      settings: getSettings(),
    });
    ctxBtn.innerHTML = buildContextRingSvgMarkup(usage.ratio, usage.level);
    ctxBtn.title = `上下文与总 Token：约 ${usage.totalTokens.toLocaleString('en-US')} / ${formatTokenCount(usage.limitTokens)} tok（${usage.percent.toFixed(1)}%）`;
    ctxBtn.classList.toggle('is-active', atPopoverOpen && atPopoverMode === 'context');
    return usage;
  }

  function openContextPopover() {
    atPopoverOpen = true;
    atPopoverMode = 'context';
    atPopover.style.display = 'block';
    const usage = syncContextRing();
    renderContextPopoverContent(atPopover, usage, {
      onWindowChanged: () => {
        onSettingsChanged?.();
        openContextPopover();
      },
    });
  }

  function isNearBottom() {
    const gap = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight;
    return gap < 80;
  }

  function scrollToBottom(force = false) {
    if (force || isNearBottom()) {
      messagesEl.scrollTop = messagesEl.scrollHeight;
    }
  }

  function autoResizeTextarea() {
    textarea.style.height = 'auto';
    textarea.style.height = `${Math.min(132, Math.max(26, textarea.scrollHeight))}px`;
  }

  function updateSendButtonState() {
    const running = agentRunner.isRunning();
    sendBtn.classList.toggle('is-stop', running);
    sendBtn.innerHTML = running ? ICON_MARKUP.stopSquare : ICON_MARKUP.arrowUp;
    sendBtn.title = running ? '点击停止并熔断任务' : '点击发送（键盘回车仅换行）';
    sendBtn.setAttribute('aria-label', running ? '停止' : '发送');
    sendBtn.disabled = false;
    backHomeBtn.disabled = running;
    if (ideToggleBtn) ideToggleBtn.disabled = running;
    syncToolbarMeta();
  }

  function updateResumeBanner() {
    const canResume = Boolean(activeSession?.resumeState?.canResume) && !agentRunner.isRunning();
    resumeBanner.style.display = canResume ? 'flex' : 'none';
    if (canResume) {
      const stepIdx = activeSession.resumeState.stepIndex || activeSession.stepCount || 0;
      resumeText.textContent = `上次任务在第 ${stepIdx} 步中断或暂停，进度已落盘保存。`;
    }
  }

  function renderAttachments() {
    attachChipsEl.innerHTML = '';
    if (attachments.length === 0) {
      attachChipsEl.style.display = 'none';
      syncContextRing();
      return;
    }
    attachChipsEl.style.display = 'flex';
    for (let i = 0; i < attachments.length; i += 1) {
      const att = attachments[i];
      const chip = document.createElement('span');
      chip.className = 'lca-chip';
      const label = document.createElement('span');
      label.textContent = `${att.chipLabel || `@${att.path}`} (~${att.tokens} tok)`;
      const rmBtn = document.createElement('button');
      rmBtn.type = 'button';
      rmBtn.setAttribute('aria-label', '移除附件');
      rmBtn.textContent = '×';
      rmBtn.addEventListener('click', () => {
        attachments.splice(i, 1);
        renderAttachments();
      });
      chip.append(label, rmBtn);
      attachChipsEl.appendChild(chip);
    }
    syncContextRing();
  }

  function closeAtPopover() {
    atPopoverOpen = false;
    atPopoverMode = 'root';
    atPopover.style.display = 'none';
    ctxBtn.classList.remove('is-active');
  }

  async function openAtFilePicker() {
    atPopoverMode = 'files';
    atPopover.innerHTML = '<div class="lca-muted" style="padding:8px;">正在列出当前工作区文件...</div>';
    try {
      const resp = await apiClient.executeTool(getWorkspaceId(), TOOL_NAMES.LIST_FILES, {
        scope: 'card',
        max_depth: 4,
      });
      if (destroyed || !atPopoverOpen || atPopoverMode !== 'files') return;
      const files = (resp?.output?.entries || []).filter((e) => e.type === 'file');
      atPopover.innerHTML = '';
      const backItem = document.createElement('button');
      backItem.type = 'button';
      backItem.className = 'lca-at-item';
      backItem.textContent = '← 返回快捷菜单';
      backItem.addEventListener('click', () => openAtRootMenu());
      atPopover.appendChild(backItem);

      if (files.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'lca-muted';
        empty.style.padding = '8px';
        empty.textContent = '当前工作区暂无文件，你可以直接让 Agent 创建新文件。';
        atPopover.appendChild(empty);
        return;
      }

      for (const f of files.slice(0, 60)) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'lca-at-item';
        const left = document.createElement('span');
        left.textContent = f.path;
        const right = document.createElement('span');
        right.className = 'lca-muted';
        right.textContent = `${f.size || 0} B`;
        btn.append(left, right);
        btn.addEventListener('click', async () => {
          closeAtPopover();
          try {
            const readRes = await apiClient.executeTool(getWorkspaceId(), TOOL_NAMES.READ_FILE, {
              scope: 'card',
              path: f.path,
              start_line: 1,
              line_count: DEFAULT_LIMITS.READ_DEFAULT_LINES,
            });
            if (destroyed) return;
            const out = readRes.output;
            attachments.push({
              path: out.path,
              range: `L${out.start_line}-${out.end_line}/${out.total_lines}`,
              content: out.content,
              tokens: estimateTokens(out.content),
            });
            renderAttachments();
            textarea.focus();
          } catch (err) {
            if (!destroyed) appendSystemNotice(`读取引用文件失败：${err.message}`, true);
          }
        });
        atPopover.appendChild(btn);
      }
    } catch (err) {
      atPopover.innerHTML = '';
      const errDiv = document.createElement('div');
      errDiv.className = 'lca-callout is-danger';
      errDiv.textContent = `无法读取文件列表（请确认 Server Plugin 已连通）：${err.message}`;
      atPopover.appendChild(errDiv);
    }
  }

  function openAtRecentFloorsMenu() {
    atPopoverMode = 'recent';
    atPopover.innerHTML = '';

    const backItem = document.createElement('button');
    backItem.type = 'button';
    backItem.className = 'lca-at-item';
    backItem.textContent = '← 返回快捷菜单';
    backItem.addEventListener('click', () => openAtRootMenu());
    atPopover.appendChild(backItem);

    for (const count of [1, 3, 5]) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'lca-at-item';
      const left = document.createElement('strong');
      left.textContent = `最近 ${count} 楼试玩记录`;
      const right = document.createElement('span');
      right.className = 'lca-muted';
      right.textContent = '严格只读';
      btn.append(left, right);
      btn.addEventListener('click', () => {
        closeAtPopover();
        const snap = inspectStContextSnapshot({ includeRecentMessages: count });
        if (!snap.available || !Array.isArray(snap.recentMessages) || snap.recentMessages.length === 0) {
          appendSystemNotice('当前酒馆没有可读取的试玩聊天记录。', true);
          return;
        }
        const body = snap.recentMessages
          .map((m) => `[#${m.floor} ${m.isUser ? 'User' : m.name || 'Char'}]\n${m.preview}`)
          .join('\n\n');
        attachments.push({
          kind: 'recent_chat',
          path: `最近试玩(${snap.recentMessages.length}楼)`,
          label: `最近试玩 ${snap.recentMessages.length} 楼（只读）`,
          chipLabel: `@最近试玩(${snap.recentMessages.length}楼)`,
          content: body,
          tokens: estimateTokens(body),
        });
        renderAttachments();
        textarea.focus();
      });
      atPopover.appendChild(btn);
    }
  }

  async function attachFrontendInspectionSnapshot() {
    closeAtPopover();
    if (!frontendInspector?.inspectViewportOnDemand) {
      appendSystemNotice('前端按需体检器未初始化。', true);
      return;
    }
    const snap = frontendInspector.inspectViewportOnDemand({ maxFloors: 3 });
    const content = snap.summaryMarkdown || JSON.stringify(snap, null, 2);
    attachments.push({
      kind: 'frontend_errors',
      path: '前端体检快照',
      label: `按需前端体检快照（发现 ${snap.totalFindings} 项）`,
      chipLabel: `@前端报错(${snap.totalFindings})`,
      content,
      tokens: estimateTokens(content),
    });
    renderAttachments();
    textarea.focus();
  }

  async function attachCurrentWorldbookSummary() {
    closeAtPopover();
    const stSnap = inspectStContextSnapshot({ includeRecentMessages: 0 });
    const boundWorld = stSnap?.character?.boundWorld || '';
    try {
      let summaryText = '';
      let worldLabel = boundWorld || '当前卡世界书';

      if (boundWorld && apiClient?.readStWorldbook) {
        const wb = await apiClient.readStWorldbook(boundWorld);
        if (wb?.found) {
          const lines = [
            `酒馆绑定世界书：${wb.name}（共 ${wb.entryCount} 条，严格只读）`,
            ...wb.entries.map((e) => `- [#${e.id}] ${e.comment || '(无标题)'} | ${e.constant ? '常驻' : `关键词:${(e.keys || []).join(',')}`} | ${e.enabled ? '开' : '关'} (${e.charLength}字): ${e.preview}`),
          ];
          summaryText = lines.join('\n');
        }
      }

      if (!summaryText) {
        // Fallback to card workspace src/worldbook/meta.json
        const readRes = await apiClient.executeTool(getWorkspaceId(), TOOL_NAMES.READ_FILE, {
          scope: 'card',
          path: 'src/worldbook/meta.json',
          start_line: 1,
          line_count: 200,
        }).catch(() => null);
        if (readRes?.output?.content) {
          summaryText = readRes.output.content;
          worldLabel = '工作区 worldbook/meta.json';
        }
      }

      if (!summaryText) {
        if (!destroyed) appendSystemNotice('未检测到当前角色绑定的外部世界书或工作区世界书。', true);
        return;
      }
      if (destroyed) return;

      attachments.push({
        kind: 'worldbook',
        path: worldLabel,
        label: `当前世界书摘要: ${worldLabel}（只读）`,
        chipLabel: `@世界书:${worldLabel.slice(0, 14)}`,
        content: summaryText,
        tokens: estimateTokens(summaryText),
      });
      renderAttachments();
      textarea.focus();
    } catch (err) {
      if (!destroyed) appendSystemNotice(`读取当前世界书失败：${err.message}`, true);
    }
  }

  function attachMvuStateSnapshot() {
    closeAtPopover();
    const snap = readMvuVariablesSnapshot();
    if (!snap.available) {
      appendSystemNotice(snap.note || '当前聊天未检测到 MVU 变量状态。', true);
      return;
    }
    const trimmed = safeJsonPreview(snap, 6000, 6);
    attachments.push({
      kind: 'mvu_state',
      path: 'MVU状态',
      label: `MVU / 变量只读快照 (${snap.sources.join(', ')})`,
      chipLabel: '@MVU状态',
      content: trimmed,
      tokens: estimateTokens(trimmed),
    });
    renderAttachments();
    textarea.focus();
  }

  async function fetchModelsForChatPicker() {
    const prof = getActiveCustomProfile();
    if (!prof?.baseUrl || !apiClient?.fetchCustomModels || fetchingModels) return;
    fetchingModels = true;
    fetchModelsError = '';
    activeModelsFetchCtrl?.abort();
    activeModelsFetchCtrl = new AbortController();
    openModelPickerPopover(false);
    try {
      const res = await apiClient.fetchCustomModels(
        { baseUrl: prof.baseUrl, apiKey: prof.apiKey || '' },
        activeModelsFetchCtrl.signal,
      );
      if (destroyed) return;
      const ids = (res?.models || []).map((m) => (typeof m === 'string' ? m : m.id)).filter(Boolean);
      updateProfileFetchedModels(prof.id, ids);
      if (ids.length === 0) fetchModelsError = '上游返回了空模型列表，可在设置中手动输入。';
    } catch (err) {
      if (destroyed || err?.name === 'AbortError') return;
      fetchModelsError = err?.message || '拉取模型列表失败';
    } finally {
      activeModelsFetchCtrl = null;
      fetchingModels = false;
      if (!destroyed && atPopoverOpen && atPopoverMode === 'model') {
        openModelPickerPopover(false);
      }
    }
  }

  function openModelPickerPopover(autoFetchIfEmpty = true) {
    atPopoverOpen = true;
    atPopoverMode = 'model';
    atPopover.style.display = 'block';
    atPopover.innerHTML = '';

    const scheme = getActiveApiSchemeSummary();
    const customProf = scheme.isCustom ? getActiveCustomProfile() : null;

    const head = document.createElement('div');
    head.className = 'lca-popover-head';
    const title = document.createElement('span');
    title.textContent = scheme.isCustom ? `选择模型 · ${scheme.name}` : '当前模型 · 酒馆通道';
    head.appendChild(title);

    if (scheme.isCustom) {
      const pullBtn = document.createElement('button');
      pullBtn.type = 'button';
      pullBtn.className = 'lca-btn is-sm';
      pullBtn.disabled = fetchingModels;
      pullBtn.textContent = fetchingModels ? '拉取中...' : '拉取模型';
      pullBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        fetchModelsForChatPicker();
      });
      head.appendChild(pullBtn);
    }
    atPopover.appendChild(head);

    if (!scheme.isCustom) {
      const note = document.createElement('div');
      note.style.padding = '6px 8px 8px';
      note.style.fontSize = '12px';
      note.style.color = 'var(--lca-text-muted)';
      note.style.lineHeight = '1.55';
      const curLine = document.createElement('div');
      curLine.style.color = 'var(--lca-text)';
      curLine.style.fontWeight = '500';
      curLine.style.marginBottom = '4px';
      curLine.textContent = `当前跟随酒馆模型：${scheme.model || '未检测到'}`;
      const subLine = document.createElement('div');
      subLine.textContent = '顶栏为「酒馆通道」时默认跟随酒馆当前模型；酒馆通道内直接拉取/覆写模型已记入修正清单。切至自定义方案后可在此直接拉取并点选模型。';
      note.append(curLine, subLine);
      atPopover.appendChild(note);

      const goBtn = document.createElement('button');
      goBtn.type = 'button';
      goBtn.className = 'lca-popover-item';
      goBtn.textContent = '前往 API 方案管理...';
      goBtn.addEventListener('click', () => {
        closeAtPopover();
        onOpenSettings?.();
      });
      atPopover.appendChild(goBtn);
      return;
    }

    if (!customProf?.baseUrl) {
      const warn = document.createElement('div');
      warn.className = 'lca-callout is-warn';
      warn.textContent = '当前自定义方案尚未填写 Base URL，请先在设置中配置。';
      atPopover.appendChild(warn);
      return;
    }

    if (fetchModelsError) {
      const errDiv = document.createElement('div');
      errDiv.className = 'lca-callout is-danger';
      errDiv.textContent = fetchModelsError;
      atPopover.appendChild(errDiv);
    }

    const cached = Array.isArray(customProf.fetchedModelsCache) ? customProf.fetchedModelsCache : [];
    const listWrap = document.createElement('div');
    listWrap.style.maxHeight = '180px';
    listWrap.style.overflowY = 'auto';

    const renderList = () => {
      listWrap.innerHTML = '';
      if (fetchingModels && cached.length === 0) {
        const loadingDiv = document.createElement('div');
        loadingDiv.className = 'lca-muted';
        loadingDiv.style.padding = '8px';
        loadingDiv.textContent = '正在拉取上游 /models 列表...';
        listWrap.appendChild(loadingDiv);
        return;
      }
      const q = modelSearchQuery.trim().toLowerCase();
      const filtered = q ? cached.filter((id) => id.toLowerCase().includes(q)) : cached;
      if (filtered.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'lca-muted';
        empty.style.padding = '8px';
        empty.textContent = cached.length === 0 ? '暂无缓存模型，点击「拉取模型」获取最新列表。' : '未匹配到模型。';
        listWrap.appendChild(empty);
        return;
      }
      for (const id of filtered.slice(0, 80)) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'lca-popover-item';
        const isCur = id === customProf.model;
        const lbl = document.createElement('span');
        lbl.style.fontFamily = 'var(--lca-mono)';
        lbl.style.fontSize = '12px';
        lbl.style.fontWeight = isCur ? '500' : '400';
        lbl.style.overflow = 'hidden';
        lbl.style.textOverflow = 'ellipsis';
        lbl.style.whiteSpace = 'nowrap';
        lbl.textContent = id;
        btn.appendChild(lbl);
        if (isCur) {
          const dot = document.createElement('span');
          dot.className = 'lca-halo-dot';
          btn.appendChild(dot);
        }
        btn.addEventListener('click', () => {
          setActiveCustomProfileModel(id);
          closeAtPopover();
          syncComposerControls();
          onSettingsChanged?.();
        });
        listWrap.appendChild(btn);
      }
    };

    const searchInp = document.createElement('input');
    searchInp.className = 'lca-input';
    searchInp.style.height = '32px';
    searchInp.style.margin = '4px 0 6px';
    searchInp.style.fontSize = '12.5px';
    searchInp.placeholder = '筛选模型名称...';
    searchInp.value = modelSearchQuery;
    searchInp.addEventListener('input', (e) => {
      modelSearchQuery = e.target.value;
      renderList();
    });

    renderList();
    atPopover.append(searchInp, listWrap);

    if (autoFetchIfEmpty && cached.length === 0 && !fetchingModels) {
      fetchModelsForChatPicker();
    }
  }

  function openThinkingPopover() {
    atPopoverOpen = true;
    atPopoverMode = 'thinking';
    atPopover.style.display = 'block';
    atPopover.innerHTML = '';

    const head = document.createElement('div');
    head.className = 'lca-popover-head';
    head.textContent = '思考档位（AUTO 默认不传入思考参数）';
    atPopover.appendChild(head);

    const currentEffort = getActiveReasoningEffort();
    for (const opt of REASONING_EFFORT_OPTIONS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'lca-popover-item';
      const active = (currentEffort || '') === opt.value;
      const lbl = document.createElement('span');
      lbl.style.fontWeight = active ? '500' : '400';
      lbl.textContent = opt.label;
      btn.appendChild(lbl);
      if (active) {
        const dot = document.createElement('span');
        dot.className = 'lca-halo-dot';
        btn.appendChild(dot);
      }
      btn.addEventListener('click', () => {
        setActiveReasoningEffort(opt.value);
        closeAtPopover();
        syncComposerControls();
        onSettingsChanged?.();
      });
      atPopover.appendChild(btn);
    }
  }

  function openPermissionPopover() {
    atPopoverOpen = true;
    atPopoverMode = 'permission';
    atPopover.style.display = 'block';
    atPopover.innerHTML = '';

    const head = document.createElement('div');
    head.className = 'lca-popover-head';
    head.textContent = '工具读写权限档位';
    atPopover.appendChild(head);

    const curPerm = getSettings()?.permissionMode || PERMISSION_MODES.WORKSPACE_AUTO;
    const perms = [
      {
        value: PERMISSION_MODES.WORKSPACE_AUTO,
        title: '工作区自动放行（推荐）',
        desc: '源码内自动读写与校验，回写酒馆前仍需确认',
      },
      {
        value: PERMISSION_MODES.STRICT,
        title: '严格确认模式',
        desc: '每次写文件、改文件或执行校验均弹窗批准',
      },
    ];
    for (const pm of perms) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'lca-popover-item';
      const active = curPerm === pm.value;
      const box = document.createElement('div');
      box.style.minWidth = '0';
      box.style.flex = '1';
      const t = document.createElement('div');
      t.style.fontWeight = active ? '500' : '400';
      t.textContent = pm.title;
      const d = document.createElement('div');
      d.className = 'lca-popover-item-sub';
      d.textContent = pm.desc;
      box.append(t, d);
      btn.appendChild(box);
      if (active) {
        const dot = document.createElement('span');
        dot.className = 'lca-halo-dot';
        btn.appendChild(dot);
      }
      btn.addEventListener('click', () => {
        updateSettings({ permissionMode: pm.value });
        closeAtPopover();
        syncComposerControls();
        onSettingsChanged?.();
      });
      atPopover.appendChild(btn);
    }
  }

  function openAtRootMenu() {
    atPopoverOpen = true;
    atPopoverMode = 'root';
    atPopover.style.display = 'block';
    atPopover.innerHTML = '';

    const items = [
      {
        icon: 'paperclip',
        label: '上传本地附件',
        hint: '读取文本/JSON/HTML/MD 源码附件',
        enabled: true,
        onClick: () => {
          closeAtPopover();
          hiddenUploadInput.click();
        },
      },
      {
        icon: 'file',
        label: '@选文件',
        hint: '引用当前工作区源码文件（附 Token 估算）',
        enabled: true,
        onClick: () => openAtFilePicker(),
      },
      {
        icon: 'chat',
        label: '@最近试玩',
        hint: '只读最近 1–5 楼酒馆试玩记录',
        enabled: true,
        onClick: () => openAtRecentFloorsMenu(),
      },
      {
        icon: 'bug',
        label: '@前端报错',
        hint: '按需单次视口体检（平时零负载）',
        enabled: true,
        onClick: () => attachFrontendInspectionSnapshot(),
      },
      {
        icon: 'book',
        label: '@当前世界书',
        hint: '只读绑定外部世界书 / 源码世界书摘要',
        enabled: true,
        onClick: () => attachCurrentWorldbookSummary(),
      },
      {
        icon: 'database',
        label: '@MVU状态',
        hint: '只读当前试玩 MVU / stat_data 变量快照',
        enabled: true,
        onClick: () => attachMvuStateSnapshot(),
      },
    ];

    for (const item of items) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'lca-at-item';
      btn.disabled = !item.enabled;
      const leftWrap = document.createElement('span');
      leftWrap.className = 'lca-popover-item-left';
      const ico = createIcon(item.icon);
      ico.style.color = 'var(--lca-text-muted)';
      const left = document.createElement('span');
      left.style.fontWeight = '500';
      left.textContent = item.label;
      leftWrap.append(ico, left);
      const right = document.createElement('span');
      right.className = 'lca-muted';
      right.textContent = item.hint;
      btn.append(leftWrap, right);
      if (item.enabled && item.onClick) {
        btn.addEventListener('click', item.onClick);
      }
      atPopover.appendChild(btn);
    }
  }

  function appendSystemNotice(text, isError = false) {
    const div = document.createElement('div');
    div.className = `lca-callout ${isError ? 'is-danger' : 'is-info'}`;
    div.textContent = text;
    messagesEl.appendChild(div);
    scrollToBottom(true);
  }

  function renderSessionMessages() {
    messagesEl.innerHTML = '';
    const msgs = activeSession?.messages || [];

    if (msgs.length === 0) {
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

    for (let i = 0; i < msgs.length; i += 1) {
      const msg = msgs[i];
      const kind = msg?.meta?.kind;

      // Skip internal tool_result / format_correction user turns; they are attached to preceding tool pills
      if (kind === 'tool_result' || kind === 'format_correction') {
        continue;
      }

      if (msg.role === 'user') {
        const wrap = document.createElement('div');
        wrap.className = 'lca-msg is-user';
        const bubble = document.createElement('div');
        bubble.className = 'lca-bubble';
        bubble.textContent = msg.content;
        wrap.appendChild(bubble);
        messagesEl.appendChild(wrap);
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
          const nextMsg = msgs[i + 1];
          const resultsById = new Map(
            (nextMsg?.meta?.kind === 'tool_result' ? nextMsg.meta.toolResults || [] : []).map((r) => [r.id, r]),
          );
          const group = document.createElement('div');
          group.className = 'lca-steps-group';
          for (const call of toolCalls) {
            const res = resultsById.get(call.id);
            const target = call.args?.path || call.args?.query || call.args?.subcommand || call.args?.scope || '';
            group.appendChild(makeStepPill({
              name: call.name,
              target,
              status: res ? (res.ok ? 'ok' : 'error') : 'ok',
              durationMs: res?.durationMs,
              args: call.args,
              outputText: res?.error || res?.summary || '',
            }));
          }
          wrap.appendChild(group);
        } else if (!parsed.prose && msg.content.trim()) {
          const bubble = document.createElement('div');
          bubble.className = 'lca-bubble';
          updateBubbleContentIncremental(bubble, msg.content);
          wrap.appendChild(bubble);
        }

        messagesEl.appendChild(wrap);
      }
    }

    scrollToBottom(true);
  }

  function flushStreamRender() {
    throttleTimer = null;
    if (destroyed || pendingStreamText === null || !liveStreamBubbleEl) return;
    const textToRender = pendingStreamText;
    pendingStreamText = null;

    if (rafId !== null) {
      cancelAnimationFrame(rafId);
    }
    rafId = requestAnimationFrame(() => {
      rafId = null;
      if (destroyed || !liveStreamBubbleEl) return;
      const preview = extractStreamingPreview(textToRender);
      const display = preview.visibleProse || (preview.inToolBlock ? '正在准备工具调用...' : '...');
      updateBubbleContentIncremental(liveStreamBubbleEl, display);
      scrollToBottom(false);
    });
  }

  function scheduleStreamRender(cleanSoFar) {
    pendingStreamText = cleanSoFar;
    if (throttleTimer === null) {
      throttleTimer = setTimeout(flushStreamRender, DEFAULT_LIMITS.STREAM_RENDER_THROTTLE_MS);
    }
  }

  function ensureLiveTurnContainers() {
    const emptyEl = messagesEl.querySelector('.lca-empty-state');
    if (emptyEl) emptyEl.remove();

    liveStreamMsgEl = document.createElement('div');
    liveStreamMsgEl.className = 'lca-msg is-assistant';

    liveStreamBubbleEl = document.createElement('div');
    liveStreamBubbleEl.className = 'lca-bubble';
    liveStreamBubbleEl.textContent = '思考中...';

    liveStepsContainer = document.createElement('div');
    liveStepsContainer.className = 'lca-steps-group';

    liveStreamMsgEl.append(liveStreamBubbleEl, liveStepsContainer);
    messagesEl.appendChild(liveStreamMsgEl);
    liveToolPills = new Map();
    scrollToBottom(true);
  }

  function showStrictConfirmModal(call) {
    if (destroyed) return Promise.resolve(false);
    return new Promise((resolve) => {
      let settled = false;
      const overlay = document.createElement('div');
      overlay.className = 'lca-confirm-modal';

      const finish = (decision) => {
        if (settled) return;
        settled = true;
        if (cancelPendingConfirmModal === finishFalse) {
          cancelPendingConfirmModal = null;
        }
        overlay.remove();
        resolve(decision);
      };
      const finishFalse = () => finish(false);
      cancelPendingConfirmModal = finishFalse;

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

  async function appendChangeSummaryCardIfDirty() {
    const ws = getWorkspaceId();
    if (!apiClient?.getCardDiffSummary || destroyed) return;
    const seq = ++diffCardSeq;
    try {
      const cardEl = await createChatChangeSummaryCard({
        apiClient,
        workspaceId: ws,
        modalParent: container,
        onApplied: () => {
          onWorkspaceDiffChanged?.();
          onSessionMutated?.();
        },
      });
      if (destroyed || seq !== diffCardSeq) return;
      messagesEl.querySelectorAll('.lca-change-summary-card').forEach((n) => n.remove());
      if (cardEl) {
        messagesEl.appendChild(cardEl);
        scrollToBottom(true);
      }
    } catch {
      // ignore if workspace has no card baseline yet
    }
  }

  function buildRunnerCallbacks() {
    return {
      onStatusChange: () => {
        if (destroyed) return;
        updateSendButtonState();
        updateResumeBanner();
      },
      onTurnStart: () => {
        if (destroyed) return;
        ensureLiveTurnContainers();
      },
      onStreamDelta: ({ cleanSoFar }) => {
        if (destroyed) return;
        scheduleStreamRender(cleanSoFar);
      },
      onTurnParsed: ({ parsed }) => {
        if (destroyed) return;
        if (throttleTimer) {
          clearTimeout(throttleTimer);
          throttleTimer = null;
        }
        pendingStreamText = null;
        if (liveStreamBubbleEl) {
          if (parsed.prose) {
            updateBubbleContentIncremental(liveStreamBubbleEl, parsed.prose);
          } else {
            liveStreamBubbleEl.remove();
            liveStreamBubbleEl = null;
          }
        }
      },
      onToolStart: ({ call }) => {
        if (destroyed || !liveStepsContainer) return;
        const target = call.args?.path || call.args?.query || call.args?.subcommand || call.args?.scope || '';
        const pill = makeStepPill({
          name: call.name,
          target,
          status: 'running',
          args: call.args,
        });
        liveToolPills.set(call.id, pill);
        liveStepsContainer.appendChild(pill);
        scrollToBottom(false);
      },
      onToolFinish: ({ call, result }) => {
        if (destroyed) return;
        const oldPill = liveToolPills.get(call.id);
        const target = call.args?.path || call.args?.query || call.args?.subcommand || call.args?.scope || '';
        const outputText = result.ok
          ? (typeof result.output === 'string' ? result.output : JSON.stringify(result.output, null, 2))
          : (result.error || '执行失败');
        const nextPill = makeStepPill({
          name: call.name,
          target,
          status: result.ok ? 'ok' : 'error',
          durationMs: result.durationMs,
          args: call.args,
          outputText,
        });
        if (oldPill && oldPill.parentNode) {
          oldPill.replaceWith(nextPill);
        } else if (liveStepsContainer) {
          liveStepsContainer.appendChild(nextPill);
        }
        liveToolPills.set(call.id, nextPill);
        scrollToBottom(false);
      },
      onConfirmTool: (call) => showStrictConfirmModal(call),
      onStepUpdate: ({ type, attempt, errors }) => {
        if (destroyed) return;
        if (type === 'format_retry') {
          appendSystemNotice(`检测到工具格式小瑕疵，正在自动纠错重试（第 ${attempt} 次）：${errors.join('；')}`);
        }
      },
      onComplete: () => {
        if (destroyed) return;
        if (throttleTimer) {
          clearTimeout(throttleTimer);
          throttleTimer = null;
        }
        pendingStreamText = null;
        syncToolbarMeta();
        renderSessionMessages();
        onWorkspaceDiffChanged?.();
        onSessionMutated?.();
        appendChangeSummaryCardIfDirty();
      },
      onAborted: () => {
        if (destroyed) return;
        syncToolbarMeta();
        renderSessionMessages();
        appendSystemNotice('已停止当前生成，进度已落盘，随时可点击上方【继续执行】续接。');
        updateResumeBanner();
        onSessionMutated?.();
      },
      onMaxStepsReached: ({ maxSteps }) => {
        if (destroyed) return;
        syncToolbarMeta();
        renderSessionMessages();
        appendSystemNotice(`已达到单次任务步数上限（${maxSteps} 步），可点击上方【继续执行】推进后续步骤。`);
        updateResumeBanner();
        onSessionMutated?.();
      },
      onError: (err) => {
        if (destroyed) return;
        syncToolbarMeta();
        renderSessionMessages();
        appendSystemNotice(`执行出错：${err?.message || err}`, true);
        updateResumeBanner();
        onSessionMutated?.();
      },
    };
  }

  async function ensureActiveSession(opts = {}) {
    const health = getHealth?.();
    if (!health?.ok) {
      syncToolbarMeta();
      return null;
    }

    const ws = opts.workspaceId || getSettings()?.activeWorkspaceId || DEFAULT_WORKSPACE_ID;
    activeWorkspaceId = ws;

    if (opts.createNew) {
      const resp = await apiClient.createSession(ws, opts.title || '写卡对话');
      activeSession = resp.session;
      updateSettings({ activeWorkspaceId: ws, activeSessionId: activeSession.id });
      syncToolbarMeta();
      renderSessionMessages();
      updateResumeBanner();
      onSessionMutated?.();
      return activeSession;
    }

    if (opts.sessionId) {
      try {
        const resp = await apiClient.getSession(ws, opts.sessionId);
        activeSession = resp.session;
        updateSettings({ activeWorkspaceId: ws, activeSessionId: activeSession.id });
        syncToolbarMeta();
        renderSessionMessages();
        updateResumeBanner();
        return activeSession;
      } catch {
        // Fallback below if session no longer exists
      }
    }

    if (activeSession && activeSession.workspaceId === ws) {
      syncToolbarMeta();
      return activeSession;
    }

    const settings = getSettings();
    if (settings?.activeSessionId) {
      try {
        const resp = await apiClient.getSession(ws, settings.activeSessionId);
        if (resp?.session && !resp.session.archived) {
          activeSession = resp.session;
          syncToolbarMeta();
          renderSessionMessages();
          updateResumeBanner();
          return activeSession;
        }
      } catch {
        // ignore missing saved activeSessionId
      }
    }

    const listResp = await apiClient.listSessions(ws, { includeArchived: false }).catch(() => ({ sessions: [] }));
    const available = listResp?.sessions || [];
    if (available.length > 0) {
      const resp = await apiClient.getSession(ws, available[0].id);
      activeSession = resp.session;
    } else {
      const resp = await apiClient.createSession(ws, '写卡对话');
      activeSession = resp.session;
      onSessionMutated?.();
    }
    updateSettings({ activeWorkspaceId: ws, activeSessionId: activeSession.id });
    syncToolbarMeta();
    renderSessionMessages();
    updateResumeBanner();
    return activeSession;
  }

  async function handleSendOrStop() {
    if (agentRunner.isRunning()) {
      agentRunner.stop();
      return;
    }

    const text = textarea.value.trim();
    if (!text) return;

    const health = getHealth?.();
    if (!health?.ok) {
      appendSystemNotice('Server Plugin 尚未连通，请先在引导或设置中启用后端插件。', true);
      onOpenSettings?.();
      return;
    }

    closeAtPopover();
    const session = await ensureActiveSession();
    if (!session) return;

    const sendingAttachments = attachments.slice();
    attachments = [];
    renderAttachments();
    textarea.value = '';
    autoResizeTextarea();

    // Immediately render user message in UI
    const emptyEl = messagesEl.querySelector('.lca-empty-state');
    if (emptyEl) emptyEl.remove();
    const userWrap = document.createElement('div');
    userWrap.className = 'lca-msg is-user';
    const userBubble = document.createElement('div');
    userBubble.className = 'lca-bubble';
    userBubble.textContent = sendingAttachments.length > 0
      ? `${text}\n\n[已附 ${sendingAttachments.map((a) => a.path).join(', ')}]`
      : text;
    userWrap.appendChild(userBubble);
    messagesEl.appendChild(userWrap);
    scrollToBottom(true);

    try {
      await agentRunner.sendUserMessage(
        session,
        { text, attachments: sendingAttachments },
        buildRunnerCallbacks(),
      );
    } catch {
      // handled in onError callback
    }
  }

  // Event bindings
  atBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (atPopoverOpen && atPopoverMode === 'root') closeAtPopover();
    else openAtRootMenu();
  });

  modelBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (atPopoverOpen && atPopoverMode === 'model') closeAtPopover();
    else {
      modelSearchQuery = '';
      fetchModelsError = '';
      openModelPickerPopover(true);
    }
  });

  thinkingBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (atPopoverOpen && atPopoverMode === 'thinking') closeAtPopover();
    else openThinkingPopover();
  });

  ctxBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (atPopoverOpen && atPopoverMode === 'context') closeAtPopover();
    else openContextPopover();
  });

  permBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (atPopoverOpen && atPopoverMode === 'permission') closeAtPopover();
    else openPermissionPopover();
  });

  textarea.addEventListener('input', () => {
    autoResizeTextarea();
    syncContextRing();
    if (textarea.value.endsWith('@') && !atPopoverOpen) {
      openAtRootMenu();
    }
  });

  // Strict UX contract: default is click button to send; pressing Enter on keyboard ONLY inserts newline!
  textarea.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && atPopoverOpen) {
      e.preventDefault();
      closeAtPopover();
    }
  });

  sendBtn.addEventListener('click', () => handleSendOrStop());

  resumeBtn.addEventListener('click', async () => {
    if (!activeSession || agentRunner.isRunning()) return;
    try {
      await agentRunner.resumeSession(activeSession, buildRunnerCallbacks());
    } catch {
      // handled in onError
    }
  });

  backHomeBtn.addEventListener('click', () => {
    if (agentRunner.isRunning()) return;
    onBackHome?.();
  });

  archiveBtn.addEventListener('click', async () => {
    if (!activeSession || agentRunner.isRunning()) return;
    const nextArchived = !activeSession.archived;
    try {
      const resp = await apiClient.updateSessionMeta(getWorkspaceId(), activeSession.id, {
        archived: nextArchived,
      });
      activeSession = resp.session;
      onSessionMutated?.();
      if (nextArchived) {
        updateSettings({ activeSessionId: '' });
        onSessionArchived?.(activeSession);
      } else {
        syncToolbarMeta();
        appendSystemNotice('已恢复该会话为活跃状态。');
      }
    } catch (err) {
      appendSystemNotice(`操作失败：${err.message}`, true);
    }
  });

  const onDocClickOutside = (e) => {
    if (!atPopoverOpen) return;
    if (composerWrap.contains(e.target)) return;
    closeAtPopover();
  };
  document.addEventListener('click', onDocClickOutside);

  return {
    async activate(opts = {}) {
      updateSendButtonState();
      await ensureActiveSession(opts);
      if (destroyed) return;
      if (Array.isArray(opts.initialAttachments) && opts.initialAttachments.length > 0) {
        attachments = opts.initialAttachments.slice();
        renderAttachments();
      }
      if (opts.initialPrompt && typeof opts.initialPrompt === 'string') {
        textarea.value = opts.initialPrompt;
        autoResizeTextarea();
      } else if (typeof opts.draftText === 'string' && opts.draftText) {
        textarea.value = opts.draftText;
        autoResizeTextarea();
      }
      if (opts.openAtMenu) {
        openAtRootMenu();
      } else if (opts.autoSend && textarea.value.trim()) {
        await handleSendOrStop();
        return;
      }
      await appendChangeSummaryCardIfDirty();
    },
    getActiveSessionId() {
      return activeSession?.id || '';
    },
    getDraftText() {
      return textarea.value || '';
    },
    getActiveSessionMeta() {
      if (!activeSession) return null;
      return {
        status: activeSession.status || 'idle',
        stepCount: Number(activeSession.stepCount) || 0,
        messageCount: Array.isArray(activeSession.messages) ? activeSession.messages.length : 0,
        touchedFileCount: Array.isArray(activeSession.touchedFiles) ? activeSession.touchedFiles.length : 0,
        canResume: Boolean(activeSession.resumeState?.canResume),
        resumeReason: activeSession.resumeState?.reason || null,
      };
    },
    onKeyboardStateChange({ keyboardLikelyOpen }) {
      if (keyboardLikelyOpen) {
        scrollToBottom(true);
      }
    },
    destroy() {
      destroyed = true;
      activeModelsFetchCtrl?.abort('VIEW_UNMOUNTED');
      activeModelsFetchCtrl = null;
      cancelPendingConfirmModal?.();
      cancelPendingConfirmModal = null;
      document.removeEventListener('click', onDocClickOutside);
      if (throttleTimer) clearTimeout(throttleTimer);
      if (rafId !== null) cancelAnimationFrame(rafId);
      container.innerHTML = '';
    },
  };
}
