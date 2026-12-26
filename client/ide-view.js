import {
  DEFAULT_LIMITS,
  DEFAULT_WORKSPACE_ID,
  TOOL_NAMES,
} from '../shared/constants.js';
import { createChatView } from './chat-view.js';
import { createDiffAndCheckpointsView } from './diff-view.js';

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
  onSwitchToPureChat,
  onSessionArchived,
  onSessionMutated,
}) {
  let workspaceId = getSettings()?.activeWorkspaceId || DEFAULT_WORKSPACE_ID;
  let mobileTab = 'chat'; // 'chat' | 'files' | 'diff' | 'checkpoints'
  let centerMode = 'editor'; // 'editor' | 'diff' | 'checkpoints'
  let fileScope = 'card'; // 'card' | 'tw'
  let fileEntries = [];
  let selectedFilePath = '';
  let selectedFileScope = 'card';
  let fileContent = '';
  let fileOriginalContent = '';
  let fileLoading = false;
  let fileSaving = false;
  let fileNotice = '';
  let fileNoticeErr = false;
  let diffViewInstance = null;
  let chatViewInstance = null;
  let destroyed = false;

  container.innerHTML = '';

  const root = el('div', { className: 'lca-ide-shell' });

  // ── Top Compact IDE Bar ──
  const wsBadge = el('span', { className: 'lca-pill is-accent', textContent: workspaceId });
  const topBar = el('div', { className: 'lca-chat-toolbar' }, [
    el('div', { className: 'lca-chat-toolbar-left' }, [
      el('button', {
        type: 'button',
        className: 'lca-btn is-sm',
        textContent: '‹ 首页',
        onClick: () => {
          if (agentRunner.isRunning()) return;
          onBackHome?.();
        },
      }),
      el('strong', { className: 'lca-chat-session-title', textContent: 'IDE 工作台' }),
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
          onSwitchToPureChat?.({
            workspaceId,
            sessionId: chatViewInstance?.getActiveSessionId?.() || '',
          });
        },
      }),
    ]),
  ]);

  // ── Mobile Segmented Tab Bar (`对话 | 文件 | Diff | 检查点`) ──
  const mobileTabButtons = {};
  const mobileTabsBar = el('div', { className: 'lca-ide-mobile-tabs' });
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
    mobileTabsBar.appendChild(btn);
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
    if (nextTab === 'diff') {
      centerMode = 'diff';
      mountOrRefreshDiffPanel('diff');
    } else if (nextTab === 'checkpoints') {
      centerMode = 'checkpoints';
      mountOrRefreshDiffPanel('checkpoints');
    } else if (nextTab === 'files') {
      centerMode = 'editor';
      loadFileTree();
    }
    syncActivePanes();
  }

  function renderCenterTabs() {
    centerTabs.innerHTML = '';
    const modes = [
      ['editor', selectedFilePath ? `源码: ${selectedFilePath.split('/').pop()}` : '源码查看'],
      ['diff', '红绿 Diff / 热回写'],
      ['checkpoints', '检查点时光机'],
    ];
    for (const [id, label] of modes) {
      centerTabs.appendChild(el('button', {
        type: 'button',
        className: `lca-tab-btn ${centerMode === id ? 'is-active' : ''}`,
        textContent: label,
        onClick: () => {
          centerMode = id;
          if (id === 'diff' || id === 'checkpoints') {
            mountOrRefreshDiffPanel(id);
          }
          syncActivePanes();
        },
      }));
    }
  }

  function mountOrRefreshDiffPanel(targetTab) {
    if (!diffViewInstance) {
      diffViewInstance = createDiffAndCheckpointsView(diffSlot, {
        apiClient,
        workspaceId,
        initialTab: targetTab,
        showHeader: false,
        onApplied: () => {
          loadFileTree();
          if (selectedFilePath) openFile(selectedFilePath, selectedFileScope);
        },
        onRestored: () => {
          loadFileTree();
          if (selectedFilePath) openFile(selectedFilePath, selectedFileScope);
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

  async function loadFileTree() {
    treeListEl.innerHTML = '<div class="lca-muted" style="padding:10px;">正在列出文件...</div>';
    try {
      const resp = await apiClient.executeTool(workspaceId, TOOL_NAMES.LIST_FILES, {
        scope: fileScope,
        max_depth: 5,
      });
      if (destroyed) return;
      fileEntries = (resp?.output?.entries || []).filter((e) => e.type === 'file');
      renderFileTree();
      if (!selectedFilePath && fileScope === 'card' && fileEntries.length > 0) {
        const preferred = fileEntries.find((f) => f.path.endsWith('description.md') || f.path.endsWith('card.json')) || fileEntries[0];
        openFile(preferred.path, 'card');
      }
    } catch (err) {
      if (destroyed) return;
      treeListEl.replaceChildren(el('div', {
        className: 'lca-callout is-danger',
        textContent: `无法列出文件：${err.message}`,
      }));
    }
  }

  function renderFileTree() {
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
        onClick: () => openFile(f.path, fileScope),
      }, [
        el('span', { className: 'lca-file-path', textContent: f.path }),
        el('span', { className: 'lca-muted', textContent: `${Math.max(1, Math.round((f.size || 0) / 1024))}K` }),
      ]));
    }
  }

  async function openFile(relPath, scope) {
    selectedFilePath = relPath;
    selectedFileScope = scope;
    fileLoading = true;
    fileNotice = '';
    fileNoticeErr = false;
    centerMode = 'editor';
    renderFileTree();
    renderEditor();
    syncActivePanes();

    try {
      // Load full text in paginated chunks up to 1200 lines safely
      let combined = [];
      let startLine = 1;
      for (let page = 0; page < 4; page += 1) {
        const resp = await apiClient.executeTool(workspaceId, TOOL_NAMES.READ_FILE, {
          scope,
          path: relPath,
          start_line: startLine,
          line_count: DEFAULT_LIMITS.READ_MAX_LINES,
        });
        const out = resp?.output;
        if (!out) break;
        if (out.content) combined.push(out.content);
        if (!out.has_more) break;
        startLine = (out.end_line || startLine) + 1;
      }
      if (destroyed) return;
      fileContent = combined.join('\n');
      fileOriginalContent = fileContent;
    } catch (err) {
      if (destroyed) return;
      fileContent = '';
      fileOriginalContent = '';
      fileNotice = `读取文件失败：${err.message}`;
      fileNoticeErr = true;
    } finally {
      if (!destroyed) {
        fileLoading = false;
        renderEditor();
      }
    }
  }

  async function saveCurrentFile() {
    if (!selectedFilePath || selectedFileScope !== 'card' || fileSaving) return;
    fileSaving = true;
    fileNotice = '';
    fileNoticeErr = false;
    renderEditor();
    try {
      await apiClient.executeTool(workspaceId, TOOL_NAMES.WRITE_FILE, {
        path: selectedFilePath,
        content: fileContent,
      });
      fileOriginalContent = fileContent;
      fileNotice = `已保存 ${selectedFilePath}（可切换 Diff 视图查看变动并热回写酒馆）。`;
      fileNoticeErr = false;
      diffViewInstance?.refresh?.();
    } catch (err) {
      fileNotice = `保存失败：${err.message}`;
      fileNoticeErr = true;
    } finally {
      fileSaving = false;
      if (!destroyed) renderEditor();
    }
  }

  function renderEditor() {
    editorSlot.innerHTML = '';

    if (!selectedFilePath) {
      editorSlot.appendChild(el('div', {
        className: 'lca-empty-state',
        textContent: '在左侧（或顶部「文件」列表）点击任意文件即可查看或直接编辑源码。',
      }));
      return;
    }

    const isDirty = fileContent !== fileOriginalContent;
    const readOnly = selectedFileScope !== 'card';

    const head = el('div', { className: 'lca-ide-editor-head' }, [
      el('div', { className: 'lca-row', style: { gap: '6px', minWidth: '0' } }, [
        el('span', { className: 'lca-file-path', textContent: selectedFilePath }),
        readOnly
          ? el('span', { className: 'lca-pill', textContent: '只读' })
          : (isDirty ? el('span', { className: 'lca-pill is-warn', textContent: '未保存' }) : el('span', { className: 'lca-pill is-ok', textContent: '已同步' })),
      ]),
      !readOnly
        ? el('button', {
            type: 'button',
            className: 'lca-btn is-sm is-primary',
            disabled: !isDirty || fileSaving,
            textContent: fileSaving ? '保存中...' : '保存文件',
            onClick: () => saveCurrentFile(),
          })
        : null,
    ]);
    editorSlot.appendChild(head);

    if (fileNotice) {
      editorSlot.appendChild(el('div', {
        className: `lca-callout ${fileNoticeErr ? 'is-danger' : 'is-info'}`,
        style: { margin: '6px 10px' },
        textContent: fileNotice,
      }));
    }

    if (fileLoading) {
      editorSlot.appendChild(el('div', { className: 'lca-muted', style: { padding: '12px' }, textContent: '正在加载文件内容...' }));
      return;
    }

    const area = el('textarea', {
      className: 'lca-code-editor',
      spellcheck: 'false',
      value: fileContent,
      onInput: (e) => {
        fileContent = e.target.value;
        const saveBtn = editorSlot.querySelector('.lca-btn.is-primary');
        if (saveBtn) saveBtn.disabled = fileContent === fileOriginalContent || fileSaving;
      },
    });
    if (readOnly) area.readOnly = true;
    editorSlot.appendChild(area);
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
    onSessionArchived,
    onSessionMutated,
    onWorkspaceDiffChanged: () => {
      loadFileTree();
      diffViewInstance?.refresh?.();
      if (selectedFilePath && selectedFileScope === 'card' && fileContent === fileOriginalContent) {
        openFile(selectedFilePath, 'card');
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
    getActiveSessionMeta() {
      return chatViewInstance?.getActiveSessionMeta?.() || null;
    },
    onKeyboardStateChange(info) {
      chatViewInstance?.onKeyboardStateChange?.(info);
    },
    destroy() {
      destroyed = true;
      chatViewInstance?.destroy?.();
      diffViewInstance?.destroy?.();
      container.innerHTML = '';
    },
  };
}
