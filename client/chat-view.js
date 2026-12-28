import {
  DEFAULT_LIMITS,
  DEFAULT_WORKSPACE_ID,
  PERMISSION_MODES,
  REASONING_EFFORT_OPTIONS,
} from '../shared/constants.js';
import { extractStreamingPreview, extractThinkingTags } from '../shared/tool-protocol.js';
import {
  extractEditableUserText,
  findLastRealUserMessageIndex,
} from './agent-runner.js';
import {
  ASSET_UPLOAD_ACCEPT_ATTR,
  UPLOAD_ACCEPT_ATTR,
  readLocalFileAsAttachment,
  readLocalFileForWorkspaceUpload,
} from './attachment-upload.js';
import {
  estimateContextUsage,
  formatTokenCount,
  updateContextRingButton,
} from './context-meter.js';
import { createChatChangeSummaryCard } from './diff-view.js';
import { ICON_MARKUP, createIcon } from './icons.js';
import {
  getActiveApiSchemeSummary,
  getActiveReasoningEffort,
  setActiveReasoningEffort,
  updateSettings,
} from './storage.js';
import {
  makeStepPill,
  makeThinkingPill,
  openStrictConfirmModal,
  renderSessionMessageList,
  updateBubbleContentIncremental,
  updateThinkingPill,
} from './chat/message-renderer.js';
import { createChatPopoverController } from './chat/at-popovers.js';

/**
 * Minimal Pure-Chat Workbench View:
 * - Compact session bar + resume banner
 * - Message list with AGY collapsible step pills (`./chat/message-renderer.js`)
 * - `@` mentions / attachment / model / thinking / context / permission popovers (`./chat/at-popovers.js`)
 * - Throttled (100ms + rAF) morphdom streaming updates on ONLY the trailing bubble
 * - Persistent composer DOM preserving focus/IME stability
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
  onCloseGlobalPopovers = null,
  onSessionArchived,
  onSessionMutated,
  onWorkspaceDiffChanged = null,
}) {
  let activeSession = null;
  let activeWorkspaceId = getSettings()?.activeWorkspaceId || DEFAULT_WORKSPACE_ID;
  let attachments = [];
  let liveStreamMsgEl = null;
  let liveStatusEl = null;
  let liveStatusTextEl = null;
  let liveStatusTimerEl = null;
  let liveThinkingSlotEl = null;
  let liveThinkingPillEl = null;
  let liveBubbleSlotEl = null;
  let liveStreamBubbleEl = null;
  let liveStepsContainer = null;
  let liveToolPills = new Map();
  let liveTurnStepIndex = 0;
  let liveTurnStartedAt = 0;
  let liveNativeReasoning = '';
  let liveInlineReasoning = '';
  let pendingStreamText = null;
  let pendingReasoningDirty = false;
  let throttleTimer = null;
  let reasoningThrottleTimer = null;
  let statusClockTimer = null;
  let rafId = null;
  let ringScheduleTimer = null;
  let sendingLock = false;
  let lastKeyboardOpen = false;
  let stickyBottom = true;
  let lastKnownScrollTop = 0;
  let destroyed = false;
  let diffCardSeq = 0;
  let cancelPendingConfirmModal = null;
  const viewAbortCtrl = new AbortController();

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
  const resumeActions = document.createElement('div');
  resumeActions.className = 'lca-resume-actions';
  const resumeBtn = document.createElement('button');
  resumeBtn.type = 'button';
  resumeBtn.className = 'lca-btn is-sm is-primary';
  resumeBtn.textContent = '继续执行';
  const retryBannerBtn = document.createElement('button');
  retryBannerBtn.type = 'button';
  retryBannerBtn.className = 'lca-btn is-sm';
  retryBannerBtn.textContent = '重试上一轮';
  retryBannerBtn.title = '丢弃上一轮残缺或出错回复，从最后一条用户指令重新执行（不动工作区源码）';
  resumeActions.append(resumeBtn, retryBannerBtn);
  resumeBanner.append(resumeText, resumeActions);

  const messagesEl = document.createElement('div');
  messagesEl.className = 'lca-messages';
  messagesEl.addEventListener('scroll', () => {
    const curTop = messagesEl.scrollTop;
    const gap = messagesEl.scrollHeight - curTop - messagesEl.clientHeight;
    if (curTop < lastKnownScrollTop - 2 && gap > 56) {
      stickyBottom = false;
    } else if (gap <= 32) {
      stickyBottom = true;
    }
    lastKnownScrollTop = curTop;
  }, { passive: true });

  // Antigravity double-layer composer (persistent DOM — never torn down during input/popover updates)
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
    if (res.attachment.kind === 'uploaded_image') {
      const existingImgs = attachments.filter((a) => a.kind === 'uploaded_image');
      if (existingImgs.length >= DEFAULT_LIMITS.MULTIMODAL_MAX_IMAGES_PER_MSG) {
        appendSystemNotice(`单条消息最多附加 ${DEFAULT_LIMITS.MULTIMODAL_MAX_IMAGES_PER_MSG} 张图片。`, true);
        return;
      }
      const totalImgBytes = existingImgs.reduce((sum, a) => sum + (Number(a.byteLength) || 0), 0)
        + (Number(res.attachment.byteLength) || 0);
      if (totalImgBytes > DEFAULT_LIMITS.MULTIMODAL_TOTAL_IMAGE_MAX_BYTES) {
        const limitMb = (DEFAULT_LIMITS.MULTIMODAL_TOTAL_IMAGE_MAX_BYTES / (1024 * 1024)).toFixed(1);
        appendSystemNotice(`当前消息附加图片总大小超出上限（${limitMb} MB），请移除部分图片后再试（避免超过 4MB 请求限制）。`, true);
        return;
      }
    }
    attachments.push(res.attachment);
    renderAttachments();
    textarea.focus();
  });

  const hiddenAssetInput = document.createElement('input');
  hiddenAssetInput.type = 'file';
  hiddenAssetInput.accept = ASSET_UPLOAD_ACCEPT_ATTR;
  hiddenAssetInput.style.display = 'none';
  hiddenAssetInput.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    hiddenAssetInput.value = '';
    if (!file || destroyed) return;
    const mode = popovers.getPendingAssetUploadMode() === 'cover' ? 'cover' : 'asset';
    const readRes = await readLocalFileForWorkspaceUpload(file, { coverOnly: mode === 'cover' });
    if (destroyed) return;
    if (!readRes.ok) {
      appendSystemNotice(readRes.error, true);
      return;
    }
    if (typeof apiClient?.uploadCardAsset !== 'function') {
      appendSystemNotice('当前环境未提供工作区资产上传接口。', true);
      return;
    }
    try {
      const uploaded = await apiClient.uploadCardAsset(getWorkspaceId(), {
        mode,
        ...readRes.payload,
      });
      if (destroyed) return;
      if (mode === 'cover') {
        appendSystemNotice(`已更新当前角色卡自定义封面 PNG（${Math.max(1, Math.round((uploaded.size || 0) / 1024))} KB），原卡永久备份已完整保留；热回写酒馆后生效。`);
      } else {
        appendSystemNotice(`已将资产上传至工作区「${uploaded.path}」（${Math.max(1, Math.round((uploaded.size || 0) / 1024))} KB），未占用对话上下文。`);
      }
      onWorkspaceDiffChanged?.();
    } catch (err) {
      if (!destroyed) appendSystemNotice(`上传失败：${err?.message || err}`, true);
    }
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
  composerLimit.append(atPopover, attachChipsEl, composerOuter, hiddenUploadInput, hiddenAssetInput);
  composerWrap.appendChild(composerLimit);

  container.append(toolbar, resumeBanner, messagesEl, composerWrap);

  function getWorkspaceId() {
    return activeSession?.workspaceId || activeWorkspaceId || getSettings()?.activeWorkspaceId || DEFAULT_WORKSPACE_ID;
  }

  function isNearBottom() {
    const gap = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight;
    return gap < 80;
  }

  /**
   * Samples scroll intent BEFORE a DOM mutation grows `scrollHeight`:
   * - If `scrollHeight` grew on its own while `scrollTop` stayed at `lastKnownScrollTop`,
   *   keep `stickyBottom` intact so bursts / non-streaming replies / image loads NEVER lose auto-follow.
   * - If `scrollTop` moved away from `lastKnownScrollTop` and is far from bottom (>80px),
   *   respect the up-scrolled user immediately (even without a synthetic `scroll` event).
   */
  function sampleShouldFollowBeforeMutation() {
    const curTop = messagesEl.scrollTop;
    const gap = messagesEl.scrollHeight - curTop - messagesEl.clientHeight;
    if (gap <= 32) {
      stickyBottom = true;
    } else if (gap > 80 && curTop !== lastKnownScrollTop) {
      stickyBottom = false;
    }
    lastKnownScrollTop = curTop;
    return stickyBottom;
  }

  function scrollToBottom(force = false) {
    if (force) stickyBottom = true;
    if (force || stickyBottom) {
      messagesEl.scrollTop = messagesEl.scrollHeight;
      lastKnownScrollTop = messagesEl.scrollTop;
    }
  }

  function autoResizeTextarea() {
    textarea.style.height = 'auto';
    textarea.style.height = `${Math.min(132, Math.max(26, textarea.scrollHeight))}px`;
  }

  function appendSystemNotice(text, isError = false) {
    const div = document.createElement('div');
    div.className = `lca-callout ${isError ? 'is-danger' : 'is-info'}`;
    div.textContent = text;
    messagesEl.appendChild(div);
    scrollToBottom(true);
  }

  function syncPopoverButtonStates() {
    const isReadOnly = (getSettings()?.permissionMode || PERMISSION_MODES.WORKSPACE_AUTO) === PERMISSION_MODES.READ_ONLY;
    const isOpen = popovers.isOpen();
    const mode = popovers.getMode();
    const isAtRootGroup = isOpen && ['root', 'files', 'recent', 'upload-asset'].includes(mode);
    atBtn.classList.toggle('is-active', isAtRootGroup);
    modelBtn.classList.toggle('is-open', isOpen && mode === 'model');
    thinkingBtn.classList.toggle('is-open', isOpen && mode === 'thinking');
    ctxBtn.classList.toggle('is-active', isOpen && mode === 'context');
    permBtn.classList.toggle('is-active', isReadOnly || (isOpen && mode === 'permission'));
  }

  function syncContextRing() {
    const scheme = getActiveApiSchemeSummary();
    const healthSnap = getHealth?.();
    const hasSession = Boolean(activeSession);
    const usage = estimateContextUsage({
      sessionMessages: activeSession?.messages || [],
      lastUsage: activeSession?.lastUsage || null,
      modelId: scheme?.model || '',
      draftText: textarea.value || '',
      attachments,
      settings: getSettings(),
      workspaceId: activeSession?.workspaceId || getSettings().activeWorkspaceId,
      twInstalled: Boolean(healthSnap?.twWorkspace?.installed),
      hasActiveSession: hasSession,
    });
    updateContextRingButton(ctxBtn, usage.ratio, usage.level);
    if (!hasSession) {
      ctxBtn.title = `未在会话中 · 当前上下文 ${usage.totalTokens.toLocaleString('en-US')} / ${formatTokenCount(usage.limitTokens)} tok`;
    } else {
      const modeTag = usage.isRealUsage ? '真实 usage' : '约';
      ctxBtn.title = `上下文与总 Token（${modeTag}）：${usage.totalTokens.toLocaleString('en-US')} / ${formatTokenCount(usage.limitTokens)} tok（${usage.percent.toFixed(1)}%）`;
    }
    ctxBtn.classList.toggle('is-active', popovers.isOpen() && popovers.getMode() === 'context');
    return usage;
  }

  function scheduleContextRingSync() {
    if (ringScheduleTimer !== null) return;
    ringScheduleTimer = setTimeout(() => {
      ringScheduleTimer = null;
      if (!destroyed && !agentRunner.isRunning()) syncContextRing();
    }, 220);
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

    const permMode = getSettings()?.permissionMode || PERMISSION_MODES.WORKSPACE_AUTO;
    const isStrict = permMode === PERMISSION_MODES.STRICT;
    const isReadOnly = permMode === PERMISSION_MODES.READ_ONLY;
    permBtn.innerHTML = isReadOnly
      ? ICON_MARKUP.shieldLock
      : (isStrict ? ICON_MARKUP.shieldAlert : ICON_MARKUP.shieldCheck);
    permBtn.classList.toggle('is-warn', isStrict);
    permBtn.title = isReadOnly
      ? '读写权限：纯只读问答（完全禁写，点击切换）'
      : (isStrict ? '读写权限：严格确认模式（点击切换）' : '读写权限：工作区自动放行（点击切换）');

    syncPopoverButtonStates();
    syncContextRing();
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

  function syncMessageActionButtons() {
    const locked = agentRunner.isRunning() || sendingLock;
    const btns = messagesEl.querySelectorAll('.lca-msg-action-btn');
    for (let i = 0; i < btns.length; i += 1) {
      btns[i].disabled = locked;
    }
    resumeBtn.disabled = locked;
    retryBannerBtn.disabled = locked;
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
    syncMessageActionButtons();
  }

  function updateResumeBanner() {
    const canResume = Boolean(activeSession?.resumeState?.canResume) && !agentRunner.isRunning();
    resumeBanner.style.display = canResume ? 'flex' : 'none';
    if (canResume) {
      const stepIdx = activeSession.resumeState.stepIndex || activeSession.stepCount || 0;
      resumeText.textContent = `上次任务在第 ${stepIdx} 步中断或暂停，进度已落盘保存。`;
      const hasUserTurn = findLastRealUserMessageIndex(activeSession?.messages) >= 0;
      retryBannerBtn.style.display = hasUserTurn ? '' : 'none';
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

  const popovers = createChatPopoverController({
    atPopover,
    textarea,
    hiddenUploadInput,
    hiddenAssetInput,
    apiClient,
    frontendInspector,
    getSettings,
    getWorkspaceId,
    isDestroyed: () => destroyed,
    addAttachment: (att) => {
      attachments.push(att);
      renderAttachments();
    },
    appendSystemNotice,
    syncPopoverButtonStates,
    syncComposerControls,
    syncContextRing,
    autoResizeTextarea,
    onOpenSettings,
    onSettingsChanged,
    onCloseGlobalPopovers,
  });

  function stopLiveStatusClock() {
    if (statusClockTimer !== null) {
      clearInterval(statusClockTimer);
      statusClockTimer = null;
    }
  }

  function removeLiveStatusBar() {
    stopLiveStatusClock();
    if (liveStatusEl) {
      liveStatusEl.remove();
      liveStatusEl = null;
      liveStatusTextEl = null;
      liveStatusTimerEl = null;
    }
  }

  function setLiveStatusText(text) {
    if (liveStatusTextEl && liveStatusTextEl.textContent !== text) {
      liveStatusTextEl.textContent = text;
    }
  }

  function clearStreamRenderState({ resetLiveNodes = true } = {}) {
    if (throttleTimer !== null) {
      clearTimeout(throttleTimer);
      throttleTimer = null;
    }
    if (reasoningThrottleTimer !== null) {
      clearTimeout(reasoningThrottleTimer);
      reasoningThrottleTimer = null;
    }
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    pendingStreamText = null;
    pendingReasoningDirty = false;
    if (resetLiveNodes) {
      removeLiveStatusBar();
      liveStreamMsgEl = null;
      liveThinkingSlotEl = null;
      liveThinkingPillEl = null;
      liveBubbleSlotEl = null;
      liveStreamBubbleEl = null;
      liveStepsContainer = null;
      liveToolPills.clear();
      liveNativeReasoning = '';
      liveInlineReasoning = '';
    }
  }

  function renderSessionMessages({ preserveScroll = false } = {}) {
    const stick = preserveScroll ? sampleShouldFollowBeforeMutation() : true;
    renderSessionMessageList(messagesEl, activeSession?.messages || [], {
      preserveScroll,
      shouldStickToBottom: stick,
      isNearBottom,
      scrollToBottom,
      isRunning: agentRunner.isRunning() || sendingLock,
      onRetryLastTurn: () => handleRetryLastTurn(),
      onRewindAndRerun: (idx) => handleRewindAndRerun(idx),
      onRewindToEdit: (idx) => handleRewindToEdit(idx),
    });
  }

  function ensureLiveThinkingPill() {
    if (liveThinkingPillEl || !liveThinkingSlotEl) return liveThinkingPillEl;
    liveThinkingPillEl = makeThinkingPill({ text: '', streaming: true, open: true });
    liveThinkingPillEl.setAttribute('data-step-key', `live:think:${liveTurnStepIndex}`);
    liveThinkingSlotEl.style.display = 'block';
    liveThinkingSlotEl.appendChild(liveThinkingPillEl);
    return liveThinkingPillEl;
  }

  function ensureLiveBubble() {
    if (liveStreamBubbleEl || !liveBubbleSlotEl) return liveStreamBubbleEl;
    liveStreamBubbleEl = document.createElement('div');
    liveStreamBubbleEl.className = 'lca-bubble';
    liveBubbleSlotEl.style.display = 'block';
    liveBubbleSlotEl.appendChild(liveStreamBubbleEl);
    return liveStreamBubbleEl;
  }

  function renderCombinedLiveReasoning({ streaming = true } = {}) {
    const combined = [liveNativeReasoning.trim(), liveInlineReasoning.trim()].filter(Boolean).join('\n\n');
    if (!combined) return;
    const shouldFollow = sampleShouldFollowBeforeMutation();
    const pill = ensureLiveThinkingPill();
    if (!pill) return;
    updateThinkingPill(pill, { text: combined, streaming });
    if (streaming) {
      setLiveStatusText(`第 ${liveTurnStepIndex} 步 · 思考中（${combined.length} 字）`);
    }
    if (shouldFollow) scrollToBottom(true);
  }

  function scheduleReasoningRender() {
    pendingReasoningDirty = true;
    if (reasoningThrottleTimer !== null) return;
    reasoningThrottleTimer = setTimeout(() => {
      reasoningThrottleTimer = null;
      if (destroyed || !pendingReasoningDirty) return;
      pendingReasoningDirty = false;
      renderCombinedLiveReasoning({ streaming: true });
    }, DEFAULT_LIMITS.STREAM_RENDER_THROTTLE_MS);
  }

  function flushStreamRender() {
    throttleTimer = null;
    if (destroyed || pendingStreamText === null || !liveStreamMsgEl) return;
    const textToRender = pendingStreamText;
    pendingStreamText = null;

    if (rafId !== null) {
      cancelAnimationFrame(rafId);
    }
    rafId = requestAnimationFrame(() => {
      rafId = null;
      if (destroyed || !liveStreamMsgEl) return;
      const shouldFollow = sampleShouldFollowBeforeMutation();
      const preview = extractStreamingPreview(textToRender);

      if (preview.inlineThinking) {
        liveInlineReasoning = preview.inlineThinking;
        const pill = ensureLiveThinkingPill();
        if (pill) {
          const combined = [liveNativeReasoning.trim(), liveInlineReasoning.trim()].filter(Boolean).join('\n\n');
          updateThinkingPill(pill, {
            text: combined,
            streaming: Boolean(preview.isInlineThinkingOpen) || (!preview.visibleProse && !preview.inToolBlock),
          });
        }
      }

      if (preview.visibleProse) {
        const bubble = ensureLiveBubble();
        if (bubble) updateBubbleContentIncremental(bubble, preview.visibleProse);
      }

      if (preview.inToolBlock) {
        const toolLabel = preview.pendingToolName
          ? `${preview.pendingToolName}${preview.pendingToolTarget ? ` (${preview.pendingToolTarget})` : ''}`
          : '工具调用';
        const charsHint = preview.toolBlockChars > 0 ? ` · ${preview.toolBlockChars} 字` : '';
        setLiveStatusText(`第 ${liveTurnStepIndex} 步 · 准备调用 ${toolLabel}${charsHint}`);
      } else if (preview.visibleProse) {
        setLiveStatusText(`第 ${liveTurnStepIndex} 步 · 正在输出回复...`);
      } else if (preview.inlineThinking || liveNativeReasoning) {
        const len = (liveNativeReasoning.trim().length + (preview.inlineThinking || '').length);
        setLiveStatusText(`第 ${liveTurnStepIndex} 步 · 思考中（${len} 字）`);
      }

      if (shouldFollow) scrollToBottom(true);
    });
  }

  function scheduleStreamRender(cleanSoFar) {
    pendingStreamText = cleanSoFar;
    if (throttleTimer === null) {
      // Adaptive throttle: keep mobile WebView buttery smooth on long streamed outputs
      const len = String(cleanSoFar || '').length;
      const delayMs = len > 4000 ? 320 : (len > 1500 ? 220 : DEFAULT_LIMITS.STREAM_RENDER_THROTTLE_MS);
      throttleTimer = setTimeout(flushStreamRender, delayMs);
    }
  }

  function ensureLiveTurnContainers({ stepIndex = 1 } = {}) {
    const shouldFollow = sampleShouldFollowBeforeMutation();
    // Clean up previous turn's active status bar while preserving previous turn's thinking/prose/tools
    removeLiveStatusBar();
    if (liveThinkingPillEl) {
      renderCombinedLiveReasoning({ streaming: false });
    }
    clearStreamRenderState({ resetLiveNodes: false });

    const emptyEl = messagesEl.querySelector('.lca-empty-state');
    if (emptyEl) emptyEl.remove();

    liveTurnStepIndex = Number(stepIndex) || 1;
    liveTurnStartedAt = Date.now();
    liveNativeReasoning = '';
    liveInlineReasoning = '';
    liveThinkingPillEl = null;
    liveStreamBubbleEl = null;

    liveStreamMsgEl = document.createElement('div');
    liveStreamMsgEl.className = 'lca-msg is-assistant';

    liveStatusEl = document.createElement('div');
    liveStatusEl.className = 'lca-live-status';
    const dot = document.createElement('span');
    dot.className = 'lca-halo-dot is-pulsing';
    liveStatusTextEl = document.createElement('span');
    liveStatusTextEl.className = 'lca-live-status-text';
    liveStatusTextEl.textContent = `第 ${liveTurnStepIndex} 步 · 等待模型响应...`;
    liveStatusTimerEl = document.createElement('span');
    liveStatusTimerEl.className = 'lca-live-status-timer';
    liveStatusTimerEl.textContent = '0s';
    liveStatusEl.append(dot, liveStatusTextEl, liveStatusTimerEl);

    liveThinkingSlotEl = document.createElement('div');
    liveThinkingSlotEl.style.width = '100%';
    liveThinkingSlotEl.style.display = 'none';

    liveBubbleSlotEl = document.createElement('div');
    liveBubbleSlotEl.style.width = '100%';
    liveBubbleSlotEl.style.display = 'none';

    liveStepsContainer = document.createElement('div');
    liveStepsContainer.className = 'lca-steps-group';

    liveStreamMsgEl.append(liveStatusEl, liveThinkingSlotEl, liveBubbleSlotEl, liveStepsContainer);
    messagesEl.appendChild(liveStreamMsgEl);
    liveToolPills = new Map();

    // Lightweight 1s single-textNode heartbeat so non-streaming / slow proxies visibly show liveness
    stopLiveStatusClock();
    statusClockTimer = setInterval(() => {
      if (destroyed || !liveStatusTimerEl) {
        stopLiveStatusClock();
        return;
      }
      const secs = Math.max(0, Math.floor((Date.now() - liveTurnStartedAt) / 1000));
      liveStatusTimerEl.textContent = `${secs}s`;
    }, 1000);

    if (shouldFollow) scrollToBottom(true);
  }

  function showStrictConfirmModal(call, { signal = null } = {}) {
    return openStrictConfirmModal(container, call, {
      signal,
      isDestroyed: () => destroyed,
      onRegisterCancel: (fn, expected) => {
        if (fn) {
          cancelPendingConfirmModal = fn;
        } else if (cancelPendingConfirmModal === expected) {
          cancelPendingConfirmModal = null;
        }
      },
    });
  }

  async function appendChangeSummaryCardIfDirty() {
    const ws = getWorkspaceId();
    if (!apiClient?.getCardDiffSummary || destroyed) return;
    const seq = ++diffCardSeq;
    try {
      const summary = await apiClient.getCardDiffSummary(ws);
      if (destroyed || seq !== diffCardSeq || ws !== getWorkspaceId()) return;
      // Remove previous trailing summary card so we always show the latest one cleanly
      messagesEl.querySelectorAll('.lca-chat-diff-summary-slot').forEach((n) => n.remove());
      if (!summary?.hasChanges) return;

      const slot = document.createElement('div');
      slot.className = 'lca-chat-diff-summary-slot';
      const card = await createChatChangeSummaryCard({
        apiClient,
        workspaceId: ws,
        summary,
        modalParent: container,
        signal: viewAbortCtrl.signal,
        onApplied: (res) => {
          if (destroyed) return;
          if (res?.action === 'reverted_single_file') {
            onWorkspaceDiffChanged?.();
            appendChangeSummaryCardIfDirty();
            return;
          }
          appendSystemNotice(`已原地热回写至酒馆（${res.stAvatar || ws}），无需 F5 即刻生效。`);
          onWorkspaceDiffChanged?.();
          onSessionMutated?.();
        },
        onFixWithAgent: (promptText) => {
          if (destroyed) return;
          textarea.value = promptText;
          autoResizeTextarea();
          syncContextRing();
          textarea.focus();
        },
      });
      if (!card || destroyed || seq !== diffCardSeq) return;
      const shouldFollow = sampleShouldFollowBeforeMutation();
      slot.appendChild(card);
      messagesEl.appendChild(slot);
      if (shouldFollow) scrollToBottom(true);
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
      onTurnStart: (info) => {
        if (destroyed) return;
        ensureLiveTurnContainers(info || {});
      },
      onReasoningDelta: ({ fullReasoning }) => {
        if (destroyed) return;
        liveNativeReasoning = String(fullReasoning || '');
        scheduleReasoningRender();
      },
      onStreamDelta: ({ cleanSoFar }) => {
        if (destroyed) return;
        scheduleStreamRender(cleanSoFar);
      },
      onTurnParsed: ({ parsed, reasoning }) => {
        if (destroyed) return;
        const shouldFollow = sampleShouldFollowBeforeMutation();
        clearStreamRenderState({ resetLiveNodes: false });
        if (typeof reasoning === 'string' && reasoning.trim()) {
          liveNativeReasoning = reasoning;
        }
        const thought = extractThinkingTags(parsed.prose || '');
        if (thought.thinkingText) {
          liveInlineReasoning = thought.thinkingText;
        }
        if (liveNativeReasoning.trim() || liveInlineReasoning.trim()) {
          const pill = ensureLiveThinkingPill();
          const combined = [liveNativeReasoning.trim(), liveInlineReasoning.trim()].filter(Boolean).join('\n\n');
          if (pill) updateThinkingPill(pill, { text: combined, streaming: false });
        }
        if (thought.visibleText) {
          const bubble = ensureLiveBubble();
          if (bubble) updateBubbleContentIncremental(bubble, thought.visibleText);
        } else if (liveStreamBubbleEl) {
          liveStreamBubbleEl.remove();
          liveStreamBubbleEl = null;
          if (liveBubbleSlotEl) liveBubbleSlotEl.style.display = 'none';
        }
        if (shouldFollow) scrollToBottom(true);
      },
      onToolStart: ({ call }) => {
        if (destroyed || !liveStepsContainer) return;
        const shouldFollow = sampleShouldFollowBeforeMutation();
        const target = call.args?.path || call.args?.find_regex || call.args?.query || call.args?.subcommand || call.args?.scope || '';
        setLiveStatusText(`第 ${liveTurnStepIndex} 步 · 执行工具 ${call.name}${target ? ` (${target})` : ''}...`);
        const pill = makeStepPill({
          name: call.name,
          target,
          status: 'running',
          args: call.args,
        });
        pill.setAttribute('data-step-key', `live:${call.id}:${call.name}`);
        liveToolPills.set(call.id, pill);
        liveStepsContainer.appendChild(pill);
        if (shouldFollow) scrollToBottom(true);
      },
      onToolFinish: ({ call, result }) => {
        if (destroyed) return;
        const shouldFollow = sampleShouldFollowBeforeMutation();
        const oldPill = liveToolPills.get(call.id);
        const wasOpen = Boolean(oldPill?.open);
        const target = call.args?.path || call.args?.find_regex || call.args?.query || call.args?.subcommand || call.args?.scope || '';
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
        nextPill.setAttribute('data-step-key', `live:${call.id}:${call.name}`);
        if (wasOpen) nextPill.open = true;
        if (oldPill && oldPill.parentNode) {
          oldPill.replaceWith(nextPill);
        } else if (liveStepsContainer) {
          liveStepsContainer.appendChild(nextPill);
        }
        liveToolPills.set(call.id, nextPill);
        setLiveStatusText(`第 ${liveTurnStepIndex} 步 · ${call.name} ${result.ok ? '完成' : '出错'}`);
        if (shouldFollow) scrollToBottom(true);
      },
      onConfirmTool: (call, opts) => showStrictConfirmModal(call, opts),
      onStepUpdate: ({ type, attempt, errors }) => {
        if (destroyed) return;
        if (type === 'format_retry') {
          appendSystemNotice(`检测到工具格式小瑕疵，正在自动纠错重试（第 ${attempt} 次）：${errors.join('；')}`);
        } else if (type === 'tool_step') {
          removeLiveStatusBar();
        }
      },
      onUsageUpdate: () => {
        if (destroyed) return;
        syncContextRing();
      },
      onContextCompacted: (info) => {
        if (destroyed || !info) return;
        if (info.layer === 1) {
          appendSystemNotice(`已自动折叠 ${info.foldedCount} 个早期只读大输出（本轮省约 ${info.savedTokens} tok，原始会话记录完整保留）。`);
        } else if (info.layer === 2) {
          syncContextRing();
          const modeTxt = info.mode === 'llm' ? '智能摘要' : '确定性本地摘要';
          appendSystemNotice(`已归档 ${info.archivedCount} 条早期消息至 .sessions/${info.archiveFile || ''} 并压缩上下文（${modeTxt}，约省 ${info.savedTokens} tok）。`);
        }
      },
      onComplete: () => {
        if (destroyed) return;
        clearStreamRenderState({ resetLiveNodes: true });
        syncToolbarMeta();
        renderSessionMessages({ preserveScroll: true });
        onWorkspaceDiffChanged?.();
        onSessionMutated?.();
        appendChangeSummaryCardIfDirty();
      },
      onAborted: () => {
        if (destroyed) return;
        clearStreamRenderState({ resetLiveNodes: true });
        syncToolbarMeta();
        renderSessionMessages({ preserveScroll: true });
        appendSystemNotice('已停止当前生成，进度已落盘，随时可点击上方【继续执行】续接。');
        updateResumeBanner();
        onSessionMutated?.();
      },
      onMaxStepsReached: ({ maxSteps }) => {
        if (destroyed) return;
        clearStreamRenderState({ resetLiveNodes: true });
        syncToolbarMeta();
        renderSessionMessages({ preserveScroll: true });
        appendSystemNotice(`已达到单次任务步数上限（${maxSteps} 步），可点击上方【继续执行】推进后续步骤。`);
        updateResumeBanner();
        onSessionMutated?.();
      },
      onError: (err) => {
        if (destroyed) return;
        clearStreamRenderState({ resetLiveNodes: true });
        syncToolbarMeta();
        renderSessionMessages({ preserveScroll: true });
        if (
          err?.code === 'REASONING_XHIGH_UNSUPPORTED'
          || err?.code === 'REASONING_MAX_UNSUPPORTED'
          || Boolean(err?.suggestedReasoningEffort)
        ) {
          const box = document.createElement('div');
          box.className = 'lca-callout is-danger';
          const msgDiv = document.createElement('div');
          msgDiv.style.marginBottom = '8px';
          msgDiv.textContent = `执行出错：${err?.message || err}`;
          const btnRow = document.createElement('div');
          btnRow.className = 'lca-row';
          const suggested = err?.suggestedReasoningEffort || 'high';
          const alternate = err?.alternateReasoningEffort
            || (err?.code === 'REASONING_MAX_UNSUPPORTED' ? 'xhigh' : (err?.code === 'REASONING_XHIGH_UNSUPPORTED' ? 'max' : ''));
          const actionBtns = [];
          const disableAllActions = () => {
            for (const b of actionBtns) b.disabled = true;
          };

          const downHighBtn = document.createElement('button');
          downHighBtn.type = 'button';
          downHighBtn.className = 'lca-btn is-sm is-primary';
          downHighBtn.textContent = `一键降级为 ${suggested}`;
          downHighBtn.addEventListener('click', () => {
            disableAllActions();
            setActiveReasoningEffort(suggested);
            syncComposerControls();
            onSettingsChanged?.();
            appendSystemNotice(`已将思考档位降级为 ${suggested}，可点击【继续执行】或重新发送。`);
          });
          actionBtns.push(downHighBtn);
          btnRow.appendChild(downHighBtn);

          if (alternate && alternate !== suggested) {
            const altBtn = document.createElement('button');
            altBtn.type = 'button';
            altBtn.className = 'lca-btn is-sm';
            altBtn.textContent = `改试 ${alternate}`;
            altBtn.addEventListener('click', () => {
              disableAllActions();
              setActiveReasoningEffort(alternate);
              syncComposerControls();
              onSettingsChanged?.();
              appendSystemNotice(`已将思考档位切换为 ${alternate}，可点击【继续执行】或重新发送。`);
            });
            actionBtns.push(altBtn);
            btnRow.appendChild(altBtn);
          }

          const downAutoBtn = document.createElement('button');
          downAutoBtn.type = 'button';
          downAutoBtn.className = 'lca-btn is-sm';
          downAutoBtn.textContent = '切换为 AUTO 默认';
          downAutoBtn.addEventListener('click', () => {
            disableAllActions();
            setActiveReasoningEffort('');
            syncComposerControls();
            onSettingsChanged?.();
            appendSystemNotice('已切换为 AUTO（不发送思考参数），可点击【继续执行】或重新发送。');
          });
          actionBtns.push(downAutoBtn);
          btnRow.appendChild(downAutoBtn);

          box.append(msgDiv, btnRow);
          messagesEl.appendChild(box);
          scrollToBottom(true);
        } else if (err?.code === 'ST_MAIN_API_UNSUPPORTED') {
          const box = document.createElement('div');
          box.className = 'lca-callout is-danger';
          const msgDiv = document.createElement('div');
          msgDiv.style.marginBottom = '8px';
          msgDiv.textContent = `执行出错：${err?.message || err}`;
          const btnRow = document.createElement('div');
          btnRow.className = 'lca-row';
          const goApiBtn = document.createElement('button');
          goApiBtn.type = 'button';
          goApiBtn.className = 'lca-btn is-sm is-primary';
          goApiBtn.textContent = '一键前往配置自定义 API';
          goApiBtn.addEventListener('click', () => {
            onOpenSettings?.('api');
          });
          btnRow.appendChild(goApiBtn);
          box.append(msgDiv, btnRow);
          messagesEl.appendChild(box);
          scrollToBottom(true);
        } else {
          appendSystemNotice(`执行出错：${err?.message || err}`, true);
        }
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
      if (destroyed) return null;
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
        if (destroyed) return null;
        activeSession = resp.session;
        updateSettings({ activeWorkspaceId: ws, activeSessionId: activeSession.id });
        syncToolbarMeta();
        renderSessionMessages();
        updateResumeBanner();
        return activeSession;
      } catch {
        if (destroyed) return null;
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
        if (destroyed) return null;
        if (resp?.session && !resp.session.archived) {
          activeSession = resp.session;
          syncToolbarMeta();
          renderSessionMessages();
          updateResumeBanner();
          return activeSession;
        }
      } catch {
        if (destroyed) return null;
        // ignore missing saved activeSessionId
      }
    }

    const listResp = await apiClient.listSessions(ws, { includeArchived: false }).catch(() => ({ sessions: [] }));
    if (destroyed) return null;
    const available = listResp?.sessions || [];
    if (available.length > 0) {
      const resp = await apiClient.getSession(ws, available[0].id);
      if (destroyed) return null;
      activeSession = resp.session;
    } else {
      const resp = await apiClient.createSession(ws, '写卡对话');
      if (destroyed) return null;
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
    if (sendingLock) return;

    const text = textarea.value.trim();
    if (!text && attachments.length === 0) return;

    const health = getHealth?.();
    if (!health?.ok) {
      appendSystemNotice('Server Plugin 尚未连通，请先在引导或设置中启用后端插件。', true);
      onOpenSettings?.('storage');
      return;
    }

    sendingLock = true;
    sendBtn.disabled = true;
    popovers.close();
    try {
      const session = await ensureActiveSession();
      if (destroyed || !session) return;

      const sendingAttachments = attachments.slice();
      const effectiveText = text || '请查看我附加的上下文/附件内容并给出分析或修改建议。';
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
      const attLabels = sendingAttachments.map((a) => a.chipLabel || a.path).join(', ');
      userBubble.textContent = sendingAttachments.length > 0
        ? (text ? `${text}\n\n[已附 ${attLabels}]` : `[已附 ${attLabels}]`)
        : text;
      userWrap.appendChild(userBubble);
      messagesEl.appendChild(userWrap);
      scrollToBottom(true);

      sendBtn.disabled = false;
      try {
        await agentRunner.sendUserMessage(
          session,
          { text: effectiveText, titleHint: text, attachments: sendingAttachments },
          buildRunnerCallbacks(),
        );
      } catch {
        // handled in onError callback
      }
    } finally {
      sendingLock = false;
      if (!destroyed) updateSendButtonState();
    }
  }

  async function executeRewindAndRerun(targetUserIndex) {
    if (agentRunner.isRunning() || sendingLock || !activeSession) return;
    if (typeof agentRunner.rewindSession !== 'function') return;
    const health = getHealth?.();
    if (!health?.ok) {
      appendSystemNotice('Server Plugin 尚未连通，请先在引导或设置中启用后端插件。', true);
      onOpenSettings?.('storage');
      return;
    }

    sendingLock = true;
    popovers.close();
    syncMessageActionButtons();
    try {
      await agentRunner.rewindSession(activeSession, targetUserIndex, { includeTarget: true });
      if (destroyed) return;
      renderSessionMessages({ preserveScroll: false });
      updateResumeBanner();
      syncToolbarMeta();
      onSessionMutated?.();
      scrollToBottom(true);

      try {
        await agentRunner.resumeSession(activeSession, buildRunnerCallbacks());
      } catch {
        // handled in onError callback
      }
    } catch (err) {
      if (!destroyed) appendSystemNotice(`重试失败：${err?.message || err}`, true);
    } finally {
      sendingLock = false;
      if (!destroyed) updateSendButtonState();
    }
  }

  async function handleRetryLastTurn() {
    if (!activeSession) return;
    const lastUserIdx = findLastRealUserMessageIndex(activeSession.messages);
    if (lastUserIdx < 0) {
      appendSystemNotice('当前会话没有可重试的用户指令。', true);
      return;
    }
    return executeRewindAndRerun(lastUserIdx);
  }

  async function handleRewindAndRerun(msgIndex) {
    return executeRewindAndRerun(msgIndex);
  }

  async function handleRewindToEdit(msgIndex) {
    if (agentRunner.isRunning() || sendingLock || !activeSession) return;
    if (typeof agentRunner.rewindSession !== 'function') return;

    sendingLock = true;
    popovers.close();
    syncMessageActionButtons();
    try {
      const res = await agentRunner.rewindSession(activeSession, msgIndex, { includeTarget: false });
      if (destroyed) return;
      const extracted = extractEditableUserText(res?.targetMessage?.content);
      textarea.value = extracted.text;
      autoResizeTextarea();
      renderSessionMessages({ preserveScroll: false });
      updateResumeBanner();
      syncToolbarMeta();
      onSessionMutated?.();
      appendSystemNotice(
        extracted.hasImages
          ? '已回退到该条消息并回填正文（原消息附带的图片未自动重附，如需图片请点 + 重新上传；工作区源码文件未受影响）。'
          : '已回退到该条消息并回填至输入框，修改后点击发送即可重发（工作区源码文件未受影响）。',
      );
      textarea.focus();
    } catch (err) {
      if (!destroyed) appendSystemNotice(`回退失败：${err?.message || err}`, true);
    } finally {
      sendingLock = false;
      if (!destroyed) updateSendButtonState();
    }
  }

  // Event bindings
  atBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (popovers.isOpen() && popovers.getMode() === 'root') popovers.close();
    else popovers.openRoot();
  });

  modelBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (popovers.isOpen() && popovers.getMode() === 'model') popovers.close();
    else popovers.openModelPicker(true, { resetSearch: true });
  });

  thinkingBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (popovers.isOpen() && popovers.getMode() === 'thinking') popovers.close();
    else popovers.openThinking();
  });

  ctxBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (popovers.isOpen() && popovers.getMode() === 'context') popovers.close();
    else popovers.openContext();
  });

  permBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (popovers.isOpen() && popovers.getMode() === 'permission') popovers.close();
    else popovers.openPermission();
  });

  textarea.addEventListener('focus', () => {
    if (popovers.isOpen()) popovers.close();
    onCloseGlobalPopovers?.();
  });

  textarea.addEventListener('input', () => {
    autoResizeTextarea();
    scheduleContextRingSync();
    if (/(?:^|\s)@$/.test(textarea.value) && !popovers.isOpen()) {
      popovers.openRoot();
    }
  });

  // Strict UX contract: default is click button to send; pressing Enter on keyboard ONLY inserts newline!
  textarea.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && popovers.isOpen()) {
      e.preventDefault();
      e.stopPropagation();
      popovers.close();
    }
  });

  sendBtn.addEventListener('click', () => handleSendOrStop());

  resumeBtn.addEventListener('click', async () => {
    if (!activeSession || agentRunner.isRunning() || sendingLock) return;
    scrollToBottom(true);
    try {
      await agentRunner.resumeSession(activeSession, buildRunnerCallbacks());
    } catch {
      // handled in onError
    }
  });

  retryBannerBtn.addEventListener('click', () => handleRetryLastTurn());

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
        const archivedSnap = activeSession;
        activeSession = null;
        syncContextRing();
        updateSettings({ activeSessionId: '' });
        onSessionArchived?.(archivedSnap);
      } else {
        syncToolbarMeta();
        appendSystemNotice('已恢复该会话为活跃状态。');
      }
    } catch (err) {
      appendSystemNotice(`操作失败：${err.message}`, true);
    }
  });

  const onDocClickOutside = (e) => {
    if (!popovers.isOpen()) return;
    if (composerWrap.contains(e.target)) return;
    popovers.close();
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
        popovers.openRoot();
      } else if (opts.autoSend && (textarea.value.trim() || attachments.length > 0)) {
        await handleSendOrStop();
        return;
      }
      await appendChangeSummaryCardIfDirty();
    },
    refresh({ schemeOnly = false } = {}) {
      if (destroyed) return;
      syncToolbarMeta();
      popovers.refreshActivePopover({ schemeOnly });
    },
    closePopovers() {
      if (destroyed) return;
      if (popovers.isOpen()) popovers.close();
    },
    handleEscape() {
      if (destroyed) return false;
      if (cancelPendingConfirmModal) {
        cancelPendingConfirmModal();
        return true;
      }
      if (popovers.isOpen()) {
        popovers.close();
        return true;
      }
      return false;
    },
    getActiveSessionId() {
      return activeSession?.id || '';
    },
    getDraftText() {
      return textarea.value || '';
    },
    prefillPrompt(text, { attach = null, focus = true } = {}) {
      if (destroyed) return;
      if (attach) {
        attachments.push(attach);
        renderAttachments();
      }
      if (typeof text === 'string' && text) {
        textarea.value = text;
        autoResizeTextarea();
      }
      syncContextRing();
      if (focus) textarea.focus();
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
      const openedNow = Boolean(keyboardLikelyOpen);
      if (openedNow && !lastKeyboardOpen && sampleShouldFollowBeforeMutation()) {
        scrollToBottom(true);
      }
      lastKeyboardOpen = openedNow;
    },
    onWorkbenchReopened() {
      if (destroyed) return;
      if (stickyBottom) scrollToBottom(true);
    },
    destroy() {
      destroyed = true;
      viewAbortCtrl.abort('VIEW_UNMOUNTED');
      popovers.destroy();
      cancelPendingConfirmModal?.();
      cancelPendingConfirmModal = null;
      document.removeEventListener('click', onDocClickOutside);
      if (ringScheduleTimer !== null) {
        clearTimeout(ringScheduleTimer);
        ringScheduleTimer = null;
      }
      clearStreamRenderState({ resetLiveNodes: true });
      container.innerHTML = '';
    },
  };
}
