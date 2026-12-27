import {
  DEFAULT_LIMITS,
  DEFAULT_WORKSPACE_ID,
  PERMISSION_MODES,
  REASONING_EFFORT_OPTIONS,
} from '../shared/constants.js';
import { UPLOAD_ACCEPT_ATTR, readLocalFileAsAttachment } from './attachment-upload.js';
import {
  estimateContextUsage,
  formatTokenCount,
  renderContextPopoverContent,
  updateContextRingButton,
} from './context-meter.js';
import { ICON_MARKUP, createIcon } from './icons.js';
import { fetchStChannelModels, listStChannelModels } from './st-bridge.js';
import {
  getActiveApiSchemeSummary,
  getActiveCustomProfile,
  getActiveReasoningEffort,
  getSettings,
  setActiveCustomProfileModel,
  setActiveReasoningEffort,
  setStModelOverride,
  updateProfileFetchedModels,
  updateSettings,
} from './storage.js';

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'className') node.className = v;
    else if (k === 'textContent') node.textContent = v;
    else if (k === 'disabled') node.disabled = Boolean(v);
    else if (k === 'value') node.value = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(node.style, v);
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
    else node.setAttribute(k, String(v));
  }
  for (const child of children) {
    if (child == null) continue;
    node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

function formatCompactTime(ts) {
  const num = Number(ts) || 0;
  if (!num) return '';
  const diff = Math.max(0, Date.now() - num);
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return '刚刚';
  if (mins < 60) return `${mins}分钟`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}小时`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}天`;
  const d = new Date(num);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function getReasoningShortLabel(effort) {
  const found = REASONING_EFFORT_OPTIONS.find((o) => o.value === (effort || ''));
  return found?.shortLabel || (effort || 'AUTO');
}

/**
 * Antigravity Minimalist Home View:
 * - Borderless thin-line icon navigation list (Card Library / IDE / Settings; TW update lives in Settings)
 * - Collapsible "项目列表 ∨" grouped workspace session tree with blue-core halo dots, compact timestamps, & `···` popover menu
 * - Bottom double-layer soft floating input box with:
 *   - `+` (Upload local text attachment / Open @ mentions)
 *   - Single-line Model scheme trigger
 *   - 6-tier Reasoning Effort selector (AUTO / low / medium / high / xhigh / max)
 *   - Shield Permission Mode selector (workspace_auto / strict / read_only)
 *   - Solid black circular white-arrow Send button (Enter = newline only; send via button click!)
 */
export function createHomeView(container, {
  apiClient,
  getHealth,
  onRecheckHealth,
  onOpenChat,
  onCreateNewChat,
  onQuickStartPrompt,
  onOpenLibrary,
  onOpenIde,
  onOpenSettings,
  onSettingsChanged,
  onSessionMutated,
  onCloseGlobalPopovers,
}) {
  let sessions = [];
  let workspaces = [];
  let loading = true;
  let hasLoadedOnce = false;
  let loadSeq = 0;
  let loadError = '';
  let noticeText = '';
  let noticeIsErr = false;
  let openMenuSessionKey = '';
  let renamingSessionKey = '';
  let renameDraft = '';
  let renameFocusTimer = null;
  let confirmDeleteKey = '';
  let expandedGroups = new Set();
  let homeDraft = '';
  let draftAttachments = [];
  let openComposerPopover = ''; // '' | 'plus' | 'model' | 'thinking' | 'context' | 'permission'
  let modelSearchQuery = '';
  let fetchingModels = false;
  let fetchModelsError = '';
  let stModelsCache = [];
  let stModelsSource = '';
  let activeModelsFetchCtrl = null;
  let modelPickerRefs = null;
  let destroyed = false;

  // Persistent DOM scaffold so re-renders NEVER reset scroll position or destroy textarea / IME!
  container.innerHTML = '';
  const rootEl = el('div', { className: 'lca-home-shell' });
  const scrollEl = el('div', { className: 'lca-scroll is-flush', style: { paddingBottom: '116px' } });
  const composerDock = el('div', { className: 'lca-composer-wrap' });
  const hiddenFileInput = el('input', {
    type: 'file',
    accept: UPLOAD_ACCEPT_ATTR,
    style: { display: 'none' },
  });

  // Persistent Composer DOM (mounted ONCE — textarea is NEVER recreated on popover/refresh/loadData!)
  const composerInnerLimit = el('div', { className: 'lca-composer-inner-limit' });
  const composerPopoverEl = el('div', {
    className: 'lca-at-popover',
    style: { display: 'none' },
    onClick: (e) => e.stopPropagation(),
  });
  const attachChipsEl = el('div', { className: 'lca-attach-chips', style: { display: 'none' } });

  function autoResizeHomeTextarea() {
    textarea.style.height = 'auto';
    textarea.style.height = `${Math.min(132, Math.max(26, textarea.scrollHeight))}px`;
  }

  const textarea = el('textarea', {
    className: 'lca-composer-input',
    rows: '1',
    placeholder: '输入写卡需求，点击右侧箭头发送（回车仅换行）...',
    onInput: (e) => {
      homeDraft = e.target.value;
      autoResizeHomeTextarea();
      syncContextRing();
    },
    onFocus: () => {
      if (openComposerPopover) closeComposerPopover();
      if (openMenuSessionKey) {
        openMenuSessionKey = '';
        confirmDeleteKey = '';
        renderBody();
      }
      onCloseGlobalPopovers?.();
    },
    onKeydown: (e) => {
      if (e.key === 'Escape' && openComposerPopover) {
        e.preventDefault();
        e.stopPropagation();
        closeComposerPopover();
      }
    },
  });

  const plusBtn = el('button', {
    type: 'button',
    className: 'lca-mini-icon-btn',
    title: '上传附件或使用 @ 引用',
    onClick: (e) => {
      e.stopPropagation();
      toggleComposerPopover('plus');
    },
  }, [createIcon('plus')]);

  const modelLabelSpan = el('span', { className: 'lca-compact-trigger-label', textContent: '选择模型' });
  const modelBtn = el('button', {
    type: 'button',
    className: 'lca-compact-trigger',
    onClick: (e) => {
      e.stopPropagation();
      const opening = openComposerPopover !== 'model';
      if (opening) {
        modelSearchQuery = '';
        fetchModelsError = '';
      }
      toggleComposerPopover('model');
      if (opening) {
        const scheme = getActiveApiSchemeSummary();
        if (scheme.isCustom) {
          const prof = getActiveCustomProfile();
          if (prof?.baseUrl && (!prof.fetchedModelsCache || prof.fetchedModelsCache.length === 0)) {
            triggerFetchModelsForActiveProfile();
          }
        }
      }
    },
  }, [createIcon('spark'), modelLabelSpan, createIcon('chevronDown')]);

  const thinkingLabelSpan = el('span', { textContent: 'AUTO' });
  const thinkingBtn = el('button', {
    type: 'button',
    className: 'lca-thinking-trigger',
    onClick: (e) => {
      e.stopPropagation();
      toggleComposerPopover('thinking');
    },
  }, [thinkingLabelSpan, createIcon('chevronDown')]);

  const ctxBtn = el('button', {
    type: 'button',
    className: 'lca-ctx-ring-btn',
    'aria-label': '查看上下文与总 Token',
    onClick: (e) => {
      e.stopPropagation();
      toggleComposerPopover('context');
    },
  });

  const shieldBtn = el('button', {
    type: 'button',
    className: 'lca-mini-icon-btn',
    onClick: (e) => {
      e.stopPropagation();
      toggleComposerPopover('permission');
    },
  });

  const sendBtn = el('button', {
    type: 'button',
    className: 'lca-send-btn',
    title: '新建对话并发送（键盘回车仅换行）',
    'aria-label': '发送',
    onClick: () => handleHomeSend(),
  });
  sendBtn.innerHTML = ICON_MARKUP.arrowUp;

  const composerToolbar = el('div', { className: 'lca-composer-toolbar' }, [
    el('div', { className: 'lca-composer-left' }, [plusBtn, modelBtn, thinkingBtn]),
    el('div', { className: 'lca-composer-right' }, [ctxBtn, shieldBtn, sendBtn]),
  ]);
  const composerBox = el('div', { className: 'lca-double-composer-outer' }, [
    el('div', { className: 'lca-double-composer-inner' }, [textarea, composerToolbar]),
  ]);
  composerInnerLimit.append(composerPopoverEl, attachChipsEl, composerBox);
  composerDock.appendChild(composerInnerLimit);

  hiddenFileInput.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    hiddenFileInput.value = '';
    if (!file || destroyed) return;
    const res = await readLocalFileAsAttachment(file);
    if (destroyed) return;
    if (!res.ok) {
      noticeText = res.error;
      noticeIsErr = true;
      renderBody();
      return;
    }
    if (res.attachment.kind === 'uploaded_image') {
      const existingImgs = draftAttachments.filter((a) => a.kind === 'uploaded_image');
      if (existingImgs.length >= DEFAULT_LIMITS.MULTIMODAL_MAX_IMAGES_PER_MSG) {
        noticeText = `单条消息最多附加 ${DEFAULT_LIMITS.MULTIMODAL_MAX_IMAGES_PER_MSG} 张图片。`;
        noticeIsErr = true;
        renderBody();
        return;
      }
      const totalImgBytes = existingImgs.reduce((sum, a) => sum + (Number(a.byteLength) || 0), 0)
        + (Number(res.attachment.byteLength) || 0);
      if (totalImgBytes > DEFAULT_LIMITS.MULTIMODAL_TOTAL_IMAGE_MAX_BYTES) {
        const limitMb = (DEFAULT_LIMITS.MULTIMODAL_TOTAL_IMAGE_MAX_BYTES / (1024 * 1024)).toFixed(1);
        noticeText = `当前消息附加图片总大小超出上限（${limitMb} MB），请移除部分图片后再试（避免超过 4MB 请求限制）。`;
        noticeIsErr = true;
        renderBody();
        return;
      }
    }
    draftAttachments.push(res.attachment);
    noticeText = res.attachment.kind === 'uploaded_image'
      ? `已附加图片「${res.attachment.path}」（~${res.attachment.tokens} tok）。`
      : `已附加文本附件「${res.attachment.path}」（~${res.attachment.tokens} tok）。`;
    noticeIsErr = false;
    renderBody();
    renderAttachmentChips();
  });

  rootEl.append(scrollEl, composerDock, hiddenFileInput);
  container.appendChild(rootEl);

  function sessionKey(s) {
    return `${s.workspaceId || DEFAULT_WORKSPACE_ID}:${s.id}`;
  }

  async function loadData({ silent = false } = {}) {
    const seq = ++loadSeq;
    const health = getHealth?.();
    if (!health?.ok) {
      loading = false;
      hasLoadedOnce = true;
      sessions = [];
      workspaces = [];
      syncComposerControls();
      if (!renamingSessionKey) renderBody();
      return;
    }

    if (!hasLoadedOnce && !silent) {
      loading = true;
      loadError = '';
      renderBody();
    } else {
      loadError = '';
    }

    const settings = getSettings();
    try {
      const [wsResp, sessResp] = await Promise.all([
        apiClient.listWorkspaces(),
        apiClient.listAllSessions({
          includeArchived: Boolean(settings.showArchivedSessions),
          limit: 80,
        }),
      ]);
      if (destroyed || seq !== loadSeq) return;
      workspaces = wsResp?.workspaces || [];
      sessions = sessResp?.sessions || [];
      hasLoadedOnce = true;
    } catch (err) {
      if (destroyed || seq !== loadSeq) return;
      loadError = err?.message || '加载工作区与会话列表失败';
    } finally {
      if (!destroyed && seq === loadSeq) {
        loading = false;
        syncComposerControls();
        if (!renamingSessionKey) renderBody();
      }
    }
  }

  async function submitRename(sess) {
    const nextTitle = renameDraft.trim();
    if (!nextTitle) {
      noticeText = '会话标题不能为空。';
      noticeIsErr = true;
      renderBody();
      return;
    }
    try {
      await apiClient.updateSessionMeta(sess.workspaceId, sess.id, { title: nextTitle });
      if (destroyed) return;
      renamingSessionKey = '';
      noticeText = `已重命名为「${nextTitle}」。`;
      noticeIsErr = false;
      onSessionMutated?.();
      await loadData({ silent: true });
    } catch (err) {
      if (destroyed) return;
      noticeText = `重命名失败：${err.message}`;
      noticeIsErr = true;
      renderBody();
    }
  }

  function renderSessionMenu(sess) {
    const sKey = sessionKey(sess);
    const isConfirmingDel = confirmDeleteKey === sKey;
    const pop = el('div', {
      className: 'lca-popover',
      style: { top: '38px', right: '10px' },
      onClick: (e) => e.stopPropagation(),
    });

    const addItem = (iconName, label, onClick, isDanger = false) => {
      pop.appendChild(el('button', {
        type: 'button',
        className: `lca-popover-item ${isDanger ? 'is-danger' : ''}`,
        onClick,
      }, [
        el('span', { className: 'lca-popover-item-left' }, [createIcon(iconName), label]),
      ]));
    };

    addItem('chat', sess.canResume ? '续接任务' : '打开会话', () => {
      openMenuSessionKey = '';
      onOpenChat?.({ workspaceId: sess.workspaceId, sessionId: sess.id });
    });

    addItem('edit', '重命名', () => {
      openMenuSessionKey = '';
      renamingSessionKey = sKey;
      renameDraft = sess.title || '';
      confirmDeleteKey = '';
      renderBody();
    });

    addItem('archive', sess.archived ? '恢复活跃' : '归档收起', async () => {
      openMenuSessionKey = '';
      try {
        await apiClient.updateSessionMeta(sess.workspaceId, sess.id, { archived: !sess.archived });
        if (destroyed) return;
        noticeText = sess.archived ? `已恢复「${sess.title}」。` : `已归档「${sess.title}」。`;
        noticeIsErr = false;
        onSessionMutated?.();
        await loadData({ silent: true });
      } catch (err) {
        if (destroyed) return;
        noticeText = `操作失败：${err.message}`;
        noticeIsErr = true;
        renderBody();
      }
    });

    addItem('trash', isConfirmingDel ? '再次点击确认删除' : '删除会话', async () => {
      if (!isConfirmingDel) {
        confirmDeleteKey = sKey;
        renderBody();
        return;
      }
      try {
        await apiClient.deleteSession(sess.workspaceId, sess.id);
        if (destroyed) return;
        openMenuSessionKey = '';
        confirmDeleteKey = '';
        noticeText = `已删除会话「${sess.title}」。`;
        noticeIsErr = false;
        onSessionMutated?.();
        await loadData({ silent: true });
      } catch (err) {
        if (destroyed) return;
        noticeText = `删除失败：${err.message}`;
        noticeIsErr = true;
        renderBody();
      }
    }, true);

    return pop;
  }

  function renderBody() {
    if (destroyed) return;
    const prevTop = scrollEl.scrollTop;
    const settings = getSettings();
    const health = getHealth?.();
    const connected = Boolean(health?.ok);
    const activeWs = settings.activeWorkspaceId || DEFAULT_WORKSPACE_ID;

    const frag = document.createDocumentFragment();

    // ── 1. Borderless Thin-Line Icon Navigation List (TW Update moved to Settings) ──
    const nav = el('nav', { className: 'lca-home-nav', 'aria-label': '工作台入口' });
    const makeNavRow = (iconName, label, hint, onClick) => el('button', {
      type: 'button',
      className: 'lca-home-nav-item',
      onClick,
    }, [
      el('span', { className: 'lca-home-nav-left' }, [
        el('span', { className: 'lca-home-nav-icon' }, [createIcon(iconName)]),
        el('span', { textContent: label }),
      ]),
      hint ? el('span', { className: 'lca-home-nav-hint', textContent: hint }) : null,
    ]);

    nav.append(
      makeNavRow('layers', '卡库与工作区', workspaces.length > 0 ? `${workspaces.length} 个工作区` : '', () => onOpenLibrary?.('workspaces')),
      makeNavRow('code', 'IDE 工作台', '源码 / Diff', () => onOpenIde?.()),
      makeNavRow('settings', '设置与诊断', `破限 ${settings.selectedPresetPromptIds.length} · TW 更新`, () => onOpenSettings?.('root')),
    );
    frag.appendChild(nav);

    if (!connected) {
      frag.appendChild(el('div', { style: { padding: '0 16px' } }, [
        el('div', { className: 'lca-callout is-warn' }, [
          el('div', { style: { marginBottom: '8px' }, textContent: '尚未检测到本地 Server Plugin，请确认已在 SillyTavern 根目录启用后端插件并重启酒馆。' }),
          el('div', { className: 'lca-row' }, [
            el('button', {
              type: 'button',
              className: 'lca-btn is-sm is-primary',
              textContent: '重新检测后端',
              onClick: async () => {
                await onRecheckHealth?.();
                if (destroyed) return;
                await loadData();
              },
            }),
            el('button', {
              type: 'button',
              className: 'lca-btn is-sm',
              textContent: '排错与引导',
              onClick: () => onOpenSettings?.('storage'),
            }),
          ]),
        ]),
      ]));
    }

    if (noticeText) {
      frag.appendChild(el('div', { style: { padding: '0 16px' } }, [
        el('div', {
          className: `lca-callout ${noticeIsErr ? 'is-danger' : 'is-info'}`,
          style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' },
        }, [
          el('span', { textContent: noticeText }),
          el('button', {
            type: 'button',
            className: 'lca-mini-icon-btn',
            style: { width: '24px', height: '24px' },
            onClick: () => { noticeText = ''; renderBody(); },
          }, [createIcon('close')]),
        ]),
      ]));
    }

    // ── 2. "项目列表 ∨" + Filter Archived + New Blank Workspace ──
    const collapsed = Boolean(settings.homeSessionsCollapsed);
    const showArchived = Boolean(settings.showArchivedSessions);

    const projChevron = createIcon('chevronDown');
    if (collapsed) projChevron.style.transform = 'rotate(-90deg)';

    frag.appendChild(el('div', { className: 'lca-projects-head' }, [
      el('button', {
        type: 'button',
        className: 'lca-projects-toggle',
        'aria-expanded': String(!collapsed),
        onClick: () => {
          updateSettings({ homeSessionsCollapsed: !collapsed });
          renderBody();
        },
      }, [
        el('span', { textContent: '项目列表' }),
        projChevron,
      ]),
      el('div', { className: 'lca-projects-tools' }, [
        el('button', {
          type: 'button',
          className: `lca-mini-icon-btn ${showArchived ? 'is-active' : ''}`,
          title: showArchived ? '隐藏已归档会话' : '显示已归档会话',
          onClick: async () => {
            updateSettings({ showArchivedSessions: !showArchived });
            await loadData({ silent: true });
          },
        }, [createIcon('filter')]),
        el('button', {
          type: 'button',
          className: 'lca-mini-icon-btn',
          title: '新建空白角色卡工作区',
          onClick: () => onOpenLibrary?.('blank'),
        }, [createIcon('folderPlus')]),
      ]),
    ]));

    // ── 3. Grouped Workspace Session Tree (1:1 Screenshot Rhythm) ──
    if (!collapsed) {
      if (loading) {
        frag.appendChild(el('div', { className: 'lca-muted', style: { padding: '10px 18px' }, textContent: '正在加载工作区与会话...' }));
      } else if (loadError) {
        frag.appendChild(el('div', { style: { padding: '0 16px' } }, [
          el('div', { className: 'lca-callout is-danger', textContent: loadError }),
        ]));
      } else {
        // Build ordered workspace groups (combining registered workspaces + any sessions' workspaceId)
        const groupMap = new Map();
        for (const ws of workspaces) {
          groupMap.set(ws.id, {
            id: ws.id,
            name: ws.cardName || (ws.isSandbox ? '默认写卡区' : ws.id),
            isPrimary: ws.id === activeWs || ws.origin === 'st_import',
            sessions: [],
          });
        }
        for (const s of sessions) {
          const wsId = s.workspaceId || DEFAULT_WORKSPACE_ID;
          if (!groupMap.has(wsId)) {
            groupMap.set(wsId, { id: wsId, name: wsId, isPrimary: wsId === activeWs, sessions: [] });
          }
          groupMap.get(wsId).sessions.push(s);
        }
        if (groupMap.size === 0) {
          groupMap.set(activeWs, { id: activeWs, name: '默认写卡区', isPrimary: true, sessions: [] });
        }

        const groups = [...groupMap.values()].sort((a, b) => {
          if (a.id === activeWs && b.id !== activeWs) return -1;
          if (b.id === activeWs && a.id !== activeWs) return 1;
          return (b.sessions[0]?.updatedAt || 0) - (a.sessions[0]?.updatedAt || 0);
        });

        for (const grp of groups) {
          const groupEl = el('div', { className: 'lca-ws-group' });
          groupEl.appendChild(el('div', { className: 'lca-ws-head' }, [
            el('button', {
              type: 'button',
              className: 'lca-ws-head-left',
              title: `设为当前活动工作区：${grp.id}`,
              onClick: () => {
                updateSettings({ activeWorkspaceId: grp.id });
                onSettingsChanged?.();
                noticeText = `已切换当前活动工作区为「${grp.name}」。`;
                noticeIsErr = false;
                renderBody();
                syncComposerControls();
              },
            }, [
              createIcon(grp.isPrimary ? 'cloud' : 'folder'),
              el('span', { className: 'lca-ws-name', textContent: grp.name }),
            ]),
            el('button', {
              type: 'button',
              className: 'lca-mini-icon-btn',
              disabled: !connected,
              title: `在「${grp.name}」新建写卡会话`,
              onClick: () => onCreateNewChat?.(grp.id),
            }, [createIcon('plus')]),
          ]));

          const isExpanded = expandedGroups.has(grp.id);
          const visibleList = isExpanded ? grp.sessions : grp.sessions.slice(0, 5);

          if (visibleList.length === 0) {
            groupEl.appendChild(el('div', {
              className: 'lca-muted',
              style: { padding: '4px 18px 8px 44px', fontSize: '12.5px' },
              textContent: '暂无会话，点击右侧 + 或在底部输入框直接开始',
            }));
          } else {
            for (const sess of visibleList) {
              const sKey = sessionKey(sess);
              if (renamingSessionKey === sKey) {
                const renameInput = el('input', {
                  className: 'lca-input',
                  value: renameDraft,
                  maxlength: '80',
                  placeholder: '输入新会话标题...',
                  onInput: (e) => { renameDraft = e.target.value; },
                  onKeydown: (e) => {
                    if (e.key === 'Escape') {
                      renamingSessionKey = '';
                      renderBody();
                    } else if (e.key === 'Enter') {
                      e.preventDefault();
                      submitRename(sess);
                    }
                  },
                });
                groupEl.appendChild(el('div', { className: 'lca-rename-inline' }, [
                  renameInput,
                  el('button', { type: 'button', className: 'lca-btn is-sm is-primary', textContent: '保存', onClick: () => submitRename(sess) }),
                  el('button', { type: 'button', className: 'lca-btn is-sm', textContent: '取消', onClick: () => { renamingSessionKey = ''; renderBody(); } }),
                ]));
                if (renameFocusTimer !== null) clearTimeout(renameFocusTimer);
                renameFocusTimer = setTimeout(() => {
                  renameFocusTimer = null;
                  if (!destroyed) {
                    try { renameInput.focus({ preventScroll: true }); } catch { renameInput.focus(); }
                  }
                }, 0);
                continue;
              }

              const showHaloDot = !sess.archived && (sess.status === 'running' || sess.canResume);
              const row = el('div', {
                className: `lca-session-row ${sess.archived ? 'is-archived' : ''}`,
                onClick: () => onOpenChat?.({ workspaceId: sess.workspaceId, sessionId: sess.id }),
              }, [
                el('span', { className: 'lca-session-row-title', textContent: sess.title || '未命名会话' }),
                el('div', { className: 'lca-session-row-right' }, [
                  showHaloDot
                    ? el('span', { className: 'lca-halo-dot', title: sess.status === 'running' ? '运行中' : '可续接' })
                    : el('span', { className: 'lca-session-time', textContent: sess.archived ? '已归档' : formatCompactTime(sess.updatedAt) }),
                  el('button', {
                    type: 'button',
                    className: 'lca-more-btn',
                    title: '会话操作',
                    onClick: (e) => {
                      e.stopPropagation();
                      const opening = openMenuSessionKey !== sKey;
                      if (opening) {
                        onCloseGlobalPopovers?.();
                        closeComposerPopover();
                      }
                      openMenuSessionKey = opening ? sKey : '';
                      confirmDeleteKey = '';
                      renderBody();
                    },
                  }, [createIcon('more')]),
                ]),
                openMenuSessionKey === sKey ? renderSessionMenu(sess) : null,
              ]);
              groupEl.appendChild(row);
            }

            if (grp.sessions.length > 5) {
              groupEl.appendChild(el('button', {
                type: 'button',
                className: 'lca-collapse-link',
                textContent: isExpanded ? '收起' : `展开全部 (${grp.sessions.length})`,
                onClick: () => {
                  if (isExpanded) expandedGroups.delete(grp.id);
                  else expandedGroups.add(grp.id);
                  renderBody();
                },
              }));
            }
          }

          frag.appendChild(groupEl);
        }
      }
    }

    scrollEl.replaceChildren(frag);
    scrollEl.scrollTop = prevTop;
  }

  function syncContextRing() {
    if (destroyed) return null;
    const settings = getSettings();
    const scheme = getActiveApiSchemeSummary();
    const healthSnap = getHealth?.();
    const usage = estimateContextUsage({
      sessionMessages: [],
      modelId: scheme.model || '',
      draftText: homeDraft,
      attachments: draftAttachments,
      settings,
      workspaceId: settings.activeWorkspaceId,
      twInstalled: Boolean(healthSnap?.twWorkspace?.installed),
    });
    updateContextRingButton(ctxBtn, usage.ratio, usage.level);
    ctxBtn.title = `上下文与总 Token：约 ${usage.totalTokens.toLocaleString('en-US')} / ${formatTokenCount(usage.limitTokens)} tok（${usage.percent.toFixed(1)}%）`;
    ctxBtn.classList.toggle('is-active', openComposerPopover === 'context');
    return usage;
  }

  function syncComposerControls() {
    if (destroyed) return;
    const settings = getSettings();
    const health = getHealth?.();
    const connected = Boolean(health?.ok);
    const scheme = getActiveApiSchemeSummary();
    const effort = getActiveReasoningEffort();
    const effortLabel = getReasoningShortLabel(effort);
    const permMode = settings.permissionMode || PERMISSION_MODES.WORKSPACE_AUTO;
    const isStrict = permMode === PERMISSION_MODES.STRICT;
    const isReadOnly = permMode === PERMISSION_MODES.READ_ONLY;

    plusBtn.classList.toggle('is-active', openComposerPopover === 'plus');

    const modelDisplay = scheme.model && scheme.model !== '未填模型' ? scheme.model : '选择模型';
    modelLabelSpan.textContent = modelDisplay;
    modelBtn.title = `当前模型：${modelDisplay}（点击拉取并选择模型）`;
    modelBtn.classList.toggle('is-open', openComposerPopover === 'model');

    thinkingLabelSpan.textContent = effortLabel;
    thinkingBtn.title = `思考档位：${effortLabel}（AUTO 默认不传入思考参数）`;
    thinkingBtn.classList.toggle('is-explicit', Boolean(effort));
    thinkingBtn.classList.toggle('is-open', openComposerPopover === 'thinking');

    shieldBtn.innerHTML = isReadOnly
      ? ICON_MARKUP.shieldLock
      : (isStrict ? ICON_MARKUP.shieldAlert : ICON_MARKUP.shieldCheck);
    shieldBtn.classList.toggle('is-warn', isStrict);
    shieldBtn.classList.toggle('is-active', isReadOnly || openComposerPopover === 'permission');
    shieldBtn.title = isReadOnly
      ? '读写权限：纯只读问答（完全禁写，点击切换）'
      : (isStrict ? '读写权限：严格确认模式（点击切换）' : '读写权限：工作区自动放行（点击切换）');

    sendBtn.disabled = !connected;
    syncContextRing();
  }

  function renderAttachmentChips() {
    if (destroyed) return;
    attachChipsEl.innerHTML = '';
    if (draftAttachments.length === 0) {
      attachChipsEl.style.display = 'none';
      syncContextRing();
      return;
    }
    attachChipsEl.style.display = 'flex';
    draftAttachments.forEach((att, idx) => {
      attachChipsEl.appendChild(el('span', { className: 'lca-chip' }, [
        el('span', { textContent: `${att.chipLabel || att.path} (~${att.tokens} tok)` }),
        el('button', {
          type: 'button',
          'aria-label': '移除附件',
          textContent: '×',
          onClick: () => {
            draftAttachments.splice(idx, 1);
            renderAttachmentChips();
          },
        }),
      ]));
    });
    syncContextRing();
  }

  function closeComposerPopover() {
    if (!openComposerPopover) return;
    openComposerPopover = '';
    modelPickerRefs = null;
    composerPopoverEl.style.display = 'none';
    composerPopoverEl.innerHTML = '';
    syncComposerControls();
  }

  function toggleComposerPopover(mode) {
    if (openComposerPopover === mode) {
      closeComposerPopover();
      return;
    }
    onCloseGlobalPopovers?.();
    if (openMenuSessionKey) {
      openMenuSessionKey = '';
      confirmDeleteKey = '';
      renderBody();
    }
    openComposerPopover = mode;
    modelPickerRefs = null;
    renderComposerPopover();
    syncComposerControls();
  }

  function updateModelPickerInPlace() {
    if (!modelPickerRefs || openComposerPopover !== 'model') {
      renderComposerPopover();
      return;
    }
    const scheme = getActiveApiSchemeSummary();
    const customProfile = scheme.isCustom ? getActiveCustomProfile() : null;
    const expectedKey = scheme.isCustom ? `custom:${customProfile?.id || ''}` : `st:${scheme.source || ''}`;
    if (modelPickerRefs.key !== expectedKey) {
      modelPickerRefs = null;
      renderComposerPopover();
      return;
    }

    const { pullBtn, errSlot, listWrap } = modelPickerRefs;
    pullBtn.disabled = fetchingModels;
    pullBtn.textContent = fetchingModels ? '拉取中...' : (scheme.isCustom ? '拉取模型' : '拉取酒馆模型');

    errSlot.innerHTML = '';
    if (fetchModelsError) {
      errSlot.appendChild(el('div', {
        className: `lca-callout ${scheme.isCustom ? 'is-danger' : 'is-warn'}`,
        style: { margin: '4px 6px' },
        textContent: fetchModelsError,
      }));
    }

    if (!scheme.isCustom) {
      const localSt = listStChannelModels();
      if (stModelsSource !== localSt.source || stModelsCache.length === 0) {
        stModelsSource = localSt.source;
        stModelsCache = localSt.models;
      }
      renderStModelListInto(listWrap, scheme);
    } else if (customProfile) {
      const cached = Array.isArray(customProfile.fetchedModelsCache) ? customProfile.fetchedModelsCache : [];
      renderModelListInto(listWrap, cached, customProfile.model);
    }
  }

  function renderStModelListInto(listWrap, scheme) {
    listWrap.innerHTML = '';
    const stIds = stModelsCache.map((m) => (typeof m === 'string' ? m : m.id)).filter(Boolean);
    const q = modelSearchQuery.trim().toLowerCase();
    const filtered = q ? stIds.filter((id) => id.toLowerCase().includes(q)) : stIds;
    if (filtered.length === 0) {
      listWrap.appendChild(el('div', {
        className: 'lca-muted',
        style: { padding: '6px 8px' },
        textContent: stIds.length === 0
          ? '未在酒馆面板读取到模型列表，可点右上「拉取酒馆模型」或在上方直接输入模型 ID 局部覆写。'
          : '未匹配到已有模型，可直接点击下方按钮使用输入值局部覆写。',
      }));
    } else {
      for (const id of filtered.slice(0, 80)) {
        const isCur = scheme.isModelOverridden && scheme.stModelOverride === id;
        listWrap.appendChild(el('button', {
          type: 'button',
          className: 'lca-popover-item',
          onClick: () => {
            setStModelOverride(id);
            closeComposerPopover();
            onSettingsChanged?.();
          },
        }, [
          el('span', {
            style: { fontFamily: 'var(--lca-mono)', fontSize: '12px', fontWeight: isCur ? '500' : '400', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
            textContent: id,
          }),
          isCur ? el('span', { className: 'lca-halo-dot' }) : null,
        ]));
      }
    }
    const manualId = modelSearchQuery.trim();
    if (manualId && !filtered.includes(manualId)) {
      listWrap.appendChild(el('button', {
        type: 'button',
        className: 'lca-popover-item',
        onClick: () => {
          setStModelOverride(manualId);
          closeComposerPopover();
          onSettingsChanged?.();
        },
      }, [
        el('span', { style: { fontSize: '12px' }, textContent: `使用局部覆写：${manualId}` }),
      ]));
    }
  }

  function renderComposerPopover() {
    if (destroyed) return;
    if (!openComposerPopover) {
      composerPopoverEl.style.display = 'none';
      composerPopoverEl.innerHTML = '';
      modelPickerRefs = null;
      return;
    }

    const settings = getSettings();
    composerPopoverEl.innerHTML = '';
    composerPopoverEl.style.display = 'block';
    modelPickerRefs = null;

    if (openComposerPopover === 'plus') {
      composerPopoverEl.appendChild(el('div', { className: 'lca-popover-head' }, [
        el('span', { textContent: '添加附件与上下文' }),
      ]));
      composerPopoverEl.appendChild(el('button', {
        type: 'button',
        className: 'lca-popover-item',
        onClick: () => {
          closeComposerPopover();
          hiddenFileInput.click();
        },
      }, [
        el('span', { className: 'lca-popover-item-left' }, [
          createIcon('paperclip'),
          el('div', { style: { minWidth: '0' } }, [
            el('div', { textContent: '上传本地附件（文本 / 图片）' }),
            el('div', { className: 'lca-popover-item-sub', textContent: '支持文本源码及 PNG / JPG / WebP 多模态图片' }),
          ]),
        ]),
      ]));
      composerPopoverEl.appendChild(el('button', {
        type: 'button',
        className: 'lca-popover-item',
        onClick: () => {
          closeComposerPopover();
          onQuickStartPrompt?.({
            workspaceId: settings.activeWorkspaceId || DEFAULT_WORKSPACE_ID,
            text: homeDraft,
            attachments: draftAttachments.slice(),
            openAtMenu: true,
          });
        },
      }, [
        el('span', { className: 'lca-popover-item-left' }, [
          createIcon('at'),
          el('div', { style: { minWidth: '0' } }, [
            el('div', { textContent: '进入对话使用 @ 快捷引用' }),
            el('div', { className: 'lca-popover-item-sub', textContent: '选文件 / 最近试玩 / 前端报错 / 世界书 / MVU' }),
          ]),
        ]),
      ]));
      return;
    }

    if (openComposerPopover === 'model') {
      const scheme = getActiveApiSchemeSummary();
      const customProfile = scheme.isCustom ? getActiveCustomProfile() : null;
      const pullBtn = el('button', {
        type: 'button',
        className: 'lca-btn is-sm',
        disabled: fetchingModels,
        textContent: fetchingModels ? '拉取中...' : (scheme.isCustom ? '拉取模型' : '拉取酒馆模型'),
        onClick: () => (scheme.isCustom ? triggerFetchModelsForActiveProfile() : triggerFetchStChannelModels()),
      });

      composerPopoverEl.appendChild(el('div', { className: 'lca-popover-head' }, [
        el('span', { textContent: scheme.isCustom ? `选择模型 · ${scheme.name}` : `选择模型 · 酒馆通道 (${scheme.source || 'st'})` }),
        pullBtn,
      ]));

      const errSlot = el('div');

      if (!scheme.isCustom) {
        const localSt = listStChannelModels();
        if (stModelsSource !== localSt.source || stModelsCache.length === 0) {
          stModelsSource = localSt.source;
          stModelsCache = localSt.models;
        }

        composerPopoverEl.appendChild(el('button', {
          type: 'button',
          className: 'lca-popover-item',
          onClick: () => {
            setStModelOverride('');
            closeComposerPopover();
            onSettingsChanged?.();
          },
        }, [
          el('div', { style: { minWidth: '0', flex: '1' } }, [
            el('div', { style: { fontWeight: !scheme.isModelOverridden ? '500' : '400' }, textContent: `跟随酒馆当前模型 (${scheme.stFollowModel || '未检测到'})` }),
            el('div', { className: 'lca-popover-item-sub', textContent: '留空局部覆写，默认随酒馆当前选定模型' }),
          ]),
          !scheme.isModelOverridden ? el('span', { className: 'lca-halo-dot' }) : null,
        ]));

        const listWrap = el('div', { style: { maxHeight: '160px', overflowY: 'auto' } });
        const searchBox = el('input', {
          className: 'lca-input',
          style: { height: '32px', margin: '4px 0 6px', fontSize: '12.5px' },
          placeholder: '筛选或输入局部覆写模型 ID（不改酒馆全局设置）...',
          value: modelSearchQuery,
          onInput: (e) => {
            modelSearchQuery = e.target.value;
            renderStModelListInto(listWrap, getActiveApiSchemeSummary());
          },
        });
        modelPickerRefs = { key: `st:${scheme.source || ''}`, pullBtn, errSlot, listWrap, searchBox };
        updateModelPickerInPlace();
        composerPopoverEl.append(errSlot, searchBox, listWrap);

        composerPopoverEl.appendChild(el('div', { className: 'lca-popover-sep' }));
        composerPopoverEl.appendChild(el('div', {
          className: 'lca-ctx-note',
          textContent: '局部覆写仅作用于本插件请求，严禁修改酒馆全局配置。',
        }));
        composerPopoverEl.appendChild(el('button', {
          type: 'button',
          className: 'lca-popover-item',
          onClick: () => {
            closeComposerPopover();
            onOpenSettings?.('api');
          },
        }, [
          el('span', { className: 'lca-popover-item-left' }, [createIcon('sliders'), '前往 API 方案管理...']),
        ]));
        return;
      }

      if (!customProfile?.baseUrl) {
        composerPopoverEl.appendChild(el('div', { className: 'lca-callout is-warn', style: { margin: '6px' }, textContent: '当前自定义方案尚未填写 Base URL，请先在设置中补全后再拉取模型。' }));
        return;
      }

      const listWrap = el('div', { style: { maxHeight: '180px', overflowY: 'auto' } });
      const searchBox = el('input', {
        className: 'lca-input',
        style: { height: '32px', margin: '4px 0 6px', fontSize: '12.5px' },
        placeholder: '筛选模型名称...',
        value: modelSearchQuery,
        onInput: (e) => {
          modelSearchQuery = e.target.value;
          const profNow = getActiveCustomProfile();
          const cached = Array.isArray(profNow?.fetchedModelsCache) ? profNow.fetchedModelsCache : [];
          renderModelListInto(listWrap, cached, profNow?.model || '');
        },
      });
      modelPickerRefs = { key: `custom:${customProfile.id}`, pullBtn, errSlot, listWrap, searchBox };
      updateModelPickerInPlace();
      composerPopoverEl.append(errSlot, searchBox, listWrap);
      return;
    }

    if (openComposerPopover === 'thinking') {
      const currentEffort = getActiveReasoningEffort();
      composerPopoverEl.appendChild(el('div', { className: 'lca-popover-head' }, [
        el('span', { textContent: '思考档位（AUTO 默认不传入思考参数）' }),
      ]));
      for (const opt of REASONING_EFFORT_OPTIONS) {
        const active = (currentEffort || '') === opt.value;
        composerPopoverEl.appendChild(el('button', {
          type: 'button',
          className: 'lca-popover-item',
          onClick: () => {
            setActiveReasoningEffort(opt.value);
            closeComposerPopover();
            onSettingsChanged?.();
          },
        }, [
          el('div', { style: { minWidth: '0', flex: '1' } }, [
            el('div', { style: { fontWeight: active ? '500' : '400' }, textContent: opt.label }),
          ]),
          active ? el('span', { className: 'lca-halo-dot' }) : null,
        ]));
      }
      return;
    }

    if (openComposerPopover === 'context') {
      const usage = syncContextRing();
      renderContextPopoverContent(composerPopoverEl, usage, {
        onWindowChanged: () => {
          onSettingsChanged?.();
          renderComposerPopover();
          syncContextRing();
        },
      });
      return;
    }

    if (openComposerPopover === 'permission') {
      const curPerm = settings.permissionMode || PERMISSION_MODES.WORKSPACE_AUTO;
      composerPopoverEl.appendChild(el('div', { className: 'lca-popover-head' }, [
        el('span', { textContent: '工具读写权限档位' }),
      ]));
      const perms = [
        {
          value: PERMISSION_MODES.WORKSPACE_AUTO,
          title: '工作区自动放行（推荐）',
          desc: '卡源码内自动读写与校验，回写酒馆前仍需确认',
        },
        {
          value: PERMISSION_MODES.STRICT,
          title: '严格确认模式',
          desc: '每次写文件、改文件或执行校验均弹窗手动批准',
        },
        {
          value: PERMISSION_MODES.READ_ONLY,
          title: '纯只读问答（完全禁写）',
          desc: '仅可只读检索源码与上下文，屏蔽 write / edit / 校验工具',
        },
      ];
      for (const pm of perms) {
        const active = curPerm === pm.value;
        composerPopoverEl.appendChild(el('button', {
          type: 'button',
          className: 'lca-popover-item',
          onClick: () => {
            updateSettings({ permissionMode: pm.value });
            closeComposerPopover();
            onSettingsChanged?.();
          },
        }, [
          el('div', { style: { minWidth: '0', flex: '1' } }, [
            el('div', { style: { fontWeight: active ? '500' : '400' }, textContent: pm.title }),
            el('div', { className: 'lca-popover-item-sub', textContent: pm.desc }),
          ]),
          active ? el('span', { className: 'lca-halo-dot' }) : null,
        ]));
      }
    }
  }

  function renderModelListInto(containerEl, cachedModels, activeModelId) {
    containerEl.innerHTML = '';
    if (fetchingModels && cachedModels.length === 0) {
      containerEl.appendChild(el('div', { className: 'lca-muted', style: { padding: '8px' }, textContent: '正在拉取上游 /models 列表...' }));
      return;
    }
    const q = modelSearchQuery.trim().toLowerCase();
    const filtered = q ? cachedModels.filter((id) => id.toLowerCase().includes(q)) : cachedModels;
    if (filtered.length === 0) {
      containerEl.appendChild(el('div', {
        className: 'lca-muted',
        style: { padding: '8px' },
        textContent: cachedModels.length === 0 ? '暂无缓存模型，点击右上「拉取模型」获取最新列表。' : '未匹配到模型。',
      }));
      return;
    }
    for (const id of filtered.slice(0, 80)) {
      const isCur = id === activeModelId;
      containerEl.appendChild(el('button', {
        type: 'button',
        className: 'lca-popover-item',
        onClick: () => {
          setActiveCustomProfileModel(id);
          closeComposerPopover();
          onSettingsChanged?.();
        },
      }, [
        el('span', {
          style: { fontFamily: 'var(--lca-mono)', fontSize: '12px', fontWeight: isCur ? '500' : '400', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
          textContent: id,
        }),
        isCur ? el('span', { className: 'lca-halo-dot' }) : null,
      ]));
    }
  }

  async function triggerFetchStChannelModels() {
    if (fetchingModels) return;
    fetchingModels = true;
    fetchModelsError = '';
    activeModelsFetchCtrl?.abort();
    const ctrl = new AbortController();
    activeModelsFetchCtrl = ctrl;
    updateModelPickerInPlace();
    try {
      const res = await fetchStChannelModels({ signal: ctrl.signal });
      if (destroyed || activeModelsFetchCtrl !== ctrl) return;
      stModelsSource = res.source;
      stModelsCache = res.models || [];
      if (res.warning) fetchModelsError = res.warning;
    } catch (err) {
      if (destroyed || activeModelsFetchCtrl !== ctrl || err?.name === 'AbortError') return;
      fetchModelsError = err?.message || '拉取酒馆模型列表失败';
    } finally {
      if (activeModelsFetchCtrl === ctrl) {
        activeModelsFetchCtrl = null;
        fetchingModels = false;
        if (!destroyed && openComposerPopover === 'model') {
          updateModelPickerInPlace();
        }
      }
    }
  }

  async function triggerFetchModelsForActiveProfile() {
    const prof = getActiveCustomProfile();
    if (!prof?.baseUrl || !apiClient?.fetchCustomModels || fetchingModels) return;
    const targetProfId = prof.id;
    fetchingModels = true;
    fetchModelsError = '';
    activeModelsFetchCtrl?.abort();
    const ctrl = new AbortController();
    activeModelsFetchCtrl = ctrl;
    updateModelPickerInPlace();
    try {
      const res = await apiClient.fetchCustomModels(
        { baseUrl: prof.baseUrl, apiKey: prof.apiKey || '' },
        ctrl.signal,
      );
      if (destroyed || activeModelsFetchCtrl !== ctrl) return;
      const ids = (res?.models || []).map((m) => (typeof m === 'string' ? m : m.id)).filter(Boolean);
      updateProfileFetchedModels(targetProfId, ids);
      if (ids.length === 0 && getActiveCustomProfile()?.id === targetProfId) {
        fetchModelsError = '上游返回了空模型列表，可在设置中手动输入模型名。';
      }
    } catch (err) {
      if (destroyed || activeModelsFetchCtrl !== ctrl || err?.name === 'AbortError') return;
      if (getActiveCustomProfile()?.id === targetProfId) {
        fetchModelsError = err?.message || '拉取模型列表失败';
      }
    } finally {
      if (activeModelsFetchCtrl === ctrl) {
        activeModelsFetchCtrl = null;
        fetchingModels = false;
        if (!destroyed && openComposerPopover === 'model') {
          updateModelPickerInPlace();
        }
      }
    }
  }

  function handleHomeSend() {
    const settings = getSettings();
    const ws = settings.activeWorkspaceId || DEFAULT_WORKSPACE_ID;
    const text = homeDraft.trim();
    const atts = draftAttachments.slice();
    if (!text && atts.length === 0) return;
    homeDraft = '';
    textarea.value = '';
    autoResizeHomeTextarea();
    draftAttachments = [];
    renderAttachmentChips();
    closeComposerPopover();
    onQuickStartPrompt?.({ workspaceId: ws, text, attachments: atts });
  }

  const onDocClickOutside = (e) => {
    if (destroyed) return;
    const target = e.target;
    if (openMenuSessionKey && !target?.closest?.('.lca-session-row')) {
      openMenuSessionKey = '';
      confirmDeleteKey = '';
      renderBody();
    }
    if (openComposerPopover && !composerDock.contains(target)) {
      closeComposerPopover();
    }
  };
  document.addEventListener('click', onDocClickOutside);

  return {
    activate() {
      syncComposerControls();
      renderAttachmentChips();
      return loadData();
    },
    refresh({ schemeOnly = false } = {}) {
      if (destroyed) return undefined;
      if (schemeOnly) {
        activeModelsFetchCtrl?.abort('SCHEME_CHANGED');
        activeModelsFetchCtrl = null;
        fetchingModels = false;
        fetchModelsError = '';
        syncComposerControls();
        if (openComposerPopover) {
          modelPickerRefs = null;
          renderComposerPopover();
        }
        return undefined;
      }
      syncComposerControls();
      if (openComposerPopover) renderComposerPopover();
      return loadData({ silent: true });
    },
    closePopovers() {
      if (destroyed) return;
      closeComposerPopover();
      if (openMenuSessionKey) {
        openMenuSessionKey = '';
        confirmDeleteKey = '';
        renderBody();
      }
    },
    handleEscape() {
      if (destroyed) return false;
      if (openComposerPopover) {
        closeComposerPopover();
        return true;
      }
      if (openMenuSessionKey) {
        openMenuSessionKey = '';
        confirmDeleteKey = '';
        renderBody();
        return true;
      }
      if (renamingSessionKey) {
        renamingSessionKey = '';
        renderBody();
        return true;
      }
      return false;
    },
    destroy() {
      destroyed = true;
      if (renameFocusTimer !== null) {
        clearTimeout(renameFocusTimer);
        renameFocusTimer = null;
      }
      activeModelsFetchCtrl?.abort('VIEW_UNMOUNTED');
      activeModelsFetchCtrl = null;
      document.removeEventListener('click', onDocClickOutside);
      container.innerHTML = '';
    },
  };
}
