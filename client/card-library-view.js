import { DEFAULT_WORKSPACE_ID } from '../shared/constants.js';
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
 * Phase 1.5 Card Library & Workspace Entry View (seamlessly extends into Phase 2 full card import/hot-writeback).
 */
export function createCardLibraryView(container, {
  apiClient,
  getHealth,
  onBackHome,
  onOpenWorkspaceChat,
  onWorkspaceChanged,
}) {
  let workspaces = [];
  let loading = true;
  let hasLoadedOnce = false;
  let newIdDraft = '';
  let statusMsg = '';
  let isErrorMsg = false;
  let creating = false;
  let destroyed = false;

  // Persistent scroll container so in-place re-renders preserve scrollTop
  container.innerHTML = '';
  const scrollEl = el('div', { className: 'lca-scroll' });
  container.appendChild(scrollEl);

  async function loadWorkspaces({ silent = false } = {}) {
    const health = getHealth?.();
    if (!health?.ok) {
      loading = false;
      hasLoadedOnce = true;
      workspaces = [];
      render();
      return;
    }
    if (!hasLoadedOnce && !silent) {
      loading = true;
      render();
    }
    try {
      const resp = await apiClient.listWorkspaces();
      if (destroyed) return;
      workspaces = resp?.workspaces || [];
      hasLoadedOnce = true;
    } catch (err) {
      if (destroyed) return;
      statusMsg = `加载工作区失败：${err.message}`;
      isErrorMsg = true;
    } finally {
      if (!destroyed) {
        loading = false;
        render();
      }
    }
  }

  async function handleCreateWorkspace({ openChatAfter = false } = {}) {
    const rawId = newIdDraft.trim();
    if (!rawId) {
      statusMsg = '请输入新工作区 ID（仅支持字母、数字、下划线 _ 或短横线 -）。';
      isErrorMsg = true;
      render();
      return;
    }
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(rawId)) {
      statusMsg = '工作区 ID 格式无效：仅允许 1–64 位英文字母、数字、下划线 _ 或短横线 -。';
      isErrorMsg = true;
      render();
      return;
    }
    creating = true;
    statusMsg = '';
    isErrorMsg = false;
    render();
    try {
      const resp = await apiClient.createWorkspace(rawId);
      const createdId = resp?.workspace?.id || rawId;
      newIdDraft = '';
      updateSettings({ activeWorkspaceId: createdId });
      onWorkspaceChanged?.(createdId);
      if (openChatAfter) {
        onOpenWorkspaceChat?.(createdId, { createNew: true });
        return;
      }
      statusMsg = `已新建空白工作区「${createdId}」并设为当前活动工作区。`;
      isErrorMsg = false;
      await loadWorkspaces({ silent: true });
    } catch (err) {
      statusMsg = err?.message || '新建工作区失败';
      isErrorMsg = true;
      render();
    } finally {
      creating = false;
      if (!destroyed) render();
    }
  }

  function render() {
    if (destroyed) return;
    const prevScrollTop = scrollEl.scrollTop;
    const settings = getSettings();
    const activeWs = settings.activeWorkspaceId || DEFAULT_WORKSPACE_ID;
    const health = getHealth?.();
    const connected = Boolean(health?.ok);
    const storagePath = health?.workspacePathDisplay || '<酒馆用户数据目录>/local-card-agent';

    const scroll = document.createDocumentFragment();

    // Sticky Subheader
    scroll.appendChild(el('div', { className: 'lca-subpage-bar' }, [
      el('button', {
        type: 'button',
        className: 'lca-btn is-sm',
        textContent: '‹ 返回首页',
        onClick: () => onBackHome?.(),
      }),
      el('strong', { className: 'lca-subpage-title', textContent: '卡库与工作区' }),
      el('span', { className: 'lca-pill is-accent', textContent: `${workspaces.length} 个` }),
    ]));

    if (statusMsg) {
      scroll.appendChild(el('div', {
        className: `lca-callout ${isErrorMsg ? 'is-danger' : 'is-info'}`,
        textContent: statusMsg,
      }));
    }

    // Create Blank Workspace Card
    const newInput = el('input', {
      className: 'lca-input',
      value: newIdDraft,
      maxlength: '64',
      placeholder: '输入工作区 ID，例如：cyberpunk_girl_01',
      disabled: !connected || creating,
      onInput: (e) => { newIdDraft = e.target.value; },
      onKeydown: (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          handleCreateWorkspace({ openChatAfter: true });
        }
      },
    });

    scroll.appendChild(el('div', { className: 'lca-card' }, [
      el('div', { className: 'lca-card-title' }, [
        el('span', { textContent: '新建空白卡工作区' }),
        el('span', { className: 'lca-pill', textContent: '从零创作' }),
      ]),
      el('div', { className: 'lca-field' }, [
        el('label', { textContent: '工作区标识（英文字母 / 数字 / _ / -）' }),
        newInput,
      ]),
      el('div', { className: 'lca-row' }, [
        el('button', {
          type: 'button',
          className: 'lca-btn is-sm is-primary',
          textContent: creating ? '创建中...' : '新建并开写',
          disabled: !connected || creating,
          onClick: () => handleCreateWorkspace({ openChatAfter: true }),
        }),
        el('button', {
          type: 'button',
          className: 'lca-btn is-sm',
          textContent: '仅创建工作区',
          disabled: !connected || creating,
          onClick: () => handleCreateWorkspace({ openChatAfter: false }),
        }),
      ]),
    ]));

    // Workspace List Card
    const listCard = el('div', { className: 'lca-card' });
    listCard.appendChild(el('div', { className: 'lca-card-title' }, [
      el('span', { textContent: '当前账号隔离工作区' }),
      el('button', {
        type: 'button',
        className: 'lca-btn is-sm',
        textContent: '刷新',
        disabled: !connected,
        onClick: () => loadWorkspaces(),
      }),
    ]));

    if (!connected) {
      listCard.appendChild(el('div', { className: 'lca-callout is-warn', textContent: '后端未连接，无法列举工作区。' }));
    } else if (loading) {
      listCard.appendChild(el('div', { className: 'lca-muted', textContent: '正在扫描隔离工作区...' }));
    } else if (workspaces.length === 0) {
      listCard.appendChild(el('div', { className: 'lca-muted', textContent: '暂无工作区。' }));
    } else {
      const wsList = el('div', { className: 'lca-session-list' });
      for (const ws of workspaces) {
        const isActive = ws.id === activeWs;
        wsList.appendChild(el('div', { className: `lca-session-item ${isActive ? 'is-selected' : ''}` }, [
          el('div', { className: 'lca-session-title-row' }, [
            el('span', { className: 'lca-session-title', textContent: ws.id }),
            el('div', { className: 'lca-row', style: { gap: '4px' } }, [
              isActive ? el('span', { className: 'lca-pill is-accent', textContent: '当前活动' }) : null,
              ws.isSandbox ? el('span', { className: 'lca-pill', textContent: '默认沙箱' }) : null,
            ]),
          ]),
          el('div', {
            className: 'lca-muted',
            style: { margin: '4px 0 8px 0' },
            textContent: `活跃会话 ${ws.sessionCount || 0} · 归档 ${ws.archivedSessionCount || 0} · src 条目 ${ws.srcEntryCount || 0} · 更新于 ${formatTime(ws.lastUpdatedAt)}`,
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
              textContent: '进入写卡对话',
              onClick: () => {
                updateSettings({ activeWorkspaceId: ws.id });
                onWorkspaceChanged?.(ws.id);
                onOpenWorkspaceChat?.(ws.id, { createNew: false });
              },
            }),
            el('button', {
              type: 'button',
              className: 'lca-btn is-sm',
              textContent: '+ 新会话',
              onClick: () => {
                updateSettings({ activeWorkspaceId: ws.id });
                onWorkspaceChanged?.(ws.id);
                onOpenWorkspaceChat?.(ws.id, { createNew: true });
              },
            }),
          ]),
        ]));
      }
      listCard.appendChild(wsList);
    }
    scroll.appendChild(listCard);

    // Phase 2 Reserved Capabilities + Scheme 1A Locked Path
    scroll.appendChild(el('div', { className: 'lca-card' }, [
      el('div', { className: 'lca-card-title' }, [
        el('span', { textContent: '酒馆卡入库与原地热回写' }),
        el('span', { className: 'lca-pill is-warn', textContent: 'Phase 2 接入' }),
      ]),
      el('div', { className: 'lca-callout' }, [
        el('div', { style: { fontWeight: '600', marginBottom: '4px' }, textContent: '即将上线：从酒馆已有卡入库' }),
        el('div', {
          className: 'lca-muted',
          textContent:
            '直接从当前酒馆角色列表选卡入库：自动保留永久只读原卡 PNG 备份，并合并酒馆绑定的外部独立世界书；手机无 python3 也将提供内置纯 Node.js 轻量 PNG chara/ccv3 拆包兜底。',
        }),
      ]),
      el('div', { className: 'lca-callout' }, [
        el('div', { style: { fontWeight: '600', marginBottom: '4px' }, textContent: '即将上线：红绿 Diff 确认与原地热回写' }),
        el('div', {
          className: 'lca-muted',
          textContent:
            '修改完成后经懒加载红绿 Diff 确认，原地回写角色卡与外部世界书并即时刷新酒馆前端缓存（免 F5、零重复副本、自动打滚动检查点）。',
        }),
      ]),
      el('div', { className: 'lca-muted', style: { marginTop: '8px' } }, [
        el('span', { textContent: '方案 1A 隔离存储目录（只读锁定）：' }),
      ]),
      el('div', { className: 'lca-code-box', textContent: `${storagePath}/cards/` }),
    ]));

    scrollEl.replaceChildren(scroll);
    scrollEl.scrollTop = prevScrollTop;
  }

  return {
    activate() {
      return loadWorkspaces();
    },
    refresh() {
      return loadWorkspaces({ silent: true });
    },
    destroy() {
      destroyed = true;
      container.innerHTML = '';
    },
  };
}
