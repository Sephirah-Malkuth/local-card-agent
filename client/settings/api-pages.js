import {
  CHANNEL_MODES,
  DEFAULT_LLM_PARAMS,
  normalizeLlmParams,
  pickExplicitLlmParams,
} from '../../shared/constants.js';
import {
  duplicateCustomProfile,
  getActiveCustomProfile,
  getActiveStProfile,
  getProfileApiKey,
  getSettings,
  getStProfileById,
  removeCustomProfile,
  setStProfileModelOverride,
  setStProfileParams,
  updateSettings,
  upsertCustomProfile,
} from '../storage.js';
import {
  getActivePresetName,
  getChatCompletionSettings,
  getMainApi,
  hydrateStProxyPresets,
  listStConnectionProfiles,
} from '../st-bridge.js';
import {
  buildParamsFoldSection,
  el,
  makeSubHeader,
  maskOrigin,
} from './dom-helpers.js';

export function renderApiSubPage(scroll, settings, ctx) {
  const { state, render, notifyChange, navigateTo, openProfileEditor } = ctx;
  const mainApi = getMainApi();
  const oai = getChatCompletionSettings();
  const activePresetName = getActivePresetName();
  const cmInfo = listStConnectionProfiles();
  const stProfiles = cmInfo.profiles;
  const isCustomActive = settings.channel === CHANNEL_MODES.CUSTOM;
  const isStProfileActive = settings.channel === CHANNEL_MODES.ST_PROFILE && stProfiles.length > 0;
  const isFollowStActive = !isCustomActive && !isStProfileActive;
  const effectiveActiveCustomId = isCustomActive ? (getActiveCustomProfile()?.id || '') : '';

  scroll.appendChild(makeSubHeader('API 与模型方案', {
    onBack: () => navigateTo('root'),
    rightBadge: el('span', {
      className: `lca-pill ${isCustomActive ? 'is-ok' : 'is-accent'}`,
      textContent: isCustomActive ? '自定义独立' : (isStProfileActive ? '酒馆连接配置' : '跟随酒馆'),
    }),
  }));

  if (state.statusBanner) {
    scroll.appendChild(el('div', {
      className: `lca-callout ${state.statusIsError ? 'is-danger' : 'is-info'}`,
      textContent: state.statusBanner,
    }));
  }

  // Brief 3-mode comparison callout so differences are unmistakable at a glance
  scroll.appendChild(el('div', { className: 'lca-callout is-info', style: { fontSize: '12px', lineHeight: '1.55' } }, [
    el('div', { style: { fontWeight: '600', marginBottom: '2px' }, textContent: '三种 API 模式的区别说明' }),
    el('div', { textContent: '① 跟随酒馆当前 API（自动跟随酒馆当前插头设置 · 穿透双马尾等拦截插件 · 免配置）' }),
    el('div', { textContent: '② 酒馆穿透方案（直接拉取酒馆本体「插头 → 连接配置」已保存方案 · 穿透双马尾等拦截插件 · 复用该方案对应 Key 与地址 · 不改酒馆全局设置）' }),
    el('div', { textContent: '③ 自定义独立 API（独立 Base URL + 浏览器本地 Key · 不穿透双马尾等拦截插件 · 静态预设破限条目仍生效）' }),
  ]));

  // ── Mode 1: Follow SillyTavern Current API ──
  const stSource = oai?.chat_completion_source || '未检测到';
  const stOk = !mainApi || mainApi === 'openai';
  const stCard = el('div', { className: `lca-card lca-scheme-card ${isFollowStActive ? 'is-active' : ''}` });
  stCard.appendChild(el('div', { className: 'lca-card-title' }, [
    el('span', { textContent: '跟随酒馆当前 API（自动跟随当前插头 · 穿透拦截插件）' }),
    isFollowStActive
      ? el('span', { className: 'lca-pill is-accent', textContent: '当前启用' })
      : el('button', {
          type: 'button',
          className: 'lca-btn is-sm is-primary',
          textContent: '切换启用',
          onClick: () => {
            updateSettings({ channel: CHANNEL_MODES.ST });
            notifyChange('已切换至「跟随酒馆当前 API」（穿透双马尾等拦截插件）。');
          },
        }),
  ]));

  stCard.appendChild(el('div', {
    className: `lca-callout ${stOk ? 'is-info' : 'is-warn'}`,
    textContent: stOk
      ? `当前酒馆来源：${stSource}｜预设：${activePresetName || '未命名'}。经浏览器直发酒馆接口，天然穿透双马尾等请求拦截插件与静态破限，100% 不碰主聊天。`
      : `注意：当前酒馆主 API 为 "${mainApi}"（非 Chat Completion）。请切回 Chat Completion，或改选下方酒馆已存连接配置 / 自定义独立 API 方案。`,
  }));

  if (settings.stModelOverride) {
    stCard.appendChild(el('div', {
      className: 'lca-callout is-info',
      style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' },
    }, [
      el('span', { textContent: `本插件局部模型覆写：${settings.stModelOverride}（仅作用于本插件，未修改酒馆全局设置）` }),
      el('button', {
        type: 'button',
        className: 'lca-btn is-sm',
        textContent: '恢复跟随酒馆',
        onClick: () => {
          updateSettings({ stModelOverride: '' });
          notifyChange('已清除局部模型覆写，恢复跟随酒馆当前模型。');
        },
      }),
    ]));
  }

  // Level 3 collapsible optional params for Follow-ST mode
  stCard.appendChild(buildParamsFoldSection({
    foldId: 'st-params',
    openFolds: state.openFolds,
    title: '高级生成参数（默认全留空，不覆盖酒馆/上游）',
    draftParams: state.stParamsDraft,
    onSaveInline: (normalized) => {
      state.stParamsDraft = { ...normalized };
      updateSettings({ stParams: normalized });
      notifyChange('已保存「跟随酒馆当前 API」的可选生成参数（留空项绝不发送）。');
    },
    onClearAll: () => {
      state.stParamsDraft = { ...DEFAULT_LLM_PARAMS };
      updateSettings({ stParams: { ...DEFAULT_LLM_PARAMS } });
      notifyChange('已清空全部可选生成参数，恢复全默认不覆盖。');
    },
  }));
  scroll.appendChild(stCard);

  // ── Mode 2: Native ST Connection Profiles (single dropdown reading directly from ST plug / Connection Manager) ──
  const selectedStProf = stProfiles.length > 0
    ? (getActiveStProfile() || getStProfileById(stProfiles[0].id) || { ...stProfiles[0], modelOverride: '', effectiveModel: stProfiles[0].model || stProfiles[0].source, params: DEFAULT_LLM_PARAMS })
    : null;
  if (selectedStProf && state.stProfileParamsDraftId !== selectedStProf.id) {
    state.stProfileParamsDraftId = selectedStProf.id;
    state.stProfileParamsDraft = { ...normalizeLlmParams(selectedStProf.params) };
  }

  const stProfCard = el('div', { className: `lca-card lca-scheme-card ${isStProfileActive ? 'is-active' : ''}` });
  stProfCard.appendChild(el('div', { className: 'lca-card-title' }, [
    el('span', { textContent: '酒馆穿透方案（读取酒馆插头已保存方案 · 穿透拦截插件）' }),
    isStProfileActive
      ? el('span', { className: 'lca-pill is-accent', textContent: '当前启用' })
      : (selectedStProf
        ? el('button', {
            type: 'button',
            className: 'lca-btn is-sm is-primary',
            textContent: '切换启用',
            onClick: () => {
              updateSettings({
                channel: CHANNEL_MODES.ST_PROFILE,
                activeStProfileId: selectedStProf.id,
              });
              state.stProfileParamsDraftId = selectedStProf.id;
              state.stProfileParamsDraft = { ...normalizeLlmParams(selectedStProf.params) };
              notifyChange(`已切换启用酒馆连接配置「${selectedStProf.name}」（穿透双马尾等拦截插件，不改酒馆全局设置）。`);
            },
          })
        : el('span', { className: 'lca-pill', textContent: '0 个配置' })),
  ]));

  stProfCard.appendChild(el('div', {
    className: 'lca-muted',
    style: { marginBottom: '10px' },
    textContent: '（直接从下方下拉栏选用你在酒馆顶栏「插头 → 连接配置」里保存好的方案 · 穿透双马尾等拦截插件 · 复用该方案在酒馆里存好的 Key 与地址 · 切换不改酒馆全局设置）',
  }));

  const refreshStProfilesBtn = el('button', {
    type: 'button',
    className: 'lca-btn is-sm',
    textContent: '刷新酒馆配置',
    onClick: async () => {
      await hydrateStProxyPresets();
      const latest = listStConnectionProfiles();
      notifyChange(
        latest.disabled
          ? '酒馆已禁用「连接配置（Connection Manager）」扩展，请先在酒馆扩展管理启用。'
          : `已从酒馆本体「插头 → 连接配置」刷新读取到 ${latest.profiles.length} 个可用 Chat Completion 方案。`,
      );
    },
  });

  if (cmInfo.disabled) {
    stProfCard.appendChild(el('div', { className: 'lca-callout is-warn' }, [
      el('div', {
        style: { marginBottom: '6px' },
        textContent: '酒馆当前已禁用内置「连接配置（Connection Manager）」扩展，无法读取已保存方案。请先在酒馆扩展管理中启用后再刷新。',
      }),
      refreshStProfilesBtn,
    ]));
  } else if (stProfiles.length === 0) {
    stProfCard.appendChild(el('div', { className: 'lca-empty-inline' }, [
      el('div', {
        style: { marginBottom: '8px' },
        textContent: '暂未检测到酒馆本体保存的 Chat Completion 连接配置。请先在酒馆顶栏「插头（API 连接）→ 连接配置」里填写并保存方案，保存后点击下方刷新即可从下拉栏选择。',
      }),
      refreshStProfilesBtn,
    ]));
  } else {
    const profileSelect = el('select', {
      className: 'lca-select',
      'aria-label': '选择酒馆已保存的连接配置',
      onChange: (e) => {
        const nextId = String(e.target.value || '').trim();
        if (!nextId) return;
        const picked = getStProfileById(nextId);
        updateSettings({
          channel: CHANNEL_MODES.ST_PROFILE,
          activeStProfileId: nextId,
        });
        state.stProfileParamsDraftId = nextId;
        state.stProfileParamsDraft = { ...normalizeLlmParams(picked?.params) };
        notifyChange(`已切换启用酒馆连接配置「${picked?.name || nextId}」（穿透双马尾等拦截插件，不改酒馆全局设置）。`);
      },
    }, stProfiles.map((sp) => el('option', {
      value: sp.id,
      textContent: `${sp.name} (${sp.source} · ${sp.model || '沿用酒馆模型'})`,
    })));
    profileSelect.value = selectedStProf?.id || stProfiles[0].id;

    stProfCard.appendChild(el('div', { className: 'lca-field', style: { marginBottom: '8px' } }, [
      el('div', { className: 'lca-row', style: { justifyContent: 'space-between', marginBottom: '4px' } }, [
        el('label', { style: { marginBottom: '0' }, textContent: `选择酒馆已保存的 API 方案（共 ${stProfiles.length} 个）` }),
        refreshStProfilesBtn,
      ]),
      profileSelect,
    ]));

    if (selectedStProf) {
      const paramCnt = Object.keys(pickExplicitLlmParams(selectedStProf.params)).length;
      stProfCard.appendChild(el('div', { className: 'lca-row', style: { margin: '2px 0 8px 0', gap: '6px', flexWrap: 'wrap' } }, [
        el('span', { className: 'lca-pill is-accent', textContent: '穿透拦截' }),
        el('span', { className: 'lca-pill', textContent: `来源: ${selectedStProf.source}` }),
        el('span', { className: 'lca-pill', textContent: selectedStProf.model || '沿用酒馆模型' }),
        selectedStProf.proxyName ? el('span', { className: 'lca-pill', textContent: `代理: ${selectedStProf.proxyName}` }) : null,
        paramCnt > 0 ? el('span', { className: 'lca-pill is-accent', textContent: `参数 ${paramCnt} 项` }) : el('span', { className: 'lca-pill', textContent: '参数全默认' }),
        selectedStProf.apiUrl ? el('span', { className: 'lca-muted', textContent: maskOrigin(selectedStProf.apiUrl) }) : null,
      ]));

      if (selectedStProf.modelOverride) {
        stProfCard.appendChild(el('div', {
          className: 'lca-callout is-info',
          style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' },
        }, [
          el('span', { textContent: `本插件局部模型覆写：${selectedStProf.modelOverride}（仅作用于本插件，未修改酒馆连接配置）` }),
          el('button', {
            type: 'button',
            className: 'lca-btn is-sm',
            textContent: '恢复方案模型',
            onClick: () => {
              setStProfileModelOverride(selectedStProf.id, '');
              notifyChange(`已清除「${selectedStProf.name}」的局部模型覆写，恢复跟随酒馆连接配置模型。`);
            },
          }),
        ]));
      }

      stProfCard.appendChild(buildParamsFoldSection({
        foldId: 'st-profile-params',
        openFolds: state.openFolds,
        title: `所选方案「${selectedStProf.name}」· 高级生成参数（仅作用于本插件，默认全留空）`,
        draftParams: state.stProfileParamsDraft,
        onSaveInline: (normalized) => {
          state.stProfileParamsDraft = { ...normalized };
          setStProfileParams(selectedStProf.id, normalized);
          notifyChange(`已保存酒馆连接配置「${selectedStProf.name}」在本插件的可选生成参数（留空项绝不发送）。`);
        },
        onClearAll: () => {
          state.stProfileParamsDraft = { ...DEFAULT_LLM_PARAMS };
          setStProfileParams(selectedStProf.id, { ...DEFAULT_LLM_PARAMS });
          notifyChange(`已清空「${selectedStProf.name}」的可选生成参数，恢复全默认不覆盖。`);
        },
      }));
    }
  }

  if (cmInfo.unsupportedCount > 0) {
    stProfCard.appendChild(el('div', {
      className: 'lca-muted',
      style: { marginTop: '8px', fontSize: '12px' },
      textContent: `注：已自动跳过酒馆中 ${cmInfo.unsupportedCount} 个非 Chat Completion（如 Text Completion 或已排除连接）的连接配置。`,
    }));
  }

  scroll.appendChild(stProfCard);

  // ── Mode 3: Custom Independent API Schemes Card ──
  const customCard = el('div', { className: `lca-card lca-scheme-card ${isCustomActive ? 'is-active' : ''}` });
  customCard.appendChild(el('div', { className: 'lca-card-title' }, [
    el('span', { textContent: `自定义独立 API 方案 (${settings.customProfiles.length})` }),
    el('button', {
      type: 'button',
      className: 'lca-btn is-sm is-primary',
      textContent: '+ 新建方案',
      onClick: () => openProfileEditor(null),
    }),
  ]));

  customCard.appendChild(el('div', {
    className: 'lca-muted',
    style: { marginBottom: '10px' },
    textContent: '（独立 Base URL + 浏览器本地 Key · 不穿透双马尾等拦截插件 · 静态预设破限条目仍生效）所有 API Key 仅存当前浏览器 localStorage，服务端零落盘、零日志；支持并发 2~3 路。',
  }));

  if (settings.customProfiles.length === 0) {
    customCard.appendChild(el('div', {
      className: 'lca-empty-inline',
      textContent: '尚未保存自定义独立 API 方案，点击右上角「+ 新建方案」即可添加（支持一键拉取上游模型列表）。',
    }));
  } else {
    const listEl = el('div', { className: 'lca-session-list' });
    for (const prof of settings.customProfiles) {
      const isActive = isCustomActive && prof.id === effectiveActiveCustomId;
      const hasKey = Boolean(getProfileApiKey(prof.id));
      const paramCnt = Object.keys(pickExplicitLlmParams(prof.params)).length;
      const isConfirmDel = state.confirmDeleteProfileId === prof.id;

      listEl.appendChild(el('div', { className: `lca-session-item ${isActive ? 'is-selected' : ''}` }, [
        el('div', { className: 'lca-session-title-row' }, [
          el('span', { className: 'lca-session-title', textContent: prof.name }),
          el('div', { className: 'lca-row', style: { gap: '4px' } }, [
            isActive ? el('span', { className: 'lca-pill is-ok', textContent: '当前启用' }) : null,
            el('span', { className: `lca-pill ${hasKey ? 'is-ok' : 'is-warn'}`, textContent: hasKey ? '本机有 Key' : '无 Key' }),
          ]),
        ]),
        el('div', { className: 'lca-row', style: { margin: '4px 0 8px 0', gap: '6px' } }, [
          el('span', { className: 'lca-pill', textContent: prof.model || '未填模型' }),
          paramCnt > 0 ? el('span', { className: 'lca-pill is-accent', textContent: `参数 ${paramCnt} 项` }) : el('span', { className: 'lca-pill', textContent: '参数全默认' }),
          el('span', { className: 'lca-muted', textContent: maskOrigin(prof.baseUrl) }),
        ]),
        el('div', { className: 'lca-row' }, [
          !isActive
            ? el('button', {
                type: 'button',
                className: 'lca-btn is-sm is-primary',
                textContent: '启用',
                onClick: () => {
                  updateSettings({
                    channel: CHANNEL_MODES.CUSTOM,
                    activeCustomProfileId: prof.id,
                  });
                  notifyChange(`已切换启用自定义独立方案「${prof.name}」（不穿透双马尾等拦截插件，静态预设破限仍生效）。`);
                },
              })
            : null,
          el('button', {
            type: 'button',
            className: 'lca-btn is-sm',
            textContent: '编辑',
            onClick: () => openProfileEditor(prof),
          }),
          el('button', {
            type: 'button',
            className: 'lca-btn is-sm',
            textContent: '复制',
            onClick: () => {
              const copy = duplicateCustomProfile(prof.id);
              if (copy) {
                notifyChange(`已复制方案为「${copy.name}」（本机 Key 已一并复制）。`);
              }
            },
          }),
          el('button', {
            type: 'button',
            className: `lca-btn is-sm ${isConfirmDel ? 'is-danger' : ''}`,
            textContent: isConfirmDel ? '确认删除' : '删除',
            onClick: () => {
              if (!isConfirmDel) {
                state.confirmDeleteProfileId = prof.id;
                render();
                return;
              }
              const wasActive = isCustomActive && settings.activeCustomProfileId === prof.id;
              removeCustomProfile(prof.id);
              state.confirmDeleteProfileId = '';
              if (wasActive && getSettings().customProfiles.length === 0) {
                updateSettings({ channel: CHANNEL_MODES.ST });
              }
              notifyChange(`已删除方案「${prof.name}」及对应本机 Key。`);
            },
          }),
        ]),
      ]));
    }
    customCard.appendChild(listEl);
  }

  scroll.appendChild(customCard);
}

export function renderApiEditorSubPage(scroll, ctx) {
  const { state, apiClient, render, notifyChange, navigateTo } = ctx;
  if (!state.editorDraft) {
    navigateTo('api');
    return;
  }

  const isEditing = Boolean(state.editorDraft.id);
  scroll.appendChild(makeSubHeader(isEditing ? `编辑自定义方案 · ${state.editorDraft.name}` : '新建自定义独立 API 方案', {
    backLabel: '‹ 返回方案列表',
    onBack: () => navigateTo('api'),
    rightBadge: el('span', { className: 'lca-pill', textContent: '独立 · 不穿透拦截' }),
  }));

  if (state.statusBanner) {
    scroll.appendChild(el('div', {
      className: `lca-callout ${state.statusIsError ? 'is-danger' : 'is-info'}`,
      textContent: state.statusBanner,
    }));
  }

  scroll.appendChild(el('div', {
    className: 'lca-callout is-info',
    textContent: '说明：自定义独立 API 直接转发至你填写的 Base URL（Key 仅存浏览器本地），不会穿透双马尾等请求拦截插件；如需穿透请先在酒馆顶栏「插头 → 连接配置」保存方案，再返回使用「酒馆穿透方案」。已勾选的静态预设破限条目仍会正常生效。',
  }));

  const card = el('div', { className: 'lca-card' });

  const nameInput = el('input', {
    className: 'lca-input',
    placeholder: '如：DeepSeek / Claude 反代 / OpenRouter',
    value: state.editorDraft.name,
    onInput: (e) => { state.editorDraft.name = e.target.value; },
  });

  const urlInput = el('input', {
    className: 'lca-input',
    placeholder: 'https://api.example.com/v1',
    value: state.editorDraft.baseUrl,
    onInput: (e) => { state.editorDraft.baseUrl = e.target.value; },
  });

  const keyInput = el('input', {
    className: 'lca-input',
    type: state.showApiKeyPlain ? 'text' : 'password',
    autocomplete: 'off',
    placeholder: 'sk-...（仅存本机浏览器 localStorage，零服务端落盘）',
    value: state.editorDraft.apiKey,
    onInput: (e) => { state.editorDraft.apiKey = e.target.value; },
  });

  const modelInput = el('input', {
    className: 'lca-input',
    placeholder: '手填模型名，或点击下方「拉取模型列表」点选',
    value: state.editorDraft.model,
    onInput: (e) => { state.editorDraft.model = e.target.value; },
  });

  card.appendChild(el('div', { className: 'lca-field' }, [
    el('label', { textContent: '方案名称' }),
    nameInput,
  ]));

  card.appendChild(el('div', { className: 'lca-field' }, [
    el('label', { textContent: 'Base URL（支持根地址、/v1 或 /v1/chat/completions）' }),
    urlInput,
  ]));

  const toggleKeyBtn = el('button', {
    type: 'button',
    className: 'lca-btn is-sm',
    textContent: state.showApiKeyPlain ? '隐藏' : '显示',
    onClick: () => {
      state.showApiKeyPlain = !state.showApiKeyPlain;
      keyInput.type = state.showApiKeyPlain ? 'text' : 'password';
      toggleKeyBtn.textContent = state.showApiKeyPlain ? '隐藏' : '显示';
    },
  });

  card.appendChild(el('div', { className: 'lca-field' }, [
    el('label', { textContent: 'API Key（仅保存在当前浏览器 localStorage）' }),
    el('div', { className: 'lca-input-with-btn' }, [
      keyInput,
      toggleKeyBtn,
    ]),
  ]));

  // Persistent slots so fetching models NEVER destroys form inputs (name/baseUrl/key/model)!
  const fetchStatusSlot = el('div');
  const pickerSlot = el('div');

  const renderFetchStatusAndPicker = () => {
    fetchStatusSlot.innerHTML = '';
    if (state.fetchModelsMsg) {
      fetchStatusSlot.appendChild(el('div', {
        className: `lca-callout ${state.fetchModelsErr ? 'is-warn' : 'is-info'}`,
        textContent: state.fetchModelsMsg,
      }));
    }

    pickerSlot.innerHTML = '';
    if (state.fetchedModels.length === 0) return;

    const pickerBox = el('div', { className: 'lca-model-picker' });
    const modelListEl = el('div', { className: 'lca-model-list' });

    const renderModelListOnly = (targetEl) => {
      targetEl.innerHTML = '';
      const q = state.modelSearch.trim().toLowerCase();
      const matched = q
        ? state.fetchedModels.filter((m) => m.id.toLowerCase().includes(q) || (m.label || '').toLowerCase().includes(q))
        : state.fetchedModels;

      if (matched.length === 0) {
        targetEl.appendChild(el('div', { className: 'lca-muted', style: { padding: '8px' }, textContent: '无匹配模型，可直接在上框手动填写。' }));
        return;
      }

      for (const m of matched.slice(0, 120)) {
        const selected = state.editorDraft.model.trim() === m.id;
        targetEl.appendChild(el('button', {
          type: 'button',
          className: `lca-model-option ${selected ? 'is-selected' : ''}`,
          onClick: () => {
            state.editorDraft.model = m.id;
            modelInput.value = m.id;
            if (!state.editorDraft.name.trim()) {
              state.editorDraft.name = m.id.slice(0, 40);
              nameInput.value = state.editorDraft.name;
            }
            renderModelListOnly(targetEl);
          },
        }, [
          el('span', { className: 'lca-model-id', textContent: m.label || m.id }),
          selected ? el('span', { className: 'lca-pill is-ok', textContent: '已选' }) : null,
        ]));
      }
    };

    const searchInput = el('input', {
      className: 'lca-input',
      placeholder: `搜索筛选模型（共 ${state.fetchedModels.length} 个）...`,
      value: state.modelSearch,
      onInput: (e) => {
        state.modelSearch = e.target.value;
        renderModelListOnly(modelListEl);
      },
    });

    renderModelListOnly(modelListEl);
    pickerBox.append(searchInput, modelListEl);
    pickerSlot.appendChild(pickerBox);
  };

  // Model field + Fetch Models button + Searchable picker
  const fetchBtn = el('button', {
    type: 'button',
    className: 'lca-btn is-sm',
    disabled: state.fetchingModels || !apiClient?.fetchCustomModels,
    textContent: state.fetchingModels ? '拉取中...' : '一键拉取模型列表',
    onClick: async () => {
      const baseUrl = state.editorDraft.baseUrl.trim();
      if (!baseUrl) {
        state.fetchModelsMsg = '请先填写 Base URL 再拉取模型列表。';
        state.fetchModelsErr = true;
        renderFetchStatusAndPicker();
        return;
      }
      state.fetchingModels = true;
      state.fetchModelsMsg = '';
      state.fetchModelsErr = false;
      state.activeFetchCtrl?.abort('REPLACED');
      const ctrl = new AbortController();
      state.activeFetchCtrl = ctrl;
      fetchBtn.disabled = true;
      fetchBtn.textContent = '拉取中...';
      renderFetchStatusAndPicker();
      try {
        const resp = await apiClient.fetchCustomModels({
          baseUrl,
          apiKey: state.editorDraft.apiKey,
        }, ctrl.signal);
        if (state.destroyed || state.activeFetchCtrl !== ctrl) return;
        state.fetchedModels = Array.isArray(resp?.models) ? resp.models : [];
        if (state.fetchedModels.length === 0) {
          state.fetchModelsMsg = '上游未返回任何模型条目，请直接在上方手动输入模型名。';
          state.fetchModelsErr = true;
        } else {
          state.fetchModelsMsg = `已拉取 ${state.fetchedModels.length} 个模型，可在下方搜索点击填入（上方输入框仍支持手填）。`;
          state.fetchModelsErr = false;
        }
      } catch (err) {
        if (state.destroyed || state.activeFetchCtrl !== ctrl || err?.name === 'AbortError') return;
        state.fetchModelsMsg = `${err?.message || '拉取模型列表失败'}（可继续在上方手动输入模型名）`;
        state.fetchModelsErr = true;
      } finally {
        if (state.activeFetchCtrl === ctrl) {
          state.activeFetchCtrl = null;
          state.fetchingModels = false;
          if (!state.destroyed && state.subPage === 'api-editor') {
            fetchBtn.disabled = !apiClient?.fetchCustomModels;
            fetchBtn.textContent = '一键拉取模型列表';
            renderFetchStatusAndPicker();
          }
        }
      }
    },
  });

  card.appendChild(el('div', { className: 'lca-field' }, [
    el('div', { className: 'lca-row', style: { justifyContent: 'space-between', marginBottom: '4px' } }, [
      el('label', { style: { marginBottom: '0' }, textContent: '模型名 (model)' }),
      fetchBtn,
    ]),
    modelInput,
  ]));

  renderFetchStatusAndPicker();
  card.append(fetchStatusSlot, pickerSlot);

  // Level 3 collapsible advanced inference params (default all empty!)
  card.appendChild(buildParamsFoldSection({
    foldId: 'editor-params',
    openFolds: state.openFolds,
    title: '高级生成参数（默认全留空，不覆盖上游）',
    draftParams: state.editorDraft.params,
    onClearAll: () => {
      state.editorDraft.params = { ...DEFAULT_LLM_PARAMS };
      render();
    },
  }));

  const saveProfile = ({ activate }) => {
    const baseUrl = state.editorDraft.baseUrl.trim();
    const model = state.editorDraft.model.trim();
    if (!baseUrl || !model) {
      state.statusBanner = '请至少填写 Base URL 和模型名。';
      state.statusIsError = true;
      render();
      return;
    }
    try {
      const parsedUrl = new URL(baseUrl);
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        throw new Error('bad protocol');
      }
    } catch {
      state.statusBanner = 'Base URL 格式无效，必须以 http:// 或 https:// 开头。';
      state.statusIsError = true;
      render();
      return;
    }
    const saved = upsertCustomProfile({
      id: state.editorDraft.id || undefined,
      name: state.editorDraft.name.trim() || model.slice(0, 40),
      baseUrl,
      model,
      apiKey: state.editorDraft.apiKey,
      fetchedModelsCache: state.fetchedModels.map((m) => m.id),
      params: normalizeLlmParams(state.editorDraft.params),
    });
    if (activate) {
      updateSettings({
        channel: CHANNEL_MODES.CUSTOM,
        activeCustomProfileId: saved.id,
      });
    }
    state.editorDraft = null;
    state.subPage = 'api';
    notifyChange(
      activate
        ? `已保存并启用「${saved.name}」（API Key 仅存于本机浏览器）。`
        : `已保存方案「${saved.name}」（API Key 仅存于本机浏览器）。`,
      false,
      { resetScroll: true },
    );
  };

  card.appendChild(el('div', { className: 'lca-row', style: { marginTop: '12px' } }, [
    el('button', {
      type: 'button',
      className: 'lca-btn is-sm is-primary',
      textContent: '保存并启用',
      onClick: () => saveProfile({ activate: true }),
    }),
    el('button', {
      type: 'button',
      className: 'lca-btn is-sm',
      textContent: '仅保存',
      onClick: () => saveProfile({ activate: false }),
    }),
    el('button', {
      type: 'button',
      className: 'lca-btn is-sm',
      textContent: '取消',
      onClick: () => {
        state.editorDraft = null;
        navigateTo('api');
      },
    }),
  ]));

  scroll.appendChild(card);
}
