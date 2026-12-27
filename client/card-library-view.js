import { DEFAULT_WORKSPACE_ID } from '../shared/constants.js';
import { createExportMenuController } from './export-menu.js';
import { createIcon } from './icons.js';
import { getSettings, updateSettings } from './storage.js';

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

function formatTime(ts) {
  const num = Number(ts) || 0;
  if (!num) return '刚刚';
  const diff = Math.max(0, Date.now() - num);
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return '刚刚';
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} 小时前`;
  const d = new Date(num);
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * Full Phase 2 Card Library & Workspace View:
 * - Dual Starting Points:
 *   1. Import existing card from SillyTavern (permanent read-only original backup + auto external worldbook merge)
 *   2. Create brand-new blank CCV3 card workspace from scratch
 * - Isolated per-user workspaces list with quick links to Chat, Diff/Hot-Writeback, and IDE view
 * - Persistent `.lca-scroll` container so in-place actions NEVER jump back to top
 */
export function createCardLibraryView(container, {
  apiClient,
  getHealth,
  initialPanel = 'workspaces',
  onBackHome,
  onOpenWorkspaceChat,
  onOpenWorkspaceDiff,
  onOpenWorkspaceIde,
  onWorkspaceChanged,
  onWorkspaceDeleted = null,
  onCloseGlobalPopovers = null,
}) {
  let workspaces = [];
  let stCharacters = [];
  let loading = true;
  let hasLoadedOnce = false;
  let loadSeq = 0;
  let stCharsLoading = false;
  let stCharsLoaded = false;
  let stCharsSeq = 0;
  let activePanel = ['workspaces', 'import', 'blank'].includes(initialPanel) ? initialPanel : 'workspaces';
  let charSearch = '';
  let importingAvatar = '';
  let pendingDeleteWorkspace = null;
  let deletingWorkspaceId = '';
  let blankDraft = { name: '', workspaceId: '', creator: '', worldName: '', firstMes: '' };
  let creating = false;
  let statusMsg = '';
  let isErrorMsg = false;
  let destroyed = false;

  container.innerHTML = '';
  const scrollEl = el('div', { className: 'lca-scroll' });
  const modalHostEl = el('div');
  container.append(scrollEl, modalHostEl);

  const exportMenu = createExportMenuController({
    apiClient,
    getScrollContainer: () => scrollEl,
    onCloseGlobalPopovers,
    onSuccess: ({ message }) => {
      if (destroyed) return;
      statusMsg = message;
      isErrorMsg = false;
      render();
    },
    onError: ({ message }) => {
      if (destroyed) return;
      statusMsg = message;
      isErrorMsg = true;
      render();
    },
  });

  async function loadStCharactersLazy({ force = false, silent = false } = {}) {
    const health = getHealth?.();
    if (!health?.ok) {
      stCharacters = [];
      stCharsLoading = false;
      stCharsLoaded = false;
      render();
      return;
    }
    if (stCharsLoaded && !force) return;
    const seq = ++stCharsSeq;
    if (!silent) {
      stCharsLoading = true;
      render();
    }
    try {
      const charsResp = await apiClient.listStCharacters();
      if (destroyed || seq !== stCharsSeq) return;
      stCharacters = charsResp?.characters || [];
      stCharsLoaded = true;
    } catch (err) {
      if (destroyed || seq !== stCharsSeq) return;
      statusMsg = `加载酒馆角色卡列表失败：${err.message}`;
      isErrorMsg = true;
    } finally {
      if (!destroyed && seq === stCharsSeq) {
        stCharsLoading = false;
        render();
      }
    }
  }

  async function loadAll({ silent = false } = {}) {
    const seq = ++loadSeq;
    const health = getHealth?.();
    if (!health?.ok) {
      loading = false;
      hasLoadedOnce = true;
      workspaces = [];
      stCharacters = [];
      stCharsLoaded = false;
      render();
      return;
    }
    if (!hasLoadedOnce && !silent) {
      loading = true;
      render();
    }
    try {
      const wsResp = await apiClient.listWorkspaces();
      if (destroyed || seq !== loadSeq) return;
      workspaces = wsResp?.workspaces || [];
      hasLoadedOnce = true;
    } catch (err) {
      if (destroyed || seq !== loadSeq) return;
      statusMsg = `加载卡库失败：${err.message}`;
      isErrorMsg = true;
    } finally {
      if (!destroyed && seq === loadSeq) {
        loading = false;
        render();
      }
    }
    // Lazy-load ST character PNG directory ONLY when the Import tab is active
    if (activePanel === 'import') {
      await loadStCharactersLazy({ force: !silent, silent });
    }
  }

  async function handleImportStCard(charItem) {
    if (importingAvatar) return;
    importingAvatar = charItem.avatar;
    statusMsg = '';
    isErrorMsg = false;
    render();
    try {
      const res = await apiClient.importCardFromSt({ avatar: charItem.avatar });
      if (destroyed) return;
      const wsId = res.workspaceId;
      updateSettings({ activeWorkspaceId: wsId });
      onWorkspaceChanged?.(wsId);
      const mergeNote = res.worldMergeInfo?.mergedFromExternalWorld
        ? `并已自动合并外部世界书（${res.worldMergeInfo.externalEntryCount} 条）`
        : '';
      statusMsg = `已将「${res.meta?.cardName || charItem.name}」入库至工作区「${wsId}」（永久只读原卡已备份${mergeNote ? `，${mergeNote}` : ''}）。`;
      isErrorMsg = false;
      activePanel = 'workspaces';
      await loadAll({ silent: true });
    } catch (err) {
      if (destroyed) return;
      statusMsg = `入库失败：${err.message}`;
      isErrorMsg = true;
      render();
    } finally {
      importingAvatar = '';
      if (!destroyed) render();
    }
  }

  async function handleCreateBlankCard({ openChatAfter = true } = {}) {
    const name = blankDraft.name.trim();
    if (!name) {
      statusMsg = '请填写新角色卡的名称。';
      isErrorMsg = true;
      render();
      return;
    }
    const rawId = blankDraft.workspaceId.trim();
    if (rawId && !/^[a-zA-Z0-9_-]{1,64}$/.test(rawId)) {
      statusMsg = '自定义工作区 ID 仅允许 1–64 位字母、数字、下划线或短横线。';
      isErrorMsg = true;
      render();
      return;
    }
    creating = true;
    statusMsg = '';
    isErrorMsg = false;
    render();
    try {
      const res = await apiClient.createBlankCard({
        workspaceId: rawId,
        name,
        creator: blankDraft.creator.trim(),
        worldName: blankDraft.worldName.trim(),
        firstMes: blankDraft.firstMes.trim(),
      });
      if (destroyed) return;
      const createdId = res.workspaceId;
      blankDraft = { name: '', workspaceId: '', creator: '', worldName: '', firstMes: '' };
      updateSettings({ activeWorkspaceId: createdId });
      onWorkspaceChanged?.(createdId);
      if (openChatAfter) {
        onOpenWorkspaceChat?.(createdId, { createNew: true });
        return;
      }
      statusMsg = `已从零新建 CCV3 空白卡「${name}」（工作区：${createdId}）。`;
      isErrorMsg = false;
      activePanel = 'workspaces';
      await loadAll({ silent: true });
    } catch (err) {
      if (destroyed) return;
      statusMsg = `新建空白卡失败：${err.message}`;
      isErrorMsg = true;
      render();
    } finally {
      creating = false;
      if (!destroyed) render();
    }
  }

  async function confirmDeleteWorkspace(ws) {
    if (!ws || ws.isSandbox || deletingWorkspaceId || typeof apiClient?.deleteWorkspace !== 'function') return;
    deletingWorkspaceId = ws.id;
    renderDeleteModal();
    try {
      await apiClient.deleteWorkspace(ws.id);
      if (destroyed) return;
      const curActive = getSettings().activeWorkspaceId || DEFAULT_WORKSPACE_ID;
      pendingDeleteWorkspace = null;
      deletingWorkspaceId = '';
      if (curActive === ws.id) {
        const fallback = workspaces.find((item) => item.id !== ws.id && !item.isSandbox)?.id || DEFAULT_WORKSPACE_ID;
        updateSettings({ activeWorkspaceId: fallback, activeSessionId: '' });
        onWorkspaceChanged?.(fallback);
      }
      statusMsg = `已删除插件工作区「${ws.cardName ? `${ws.cardName} (${ws.id})` : ws.id}」（未影响酒馆原角色卡与世界书）。`;
      isErrorMsg = false;
      onWorkspaceDeleted?.(ws.id);
      await loadAll({ silent: true });
    } catch (err) {
      if (destroyed) return;
      deletingWorkspaceId = '';
      pendingDeleteWorkspace = null;
      statusMsg = `删除项目失败：${err.message}`;
      isErrorMsg = true;
      render();
    }
  }

  function renderDeleteModal() {
    modalHostEl.innerHTML = '';
    if (!pendingDeleteWorkspace || destroyed) return;
    const ws = pendingDeleteWorkspace;
    const isBusy = deletingWorkspaceId === ws.id;
    const titleLabel = ws.cardName ? `${ws.cardName} (${ws.id})` : ws.id;

    const overlay = el('div', {
      className: 'lca-confirm-modal',
      onClick: (e) => {
        if (e.target === overlay && !isBusy) {
          pendingDeleteWorkspace = null;
          renderDeleteModal();
        }
      },
    }, [
      el('div', { className: 'lca-confirm-dialog' }, [
        el('div', { className: 'lca-card-title' }, [
          el('span', { textContent: '确认删除卡库项目' }),
          el('span', { className: 'lca-pill is-danger', textContent: '不可恢复' }),
        ]),
        el('div', {
          className: 'lca-callout is-danger',
          textContent: `确定要删除插件内隔离工作区「${titleLabel}」吗？这将清除该项目的源码、对话会话（${ws.totalSessionCount ?? ws.sessionCount ?? 0} 个）、滚动检查点与原卡备份副本。`,
        }),
        el('div', {
          className: 'lca-muted',
          style: { marginBottom: '12px' },
          textContent: '安全提示：此操作仅删除本插件工作区数据，绝不会删除或修改酒馆本体里的角色卡与世界书。',
        }),
        el('div', { className: 'lca-row', style: { justifyContent: 'flex-end' } }, [
          el('button', {
            type: 'button',
            className: 'lca-btn is-sm',
            disabled: isBusy,
            textContent: '取消',
            onClick: () => {
              pendingDeleteWorkspace = null;
              renderDeleteModal();
            },
          }),
          el('button', {
            type: 'button',
            className: 'lca-btn is-sm is-danger',
            disabled: isBusy,
            textContent: isBusy ? '正在删除...' : '确认删除项目',
            onClick: () => confirmDeleteWorkspace(ws),
          }),
        ]),
      ]),
    ]);
    modalHostEl.appendChild(overlay);
  }

  function render() {
    if (destroyed) return;
    exportMenu.beginRender();
    renderDeleteModal();
    const prevScrollTop = scrollEl.scrollTop;
    const settings = getSettings();
    const activeWs = settings.activeWorkspaceId || DEFAULT_WORKSPACE_ID;
    const health = getHealth?.();
    const connected = Boolean(health?.ok);
    const storagePath = health?.workspacePathDisplay || '<酒馆用户数据目录>/local-card-agent';

    const frag = document.createDocumentFragment();

    // Header
    frag.appendChild(el('div', { className: 'lca-subpage-bar' }, [
      el('button', {
        type: 'button',
        className: 'lca-mini-icon-btn',
        title: '返回首页',
        'aria-label': '返回首页',
        onClick: () => onBackHome?.(),
      }, [createIcon('chevronLeft')]),
      el('strong', { className: 'lca-subpage-title', textContent: '卡库与工作区' }),
      el('button', {
        type: 'button',
        className: 'lca-mini-icon-btn',
        disabled: !connected,
        title: '刷新卡库',
        'aria-label': '刷新卡库',
        onClick: () => loadAll(),
      }, [createIcon('refresh')]),
    ]));

    // Segmented Mode Tabs: My Workspaces | Import from ST | Create Blank Card
    frag.appendChild(el('div', { className: 'lca-tabs-bar', style: { marginBottom: '12px' } }, [
      el('button', {
        type: 'button',
        className: `lca-tab-btn ${activePanel === 'workspaces' ? 'is-active' : ''}`,
        textContent: `我的卡库 (${workspaces.length})`,
        onClick: () => { activePanel = 'workspaces'; render(); },
      }),
      el('button', {
        type: 'button',
        className: `lca-tab-btn ${activePanel === 'import' ? 'is-active' : ''}`,
        textContent: stCharsLoaded ? `酒馆卡入库 (${stCharacters.length})` : '酒馆卡入库',
        onClick: () => {
          activePanel = 'import';
          render();
          loadStCharactersLazy();
        },
      }),
      el('button', {
        type: 'button',
        className: `lca-tab-btn ${activePanel === 'blank' ? 'is-active' : ''}`,
        textContent: '+ 新建空卡',
        onClick: () => { activePanel = 'blank'; render(); },
      }),
    ]));

    if (statusMsg) {
      frag.appendChild(el('div', {
        className: `lca-callout ${isErrorMsg ? 'is-danger' : 'is-info'}`,
        textContent: statusMsg,
      }));
    }

    if (!connected) {
      frag.appendChild(el('div', {
        className: 'lca-callout is-warn',
        textContent: '后端 Server Plugin 尚未连接，无法读写当前账号的隔离卡库。',
      }));
    } else if (activePanel === 'import') {
      const importCard = el('div', { className: 'lca-card' });
      importCard.appendChild(el('div', { className: 'lca-card-title' }, [
        el('span', { textContent: '起点 1 · 从酒馆已有角色卡入库' }),
        el('span', { className: 'lca-pill is-ok', textContent: '纯 Node PNG 支持' }),
      ]));
      importCard.appendChild(el('div', {
        className: 'lca-muted',
        style: { marginBottom: '10px' },
        textContent: '入库会自动保留永久只读原卡 PNG（.backups/original.png），并自动合并酒馆绑定的外部独立世界书；手机无 python3 亦可零依赖完成拆包与热回写。',
      }));

      const listHost = el('div');
      const renderCharList = () => {
        listHost.innerHTML = '';
        if (stCharsLoading && !stCharsLoaded) {
          listHost.appendChild(el('div', {
            className: 'lca-muted',
            style: { padding: '8px 0' },
            textContent: '正在按需扫描酒馆角色卡目录（已启用轻量元数据缓存）...',
          }));
          return;
        }
        const q = charSearch.trim().toLowerCase();
        const filtered = q
          ? stCharacters.filter((c) =>
              c.name.toLowerCase().includes(q)
              || c.avatar.toLowerCase().includes(q)
              || (c.boundWorld || '').toLowerCase().includes(q))
          : stCharacters;

        if (filtered.length === 0) {
          listHost.appendChild(el('div', {
            className: 'lca-empty-inline',
            textContent: stCharacters.length === 0
              ? '当前账号的酒馆 characters 目录中未发现可用角色卡 PNG（外部卡请先导入酒馆后再在此入库）。'
              : '未找到匹配的角色卡。',
          }));
          return;
        }

        const listEl = el('div', { className: 'lca-session-list' });
        for (const ch of filtered.slice(0, 80)) {
          const isBusy = importingAvatar === ch.avatar;
          listEl.appendChild(el('div', { className: 'lca-session-item' }, [
            el('div', { className: 'lca-session-title-row' }, [
              el('span', { className: 'lca-session-title', textContent: ch.name }),
              el('div', { className: 'lca-row', style: { gap: '4px' } }, [
                el('span', { className: 'lca-pill', textContent: ch.spec || 'png' }),
                ch.hasExternalWorld
                  ? el('span', { className: 'lca-pill is-ok', textContent: '含外部世界书' })
                  : (ch.embeddedWorldEntries > 0 ? el('span', { className: 'lca-pill', textContent: `内嵌书 ${ch.embeddedWorldEntries}` }) : null),
              ]),
            ]),
            el('div', {
              className: 'lca-muted',
              style: { margin: '4px 0 8px 0' },
              textContent: `${ch.avatar}${ch.boundWorld ? ` · 绑定世界书: ${ch.boundWorld}` : ''} · ${Math.max(1, Math.round(ch.size / 1024))}KB`,
            }),
            el('button', {
              type: 'button',
              className: 'lca-btn is-sm is-primary',
              disabled: Boolean(importingAvatar),
              textContent: isBusy ? '正在入库与合并世界书...' : '入库改造（保留原卡备份）',
              onClick: () => handleImportStCard(ch),
            }),
          ]));
        }
        listHost.appendChild(listEl);
      };

      const searchInput = el('input', {
        className: 'lca-input',
        placeholder: '按角色名 / 文件名 / 世界书名筛选...',
        value: charSearch,
        style: { marginBottom: '10px' },
        onInput: (e) => {
          charSearch = e.target.value;
          renderCharList();
        },
      });

      importCard.append(searchInput, listHost);
      renderCharList();
      frag.appendChild(importCard);
    } else if (activePanel === 'blank') {
      const blankCard = el('div', { className: 'lca-card' });
      blankCard.appendChild(el('div', { className: 'lca-card-title' }, [
        el('span', { textContent: '起点 2 · 从零新建空白角色卡' }),
        el('span', { className: 'lca-pill is-accent', textContent: '标准 CCV3 骨架' }),
      ]));
      blankCard.appendChild(el('div', {
        className: 'lca-muted',
        style: { marginBottom: '10px' },
        textContent: '自动生成标准可读源码结构（card.json、设定 Markdown、开场白、世界书目录），创作完毕后可一键生成酒馆新卡并建立绑定。',
      }));

      blankCard.append(
        el('div', { className: 'lca-field' }, [
          el('label', { textContent: '角色卡名称（必填）' }),
          el('input', {
            className: 'lca-input',
            placeholder: '例如：赛博侦探·林雾',
            value: blankDraft.name,
            onInput: (e) => { blankDraft.name = e.target.value; },
          }),
        ]),
        el('div', { className: 'lca-field' }, [
          el('label', { textContent: '工作区 ID（可选，留空自动生成）' }),
          el('input', {
            className: 'lca-input',
            placeholder: '仅字母/数字/_/-，例如：linwu_v1',
            value: blankDraft.workspaceId,
            onInput: (e) => { blankDraft.workspaceId = e.target.value; },
          }),
        ]),
        el('div', { className: 'lca-field' }, [
          el('label', { textContent: '绑定世界书名（可选，默认「角色名 World」）' }),
          el('input', {
            className: 'lca-input',
            placeholder: '留空自动命名',
            value: blankDraft.worldName,
            onInput: (e) => { blankDraft.worldName = e.target.value; },
          }),
        ]),
        el('div', { className: 'lca-field' }, [
          el('label', { textContent: '创作者署名（可选）' }),
          el('input', {
            className: 'lca-input',
            placeholder: '例如：AnomTokyo',
            value: blankDraft.creator,
            onInput: (e) => { blankDraft.creator = e.target.value; },
          }),
        ]),
        el('div', { className: 'lca-row', style: { marginTop: '10px' } }, [
          el('button', {
            type: 'button',
            className: 'lca-btn is-sm is-primary',
            disabled: creating,
            textContent: creating ? '生成中...' : '创建空白卡并开写',
            onClick: () => handleCreateBlankCard({ openChatAfter: true }),
          }),
          el('button', {
            type: 'button',
            className: 'lca-btn is-sm',
            disabled: creating,
            textContent: '仅创建工作区',
            onClick: () => handleCreateBlankCard({ openChatAfter: false }),
          }),
        ]),
      );

      frag.appendChild(blankCard);
    } else {
      // Workspaces list
      const listCard = el('div', { className: 'lca-card' });
      listCard.appendChild(el('div', { className: 'lca-card-title' }, [
        el('span', { textContent: '当前账号隔离卡库工作区' }),
        el('div', { className: 'lca-row', style: { gap: '6px' } }, [
          el('button', {
            type: 'button',
            className: 'lca-btn is-sm',
            textContent: '从酒馆入库',
            onClick: () => {
              activePanel = 'import';
              render();
              loadStCharactersLazy();
            },
          }),
          el('button', {
            type: 'button',
            className: 'lca-btn is-sm is-primary',
            textContent: '+ 新建空卡',
            onClick: () => { activePanel = 'blank'; render(); },
          }),
        ]),
      ]));

      if (loading) {
        listCard.appendChild(el('div', { className: 'lca-muted', textContent: '正在扫描隔离工作区...' }));
      } else if (workspaces.length === 0) {
        listCard.appendChild(el('div', { className: 'lca-empty-inline', textContent: '暂无卡库工作区。' }));
      } else {
        const wsList = el('div', { className: 'lca-session-list' });
        for (const ws of workspaces) {
          const isActive = ws.id === activeWs;
          const originBadge = ws.origin === 'st_import'
            ? { text: '酒馆入库', cls: 'is-ok' }
            : (ws.origin === 'blank' ? { text: '新建空卡', cls: 'is-accent' } : { text: ws.isSandbox ? '默认沙箱' : '工作区', cls: '' });

          wsList.appendChild(el('div', { className: `lca-session-item ${isActive ? 'is-selected' : ''}` }, [
            el('div', { className: 'lca-session-title-row' }, [
              el('span', { className: 'lca-session-title', textContent: ws.cardName ? `${ws.cardName} (${ws.id})` : ws.id }),
              el('div', { className: 'lca-row', style: { gap: '4px' } }, [
                isActive ? el('span', { className: 'lca-pill is-accent', textContent: '当前活动' }) : null,
                ws.stAvatar && ws.stAvatarExists === false
                  ? el('span', { className: 'lca-pill is-warn', textContent: '酒馆原卡已移除' })
                  : null,
                el('span', { className: `lca-pill ${originBadge.cls}`, textContent: originBadge.text }),
              ]),
            ]),
            el('div', {
              className: 'lca-muted',
              style: { margin: '4px 0 8px 0' },
              textContent: [
                ws.stAvatar ? `绑定: ${ws.stAvatar}` : null,
                ws.boundWorldName ? `世界书: ${ws.boundWorldName}` : null,
                ws.hasOriginalBackup ? '原卡已永久备份' : null,
                `会话 ${ws.sessionCount || 0} · 更新 ${formatTime(ws.lastUpdatedAt)}`,
              ].filter(Boolean).join(' · '),
            }),
            el('div', { className: 'lca-row' }, [
              !isActive
                ? el('button', {
                    type: 'button',
                    className: 'lca-btn is-sm',
                    textContent: '设为活动',
                    onClick: () => {
                      updateSettings({ activeWorkspaceId: ws.id });
                      onWorkspaceChanged?.(ws.id);
                      statusMsg = `已切换当前活动工作区为「${ws.id}」。`;
                      isErrorMsg = false;
                      render();
                    },
                  })
                : null,
              el('button', {
                type: 'button',
                className: 'lca-btn is-sm is-primary',
                textContent: '写卡对话',
                onClick: () => {
                  updateSettings({ activeWorkspaceId: ws.id });
                  onWorkspaceChanged?.(ws.id);
                  onOpenWorkspaceChat?.(ws.id, { createNew: false });
                },
              }),
              onOpenWorkspaceDiff
                ? el('button', {
                    type: 'button',
                    className: 'lca-btn is-sm',
                    textContent: 'Diff / 热回写',
                    onClick: () => {
                      updateSettings({ activeWorkspaceId: ws.id });
                      onWorkspaceChanged?.(ws.id);
                      onOpenWorkspaceDiff(ws.id);
                    },
                  })
                : null,
              onOpenWorkspaceIde
                ? el('button', {
                    type: 'button',
                    className: 'lca-btn is-sm',
                    textContent: 'IDE 视图',
                    onClick: () => {
                      updateSettings({ activeWorkspaceId: ws.id });
                      onWorkspaceChanged?.(ws.id);
                      onOpenWorkspaceIde(ws.id);
                    },
                  })
                : null,
              exportMenu.hasExportSupport()
                ? exportMenu.createDropdown(ws.id, { key: ws.id, align: 'auto' })
                : null,
              el('button', {
                type: 'button',
                className: 'lca-btn is-sm',
                title: '复制脱敏源码目录路径（不暴露云酒馆绝对路径）',
                textContent: '复制路径',
                onClick: async () => {
                  const safeDisplayPath = `${storagePath}/cards/${ws.id}/src`;
                  try {
                    await navigator.clipboard.writeText(safeDisplayPath);
                    if (destroyed) return;
                    statusMsg = `已复制工作区源码路径：${safeDisplayPath}`;
                    isErrorMsg = false;
                    render();
                  } catch {
                    if (destroyed) return;
                    statusMsg = `工作区源码路径：${safeDisplayPath}`;
                    isErrorMsg = false;
                    render();
                  }
                },
              }),
              !ws.isSandbox && typeof apiClient?.deleteWorkspace === 'function'
                ? el('button', {
                    type: 'button',
                    className: 'lca-btn is-sm is-danger',
                    title: '删除此插件工作区（不会影响酒馆里的角色卡与世界书）',
                    textContent: '删除项目',
                    onClick: () => {
                      exportMenu.close();
                      pendingDeleteWorkspace = ws;
                      renderDeleteModal();
                    },
                  })
                : null,
            ]),
          ]));
        }
        listCard.appendChild(wsList);
      }
      frag.appendChild(listCard);

      // Scheme 1A locked read-only path footer
      frag.appendChild(el('div', { className: 'lca-card' }, [
        el('div', { className: 'lca-muted', textContent: '方案 1A 隔离存储目录（只读锁定，多用户零越权）：' }),
        el('div', { className: 'lca-code-box', textContent: `${storagePath}/cards/` }),
      ]));
    }

    scrollEl.replaceChildren(frag);
    scrollEl.scrollTop = prevScrollTop;
  }

  return {
    activate() {
      return loadAll();
    },
    refresh() {
      return loadAll({ silent: true });
    },
    closePopovers() {
      exportMenu.close();
    },
    handleEscape() {
      if (pendingDeleteWorkspace && !deletingWorkspaceId) {
        pendingDeleteWorkspace = null;
        renderDeleteModal();
        return true;
      }
      return exportMenu.handleEscape();
    },
    destroy() {
      destroyed = true;
      exportMenu.destroy();
      container.innerHTML = '';
    },
  };
}
