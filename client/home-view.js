import { DEFAULT_WORKSPACE_ID } from '../shared/constants.js';
import {
  getActiveApiSchemeSummary,
  getSettings,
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

function formatRelativeTime(ts) {
  const num = Number(ts) || 0;
  if (!num) return '未知时间';
  const diff = Math.max(0, Date.now() - num);
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return '刚刚';
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days} 天前`;
  const d = new Date(num);
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function getSessionStatusBadge(session) {
  if (session.archived) return { label: '已归档', cls: '' };
  if (session.status === 'running') return { label: '运行中', cls: 'is-accent' };
  if (session.canResume) return { label: '可续接', cls: 'is-warn' };
  if (session.status === 'completed') return { label: '已完成', cls: 'is-ok' };
  if (session.status === 'error') return { label: '出错', cls: 'is-danger' };
  return { label: '空闲', cls: '' };
}

/**
 * AGY Agent-Manager-inspired Default Home View:
 * 1. Top status & quick-resume / new-session hero card
 * 2. 2×2 compact module entry grid (Card Library / Chat / TW Workspace / Settings)
 * 3. Collapsible "会话管理列表" with create, open/resume, inline rename, archive/unarchive, and 2-tap delete
 */
export function createHomeView(container, {
  apiClient,
  getHealth,
  onRecheckHealth,
  onOpenChat,
  onCreateNewChat,
  onOpenLibrary,
  onOpenSettings,
  onSessionMutated,
}) {
  let sessions = [];
  let workspaces = [];
  let loading = true;
  let hasLoadedOnce = false;
  let loadError = '';
  let noticeText = '';
  let showTwDetail = false;
  let renamingSessionKey = '';
  let renameDraft = '';
  let confirmDeleteKey = '';
  let destroyed = false;

  // Persistent scroll container so in-place re-renders NEVER reset scrollTop to 0
  container.innerHTML = '';
  const scrollEl = el('div', { className: 'lca-scroll' });
  container.appendChild(scrollEl);

  function sessionKey(s) {
    return `${s.workspaceId || DEFAULT_WORKSPACE_ID}:${s.id}`;
  }

  async function loadData({ silent = false } = {}) {
    const health = getHealth?.();
    if (!health?.ok) {
      loading = false;
      hasLoadedOnce = true;
      sessions = [];
      workspaces = [];
      render();
      return;
    }

    if (!hasLoadedOnce && !silent) {
      loading = true;
      loadError = '';
      render();
    } else {
      loadError = '';
    }

    const settings = getSettings();
    try {
      const [wsResp, sessResp] = await Promise.all([
        apiClient.listWorkspaces(),
        apiClient.listAllSessions({
          includeArchived: Boolean(settings.showArchivedSessions),
          limit: 60,
        }),
      ]);
      if (destroyed) return;
      workspaces = wsResp?.workspaces || [];
      sessions = sessResp?.sessions || [];
      hasLoadedOnce = true;
    } catch (err) {
      if (destroyed) return;
      loadError = err?.message || '加载工作区与会话列表失败';
    } finally {
      if (!destroyed) {
        loading = false;
        render();
      }
    }
  }

  function render() {
    if (destroyed) return;
    const prevScrollTop = scrollEl.scrollTop;
    const settings = getSettings();
    const health = getHealth?.();
    const connected = Boolean(health?.ok);
    const scheme = getActiveApiSchemeSummary();
    const activeWs = settings.activeWorkspaceId || DEFAULT_WORKSPACE_ID;

    const activeSessions = sessions.filter((s) => !s.archived);
    const resumable = activeSessions.find((s) => s.canResume) || activeSessions[0] || null;
    const twInstalled = Boolean(health?.twWorkspace?.installed);
    const pyOk = Boolean(health?.python3?.available);

    const scroll = document.createDocumentFragment();

    // ── 1. Top Status & Quick Action Hero Card ──
    const heroCard = el('div', { className: 'lca-card lca-home-hero' });
    const heroStatusRow = el('div', { className: 'lca-row', style: { marginBottom: '10px' } }, [
      el('span', {
        className: `lca-pill ${connected ? 'is-ok' : 'is-danger'}`,
        textContent: connected ? `后端正常 · ${health.userHandle || 'user'}` : '后端未连接',
      }),
      el('span', {
        className: `lca-pill ${scheme.isCustom ? 'is-ok' : 'is-accent'}`,
        textContent: scheme.isCustom ? `${scheme.label} (${scheme.model})` : `酒馆同款 (${scheme.model})`,
      }),
      el('span', {
        className: 'lca-pill',
        textContent: `工作区: ${activeWs}`,
      }),
    ]);
    heroCard.appendChild(heroStatusRow);

    if (!connected) {
      heroCard.appendChild(el('div', {
        className: 'lca-callout is-warn',
        textContent: '尚未检测到本地 Server Plugin，请确认已在 SillyTavern 根目录启用后端插件并重启酒馆。',
      }));
      heroCard.appendChild(el('div', { className: 'lca-row' }, [
        el('button', {
          type: 'button',
          className: 'lca-btn is-sm is-primary',
          textContent: '重新检测后端',
          onClick: async () => {
            await onRecheckHealth?.();
            await loadData();
          },
        }),
        el('button', {
          type: 'button',
          className: 'lca-btn is-sm',
          textContent: '打开设置与排错',
          onClick: () => onOpenSettings?.(),
        }),
      ]));
    } else {
      const actionRow = el('div', { className: 'lca-home-cta-row' }, [
        el('button', {
          type: 'button',
          className: 'lca-btn is-primary',
          textContent: '+ 新建写卡会话',
          onClick: () => onCreateNewChat?.(activeWs),
        }),
        resumable
          ? el('button', {
              type: 'button',
              className: 'lca-btn',
              textContent: resumable.canResume ? '继续中断任务' : '继续上次会话',
              onClick: () => onOpenChat?.({
                workspaceId: resumable.workspaceId,
                sessionId: resumable.id,
              }),
            })
          : null,
      ]);
      heroCard.appendChild(actionRow);

      if (resumable) {
        const resumeHint = el('button', {
          type: 'button',
          className: 'lca-home-resume-strip',
          onClick: () => onOpenChat?.({
            workspaceId: resumable.workspaceId,
            sessionId: resumable.id,
          }),
        }, [
          el('div', { className: 'lca-home-resume-meta' }, [
            el('span', {
              className: `lca-pill ${resumable.canResume ? 'is-warn' : 'is-accent'}`,
              textContent: resumable.canResume ? '可续接' : '最近会话',
            }),
            el('span', { className: 'lca-home-resume-title', textContent: resumable.title || '写卡对话' }),
          ]),
          el('span', {
            className: 'lca-muted',
            textContent: `${resumable.workspaceId} · ${resumable.messageCount || 0} 条 · ${formatRelativeTime(resumable.updatedAt)} ›`,
          }),
        ]);
        heroCard.appendChild(resumeHint);
      }
    }
    scroll.appendChild(heroCard);

    // ── 2. AGY 2×2 Module Entry Grid ──
    const moduleGrid = el('div', { className: 'lca-module-grid' });

    const makeModuleCard = ({ title, badgeText, badgeClass, subtitle, onClick }) => el('button', {
      type: 'button',
      className: 'lca-module-card',
      onClick,
    }, [
      el('div', { className: 'lca-module-card-top' }, [
        el('span', { className: 'lca-module-card-title', textContent: title }),
        el('span', { className: `lca-pill ${badgeClass || ''}`, textContent: badgeText }),
      ]),
      el('div', { className: 'lca-module-card-sub', textContent: subtitle }),
    ]);

    moduleGrid.append(
      makeModuleCard({
        title: '卡库',
        badgeText: `${workspaces.length || 1} 工作区`,
        badgeClass: 'is-accent',
        subtitle: '管理隔离卡源码与空白工作区',
        onClick: () => onOpenLibrary?.(),
      }),
      makeModuleCard({
        title: '写卡对话',
        badgeText: activeSessions.length > 0 ? `${activeSessions.length} 活跃` : '新对话',
        badgeClass: activeSessions.length > 0 ? 'is-ok' : '',
        subtitle: resumable ? `续接：${resumable.title}` : '极简纯对话 Agent 写卡',
        onClick: () => {
          if (resumable) {
            onOpenChat?.({ workspaceId: resumable.workspaceId, sessionId: resumable.id });
          } else {
            onCreateNewChat?.(activeWs);
          }
        },
      }),
      makeModuleCard({
        title: 'TW 工作区',
        badgeText: twInstalled ? '已就绪' : '待拉取',
        badgeClass: twInstalled ? 'is-ok' : 'is-warn',
        subtitle: pyOk ? 'python3 可用 · 纯血 TW 路线' : '无 python3 · Phase 2 纯 JS 兜底',
        onClick: () => {
          showTwDetail = !showTwDetail;
          render();
        },
      }),
      makeModuleCard({
        title: '设置与诊断',
        badgeText: `破限 ${settings.selectedPresetPromptIds.length}`,
        badgeClass: '',
        subtitle: '多方案 API · 破限 · 排错报告',
        onClick: () => onOpenSettings?.(),
      }),
    );
    scroll.appendChild(moduleGrid);

    if (showTwDetail) {
      scroll.appendChild(el('div', { className: 'lca-card' }, [
        el('div', { className: 'lca-card-title' }, [
          el('span', { textContent: '官方 TavernWeave 工作区状态' }),
          el('button', {
            type: 'button',
            className: 'lca-btn is-sm',
            textContent: '收起',
            onClick: () => {
              showTwDetail = false;
              render();
            },
          }),
        ]),
        el('div', { className: 'lca-row', style: { marginBottom: '8px' } }, [
          el('span', {
            className: `lca-pill ${health?.twWorkspace?.hasAgentsMd ? 'is-ok' : 'is-warn'}`,
            textContent: `AGENTS.md: ${health?.twWorkspace?.hasAgentsMd ? '已存在' : '待拉取'}`,
          }),
          el('span', {
            className: `lca-pill ${health?.twWorkspace?.hasTwCardPy ? 'is-ok' : 'is-warn'}`,
            textContent: `tw_card.py: ${health?.twWorkspace?.hasTwCardPy ? '已存在' : '待拉取'}`,
          }),
          el('span', {
            className: `lca-pill ${pyOk ? 'is-ok' : 'is-warn'}`,
            textContent: pyOk ? `python3: ${health.python3.version}` : 'python3: 未安装',
          }),
        ]),
        el('div', {
          className: 'lca-muted',
          textContent:
            '遵循纯血 TavernWeave（LiarMTTT/TavernWeave，PolyForm NC 1.0.0）路线：仓库零内嵌 TW 原文件，Phase 2 将接入纯 Node.js 异步 .tar.gz 直连拉取与无 python3 手机端轻量 PNG 读写兜底（Termux 如需完整校验也可运行 pkg install python）。',
        }),
      ]));
    }

    // ── 3. Collapsible Session Management List (AGY Conversations) ──
    const collapsed = Boolean(settings.homeSessionsCollapsed);
    const showArchived = Boolean(settings.showArchivedSessions);

    const sessionsCard = el('div', { className: 'lca-card lca-sessions-card' });
    const headerRow = el('div', { className: 'lca-sessions-header' }, [
      el('button', {
        type: 'button',
        className: 'lca-collapse-toggle',
        'aria-expanded': String(!collapsed),
        onClick: () => {
          updateSettings({ homeSessionsCollapsed: !collapsed });
          render();
        },
      }, [
        el('span', { className: 'lca-collapse-arrow', textContent: collapsed ? '▸' : '▾' }),
        el('span', { textContent: '会话管理' }),
        el('span', { className: 'lca-pill', textContent: `${sessions.length}` }),
      ]),
      el('div', { className: 'lca-row', style: { gap: '6px' } }, [
        el('button', {
          type: 'button',
          className: `lca-btn is-sm ${showArchived ? 'is-primary' : ''}`,
          textContent: showArchived ? '隐藏归档' : '含已归档',
          onClick: async () => {
            updateSettings({ showArchivedSessions: !showArchived });
            await loadData({ silent: true });
          },
        }),
        el('button', {
          type: 'button',
          className: 'lca-btn is-sm',
          textContent: '+ 新建',
          disabled: !connected,
          onClick: () => onCreateNewChat?.(activeWs),
        }),
      ]),
    ]);
    sessionsCard.appendChild(headerRow);

    if (noticeText) {
      sessionsCard.appendChild(el('div', { className: 'lca-callout is-info', textContent: noticeText }));
    }

    if (!collapsed) {
      if (loading) {
        sessionsCard.appendChild(el('div', { className: 'lca-muted', style: { padding: '10px 2px' }, textContent: '正在加载会话列表...' }));
      } else if (loadError) {
        sessionsCard.appendChild(el('div', { className: 'lca-callout is-danger', textContent: loadError }));
      } else if (sessions.length === 0) {
        sessionsCard.appendChild(el('div', { className: 'lca-empty-inline' }, [
          el('div', { className: 'lca-muted', textContent: showArchived ? '暂无任何历史会话。' : '暂无活跃写卡会话，点击上方「+ 新建写卡会话」立即开始。' }),
        ]));
      } else {
        const listEl = el('div', { className: 'lca-session-list' });
        for (const sess of sessions) {
          const sKey = sessionKey(sess);
          const badge = getSessionStatusBadge(sess);
          const isRenaming = renamingSessionKey === sKey;
          const isConfirmingDel = confirmDeleteKey === sKey;

          const item = el('div', {
            className: `lca-session-item ${sess.archived ? 'is-archived' : ''}`,
          });

          if (isRenaming) {
            const input = el('input', {
              className: 'lca-input',
              value: renameDraft,
              maxlength: '80',
              placeholder: '输入新的会话标题...',
              onInput: (e) => { renameDraft = e.target.value; },
              onKeydown: async (e) => {
                if (e.key === 'Escape') {
                  renamingSessionKey = '';
                  render();
                } else if (e.key === 'Enter') {
                  e.preventDefault();
                  await submitRename(sess);
                }
              },
            });
            item.appendChild(el('div', { className: 'lca-rename-row' }, [
              input,
              el('div', { className: 'lca-row', style: { marginTop: '6px', justifyContent: 'flex-end' } }, [
                el('button', {
                  type: 'button',
                  className: 'lca-btn is-sm',
                  textContent: '取消',
                  onClick: () => {
                    renamingSessionKey = '';
                    render();
                  },
                }),
                el('button', {
                  type: 'button',
                  className: 'lca-btn is-sm is-primary',
                  textContent: '保存标题',
                  onClick: () => submitRename(sess),
                }),
              ]),
            ]));
            setTimeout(() => {
              try {
                input.focus({ preventScroll: true });
              } catch {
                input.focus();
              }
            }, 0);
          } else {
            const mainBtn = el('button', {
              type: 'button',
              className: 'lca-session-main',
              onClick: () => onOpenChat?.({
                workspaceId: sess.workspaceId,
                sessionId: sess.id,
              }),
            }, [
              el('div', { className: 'lca-session-title-row' }, [
                el('span', { className: 'lca-session-title', textContent: sess.title || '未命名会话' }),
                el('span', { className: `lca-pill ${badge.cls}`, textContent: badge.label }),
              ]),
              el('div', { className: 'lca-session-meta' }, [
                el('span', { className: 'lca-pill', textContent: sess.workspaceId }),
                el('span', { className: 'lca-muted', textContent: `${sess.messageCount || 0} 条 · ${formatRelativeTime(sess.updatedAt)}` }),
              ]),
            ]);

            const actions = el('div', { className: 'lca-session-actions' }, [
              el('button', {
                type: 'button',
                className: 'lca-btn is-sm',
                textContent: sess.canResume ? '续接' : '打开',
                onClick: () => onOpenChat?.({
                  workspaceId: sess.workspaceId,
                  sessionId: sess.id,
                }),
              }),
              el('button', {
                type: 'button',
                className: 'lca-btn is-sm',
                textContent: '重命名',
                onClick: () => {
                  renamingSessionKey = sKey;
                  renameDraft = sess.title || '';
                  confirmDeleteKey = '';
                  render();
                },
              }),
              el('button', {
                type: 'button',
                className: 'lca-btn is-sm',
                textContent: sess.archived ? '恢复' : '归档',
                onClick: async () => {
                  try {
                    await apiClient.updateSessionMeta(sess.workspaceId, sess.id, {
                      archived: !sess.archived,
                    });
                    noticeText = sess.archived
                      ? `已恢复会话「${sess.title}」。`
                      : `已归档关闭会话「${sess.title}」（可在「含已归档」中找回）。`;
                    onSessionMutated?.();
                    await loadData({ silent: true });
                  } catch (err) {
                    noticeText = `操作失败：${err.message}`;
                    render();
                  }
                },
              }),
              el('button', {
                type: 'button',
                className: `lca-btn is-sm ${isConfirmingDel ? 'is-danger' : ''}`,
                textContent: isConfirmingDel ? '确认删除' : '删除',
                onClick: async () => {
                  if (!isConfirmingDel) {
                    confirmDeleteKey = sKey;
                    renamingSessionKey = '';
                    render();
                    return;
                  }
                  try {
                    await apiClient.deleteSession(sess.workspaceId, sess.id);
                    confirmDeleteKey = '';
                    noticeText = `已删除会话「${sess.title}」。`;
                    onSessionMutated?.();
                    await loadData({ silent: true });
                  } catch (err) {
                    noticeText = `删除失败：${err.message}`;
                    render();
                  }
                },
              }),
            ]);

            item.append(mainBtn, actions);
          }

          listEl.appendChild(item);
        }
        sessionsCard.appendChild(listEl);
      }
    }

    scroll.appendChild(sessionsCard);
    scrollEl.replaceChildren(scroll);
    scrollEl.scrollTop = prevScrollTop;
  }

  async function submitRename(sess) {
    const nextTitle = renameDraft.trim();
    if (!nextTitle) {
      noticeText = '会话标题不能为空。';
      render();
      return;
    }
    try {
      await apiClient.updateSessionMeta(sess.workspaceId, sess.id, { title: nextTitle });
      renamingSessionKey = '';
      noticeText = `已重命名为「${nextTitle}」。`;
      onSessionMutated?.();
      await loadData({ silent: true });
    } catch (err) {
      noticeText = `重命名失败：${err.message}`;
      render();
    }
  }

  return {
    activate() {
      return loadData();
    },
    refresh() {
      return loadData({ silent: true });
    },
    destroy() {
      destroyed = true;
      container.innerHTML = '';
    },
  };
}
