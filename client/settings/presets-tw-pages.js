import { DEFAULT_WORKSPACE_ID } from '../../shared/constants.js';
import { getSettings, updateSettings } from '../storage.js';
import { listPresetPromptEntries } from '../st-bridge.js';
import { el, makeSubHeader } from './dom-helpers.js';

export function renderPresetsSubPage(scroll, settings, ctx) {
  const { state, render, navigateTo, onSettingsChanged } = ctx;
  const presetEntries = listPresetPromptEntries();
  const selectedBadge = el('span', {
    className: 'lca-pill is-accent',
    textContent: `已选 ${settings.selectedPresetPromptIds.length}/${presetEntries.length}`,
  });

  const syncSelectedBadge = () => {
    const cnt = getSettings().selectedPresetPromptIds.length;
    selectedBadge.textContent = `已选 ${cnt}/${presetEntries.length}`;
  };

  scroll.appendChild(makeSubHeader('预设破限条目', {
    onBack: () => navigateTo('root'),
    rightBadge: selectedBadge,
  }));

  if (state.statusBanner) {
    scroll.appendChild(el('div', { className: 'lca-callout is-info', textContent: state.statusBanner }));
  }

  const card = el('div', { className: 'lca-card' });
  card.appendChild(el('div', {
    className: 'lca-callout is-warn',
    textContent: '重要提醒：如果启用了酒馆预设，请只勾选「破限」相关条目，不要勾选写作风格、角色扮演（RP）或文风条目，避免串戏与浪费 Token。',
  }));
  card.appendChild(el('div', {
    className: 'lca-muted',
    style: { marginBottom: '10px' },
    textContent: '兼容说明：双马尾等请求拦截类破限 / 上下文接管插件在「跟随酒馆当前 API」或「酒馆穿透方案（读取酒馆连接配置）」下会自动穿透生效（无需在此勾选）；「自定义独立 API」不经过酒馆拦截链路，但此处勾选的静态预设破限条目仍会正常生效。',
  }));

  const listHost = el('div');
  const getFilteredEntries = () => {
    const q = state.presetFilter.trim().toLowerCase();
    return q
      ? presetEntries.filter((e) => e.name.toLowerCase().includes(q) || e.identifier.toLowerCase().includes(q))
      : presetEntries;
  };

  const selectAllBtn = el('button', {
    type: 'button',
    className: 'lca-btn is-sm',
    textContent: state.presetFilter.trim() ? '全选当前' : '全选',
    disabled: presetEntries.length === 0,
    onClick: () => {
      const filtered = getFilteredEntries();
      if (filtered.length === 0) return;
      const next = new Set(getSettings().selectedPresetPromptIds);
      for (const entry of filtered) {
        next.add(entry.identifier);
      }
      updateSettings({ selectedPresetPromptIds: [...next] });
      syncSelectedBadge();
      renderPresetListOnly();
      onSettingsChanged?.();
    },
  });

  const clearAllBtn = el('button', {
    type: 'button',
    className: 'lca-btn is-sm',
    textContent: '全不选',
    disabled: presetEntries.length === 0,
    onClick: () => {
      updateSettings({ selectedPresetPromptIds: [] });
      syncSelectedBadge();
      renderPresetListOnly();
      onSettingsChanged?.();
    },
  });

  const renderPresetListOnly = () => {
    listHost.innerHTML = '';
    const filtered = getFilteredEntries();
    selectAllBtn.textContent = state.presetFilter.trim() ? '全选当前' : '全选';
    selectAllBtn.disabled = filtered.length === 0;

    if (filtered.length === 0) {
      listHost.appendChild(el('div', {
        className: 'lca-muted',
        textContent: presetEntries.length === 0
          ? '当前未检测到可勾选的 Chat Completion 预设内容条目（已自动过滤占位符）。'
          : '无匹配的预设条目。',
      }));
      return;
    }

    const selectedSet = new Set(getSettings().selectedPresetPromptIds);
    const list = el('div', { className: 'lca-check-list' });
    for (const entry of filtered) {
      const isChecked = selectedSet.has(entry.identifier);
      const posLabel = entry.injection_position === 1
        ? `深度 D=${entry.injection_depth}`
        : (entry.relativePlacement === 'after_history' ? '历史后(PHI)' : '历史前');

      list.appendChild(el('label', { className: 'lca-check-item' }, [
        el('input', {
          type: 'checkbox',
          checked: isChecked,
          onChange: (e) => {
            const next = new Set(getSettings().selectedPresetPromptIds);
            if (e.target.checked) next.add(entry.identifier);
            else next.delete(entry.identifier);
            updateSettings({ selectedPresetPromptIds: [...next] });
            syncSelectedBadge();
            onSettingsChanged?.();
          },
        }),
        el('div', { className: 'lca-check-meta' }, [
          el('div', { className: 'lca-check-title' }, [
            el('span', { textContent: entry.name }),
            el('span', { className: 'lca-pill', textContent: entry.role }),
            el('span', { className: 'lca-pill', textContent: posLabel }),
            entry.enabledInPreset ? el('span', { className: 'lca-pill is-ok', textContent: '预设内开' }) : null,
          ]),
          el('div', { className: 'lca-check-preview', textContent: entry.preview || '(空内容)' }),
        ]),
      ]));
    }
    listHost.appendChild(list);
  };

  const searchInput = el('input', {
    className: 'lca-input',
    placeholder: '按名称筛选预设条目...',
    value: state.presetFilter,
    onInput: (e) => {
      state.presetFilter = e.target.value;
      renderPresetListOnly();
    },
  });

  card.appendChild(el('div', { className: 'lca-row', style: { marginBottom: '8px', justifyContent: 'space-between' } }, [
    el('div', { style: { flex: '1 1 160px' } }, [searchInput]),
    el('div', { className: 'lca-row', style: { gap: '6px' } }, [
      selectAllBtn,
      clearAllBtn,
      el('button', { type: 'button', className: 'lca-btn is-sm', textContent: '刷新', onClick: () => render() }),
    ]),
  ]));

  renderPresetListOnly();
  card.appendChild(listHost);
  scroll.appendChild(card);
}

export function renderTwSubPage(scroll, settings, ctx) {
  const {
    state,
    apiClient,
    currentHealth,
    onRecheckHealth,
    onStartSmartUpdateSession,
    render,
    navigateTo,
  } = ctx;

  const h = currentHealth();
  const connected = Boolean(h?.ok);
  const tw = h?.twWorkspace || {};
  const twInstalled = Boolean(tw.installed);
  const pyOk = Boolean(h?.python3?.available);
  const activeWs = settings.activeWorkspaceId || DEFAULT_WORKSPACE_ID;

  scroll.appendChild(makeSubHeader('TavernWeave 写卡规则库', {
    onBack: () => navigateTo('root'),
    rightBadge: el('span', {
      className: `lca-pill ${twInstalled ? 'is-ok' : 'is-warn'}`,
      textContent: twInstalled ? (tw.frontDoorVersion ? `v${tw.frontDoorVersion}` : '已就绪') : '待拉取',
    }),
  }));

  const twCard = el('div', { className: 'lca-card' }, [
    el('div', { className: 'lca-row', style: { marginBottom: '10px' } }, [
      el('span', {
        className: `lca-pill ${tw.hasAgentsMd ? 'is-ok' : 'is-warn'}`,
        textContent: `AGENTS.md: ${tw.frontDoorVersion ? `v${tw.frontDoorVersion}` : (tw.hasAgentsMd ? '已存在' : '待拉取')}`,
      }),
      el('span', {
        className: `lca-pill ${tw.skillCount > 0 ? 'is-ok' : 'is-warn'}`,
        textContent: `技能数: ${tw.skillCount || 0}`,
      }),
      el('span', {
        className: `lca-pill ${pyOk ? 'is-ok' : 'is-accent'}`,
        textContent: pyOk ? `python3: ${h.python3.version}` : '纯 Node PNG 兜底已就绪',
      }),
    ]),
    state.twActionMsg
      ? el('div', {
          className: `lca-callout ${state.twActionErr ? 'is-danger' : 'is-info'}`,
          textContent: state.twActionMsg,
        })
      : null,
    el('div', { className: 'lca-row', style: { marginBottom: '10px' } }, [
      el('button', {
        type: 'button',
        className: 'lca-btn is-sm is-primary',
        disabled: !connected || state.twBusy || !apiClient?.directUpdateTw,
        textContent: state.twBusy
          ? '正在直连官方拉取...'
          : (twInstalled ? '直接拉取更新（免费 · 0 Token）' : '一键拉取官方规则库（0 Token）'),
        onClick: async () => {
          state.twBusy = true;
          state.twActionMsg = '';
          state.twActionErr = false;
          state.activeFetchCtrl?.abort('REPLACED');
          const ctrl = new AbortController();
          state.activeFetchCtrl = ctrl;
          render();
          try {
            const res = await apiClient.directUpdateTw(ctrl.signal);
            if (state.destroyed || state.activeFetchCtrl !== ctrl) return;
            state.twActionMsg = `直接拉取成功！已解包 ${res.extractedCount} 个文件（${res.status?.skillCount || 0} 个技能${res.version ? `，v${res.version}` : ''}），已通过自检且保留了你的自定义区块。`;
            state.twActionErr = false;
            await onRecheckHealth?.();
            if (state.destroyed) return;
          } catch (err) {
            if (state.destroyed || err?.name === 'AbortError') return;
            state.twActionMsg = `直接拉取失败：${err.message}`;
            state.twActionErr = true;
          } finally {
            if (state.activeFetchCtrl === ctrl) state.activeFetchCtrl = null;
            state.twBusy = false;
            if (!state.destroyed) render();
          }
        },
      }),
      el('button', {
        type: 'button',
        className: 'lca-btn is-sm',
        disabled: !connected || state.twBusy || !apiClient?.stageSmartUpdateTw,
        textContent: 'Agent 智能迁移更新（耗 Token）',
        onClick: () => {
          state.showSmartConfirmModal = true;
          render();
        },
      }),
      tw.backupAvailable
        ? el('button', {
            type: 'button',
            className: 'lca-btn is-sm',
            disabled: !connected || state.twBusy || !apiClient?.rollbackTw,
            textContent: '从备份回滚',
            onClick: async () => {
              state.twBusy = true;
              render();
              try {
                const res = await apiClient.rollbackTw();
                if (state.destroyed) return;
                state.twActionMsg = `已从 .tw-backup 回滚 TW 工作区（版本：${res.status?.frontDoorVersion || '已恢复'}）。`;
                state.twActionErr = false;
                await onRecheckHealth?.();
                if (state.destroyed) return;
              } catch (err) {
                if (state.destroyed) return;
                state.twActionMsg = `回滚失败：${err.message}`;
                state.twActionErr = true;
              } finally {
                state.twBusy = false;
                if (!state.destroyed) render();
              }
            },
          })
        : null,
    ]),
    (state.twSmartStaged || tw.stagingAvailable)
      ? el('div', { className: 'lca-callout is-warn' }, [
          el('div', {
            style: { fontWeight: '500', marginBottom: '6px' },
            textContent: state.twSmartStaged
              ? `隔离暂存新版已就绪（${state.twSmartStaged.currentVersion || '未安装'} → ${state.twSmartStaged.incomingVersion || '最新'}：+${state.twSmartStaged.summary?.addedCount || 0} / ~${state.twSmartStaged.summary?.modifiedCount || 0} / -${state.twSmartStaged.summary?.removedCount || 0}）`
              : '检测到已拉取的隔离暂存新版（tw-staging/），可继续应用或发起迁移会话。',
          }),
          el('div', { className: 'lca-row' }, [
            state.twSmartStaged && onStartSmartUpdateSession
              ? el('button', {
                  type: 'button',
                  className: 'lca-btn is-sm is-primary',
                  textContent: '发起一次性迁移会话（耗 Token）',
                  onClick: () => {
                    onStartSmartUpdateSession({
                      workspaceId: activeWs,
                      title: `TW 智能更新 ${state.twSmartStaged.incomingVersion || ''}`.trim(),
                      initialPrompt: state.twSmartStaged.suggestedPrompt,
                    });
                  },
                })
              : null,
            el('button', {
              type: 'button',
              className: `lca-btn is-sm ${state.twSmartStaged ? '' : 'is-primary'}`,
              disabled: state.twBusy,
              textContent: '直接应用暂存新版（0 Token）',
              onClick: async () => {
                state.twBusy = true;
                render();
                try {
                  const res = await apiClient.applySmartUpdateTw();
                  if (state.destroyed) return;
                  state.twSmartStaged = null;
                  state.twActionMsg = `已将暂存新版应用到 TW 工作区（v${res.version || '最新'}）并通过自检。`;
                  state.twActionErr = false;
                  await onRecheckHealth?.();
                  if (state.destroyed) return;
                } catch (err) {
                  if (state.destroyed) return;
                  state.twActionMsg = `应用暂存失败：${err.message}`;
                  state.twActionErr = true;
                } finally {
                  state.twBusy = false;
                  if (!state.destroyed) render();
                }
              },
            }),
          ]),
        ])
      : null,
    el('div', {
      className: 'lca-muted',
      textContent:
        '直连官方 LiarMTTT/TavernWeave（PolyForm Noncommercial License 1.0.0），绝不触碰你的角色卡源码与对话记录。常规更新推荐使用免费的直接拉取（含自动备份与自检回滚）；Termux 如需运行 Python 版 tw_card.py 可选安装 python。',
    }),
  ]);
  scroll.appendChild(twCard);

  if (state.showSmartConfirmModal) {
    const overlay = el('div', { className: 'lca-confirm-modal' }, [
      el('div', { className: 'lca-confirm-dialog' }, [
        el('div', { className: 'lca-card-title' }, [
          el('span', { textContent: '确认启动 · Agent 智能迁移更新' }),
          el('span', { className: 'lca-pill is-warn', textContent: '会消耗 Token' }),
        ]),
        el('div', {
          className: 'lca-callout is-warn',
          textContent:
            '提醒：「Agent 智能迁移更新」会将官方新版规则库拉取到隔离暂存目录，并允许你发起独立一次性 Agent 迁移会话，该过程会消耗你当前已配置 API 的 Token。日常常规更新推荐使用免费的「直接拉取更新（0 Token）」。',
        }),
        el('div', { className: 'lca-row', style: { justifyContent: 'flex-end', marginTop: '12px' } }, [
          el('button', {
            type: 'button',
            className: 'lca-btn is-sm',
            textContent: '取消',
            onClick: () => {
              state.showSmartConfirmModal = false;
              render();
            },
          }),
          el('button', {
            type: 'button',
            className: 'lca-btn is-sm is-primary',
            disabled: state.twBusy,
            textContent: '确认拉取至隔离暂存目录',
            onClick: async () => {
              state.showSmartConfirmModal = false;
              state.twBusy = true;
              state.twActionMsg = '';
              state.twActionErr = false;
              state.activeFetchCtrl?.abort('REPLACED');
              const ctrl = new AbortController();
              state.activeFetchCtrl = ctrl;
              render();
              try {
                state.twSmartStaged = await apiClient.stageSmartUpdateTw(ctrl.signal);
                if (state.destroyed || state.activeFetchCtrl !== ctrl) return;
                state.twActionMsg = '已将官方新版 TW 拉取到隔离暂存目录（不影响现有工作区），请选择发起迁移会话或直接应用。';
                state.twActionErr = false;
                await onRecheckHealth?.();
                if (state.destroyed) return;
              } catch (err) {
                if (state.destroyed || err?.name === 'AbortError') return;
                state.twActionMsg = `拉取暂存失败：${err.message}`;
                state.twActionErr = true;
              } finally {
                if (state.activeFetchCtrl === ctrl) state.activeFetchCtrl = null;
                state.twBusy = false;
                if (!state.destroyed) render();
              }
            },
          }),
        ]),
      ]),
    ]);
    scroll.appendChild(overlay);
  }
}
