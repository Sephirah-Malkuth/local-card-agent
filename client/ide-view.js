import {
  DEFAULT_LIMITS,
  DEFAULT_WORKSPACE_ID,
  TOOL_NAMES,
} from '../shared/constants.js';
import { createChatView } from './chat-view.js';
import { createDiffAndCheckpointsView } from './diff-view.js';
import { createIcon } from './icons.js';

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

/**
 * Phase 4 IDE Dual View:
 * - Mobile narrow screen (<860px): Top segmented tabs `对话 | 文件 | Diff | 检查点`
 *   (keeps embedded live Chat View mounted so switching tabs NEVER loses streaming or scroll!)
 * - Wide screen / tablet (>=860px): Classic 3-pane IDE layout
 *   (Left: file tree; Center: editable source / Diff / Checkpoint Time Machine; Right: live Chat)
 */
export function createIdeView(container, {
  apiClient,
  agentRunner,
  getSettings,
  getHealth,
  frontendInspector = null,
  onBackHome,
  onOpenSettings,
  onSettingsChanged = null,
  onCloseGlobalPopovers = null,
  onSwitchToPureChat,
  onSessionArchived,
  onSessionMutated,
}) {
  let workspaceId = getSettings()?.activeWorkspaceId || DEFAULT_WORKSPACE_ID;
  let mobileTab = 'chat'; // 'chat' | 'files' | 'diff' | 'checkpoints'
  let centerMode = 'editor'; // 'editor' | 'diff' | 'checkpoints'
  let fileScope = 'card'; // 'card' | 'tw'
  let fileEntries = [];
  let hasLoadedTree = false;
  let fileTreeSeq = 0;
  let selectedFilePath = '';
  let selectedFileScope = 'card';
  let fileContent = '';
  let fileOriginalContent = '';
  let fileTruncated = false;
  let fileTotalLines = 0;
  let fileLoading = false;
  let fileSaving = false;
  let fileNotice = '';
  let fileNoticeErr = false;
  let openFileSeq = 0;
  let pendingLeaveAction = null;
  let editorLiveRefs = null;
  let diffViewInstance = null;
  let chatViewInstance = null;
  let destroyed = false;

  function hasUnsavedEdits() {
    return Boolean(selectedFilePath && selectedFileScope === 'card' && !fileTruncated && fileContent !== fileOriginalContent);
  }

  function runWithUnsavedGuard(actionFn, actionDesc = '离开当前编辑') {
    if (!hasUnsavedEdits()) {
      pendingLeaveAction = null;
      actionFn();
      return;
    }
    pendingLeaveAction = { actionFn, actionDesc };
    fileNotice = `「${selectedFilePath}」有未保存的修改。请先点击「保存文件」，或点击下方「放弃修改并继续」。`;
    fileNoticeErr = true;
    centerMode = 'editor';
    if (mobileTab !== 'files') mobileTab = 'files';
    syncActivePanes();
    renderEditor();
  }

  container.innerHTML = '';

  const root = el('div', { className: 'lca-ide-shell' });

  // ── Top Compact IDE Bar ──
  const wsBadge = el('span', { className: 'lca-pill is-accent', textContent: workspaceId });
  const topBar = el('div', { className: 'lca-chat-toolbar' }, [
    el('div', { className: 'lca-chat-toolbar-left' }, [
      el('button', {
        type: 'button',
        className: 'lca-mini-icon-btn',
        title: '返回首页',
        'aria-label': '返回首页',
        onClick: () => {
          if (agentRunner.isRunning()) return;
          runWithUnsavedGuard(() => onBackHome?.(), '返回首页');
        },
      }, [createIcon('chevronLeft')]),
      el('span', { className: 'lca-chat-session-title', textContent: 'IDE 工作台' }),
      wsBadge,
    ]),
    el('div', { className: 'lca-row', style: { gap: '6px' } }, [
      el('button', {
        type: 'button',
        className: 'lca-btn is-sm is-primary',
        textContent: '切回纯对话',
        title: '切换为手机优先的极简纯对话模式',
        onClick: () => {
          if (agentRunner.isRunning()) return;
          runWithUnsavedGuard(() => onSwitchToPureChat?.({
            workspaceId,
            sessionId: chatViewInstance?.getActiveSessionId?.() || '',
            draftText: chatViewInstance?.getDraftText?.() || '',
          }), '切回纯对话');
        },
      }),
    ]),
  ]);

  // ── Mobile Segmented Tab Bar (`对话 | 文件 | Diff | 检查点`) ──
  const mobileTabButtons = {};
  const mobileTabsTrack = el('div', { className: 'lca-tabs-bar' });
  const mobileTabsBar = el('div', { className: 'lca-ide-mobile-tabs' }, [mobileTabsTrack]);
  const tabDefs = [
    ['chat', '对话'],
    ['files', '文件'],
    ['diff', 'Diff'],
    ['checkpoints', '检查点'],
  ];
  for (const [id, label] of tabDefs) {
    const btn = el('button', {
      type: 'button',
      className: `lca-tab-btn ${mobileTab === id ? 'is-active' : ''}`,
      textContent: label,
      onClick: () => selectMobileTab(id),
    });
    mobileTabButtons[id] = btn;
    mobileTabsTrack.appendChild(btn);
  }

  // ── 3-Pane Responsive Grid ──
  const grid = el('div', { className: 'lca-ide-grid' });

  // Left Pane: File Tree
  const leftPane = el('aside', { className: 'lca-ide-pane lca-ide-tree-pane' });
  const treeHeader = el('div', { className: 'lca-ide-pane-head' });
  const treeListEl = el('div', { className: 'lca-ide-tree-list' });
  leftPane.append(treeHeader, treeListEl);

  // Center Pane: Code Editor / Lazy Diff / Checkpoint Time Machine
  const centerPane = el('section', { className: 'lca-ide-pane lca-ide-center-pane' });
  const centerTabs = el('div', { className: 'lca-ide-center-tabs' });
  const editorSlot = el('div', { className: 'lca-ide-editor-slot' });
  const diffSlot = el('div', { className: 'lca-ide-diff-slot' });
  centerPane.append(centerTabs, editorSlot, diffSlot);

  // Right Pane: Embedded Live Chat View
  const chatPane = el('section', { className: 'lca-ide-pane lca-ide-chat-pane' });

  grid.append(leftPane, centerPane, chatPane);
  root.append(topBar, mobileTabsBar, grid);
  container.appendChild(root);

  function syncActivePanes() {
    root.dataset.mobileTab = mobileTab;
    for (const [id, btn] of Object.entries(mobileTabButtons)) {
      btn.classList.toggle('is-active', mobileTab === id);
    }

    editorSlot.style.display = centerMode === 'editor' ? 'flex' : 'none';
    diffSlot.style.display = centerMode === 'editor' ? 'none' : 'flex';

    renderCenterTabs();
  }

  function selectMobileTab(nextTab) {
    mobileTab = nextTab;
    diffViewInstance?.closePopovers?.();
    if (nextTab === 'diff') {
      centerMode = 'diff';
      mountOrRefreshDiffPanel('diff');
    } else if (nextTab === 'checkpoints') {
      centerMode = 'checkpoints';
      mountOrRefreshDiffPanel('checkpoints');
    } else if (nextTab === 'files') {
      centerMode = 'editor';
      loadFileTree({ silent: hasLoadedTree });
    }
    syncActivePanes();
  }

  function renderCenterTabs() {
    centerTabs.innerHTML = '';
    const track = el('div', { className: 'lca-tabs-bar' });
    const modes = [
      ['editor', selectedFilePath ? `源码: ${selectedFilePath.split('/').pop()}` : '源码查看'],
      ['diff', '红绿 Diff / 热回写'],
      ['checkpoints', '检查点时光机'],
    ];
    for (const [id, label] of modes) {
      track.appendChild(el('button', {
        type: 'button',
        className: `lca-tab-btn ${centerMode === id ? 'is-active' : ''}`,
        textContent: label,
        onClick: () => {
          diffViewInstance?.closePopovers?.();
          centerMode = id;
          if (id === 'diff' || id === 'checkpoints') {
            mountOrRefreshDiffPanel(id);
          }
          syncActivePanes();
        },
      }));
    }
    centerTabs.appendChild(track);
  }

  function mountOrRefreshDiffPanel(targetTab) {
    if (!diffViewInstance) {
      diffViewInstance = createDiffAndCheckpointsView(diffSlot, {
        apiClient,
        workspaceId,
        initialTab: targetTab,
        showHeader: false,
        onApplied: () => {
          loadFileTree({ silent: true });
          if (selectedFilePath && !hasUnsavedEdits()) {
            openFile(selectedFilePath, selectedFileScope, { keepCenterMode: true, silentReload: true });
          }
        },
        onRestored: () => {
          loadFileTree({ silent: true });
          if (selectedFilePath) openFile(selectedFilePath, selectedFileScope, { keepCenterMode: true });
        },
        onFixWithAgent: ({ prompt }) => {
          if (destroyed) return;
          mobileTab = 'chat';
          syncActivePanes();
          chatViewInstance?.prefillPrompt?.(prompt, { focus: true });
        },
        onCloseGlobalPopovers: () => {
          onCloseGlobalPopovers?.();
          chatViewInstance?.closePopovers?.();
        },
      });
      diffViewInstance.activate();
    } else {
      diffViewInstance.setTab(targetTab);
      diffViewInstance.refresh();
    }
  }

  function renderTreeHeader() {
    treeHeader.innerHTML = '';
    treeHeader.append(
      el('div', { className: 'lca-row', style: { gap: '4px' } }, [
        el('button', {
          type: 'button',
          className: `lca-btn is-sm ${fileScope === 'card' ? 'is-primary' : ''}`,
          textContent: '卡源码',
          onClick: () => {
            fileScope = 'card';
            renderTreeHeader();
            loadFileTree();
          },
        }),
        el('button', {
          type: 'button',
          className: `lca-btn is-sm ${fileScope === 'tw' ? 'is-primary' : ''}`,
          textContent: 'TW 只读',
          onClick: () => {
            fileScope = 'tw';
            renderTreeHeader();
            loadFileTree();
          },
        }),
      ]),
      el('button', {
        type: 'button',
        className: 'lca-btn is-sm',
        textContent: '刷新',
        onClick: () => loadFileTree(),
      }),
    );
  }

  async function loadFileTree({ silent = false } = {}) {
    const seq = ++fileTreeSeq;
    const requestedScope = fileScope;
    if (!silent) {
      treeListEl.innerHTML = '<div class="lca-muted" style="padding:10px;">正在列出文件...</div>';
    }
    try {
      const resp = await apiClient.executeTool(workspaceId, TOOL_NAMES.LIST_FILES, {
        scope: requestedScope,
        max_depth: 5,
      });
      if (destroyed || seq !== fileTreeSeq || requestedScope !== fileScope) return;
      fileEntries = (resp?.output?.entries || []).filter((e) => e.type === 'file');
      hasLoadedTree = true;
      renderFileTree();
      if (!selectedFilePath && requestedScope === 'card' && fileEntries.length > 0) {
        const preferred = fileEntries.find((f) => f.path.endsWith('description.md') || f.path.endsWith('card.json')) || fileEntries[0];
        await openFile(preferred.path, 'card');
      }
    } catch (err) {
      if (destroyed || seq !== fileTreeSeq || requestedScope !== fileScope) return;
      if (!silent) {
        treeListEl.replaceChildren(el('div', {
          className: 'lca-callout is-danger',
          textContent: `无法列出文件：${err.message}`,
        }));
      }
    }
  }

  function renderFileTree() {
    const prevTreeTop = treeListEl.scrollTop;
    treeListEl.innerHTML = '';
    if (fileEntries.length === 0) {
      treeListEl.appendChild(el('div', {
        className: 'lca-muted',
        style: { padding: '10px' },
        textContent: fileScope === 'tw' ? '尚未拉取官方 TW 规则库。' : '当前工作区暂无源码文件。',
      }));
      return;
    }

    for (const f of fileEntries) {
      const isSelected = selectedFilePath === f.path && selectedFileScope === fileScope;
      treeListEl.appendChild(el('button', {
        type: 'button',
        className: `lca-file-item ${isSelected ? 'is-selected' : ''}`,
        onClick: () => {
          if (isSelected) return;
          runWithUnsavedGuard(() => openFile(f.path, fileScope), `切换至 ${f.path}`);
        },
      }, [
        el('span', { className: 'lca-file-path', textContent: f.path }),
        el('span', { className: 'lca-muted', textContent: `${Math.max(1, Math.round((f.size || 0) / 1024))}K` }),
      ]));
    }
    treeListEl.scrollTop = prevTreeTop;
  }

  async function openFile(relPath, scope, { keepCenterMode = false, silentReload = false } = {}) {
    const seq = ++openFileSeq;
    const isSameFile = selectedFilePath === relPath && selectedFileScope === scope;
    if (!silentReload || !isSameFile) {
      pendingLeaveAction = null;
      selectedFilePath = relPath;
      selectedFileScope = scope;
      fileLoading = true;
      fileTruncated = false;
      fileTotalLines = 0;
      fileNotice = '';
      fileNoticeErr = false;
      if (!keepCenterMode) {
        centerMode = 'editor';
      }
      renderFileTree();
      renderEditor();
      syncActivePanes();
    }

    try {
      // Load paginated chunks up to 12 pages (~288KB); if file still has_more, lock read-only to prevent truncation loss!
      const combined = [];
      let startLine = 1;
      let stillHasMore = false;
      let totalLines = 0;
      for (let page = 0; page < 12; page += 1) {
        const resp = await apiClient.executeTool(workspaceId, TOOL_NAMES.READ_FILE, {
          scope,
          path: relPath,
          start_line: startLine,
          line_count: DEFAULT_LIMITS.READ_MAX_LINES,
        });
        if (destroyed || seq !== openFileSeq) return;
        const out = resp?.output;
        if (!out) break;
        totalLines = Number(out.total_lines) || totalLines;
        if (typeof out.content === 'string') combined.push(out.content);
        stillHasMore = Boolean(out.has_more);
        if (!stillHasMore) break;
        startLine = (out.end_line || startLine) + 1;
      }
      if (destroyed || seq !== openFileSeq) return;
      const nextContent = combined.join('\n');
      if (silentReload && isSameFile && nextContent === fileContent && stillHasMore === fileTruncated) {
        return;
      }
      fileContent = nextContent;
      fileOriginalContent = fileContent;
      fileTruncated = stillHasMore;
      fileTotalLines = totalLines;
      if (fileTruncated) {
        fileNotice = `该文件较大（共 ${totalLines} 行），当前仅预览前段内容，已自动锁定为只读以防覆盖截断；如需修改请交由 Agent 使用 edit_file 精准替换。`;
        fileNoticeErr = false;
      }
      if (silentReload && isSameFile && editorLiveRefs?.area && !fileTruncated) {
        const prevTop = editorLiveRefs.area.scrollTop;
        editorLiveRefs.area.value = fileContent;
        editorLiveRefs.area.scrollTop = prevTop;
        syncEditorChromeInPlace();
        return;
      }
    } catch (err) {
      if (destroyed || seq !== openFileSeq) return;
      if (silentReload && isSameFile) return;
      fileContent = '';
      fileOriginalContent = '';
      fileTruncated = false;
      fileNotice = `读取文件失败：${err.message}`;
      fileNoticeErr = true;
    } finally {
      if (!destroyed && seq === openFileSeq && (!silentReload || fileLoading)) {
        fileLoading = false;
        renderEditor();
      }
    }
  }

  function renderEditorNoticeInto(noticeSlot) {
    noticeSlot.innerHTML = '';
    if (!fileNotice) return;
    const noticeChildren = [el('div', { textContent: fileNotice })];
    if (pendingLeaveAction) {
      noticeChildren.push(el('div', { className: 'lca-row', style: { marginTop: '6px' } }, [
        el('button', {
          type: 'button',
          className: 'lca-btn is-sm is-danger',
          textContent: `放弃修改并${pendingLeaveAction.actionDesc}`,
          onClick: () => {
            const fn = pendingLeaveAction?.actionFn;
            pendingLeaveAction = null;
            fileContent = fileOriginalContent;
            fn?.();
          },
        }),
        el('button', {
          type: 'button',
          className: 'lca-btn is-sm',
          textContent: '继续编辑',
          onClick: () => {
            pendingLeaveAction = null;
            fileNotice = '';
            fileNoticeErr = false;
            syncEditorChromeInPlace();
          },
        }),
      ]));
    }
    noticeSlot.appendChild(el('div', {
      className: `lca-callout ${fileNoticeErr ? 'is-danger' : 'is-info'}`,
      style: { margin: '6px 10px' },
    }, noticeChildren));
  }

  function syncEditorChromeInPlace() {
    if (!editorLiveRefs) {
      renderEditor();
      return;
    }
    const { readOnly, statusPill, saveBtn, noticeSlot } = editorLiveRefs;
    const isDirty = !readOnly && fileContent !== fileOriginalContent;
    if (!readOnly) {
      statusPill.className = `lca-pill ${isDirty ? 'is-warn' : 'is-ok'}`;
      statusPill.textContent = isDirty ? '未保存' : '已同步';
    }
    if (saveBtn) {
      saveBtn.disabled = !isDirty || fileSaving;
      saveBtn.textContent = fileSaving ? '保存中...' : '保存文件';
    }
    renderEditorNoticeInto(noticeSlot);
  }

  async function saveCurrentFile() {
    if (!selectedFilePath || selectedFileScope !== 'card' || fileTruncated || fileSaving) return;
    const savingSeq = openFileSeq;
    const savingPath = selectedFilePath;
    const savingContent = fileContent;
    fileSaving = true;
    pendingLeaveAction = null;
    fileNotice = '';
    fileNoticeErr = false;
    syncEditorChromeInPlace();
    try {
      await apiClient.executeTool(workspaceId, TOOL_NAMES.WRITE_FILE, {
        path: savingPath,
        content: savingContent,
      });
      if (destroyed || savingSeq !== openFileSeq) return;
      fileOriginalContent = savingContent;
      fileNotice = `已保存 ${savingPath}（可切换 Diff 视图查看变动并热回写酒馆）。`;
      fileNoticeErr = false;
      diffViewInstance?.refresh?.();
    } catch (err) {
      if (destroyed || savingSeq !== openFileSeq) return;
      fileNotice = `保存失败：${err.message}`;
      fileNoticeErr = true;
    } finally {
      fileSaving = false;
      if (!destroyed && savingSeq === openFileSeq) {
        syncEditorChromeInPlace();
      }
    }
  }

  function renderEditor() {
    editorSlot.innerHTML = '';
    editorLiveRefs = null;

    if (!selectedFilePath) {
      editorSlot.appendChild(el('div', {
        className: 'lca-empty-state',
        textContent: '在左侧（或顶部「文件」列表）点击任意文件即可查看或直接编辑源码。',
      }));
      return;
    }

    const readOnly = selectedFileScope !== 'card' || fileTruncated;
    const isDirty = !readOnly && fileContent !== fileOriginalContent;

    const statusPill = readOnly
      ? el('span', { className: 'lca-pill', textContent: fileTruncated ? '大文件只读预览' : '只读' })
      : el('span', {
          className: `lca-pill ${isDirty ? 'is-warn' : 'is-ok'}`,
          textContent: isDirty ? '未保存' : '已同步',
        });

    const saveBtn = !readOnly
      ? el('button', {
          type: 'button',
          className: 'lca-btn is-sm is-primary',
          disabled: !isDirty || fileSaving,
          textContent: fileSaving ? '保存中...' : '保存文件',
          onClick: () => saveCurrentFile(),
        })
      : null;

    const aiQuickBtn = !readOnly && !fileLoading
      ? el('button', {
          type: 'button',
          className: 'lca-btn is-sm',
          title: '带着当前文件全文直达对话，1 轮精准修改省 Token',
          textContent: 'AI 快修',
          onClick: () => {
            const nameOnly = selectedFilePath.split('/').pop() || selectedFilePath;
            const totalL = fileTotalLines || (fileContent ? fileContent.split('\n').length : 0);
            mobileTab = 'chat';
            syncActivePanes();
            chatViewInstance?.prefillPrompt?.(`请帮我修改「${selectedFilePath}」：`, {
              attach: {
                kind: 'quick_edit_target',
                path: selectedFilePath,
                range: totalL > 0 ? `L1-${totalL}/${totalL}` : '',
                label: `快修: ${nameOnly}`,
                chipLabel: `⚡快修:${nameOnly.slice(0, 14)}`,
                content: fileContent,
                tokens: Math.ceil((fileContent || '').length / 3),
              },
              focus: true,
            });
          },
        })
      : null;

    const head = el('div', { className: 'lca-ide-editor-head' }, [
      el('div', { className: 'lca-row', style: { gap: '6px', minWidth: '0' } }, [
        el('span', { className: 'lca-file-path', textContent: selectedFilePath }),
        statusPill,
      ]),
      el('div', { className: 'lca-row', style: { gap: '6px' } }, [aiQuickBtn, saveBtn]),
    ]);
    const noticeSlot = el('div');
    renderEditorNoticeInto(noticeSlot);
    editorSlot.append(head, noticeSlot);

    if (fileLoading) {
      editorSlot.appendChild(el('div', { className: 'lca-muted', style: { padding: '12px' }, textContent: '正在加载文件内容...' }));
      return;
    }

    const area = el('textarea', {
      className: 'lca-code-editor',
      spellcheck: 'false',
      value: fileContent,
      onInput: (e) => {
        if (readOnly) return;
        fileContent = e.target.value;
        const dirtyNow = fileContent !== fileOriginalContent;
        if (saveBtn) saveBtn.disabled = !dirtyNow || fileSaving;
        statusPill.className = `lca-pill ${dirtyNow ? 'is-warn' : 'is-ok'}`;
        statusPill.textContent = dirtyNow ? '未保存' : '已同步';
      },
    });
    if (readOnly) area.readOnly = true;
    editorSlot.appendChild(area);
    editorLiveRefs = { readOnly, statusPill, saveBtn, noticeSlot, area };
  }

  chatViewInstance = createChatView(chatPane, {
    apiClient,
    agentRunner,
    getSettings,
    getHealth,
    frontendInspector,
    showToolbar: false,
    onOpenSettings,
    onBackHome,
    onSettingsChanged,
    onCloseGlobalPopovers: () => {
      onCloseGlobalPopovers?.();
      diffViewInstance?.closePopovers?.();
    },
    onSessionArchived,
    onSessionMutated,
    onWorkspaceDiffChanged: () => {
      loadFileTree({ silent: true });
      diffViewInstance?.refresh?.();
      if (selectedFilePath && selectedFileScope === 'card' && fileContent === fileOriginalContent) {
        openFile(selectedFilePath, 'card', { keepCenterMode: true, silentReload: true });
      }
    },
  });

  renderTreeHeader();
  renderEditor();
  syncActivePanes();

  return {
    async activate(opts = {}) {
      workspaceId = opts.workspaceId || getSettings()?.activeWorkspaceId || DEFAULT_WORKSPACE_ID;
      wsBadge.textContent = workspaceId;
      if (opts.initialTab) {
        selectMobileTab(opts.initialTab);
      }
      await Promise.all([
        chatViewInstance.activate(opts),
        loadFileTree(),
      ]);
    },
    refresh(opts = {}) {
      if (destroyed) return;
      chatViewInstance?.refresh?.(opts);
      if (!opts?.schemeOnly) {
        diffViewInstance?.refresh?.();
      }
    },
    closePopovers() {
      chatViewInstance?.closePopovers?.();
      diffViewInstance?.closePopovers?.();
    },
    handleEscape() {
      if (diffViewInstance?.handleEscape?.()) return true;
      return Boolean(chatViewInstance?.handleEscape?.());
    },
    getActiveSessionId() {
      return chatViewInstance?.getActiveSessionId?.() || '';
    },
    getDraftText() {
      return chatViewInstance?.getDraftText?.() || '';
    },
    hasUnsavedEdits,
    getActiveSessionMeta() {
      return chatViewInstance?.getActiveSessionMeta?.() || null;
    },
    onKeyboardStateChange(info) {
      chatViewInstance?.onKeyboardStateChange?.(info);
    },
    onWorkbenchReopened() {
      chatViewInstance?.onWorkbenchReopened?.();
    },
    destroy() {
      destroyed = true;
      chatViewInstance?.destroy?.();
      diffViewInstance?.destroy?.();
      container.innerHTML = '';
    },
  };
}
