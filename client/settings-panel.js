import {
  CHANNEL_MODES,
  DEFAULT_LIMITS,
  DEFAULT_LLM_PARAMS,
  DEFAULT_WORKSPACE_ID,
  PERMISSION_MODES,
  REASONING_EFFORT_OPTIONS,
  SUBAGENT_MODES,
  THEME_MODES,
  WEB_SEARCH_AUTH_MODES,
  WINDOW_MODES,
  WORKBENCH_VIEW_MODES,
  normalizeLlmParams,
  pickExplicitLlmParams,
} from '../shared/constants.js';
import { createIcon } from './icons.js';
import { estimateTextTokens } from './context-meter.js';
import { BUILTIN_CCV3_CHECKLIST_MARKDOWN } from './prompt-assembler.js';
import {
  cleanAllLocalExtensionData,
  duplicateCustomProfile,
  exportLocalConfigBundle,
  getActiveApiSchemeSummary,
  getProfileApiKey,
  getSettings,
  getWebSearchApiKey,
  importLocalConfigBundle,
  removeCustomProfile,
  setWebSearchApiKey,
  updateSettings,
  upsertCustomProfile,
} from './storage.js';
import {
  getActivePresetName,
  getChatCompletionSettings,
  getMainApi,
  listPresetPromptEntries,
} from './st-bridge.js';

const WINDOW_MODE_NAMES = {
  [WINDOW_MODES.FULLSCREEN]: '全屏',
  [WINDOW_MODES.DRAWER]: '抽屉',
  [WINDOW_MODES.FLOATING]: '浮窗',
};

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'className') node.className = v;
    else if (k === 'textContent') node.textContent = v;
    else if (k === 'checked') node.checked = Boolean(v);
    else if (k === 'disabled') node.disabled = Boolean(v);
    else if (k === 'open') node.open = Boolean(v);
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

function maskOrigin(url) {
  try {
    const u = new URL(String(url || '').trim());
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return String(url || '').trim();
  }
}

function paramInputVal(v) {
  return v === null || v === undefined ? '' : String(v);
}

/**
 * Reusable Level-3 collapsible `<details>` block for optional LLM inference parameters.
 * Strict redline: all 6 params default to empty; empty fields are NEVER sent in requests.
 */
function buildParamsFoldSection({
  foldId = '',
  openFolds = null,
  title = '高级生成参数（默认全留空，不覆盖上游）',
  draftParams,
  onClearAll,
  onSaveInline = null,
}) {
  const explicitCount = Object.keys(pickExplicitLlmParams(draftParams)).length;
  const details = el('details', {
    className: 'lca-fold',
    open: Boolean(foldId && openFolds?.has(foldId)),
    onToggle: (e) => {
      if (!foldId || !openFolds) return;
      if (e.target.open) openFolds.add(foldId);
      else openFolds.delete(foldId);
    },
  });

  const summaryBadge = el('span', {
    className: `lca-pill ${explicitCount > 0 ? 'is-accent' : ''}`,
    textContent: explicitCount > 0 ? `已设 ${explicitCount} 项` : '全部留空',
  });
  details.appendChild(el('summary', { className: 'lca-fold-summary' }, [
    el('span', { textContent: title }),
    summaryBadge,
  ]));

  const body = el('div', { className: 'lca-fold-body' });
  body.appendChild(el('div', {
    className: 'lca-muted',
    style: { marginBottom: '10px' },
    textContent: '以下参数默认全部留空。留空字段绝不会写入请求体，完全交由上游与模型默认策略决定，避免与推理模型冲突。',
  }));

  const grid = el('div', { className: 'lca-param-grid' });

  const numSpecs = [
    ['temperature', 'Temperature', '0', '2', '0.05'],
    ['topP', 'Top P (top_p)', '0', '1', '0.05'],
    ['maxTokens', 'Max Tokens', '1', '131072', '1'],
    ['presencePenalty', 'Presence Penalty', '-2', '2', '0.1'],
    ['frequencyPenalty', 'Frequency Penalty', '-2', '2', '0.1'],
  ];

  const syncBadge = () => {
    const cnt = Object.keys(pickExplicitLlmParams(draftParams)).length;
    summaryBadge.textContent = cnt > 0 ? `已设 ${cnt} 项` : '全部留空';
    summaryBadge.className = `lca-pill ${cnt > 0 ? 'is-accent' : ''}`;
  };

  for (const [key, labelText, min, max, step] of numSpecs) {
    const input = el('input', {
      className: 'lca-input',
      type: 'number',
      min,
      max,
      step,
      placeholder: '留空（不发送）',
      value: paramInputVal(draftParams[key]),
      onInput: (e) => {
        draftParams[key] = e.target.value;
        syncBadge();
      },
    });
    grid.appendChild(el('div', { className: 'lca-field' }, [
      el('label', { textContent: labelText }),
      input,
    ]));
  }

  const effortSelect = el('select', {
    className: 'lca-select',
    onChange: (e) => {
      draftParams.reasoningEffort = e.target.value;
      syncBadge();
    },
  }, REASONING_EFFORT_OPTIONS.map((opt) => el('option', {
    value: opt.value,
    textContent: opt.label,
  })));
  effortSelect.value = draftParams.reasoningEffort || '';

  grid.appendChild(el('div', { className: 'lca-field' }, [
    el('label', { textContent: 'Reasoning Effort' }),
    effortSelect,
  ]));

  body.appendChild(grid);

  const actionRow = el('div', { className: 'lca-row', style: { marginTop: '6px' } });
  if (onSaveInline) {
    actionRow.appendChild(el('button', {
      type: 'button',
      className: 'lca-btn is-sm is-primary',
      textContent: '保存参数',
      onClick: () => onSaveInline(normalizeLlmParams(draftParams)),
    }));
  }
  actionRow.appendChild(el('button', {
    type: 'button',
    className: 'lca-btn is-sm',
    textContent: '一键全部清空恢复默认',
    onClick: () => {
      Object.assign(draftParams, { ...DEFAULT_LLM_PARAMS });
      onClearAll?.();
    },
  }));
  body.appendChild(actionRow);

  details.appendChild(body);
  return details;
}

/**
 * Layered Mobile-First Settings Panel:
 * - Level 1 ('root'): Compact grouped navigation list with live summaries
 * - Level 2: 'api' | 'presets' | 'ui' | 'agent' | 'storage' | 'uninstall'
 * - Level 3: 'api-editor' (multi-profile editor + fetch /models picker) & collapsible `<details>` advanced params
 */
export function renderSettingsPanel(container, {
  apiClient = null,
  health = null,
  getHealth = null,
  onRecheckHealth = null,
  onStartSmartUpdateSession = null,
  initialSubpage = 'root',
  diagnostics = null,
  buildDiagnosticBundle = null,
  onSettingsChanged,
  onResetOrb,
  onReopenOnboarding,
  onBackHome,
  onBackToChat,
}) {
  let subPage = initialSubpage || 'root'; // 'root' | 'api' | 'api-editor' | 'presets' | 'tw' | 'ui' | 'agent' | 'subagent-search' | 'storage' | 'uninstall'
  let statusBanner = '';
  let statusIsError = false;
  let includeParseSnippet = false;
  let presetFilter = '';
  let confirmDeleteProfileId = '';
  let armedBrowserClean = false;

  // TW dual-track update state (moved cleanly from Home into Settings)
  let twBusy = false;
  let twActionMsg = '';
  let twActionErr = false;
  let twSmartStaged = null;
  let showSmartConfirmModal = false;

  // Draft state for Level 3 API Scheme Editor
  let editorDraft = null;
  let fetchedModels = [];
  let modelSearch = '';
  let fetchingModels = false;
  let fetchModelsMsg = '';
  let fetchModelsErr = false;
  let showApiKeyPlain = false;
  let destroyed = false;
  let activeFetchCtrl = null;

  // Draft state for ST built-in optional params
  let stParamsDraft = { ...normalizeLlmParams(getSettings().stParams) };
  // Draft state for Phase 3 Web Search config (API Key stays ONLY in browser localStorage!)
  let webSearchDraft = null;
  let showSearchKeyPlain = false;
  let customPromptDraft = null;
  const openFolds = new Set();

  // Persistent scroll container so same-page actions NEVER jump scroll back to top
  container.innerHTML = '';
  const scrollEl = el('div', { className: 'lca-scroll' });
  container.appendChild(scrollEl);

  const handleBackExit = () => {
    if (onBackHome) onBackHome();
    else onBackToChat?.();
  };

  function notifyChange(msg = '', isError = false, { resetScroll = false } = {}) {
    statusBanner = msg;
    statusIsError = isError;
    onSettingsChanged?.();
    render({ resetScroll });
  }

  function navigateTo(nextPage) {
    const changed = nextPage !== subPage;
    if (changed && activeFetchCtrl) {
      activeFetchCtrl.abort('NAVIGATED');
      activeFetchCtrl = null;
      fetchingModels = false;
    }
    subPage = nextPage;
    statusBanner = '';
    statusIsError = false;
    confirmDeleteProfileId = '';
    armedBrowserClean = false;
    if (nextPage === 'api') {
      stParamsDraft = { ...normalizeLlmParams(getSettings().stParams) };
    }
    if (nextPage === 'agent') {
      customPromptDraft = getSettings().customSystemPrompt || '';
    }
    if (nextPage === 'subagent-search') {
      const ws = getSettings().webSearch || {};
      webSearchDraft = {
        enabled: Boolean(ws.enabled),
        endpointUrl: ws.endpointUrl || '',
        method: ws.method || 'POST',
        authMode: ws.authMode || WEB_SEARCH_AUTH_MODES.BEARER,
        queryParam: ws.queryParam || 'q',
        maxResults: ws.maxResults || DEFAULT_LIMITS.WEB_SEARCH_DEFAULT_RESULTS,
        apiKey: getWebSearchApiKey(),
      };
      showSearchKeyPlain = false;
    }
    render({ resetScroll: changed });
  }

  function openProfileEditor(profile = null) {
    editorDraft = {
      id: profile?.id || '',
      name: profile?.name || '',
      baseUrl: profile?.baseUrl || '',
      model: profile?.model || '',
      apiKey: profile?.id ? getProfileApiKey(profile.id) : '',
      params: { ...normalizeLlmParams(profile?.params) },
    };
    fetchedModels = Array.isArray(profile?.fetchedModelsCache)
      ? profile.fetchedModelsCache.map((id) => ({ id, label: id }))
      : [];
    modelSearch = '';
    fetchingModels = false;
    fetchModelsMsg = fetchedModels.length > 0 ? `已载入上次缓存的 ${fetchedModels.length} 个模型，可点击重新拉取。` : '';
    fetchModelsErr = false;
    showApiKeyPlain = false;
    navigateTo('api-editor');
  }

  function currentHealth() {
    return (typeof getHealth === 'function' ? getHealth() : null) || health;
  }

  function makeSubHeader(title, { backLabel = '返回设置', onBack = () => navigateTo('root'), rightBadge = null } = {}) {
    return el('div', { className: 'lca-subpage-bar' }, [
      el('button', {
        type: 'button',
        className: 'lca-mini-icon-btn',
        title: backLabel,
        'aria-label': backLabel,
        onClick: onBack,
      }, [createIcon('chevronLeft')]),
      el('strong', { className: 'lca-subpage-title', textContent: title }),
      rightBadge,
    ]);
  }

  function renderRootMenu(scroll, settings) {
    const scheme = getActiveApiSchemeSummary();
    const h = currentHealth();
    const tw = h?.twWorkspace || {};
    const twInstalled = Boolean(tw.installed);
    const counts = diagnostics?.getCounts?.() || { requests: 0, tools: 0, errors: 0 };
    const totalDiag = counts.requests + counts.tools + counts.errors;

    scroll.appendChild(makeSubHeader('插件设置', {
      backLabel: '返回首页',
      onBack: handleBackExit,
      rightBadge: el('span', { className: 'lca-pill', textContent: '层级收纳' }),
    }));

    if (statusBanner) {
      scroll.appendChild(el('div', {
        className: `lca-callout ${statusIsError ? 'is-danger' : 'is-info'}`,
        textContent: statusBanner,
      }));
    }

    const enabledEntries = [
      settings.entries.orb ? '悬浮球' : null,
      settings.entries.topbar ? '顶栏' : null,
      settings.entries.extensionMenu ? '扩展菜单' : null,
    ].filter(Boolean).join('/');

    const menuItems = [
      {
        id: 'api',
        icon: 'key',
        title: 'API 与模型方案',
        desc: scheme.isCustom
          ? `自定义：${scheme.name} · ${scheme.model}${scheme.explicitParamCount > 0 ? ` · ${scheme.explicitParamCount} 项参数` : ''}`
          : `酒馆同款 (${scheme.model})${scheme.explicitParamCount > 0 ? ` · ${scheme.explicitParamCount} 项覆盖` : ' · 参数默认留空'}`,
        badge: `${settings.customProfiles.length + 1} 方案`,
        badgeCls: scheme.isCustom ? 'is-ok' : 'is-accent',
      },
      {
        id: 'presets',
        icon: 'shieldCheck',
        title: '预设破限条目',
        desc: '仅勾选破限条目，勿勾选写作/RP；拦截类破限插件默认自动穿透',
        badge: `已选 ${settings.selectedPresetPromptIds.length} 项`,
        badgeCls: settings.selectedPresetPromptIds.length > 0 ? 'is-ok' : '',
      },
      {
        id: 'tw',
        icon: 'rocket',
        title: 'TW 官方工作区与双轨更新',
        desc: twInstalled
          ? `已安装 ${tw.skillCount || 0} 项技能 · 轨道 1 (0 Token) / 轨道 2 (Agent 迁移)`
          : '直连官方 LiarMTTT/TavernWeave 纯 JS 异步拉取（0 Token）',
        badge: twInstalled ? (tw.frontDoorVersion ? `v${tw.frontDoorVersion}` : '已就绪') : '待拉取',
        badgeCls: twInstalled ? 'is-ok' : 'is-warn',
      },
      {
        id: 'subagent-search',
        icon: 'cpu',
        title: '子代理模型池与联网搜索',
        desc: (() => {
          const subMode = settings.subagent?.mode || SUBAGENT_MODES.FOLLOW_MAIN;
          const subLabel = subMode === SUBAGENT_MODES.MODEL_POOL
            ? `模型池 (${settings.subagent?.pool?.length || 0})`
            : (subMode === SUBAGENT_MODES.FIXED_PROFILE ? '固定指定方案' : '跟随主模型');
          const searchLabel = settings.webSearch?.enabled ? '搜索已开启' : '搜索默认关闭';
          return `子代理：${subLabel} · ${searchLabel}`;
        })(),
        badge: settings.webSearch?.enabled ? '搜索开' : '0搜索出网',
        badgeCls: settings.webSearch?.enabled ? 'is-ok' : '',
      },
      {
        id: 'ui',
        icon: 'layout',
        title: '主题、入口与窗口',
        desc: `${settings.theme === THEME_MODES.DARK ? '夜间模式' : '日间浅色默认'} · 入口：${enabledEntries || '无'}`,
        badge: WINDOW_MODE_NAMES[settings.windowMode] || '全屏',
        badgeCls: '',
      },
      {
        id: 'agent',
        icon: 'sliders',
        title: 'Agent 读写权限与限额',
        desc: settings.permissionMode === PERMISSION_MODES.READ_ONLY
          ? '纯只读问答（完全禁写）'
          : (settings.permissionMode === PERMISSION_MODES.STRICT ? '严格确认模式' : '工作区自动放行 + 酒馆回写强确认'),
        badge: `${settings.maxSteps} 步 · 并发 ${settings.customConcurrency}`,
        badgeCls: settings.permissionMode === PERMISSION_MODES.READ_ONLY ? 'is-accent' : '',
      },
      {
        id: 'storage',
        icon: 'hardDrive',
        title: '存储位置、备份与排错诊断',
        desc: '方案 1A 固定只读路径 · 双导出彻底分家',
        badge: `诊断 ${totalDiag} 条`,
        badgeCls: 'is-accent',
      },
      {
        id: 'uninstall',
        icon: 'trash',
        title: '彻底卸载与缓存擦除',
        desc: '一键防误伤卸载脚本 · 擦除本机浏览器 Key 与缓存',
        badge: '安全清理',
        badgeCls: 'is-danger',
      },
    ];

    const list = el('div', { className: 'lca-menu-list' });
    for (const item of menuItems) {
      list.appendChild(el('button', {
        type: 'button',
        className: 'lca-menu-item',
        onClick: () => navigateTo(item.id),
      }, [
        el('span', { className: 'lca-menu-item-icon' }, [createIcon(item.icon)]),
        el('div', { className: 'lca-menu-item-body' }, [
          el('div', { className: 'lca-menu-item-top' }, [
            el('span', { className: 'lca-menu-item-title', textContent: item.title }),
            el('span', { className: `lca-pill ${item.badgeCls}`, textContent: item.badge }),
          ]),
          el('div', { className: 'lca-menu-item-desc', textContent: item.desc }),
        ]),
        el('span', { className: 'lca-menu-chevron' }, [createIcon('chevronRight')]),
      ]));
    }
    scroll.appendChild(list);

    scroll.appendChild(el('div', { className: 'lca-card', style: { marginTop: '12px' } }, [
      el('div', { className: 'lca-row', style: { justifyContent: 'space-between' } }, [
        el('span', { className: 'lca-muted', textContent: '零遥测、零上传、Key 仅存浏览器本地' }),
        el('button', {
          type: 'button',
          className: 'lca-btn is-sm',
          textContent: '重看 3 步引导',
          onClick: () => onReopenOnboarding?.(),
        }),
      ]),
    ]));
  }

  function renderApiSubPage(scroll, settings) {
    const mainApi = getMainApi();
    const oai = getChatCompletionSettings();
    const activePresetName = getActivePresetName();
    const isStActive = settings.channel !== CHANNEL_MODES.CUSTOM;

    scroll.appendChild(makeSubHeader('API 与模型方案', {
      rightBadge: el('span', {
        className: `lca-pill ${isStActive ? 'is-accent' : 'is-ok'}`,
        textContent: isStActive ? '酒馆同款' : '自定义独立',
      }),
    }));

    if (statusBanner) {
      scroll.appendChild(el('div', {
        className: `lca-callout ${statusIsError ? 'is-danger' : 'is-info'}`,
        textContent: statusBanner,
      }));
    }

    // Built-in Scheme: Reuse SillyTavern API
    const stSource = oai?.chat_completion_source || '未检测到';
    const stOk = !mainApi || mainApi === 'openai';
    const stCard = el('div', { className: `lca-card lca-scheme-card ${isStActive ? 'is-active' : ''}` });
    stCard.appendChild(el('div', { className: 'lca-card-title' }, [
      el('span', { textContent: '内置方案 · 复用酒馆同款 API' }),
      isStActive
        ? el('span', { className: 'lca-pill is-accent', textContent: '当前启用' })
        : el('button', {
            type: 'button',
            className: 'lca-btn is-sm is-primary',
            textContent: '切换启用',
            onClick: () => {
              updateSettings({ channel: CHANNEL_MODES.ST });
              notifyChange('已切换至「复用酒馆同款 API」。');
            },
          }),
    ]));

    stCard.appendChild(el('div', {
      className: `lca-callout ${stOk ? 'is-info' : 'is-warn'}`,
      textContent: stOk
        ? `当前来源：${stSource}｜预设：${activePresetName || '未命名'}。经浏览器直发同源接口，天然穿透静态破限与已装破限插件，100% 不碰主聊天。`
        : `注意：当前酒馆主 API 为 "${mainApi}"（非 Chat Completion）。请切回 Chat Completion，或启用下方自定义独立 API 方案。`,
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
            notifyChange('已清除酒馆通道局部模型覆写，恢复跟随酒馆当前模型。');
          },
        }),
      ]));
    }

    // Level 3 collapsible optional params for ST scheme
    stCard.appendChild(buildParamsFoldSection({
      foldId: 'st-params',
      openFolds,
      title: '高级生成参数（默认全留空，不覆盖酒馆/上游）',
      draftParams: stParamsDraft,
      onSaveInline: (normalized) => {
        stParamsDraft = { ...normalized };
        updateSettings({ stParams: normalized });
        notifyChange('已保存「复用酒馆同款」的可选生成参数（留空项绝不发送）。');
      },
      onClearAll: () => {
        stParamsDraft = { ...DEFAULT_LLM_PARAMS };
        updateSettings({ stParams: { ...DEFAULT_LLM_PARAMS } });
        notifyChange('已清空全部可选生成参数，恢复全默认不覆盖。');
      },
    }));
    scroll.appendChild(stCard);

    // Custom Independent API Schemes Card
    const customCard = el('div', { className: 'lca-card' });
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
      textContent: '所有 API Key 仅存当前浏览器 localStorage，服务端零落盘、零日志；拉取模型与推理请求仅在单次请求内存中透传、用完即弃。',
    }));

    if (settings.customProfiles.length === 0) {
      customCard.appendChild(el('div', {
        className: 'lca-empty-inline',
        textContent: '尚未保存自定义 API 方案，点击右上角「+ 新建方案」即可添加（支持一键拉取上游模型列表）。',
      }));
    } else {
      const listEl = el('div', { className: 'lca-session-list' });
      for (const prof of settings.customProfiles) {
        const isActive = !isStActive && prof.id === settings.activeCustomProfileId;
        const hasKey = Boolean(getProfileApiKey(prof.id));
        const paramCnt = Object.keys(pickExplicitLlmParams(prof.params)).length;
        const isConfirmDel = confirmDeleteProfileId === prof.id;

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
                    notifyChange(`已切换启用方案「${prof.name}」。`);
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
                  confirmDeleteProfileId = prof.id;
                  render();
                  return;
                }
                const wasActive = !isStActive && settings.activeCustomProfileId === prof.id;
                removeCustomProfile(prof.id);
                confirmDeleteProfileId = '';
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

  function renderApiEditorSubPage(scroll) {
    if (!editorDraft) {
      navigateTo('api');
      return;
    }

    const isEditing = Boolean(editorDraft.id);
    scroll.appendChild(makeSubHeader(isEditing ? `编辑方案 · ${editorDraft.name}` : '新建自定义 API 方案', {
      backLabel: '‹ 返回方案列表',
      onBack: () => navigateTo('api'),
      rightBadge: el('span', { className: 'lca-pill', textContent: 'OpenAI 兼容' }),
    }));

    if (statusBanner) {
      scroll.appendChild(el('div', {
        className: `lca-callout ${statusIsError ? 'is-danger' : 'is-info'}`,
        textContent: statusBanner,
      }));
    }

    const card = el('div', { className: 'lca-card' });

    const nameInput = el('input', {
      className: 'lca-input',
      placeholder: '如：DeepSeek / Claude 反代 / OpenRouter',
      value: editorDraft.name,
      onInput: (e) => { editorDraft.name = e.target.value; },
    });

    const urlInput = el('input', {
      className: 'lca-input',
      placeholder: 'https://api.example.com/v1',
      value: editorDraft.baseUrl,
      onInput: (e) => { editorDraft.baseUrl = e.target.value; },
    });

    const keyInput = el('input', {
      className: 'lca-input',
      type: showApiKeyPlain ? 'text' : 'password',
      autocomplete: 'off',
      placeholder: 'sk-...（仅存本机浏览器 localStorage，零服务端落盘）',
      value: editorDraft.apiKey,
      onInput: (e) => { editorDraft.apiKey = e.target.value; },
    });

    const modelInput = el('input', {
      className: 'lca-input',
      placeholder: '手填模型名，或点击下方「拉取模型列表」点选',
      value: editorDraft.model,
      onInput: (e) => { editorDraft.model = e.target.value; },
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
      textContent: showApiKeyPlain ? '隐藏' : '显示',
      onClick: () => {
        showApiKeyPlain = !showApiKeyPlain;
        keyInput.type = showApiKeyPlain ? 'text' : 'password';
        toggleKeyBtn.textContent = showApiKeyPlain ? '隐藏' : '显示';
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
      if (fetchModelsMsg) {
        fetchStatusSlot.appendChild(el('div', {
          className: `lca-callout ${fetchModelsErr ? 'is-warn' : 'is-info'}`,
          textContent: fetchModelsMsg,
        }));
      }

      pickerSlot.innerHTML = '';
      if (fetchedModels.length === 0) return;

      const pickerBox = el('div', { className: 'lca-model-picker' });
      const modelListEl = el('div', { className: 'lca-model-list' });

      const renderModelListOnly = (targetEl) => {
        targetEl.innerHTML = '';
        const q = modelSearch.trim().toLowerCase();
        const matched = q
          ? fetchedModels.filter((m) => m.id.toLowerCase().includes(q) || (m.label || '').toLowerCase().includes(q))
          : fetchedModels;

        if (matched.length === 0) {
          targetEl.appendChild(el('div', { className: 'lca-muted', style: { padding: '8px' }, textContent: '无匹配模型，可直接在上框手动填写。' }));
          return;
        }

        for (const m of matched.slice(0, 120)) {
          const selected = editorDraft.model.trim() === m.id;
          targetEl.appendChild(el('button', {
            type: 'button',
            className: `lca-model-option ${selected ? 'is-selected' : ''}`,
            onClick: () => {
              editorDraft.model = m.id;
              modelInput.value = m.id;
              if (!editorDraft.name.trim()) {
                editorDraft.name = m.id.slice(0, 40);
                nameInput.value = editorDraft.name;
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
        placeholder: `搜索筛选模型（共 ${fetchedModels.length} 个）...`,
        value: modelSearch,
        onInput: (e) => {
          modelSearch = e.target.value;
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
      disabled: fetchingModels || !apiClient?.fetchCustomModels,
      textContent: fetchingModels ? '拉取中...' : '一键拉取模型列表',
      onClick: async () => {
        const baseUrl = editorDraft.baseUrl.trim();
        if (!baseUrl) {
          fetchModelsMsg = '请先填写 Base URL 再拉取模型列表。';
          fetchModelsErr = true;
          renderFetchStatusAndPicker();
          return;
        }
        fetchingModels = true;
        fetchModelsMsg = '';
        fetchModelsErr = false;
        activeFetchCtrl?.abort('REPLACED');
        const ctrl = new AbortController();
        activeFetchCtrl = ctrl;
        fetchBtn.disabled = true;
        fetchBtn.textContent = '拉取中...';
        renderFetchStatusAndPicker();
        try {
          const resp = await apiClient.fetchCustomModels({
            baseUrl,
            apiKey: editorDraft.apiKey,
          }, ctrl.signal);
          if (destroyed || activeFetchCtrl !== ctrl) return;
          fetchedModels = Array.isArray(resp?.models) ? resp.models : [];
          if (fetchedModels.length === 0) {
            fetchModelsMsg = '上游未返回任何模型条目，请直接在上方手动输入模型名。';
            fetchModelsErr = true;
          } else {
            fetchModelsMsg = `已拉取 ${fetchedModels.length} 个模型，可在下方搜索点击填入（上方输入框仍支持手填）。`;
            fetchModelsErr = false;
          }
        } catch (err) {
          if (destroyed || activeFetchCtrl !== ctrl || err?.name === 'AbortError') return;
          fetchModelsMsg = `${err?.message || '拉取模型列表失败'}（可继续在上方手动输入模型名）`;
          fetchModelsErr = true;
        } finally {
          if (activeFetchCtrl === ctrl) {
            activeFetchCtrl = null;
            fetchingModels = false;
            if (!destroyed && subPage === 'api-editor') {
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
      openFolds,
      title: '高级生成参数（默认全留空，不覆盖上游）',
      draftParams: editorDraft.params,
      onClearAll: () => {
        editorDraft.params = { ...DEFAULT_LLM_PARAMS };
        render();
      },
    }));

    const saveProfile = ({ activate }) => {
      const baseUrl = editorDraft.baseUrl.trim();
      const model = editorDraft.model.trim();
      if (!baseUrl || !model) {
        statusBanner = '请至少填写 Base URL 和模型名。';
        statusIsError = true;
        render();
        return;
      }
      try {
        const parsedUrl = new URL(baseUrl);
        if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
          throw new Error('bad protocol');
        }
      } catch {
        statusBanner = 'Base URL 格式无效，必须以 http:// 或 https:// 开头。';
        statusIsError = true;
        render();
        return;
      }
      const saved = upsertCustomProfile({
        id: editorDraft.id || undefined,
        name: editorDraft.name.trim() || model.slice(0, 40),
        baseUrl,
        model,
        apiKey: editorDraft.apiKey,
        fetchedModelsCache: fetchedModels.map((m) => m.id),
        params: normalizeLlmParams(editorDraft.params),
      });
      if (activate) {
        updateSettings({
          channel: CHANNEL_MODES.CUSTOM,
          activeCustomProfileId: saved.id,
        });
      }
      editorDraft = null;
      subPage = 'api';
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
          editorDraft = null;
          navigateTo('api');
        },
      }),
    ]));

    scroll.appendChild(card);
  }

  function renderPresetsSubPage(scroll, settings) {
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
      rightBadge: selectedBadge,
    }));

    if (statusBanner) {
      scroll.appendChild(el('div', { className: 'lca-callout is-info', textContent: statusBanner }));
    }

    const card = el('div', { className: 'lca-card' });
    card.appendChild(el('div', {
      className: 'lca-callout is-warn',
      textContent: '重要提醒：如果启用了酒馆预设，请只勾选「破限」相关条目，不要勾选写作风格、角色扮演（RP）或文风条目，避免串戏与浪费 Token。',
    }));
    card.appendChild(el('div', {
      className: 'lca-muted',
      style: { marginBottom: '10px' },
      textContent: '兼容说明：双马尾等请求拦截类破限 / 上下文接管插件在「复用酒馆同款 API」时会自动穿透生效，无需在此列举或勾选（如需停用请在酒馆原插件中关闭）。',
    }));

    const listHost = el('div');
    const getFilteredEntries = () => {
      const q = presetFilter.trim().toLowerCase();
      return q
        ? presetEntries.filter((e) => e.name.toLowerCase().includes(q) || e.identifier.toLowerCase().includes(q))
        : presetEntries;
    };

    const selectAllBtn = el('button', {
      type: 'button',
      className: 'lca-btn is-sm',
      textContent: presetFilter.trim() ? '全选当前' : '全选',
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
      selectAllBtn.textContent = presetFilter.trim() ? '全选当前' : '全选';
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
      value: presetFilter,
      onInput: (e) => {
        presetFilter = e.target.value;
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

  function renderTwSubPage(scroll, settings) {
    const h = currentHealth();
    const connected = Boolean(h?.ok);
    const tw = h?.twWorkspace || {};
    const twInstalled = Boolean(tw.installed);
    const pyOk = Boolean(h?.python3?.available);
    const activeWs = settings.activeWorkspaceId || DEFAULT_WORKSPACE_ID;

    scroll.appendChild(makeSubHeader('TW 官方工作区与双轨更新', {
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
      twActionMsg
        ? el('div', {
            className: `lca-callout ${twActionErr ? 'is-danger' : 'is-info'}`,
            textContent: twActionMsg,
          })
        : null,
      el('div', { className: 'lca-row', style: { marginBottom: '10px' } }, [
        el('button', {
          type: 'button',
          className: 'lca-btn is-sm is-primary',
          disabled: !connected || twBusy || !apiClient?.directUpdateTw,
          textContent: twBusy
            ? '正在直连官方拉取...'
            : (twInstalled ? '轨道 1 · 直接拉取更新（0 Token）' : '一键拉取官方 TW（0 Token）'),
          onClick: async () => {
            twBusy = true;
            twActionMsg = '';
            twActionErr = false;
            activeFetchCtrl?.abort('REPLACED');
            const ctrl = new AbortController();
            activeFetchCtrl = ctrl;
            render();
            try {
              const res = await apiClient.directUpdateTw(ctrl.signal);
              if (destroyed || activeFetchCtrl !== ctrl) return;
              twActionMsg = `直接拉取成功！已解包 ${res.extractedCount} 个文件（${res.status?.skillCount || 0} 个技能${res.version ? `，v${res.version}` : ''}），已通过自检且保留了你的自定义区块。`;
              twActionErr = false;
              await onRecheckHealth?.();
              if (destroyed) return;
            } catch (err) {
              if (destroyed || err?.name === 'AbortError') return;
              twActionMsg = `直接拉取失败：${err.message}`;
              twActionErr = true;
            } finally {
              if (activeFetchCtrl === ctrl) activeFetchCtrl = null;
              twBusy = false;
              if (!destroyed) render();
            }
          },
        }),
        el('button', {
          type: 'button',
          className: 'lca-btn is-sm',
          disabled: !connected || twBusy || !apiClient?.stageSmartUpdateTw,
          textContent: '轨道 2 · Agent 智能更新（耗 Token）',
          onClick: () => {
            showSmartConfirmModal = true;
            render();
          },
        }),
        tw.backupAvailable
          ? el('button', {
              type: 'button',
              className: 'lca-btn is-sm',
              disabled: !connected || twBusy || !apiClient?.rollbackTw,
              textContent: '从备份回滚',
              onClick: async () => {
                twBusy = true;
                render();
                try {
                  const res = await apiClient.rollbackTw();
                  if (destroyed) return;
                  twActionMsg = `已从 .tw-backup 回滚 TW 工作区（版本：${res.status?.frontDoorVersion || '已恢复'}）。`;
                  twActionErr = false;
                  await onRecheckHealth?.();
                  if (destroyed) return;
                } catch (err) {
                  if (destroyed) return;
                  twActionMsg = `回滚失败：${err.message}`;
                  twActionErr = true;
                } finally {
                  twBusy = false;
                  if (!destroyed) render();
                }
              },
            })
          : null,
      ]),
      (twSmartStaged || tw.stagingAvailable)
        ? el('div', { className: 'lca-callout is-warn' }, [
            el('div', {
              style: { fontWeight: '500', marginBottom: '6px' },
              textContent: twSmartStaged
                ? `隔离暂存新版已就绪（${twSmartStaged.currentVersion || '未安装'} → ${twSmartStaged.incomingVersion || '最新'}：+${twSmartStaged.summary?.addedCount || 0} / ~${twSmartStaged.summary?.modifiedCount || 0} / -${twSmartStaged.summary?.removedCount || 0}）`
                : '检测到已拉取的隔离暂存新版（tw-staging/），可继续应用或发起迁移会话。',
            }),
            el('div', { className: 'lca-row' }, [
              twSmartStaged && onStartSmartUpdateSession
                ? el('button', {
                    type: 'button',
                    className: 'lca-btn is-sm is-primary',
                    textContent: '发起一次性迁移会话（耗 Token）',
                    onClick: () => {
                      onStartSmartUpdateSession({
                        workspaceId: activeWs,
                        title: `TW 智能更新 ${twSmartStaged.incomingVersion || ''}`.trim(),
                        initialPrompt: twSmartStaged.suggestedPrompt,
                      });
                    },
                  })
                : null,
              el('button', {
                type: 'button',
                className: `lca-btn is-sm ${twSmartStaged ? '' : 'is-primary'}`,
                disabled: twBusy,
                textContent: '直接应用暂存新版（0 Token）',
                onClick: async () => {
                  twBusy = true;
                  render();
                  try {
                    const res = await apiClient.applySmartUpdateTw();
                    if (destroyed) return;
                    twSmartStaged = null;
                    twActionMsg = `已将暂存新版应用到 TW 工作区（v${res.version || '最新'}）并通过自检。`;
                    twActionErr = false;
                    await onRecheckHealth?.();
                    if (destroyed) return;
                  } catch (err) {
                    if (destroyed) return;
                    twActionMsg = `应用暂存失败：${err.message}`;
                    twActionErr = true;
                  } finally {
                    twBusy = false;
                    if (!destroyed) render();
                  }
                },
              }),
            ]),
          ])
        : null,
      el('div', {
        className: 'lca-muted',
        textContent:
          '直连官方 LiarMTTT/TavernWeave（PolyForm Noncommercial License 1.0.0），零内嵌原文件，绝不触碰 cards/ 与 .sessions/。轨道 1 默认 0 Token 含备份与自检自动回滚；Termux 如需完整 Python tw_card.py 可选运行 pkg install python。',
      }),
    ]);
    scroll.appendChild(twCard);

    if (showSmartConfirmModal) {
      const overlay = el('div', { className: 'lca-confirm-modal' }, [
        el('div', { className: 'lca-confirm-dialog' }, [
          el('div', { className: 'lca-card-title' }, [
            el('span', { textContent: '确认启动 · TW Agent 智能更新' }),
            el('span', { className: 'lca-pill is-warn', textContent: '会消耗 Token' }),
          ]),
          el('div', {
            className: 'lca-callout is-warn',
            textContent:
              '醒目提醒：轨道 2「Agent 智能更新」会将官方新版 TW 拉取到隔离暂存目录，并允许你发起独立一次性 Agent 迁移会话，该过程会消耗你当前已配置 API 的 Token。日常常规更新推荐使用免费的「轨道 1 · 0 Token 直接拉取」。',
          }),
          el('div', { className: 'lca-row', style: { justifyContent: 'flex-end', marginTop: '12px' } }, [
            el('button', {
              type: 'button',
              className: 'lca-btn is-sm',
              textContent: '取消',
              onClick: () => {
                showSmartConfirmModal = false;
                render();
              },
            }),
            el('button', {
              type: 'button',
              className: 'lca-btn is-sm is-primary',
              disabled: twBusy,
              textContent: '确认拉取至隔离暂存目录',
              onClick: async () => {
                showSmartConfirmModal = false;
                twBusy = true;
                twActionMsg = '';
                twActionErr = false;
                activeFetchCtrl?.abort('REPLACED');
                const ctrl = new AbortController();
                activeFetchCtrl = ctrl;
                render();
                try {
                  twSmartStaged = await apiClient.stageSmartUpdateTw(ctrl.signal);
                  if (destroyed || activeFetchCtrl !== ctrl) return;
                  twActionMsg = '已将官方新版 TW 拉取到隔离暂存目录（不影响现有工作区），请选择发起迁移会话或直接应用。';
                  twActionErr = false;
                  await onRecheckHealth?.();
                  if (destroyed) return;
                } catch (err) {
                  if (destroyed || err?.name === 'AbortError') return;
                  twActionMsg = `拉取暂存失败：${err.message}`;
                  twActionErr = true;
                } finally {
                  if (activeFetchCtrl === ctrl) activeFetchCtrl = null;
                  twBusy = false;
                  if (!destroyed) render();
                }
              },
            }),
          ]),
        ]),
      ]);
      scroll.appendChild(overlay);
    }
  }

  function renderUiSubPage(scroll, settings) {
    scroll.appendChild(makeSubHeader('主题、入口与窗口'));
    if (statusBanner) {
      scroll.appendChild(el('div', { className: 'lca-callout is-info', textContent: statusBanner }));
    }

    const themeSelect = el('select', {
      className: 'lca-select',
      onChange: (e) => {
        updateSettings({ theme: e.target.value });
        notifyChange(e.target.value === THEME_MODES.DARK ? '已切换至夜间深色模式。' : '已切换至日间极简浅色模式。');
      },
    }, [
      el('option', { value: THEME_MODES.LIGHT, textContent: '日间极简浅色（Antigravity 默认）' }),
      el('option', { value: THEME_MODES.DARK, textContent: '夜间深色模式' }),
    ]);
    themeSelect.value = settings.theme === THEME_MODES.DARK ? THEME_MODES.DARK : THEME_MODES.LIGHT;

    const card = el('div', { className: 'lca-card' });
    card.appendChild(el('div', { className: 'lca-field' }, [
      el('label', { textContent: '界面日间 / 夜间主题（也可在顶栏右上角一键切换）' }),
      themeSelect,
    ]));
    card.appendChild(el('div', { className: 'lca-card-title', style: { marginTop: '12px' }, textContent: '启动入口开关' }));

    const entryItems = [
      ['orb', '可拖吸边悬浮球（空闲半透明）'],
      ['topbar', '酒馆顶栏快捷按钮'],
      ['extensionMenu', '酒馆扩展菜单（魔棒区）入口'],
    ];
    for (const [key, labelText] of entryItems) {
      card.appendChild(el('label', { className: 'lca-check-item', style: { marginBottom: '6px' } }, [
        el('input', {
          type: 'checkbox',
          checked: Boolean(settings.entries[key]),
          onChange: (e) => {
            updateSettings({ entries: { ...getSettings().entries, [key]: e.target.checked } });
            notifyChange('入口显示设置已更新。');
          },
        }),
        el('span', { textContent: labelText }),
      ]));
    }

    const windowSelect = el('select', {
      className: 'lca-select',
      onChange: (e) => {
        updateSettings({ windowMode: e.target.value });
        notifyChange('窗口形态已切换。');
      },
    }, [
      el('option', { value: WINDOW_MODES.FULLSCREEN, textContent: '全屏工作台（手机推荐，防误触）' }),
      el('option', { value: WINDOW_MODES.DRAWER, textContent: '半屏 / 侧边抽屉（边玩边改）' }),
      el('option', { value: WINDOW_MODES.FLOATING, textContent: '可拖动浮窗（平板 / 电脑宽屏）' }),
    ]);
    windowSelect.value = settings.windowMode;

    card.appendChild(el('div', { className: 'lca-field', style: { marginTop: '12px' } }, [
      el('label', { textContent: '默认窗口形态' }),
      windowSelect,
    ]));

    card.appendChild(el('label', { className: 'lca-check-item', style: { marginBottom: '10px' } }, [
      el('input', {
        type: 'checkbox',
        checked: settings.workbenchViewMode === WORKBENCH_VIEW_MODES.IDE,
        onChange: (e) => {
          updateSettings({
            workbenchViewMode: e.target.checked ? WORKBENCH_VIEW_MODES.IDE : WORKBENCH_VIEW_MODES.CHAT,
          });
          notifyChange(e.target.checked ? '默认对话视图已设为 IDE 模式。' : '默认对话视图已设为纯粹对话模式（手机推荐）。');
        },
      }),
      el('span', { textContent: '进入写卡时默认打开 IDE 视图（手机端推荐保持关闭即纯对话模式）' }),
    ]));

    card.appendChild(el('label', { className: 'lca-check-item', style: { marginBottom: '10px' } }, [
      el('input', {
        type: 'checkbox',
        checked: Boolean(settings.sidebarCollapsed),
        onChange: (e) => {
          updateSettings({ sidebarCollapsed: e.target.checked });
          notifyChange('宽屏侧栏默认状态已更新。');
        },
      }),
      el('span', { textContent: '宽屏模式（≥860px）默认折叠 AGY 左侧边栏' }),
    ]));

    card.appendChild(el('div', { className: 'lca-row' }, [
      el('button', {
        type: 'button',
        className: 'lca-btn is-sm',
        textContent: '重置悬浮球位置',
        onClick: () => {
          onResetOrb?.();
          notifyChange('悬浮球已重置到默认右侧位置。');
        },
      }),
    ]));

    scroll.appendChild(card);
  }

  function renderAgentSubPage(scroll, settings) {
    scroll.appendChild(makeSubHeader('Agent 权限与运行限额'));
    if (statusBanner) {
      scroll.appendChild(el('div', { className: 'lca-callout is-info', textContent: statusBanner }));
    }

    const card = el('div', { className: 'lca-card' });

    const permSelect = el('select', {
      className: 'lca-select',
      onChange: (e) => {
        updateSettings({ permissionMode: e.target.value });
        notifyChange('工具执行权限策略已更新。');
      },
    }, [
      el('option', { value: PERMISSION_MODES.WORKSPACE_AUTO, textContent: '工作区自动放行 + 酒馆回写强确认（推荐，默认）' }),
      el('option', { value: PERMISSION_MODES.STRICT, textContent: '严格模式（每次写/改文件或跑校验均弹窗确认）' }),
      el('option', { value: PERMISSION_MODES.READ_ONLY, textContent: '纯只读问答（完全禁写，屏蔽 write_file / edit_file / run_tw_card）' }),
    ]);
    permSelect.value = settings.permissionMode;

    const stepsInput = el('input', {
      className: 'lca-input',
      type: 'number',
      min: String(DEFAULT_LIMITS.MIN_AGENT_STEPS),
      max: String(DEFAULT_LIMITS.MAX_ALLOWED_AGENT_STEPS),
      value: String(settings.maxSteps || DEFAULT_LIMITS.MAX_AGENT_STEPS),
      onChange: (e) => {
        const clamped = Math.max(
          DEFAULT_LIMITS.MIN_AGENT_STEPS,
          Math.min(DEFAULT_LIMITS.MAX_ALLOWED_AGENT_STEPS, Number(e.target.value) || DEFAULT_LIMITS.MAX_AGENT_STEPS),
        );
        updateSettings({ maxSteps: clamped });
        notifyChange(`单次任务最大工具步数已设为 ${clamped} 步。`);
      },
    });

    const concInput = el('input', {
      className: 'lca-input',
      type: 'number',
      min: '1',
      max: String(DEFAULT_LIMITS.CUSTOM_CHANNEL_MAX_CONCURRENCY),
      value: String(settings.customConcurrency || DEFAULT_LIMITS.CUSTOM_CHANNEL_CONCURRENCY),
      onChange: (e) => {
        const clamped = Math.max(
          1,
          Math.min(DEFAULT_LIMITS.CUSTOM_CHANNEL_MAX_CONCURRENCY, Number(e.target.value) || DEFAULT_LIMITS.CUSTOM_CHANNEL_CONCURRENCY),
        );
        updateSettings({ customConcurrency: clamped });
        notifyChange(`自定义独立 API 并发上限已设为 ${clamped}（酒馆同款通道固定串行 1 防撞限流）。`);
      },
    });

    card.append(
      el('div', { className: 'lca-field' }, [
        el('label', { textContent: '工具执行权限策略' }),
        permSelect,
      ]),
      el('div', { className: 'lca-field' }, [
        el('label', { textContent: `单次任务最大工具步数（${DEFAULT_LIMITS.MIN_AGENT_STEPS}–${DEFAULT_LIMITS.MAX_ALLOWED_AGENT_STEPS}）` }),
        stepsInput,
      ]),
      el('div', { className: 'lca-field' }, [
        el('label', { textContent: `自定义独立 API 最大并发数（1–${DEFAULT_LIMITS.CUSTOM_CHANNEL_MAX_CONCURRENCY}，默认 2）` }),
        concInput,
      ]),
      el('div', {
        className: 'lca-muted',
        textContent: '安全沙箱红线：严禁开放通用 Shell，仅允许白名单文件工具与 tw_card.py 在当前账号隔离工作区内运行。',
      }),
    );

    scroll.appendChild(card);

    // Level-3 collapsible fold for custom writing instructions & built-in lightweight CCV3 checklist
    if (customPromptDraft === null) {
      customPromptDraft = settings.customSystemPrompt || '';
    }
    const h = currentHealth();
    const twInstalled = Boolean(h?.twWorkspace?.installed);
    const hasCustom = Boolean(customPromptDraft.trim());
    const checklistOn = Boolean(settings.enableBuiltinChecklist);

    const promptDetails = el('details', {
      className: 'lca-fold',
      style: { marginTop: '10px' },
      open: openFolds.has('agent-prompt'),
      onToggle: (e) => {
        if (e.target.open) openFolds.add('agent-prompt');
        else openFolds.delete('agent-prompt');
      },
    });
    const foldBadge = el('span', {
      className: `lca-pill ${hasCustom || checklistOn ? 'is-accent' : ''}`,
      textContent: hasCustom && checklistOn
        ? '附加指令 + 兜底开'
        : (hasCustom ? '已配附加指令' : (checklistOn ? '兜底清单开' : '默认')),
    });
    promptDetails.appendChild(el('summary', { className: 'lca-fold-summary' }, [
      el('span', { textContent: '写卡附加指令与内置 CCV3 兜底清单' }),
      foldBadge,
    ]));

    const foldBody = el('div', { className: 'lca-fold-body' });
    const counterEl = el('div', {
      className: 'lca-muted',
      style: { fontSize: '12px', marginTop: '4px' },
      textContent: `当前 ${customPromptDraft.length} / ${DEFAULT_LIMITS.CUSTOM_SYSTEM_PROMPT_MAX_CHARS} 字（约 ${estimateTextTokens(customPromptDraft)} tok）· 诊断报告永不导出正文`,
    });

    const promptTextarea = el('textarea', {
      className: 'lca-textarea',
      rows: '4',
      maxlength: String(DEFAULT_LIMITS.CUSTOM_SYSTEM_PROMPT_MAX_CHARS),
      placeholder: '例如：写角色描述时优先使用结构化分段，世界书条目统一使用第三人称，开场白保留互动悬念...（留空表示不追加）',
      value: customPromptDraft,
      onInput: (e) => {
        customPromptDraft = e.target.value.slice(0, DEFAULT_LIMITS.CUSTOM_SYSTEM_PROMPT_MAX_CHARS);
        counterEl.textContent = `当前 ${customPromptDraft.length} / ${DEFAULT_LIMITS.CUSTOM_SYSTEM_PROMPT_MAX_CHARS} 字（约 ${estimateTextTokens(customPromptDraft)} tok）· 诊断报告永不导出正文`;
      },
    });
    promptTextarea.value = customPromptDraft;

    foldBody.append(
      el('div', { className: 'lca-field' }, [
        el('label', { textContent: '自定义写卡附加指令（自动注入 Agent 系统提示词末尾）' }),
        promptTextarea,
        counterEl,
      ]),
      el('div', { className: 'lca-row', style: { marginBottom: '12px' } }, [
        el('button', {
          type: 'button',
          className: 'lca-btn is-sm is-primary',
          textContent: '保存附加指令',
          onClick: () => {
            updateSettings({ customSystemPrompt: customPromptDraft });
            notifyChange(customPromptDraft.trim() ? '已保存自定义写卡附加指令。' : '已清空自定义写卡附加指令。');
          },
        }),
        el('button', {
          type: 'button',
          className: 'lca-btn is-sm',
          textContent: '一键重置',
          onClick: () => {
            customPromptDraft = '';
            updateSettings({ customSystemPrompt: '' });
            notifyChange('已重置自定义写卡附加指令为空。');
          },
        }),
      ]),
      el('label', { className: 'lca-check-item', style: { marginBottom: '8px' } }, [
        el('input', {
          type: 'checkbox',
          checked: checklistOn,
          onChange: (e) => {
            updateSettings({ enableBuiltinChecklist: e.target.checked });
            notifyChange(
              e.target.checked
                ? (twInstalled
                  ? '已开启内置兜底清单（检测到官方 TW 已安装，当前自动退让，仅在未装 TW 时生效）。'
                  : '已开启未装 TW 时的内置轻量 CCV3 写卡清单。')
                : '已关闭内置轻量 CCV3 写卡清单。',
            );
          },
        }),
        el('div', { className: 'lca-check-meta' }, [
          el('div', { className: 'lca-check-title', textContent: '未安装官方 TW 时启用内置轻量 CCV3 写卡清单' }),
          el('div', {
            className: 'lca-check-preview',
            textContent: twInstalled
              ? '当前已安装官方 TavernWeave，内置兜底清单会自动退让以官方规范为准'
              : '100% 原创速查清单（含 src/ 结构、0–7 世界书枚举与 test_regex/check 自检），拉取官方 TW 后自动退让',
          }),
        ]),
      ]),
    );

    const previewFold = el('details', { className: 'lca-fold' });
    previewFold.appendChild(el('summary', { className: 'lca-fold-summary' }, [
      el('span', { textContent: '预览内置轻量 CCV3 写卡清单内容' }),
      el('span', { className: 'lca-pill', textContent: `约 ${estimateTextTokens(BUILTIN_CCV3_CHECKLIST_MARKDOWN)} tok` }),
    ]));
    previewFold.appendChild(el('div', { className: 'lca-fold-body' }, [
      el('pre', { className: 'lca-code-box', style: { whiteSpace: 'pre-wrap' }, textContent: BUILTIN_CCV3_CHECKLIST_MARKDOWN }),
    ]));
    foldBody.appendChild(previewFold);

    promptDetails.appendChild(foldBody);
    scroll.appendChild(promptDetails);
  }

  function renderSubagentAndSearchSubPage(scroll, settings) {
    const sub = settings.subagent || { mode: SUBAGENT_MODES.FOLLOW_MAIN, fixedProfileId: 'st', pool: [] };
    if (!webSearchDraft) {
      const ws = settings.webSearch || {};
      webSearchDraft = {
        enabled: Boolean(ws.enabled),
        endpointUrl: ws.endpointUrl || '',
        method: ws.method || 'POST',
        authMode: ws.authMode || WEB_SEARCH_AUTH_MODES.BEARER,
        queryParam: ws.queryParam || 'q',
        maxResults: ws.maxResults || DEFAULT_LIMITS.WEB_SEARCH_DEFAULT_RESULTS,
        apiKey: getWebSearchApiKey(),
      };
    }

    scroll.appendChild(makeSubHeader('子代理模型池与联网搜索', {
      rightBadge: el('span', {
        className: `lca-pill ${settings.webSearch?.enabled ? 'is-ok' : ''}`,
        textContent: settings.webSearch?.enabled ? '搜索开' : '搜索关',
      }),
    }));

    if (statusBanner) {
      scroll.appendChild(el('div', {
        className: `lca-callout ${statusIsError ? 'is-danger' : 'is-info'}`,
        textContent: statusBanner,
      }));
    }

    // ── Section 1: Sub-agent 3-Mode Multi-Model Pool ──
    const subCard = el('div', { className: 'lca-card' });
    subCard.appendChild(el('div', { className: 'lca-card-title' }, [
      el('span', { textContent: '辅助 / 子代理模型配置（spawn_subagent）' }),
      el('span', { className: 'lca-pill is-accent', textContent: '硬限深度 1' }),
    ]));
    subCard.appendChild(el('div', {
      className: 'lca-muted',
      style: { marginBottom: '10px' },
      textContent: '直接复用已保存的 API 方案。子代理硬限最大嵌套深度 1（禁止递归）、统一受并发限流保护，点击【停止】将通过 AbortController 同步熔断所有子代理。',
    }));

    const allSchemes = [
      { id: 'st', label: '内置 · 复用酒馆同款 API' },
      ...(settings.customProfiles || []).map((p) => ({
        id: p.id,
        label: `自定义 · ${p.name} (${p.model || '未填模型'})`,
      })),
    ];

    const modeOptions = [
      { value: SUBAGENT_MODES.FOLLOW_MAIN, title: '① 跟随主模型（默认，零额外配置）', desc: '子代理使用与当前主模型相同的渠道与方案' },
      { value: SUBAGENT_MODES.FIXED_PROFILE, title: '② 固定指定单个方案', desc: '所有子代理任务固定路由至下方选定的方案' },
      { value: SUBAGENT_MODES.MODEL_POOL, title: '③ 多模型池（主模型按特长自主择优）', desc: '勾选多个可用方案并填写特长备注，主模型调 spawn_subagent 时按任务特征自选' },
    ];

    for (const opt of modeOptions) {
      subCard.appendChild(el('label', { className: 'lca-check-item', style: { marginBottom: '6px' } }, [
        el('input', {
          type: 'radio',
          name: 'lca_subagent_mode',
          checked: sub.mode === opt.value,
          onChange: () => {
            updateSettings({ subagent: { ...sub, mode: opt.value } });
            notifyChange(`子代理调度策略已切换为「${opt.title}」。`);
          },
        }),
        el('div', { className: 'lca-check-meta' }, [
          el('div', { className: 'lca-check-title', textContent: opt.title }),
          el('div', { className: 'lca-check-preview', textContent: opt.desc }),
        ]),
      ]));
    }

    if (sub.mode === SUBAGENT_MODES.FIXED_PROFILE) {
      const fixedSelect = el('select', {
        className: 'lca-select',
        onChange: (e) => {
          updateSettings({ subagent: { ...sub, fixedProfileId: e.target.value } });
          notifyChange('固定子代理方案已更新。');
        },
      }, allSchemes.map((s) => el('option', { value: s.id, textContent: s.label })));
      fixedSelect.value = allSchemes.some((s) => s.id === sub.fixedProfileId) ? sub.fixedProfileId : 'st';

      subCard.appendChild(el('div', { className: 'lca-field', style: { marginTop: '10px' } }, [
        el('label', { textContent: '固定子代理使用方案' }),
        fixedSelect,
      ]));
    }

    if (sub.mode === SUBAGENT_MODES.MODEL_POOL) {
      const poolMap = new Map((sub.pool || []).map((item) => [item.profileId, item.specialty || '']));
      const poolWrap = el('div', { style: { marginTop: '10px' } });
      poolWrap.appendChild(el('div', {
        className: 'lca-muted',
        style: { marginBottom: '6px' },
        textContent: '勾选加入模型池的方案，并可备注各自特长（如“便宜高速-适合检索校验”或“强文笔-适合开场白”）：',
      }));

      for (const scheme of allSchemes) {
        const isInPool = poolMap.has(scheme.id);
        const row = el('div', { className: 'lca-session-item', style: { marginBottom: '6px' } });
        row.appendChild(el('label', { className: 'lca-row', style: { cursor: 'pointer', marginBottom: isInPool ? '6px' : '0' } }, [
          el('input', {
            type: 'checkbox',
            checked: isInPool,
            onChange: (e) => {
              const nextPool = (getSettings().subagent?.pool || []).filter((x) => x.profileId !== scheme.id);
              if (e.target.checked) {
                nextPool.push({ profileId: scheme.id, specialty: '' });
              }
              updateSettings({ subagent: { ...getSettings().subagent, pool: nextPool } });
              notifyChange(`已更新子代理模型池（当前 ${nextPool.length} 个方案）。`);
            },
          }),
          el('span', { style: { fontSize: '13px', fontWeight: '500' }, textContent: scheme.label }),
        ]));

        if (isInPool) {
          row.appendChild(el('input', {
            className: 'lca-input',
            placeholder: '填写特长备注（供主模型择优参考）...',
            value: poolMap.get(scheme.id) || '',
            onChange: (e) => {
              const nextPool = (getSettings().subagent?.pool || []).map((x) =>
                x.profileId === scheme.id ? { ...x, specialty: e.target.value } : x);
              updateSettings({ subagent: { ...getSettings().subagent, pool: nextPool } });
              onSettingsChanged?.();
            },
          }));
        }
        poolWrap.appendChild(row);
      }
      subCard.appendChild(poolWrap);
    }
    scroll.appendChild(subCard);

    // ── Section 2: Opt-in Disabled-by-Default User-Configured Web Search ──
    const searchCard = el('div', { className: 'lca-card' });
    searchCard.appendChild(el('div', { className: 'lca-card-title' }, [
      el('span', { textContent: '可选联网搜索（web_search）' }),
      el('span', {
        className: `lca-pill ${webSearchDraft.enabled ? 'is-ok' : ''}`,
        textContent: webSearchDraft.enabled ? '已启用' : '默认关闭',
      }),
    ]));

    searchCard.appendChild(el('div', {
      className: 'lca-callout is-info',
      textContent: '默认关闭。未开启时绝不向 Agent 暴露 web_search 工具（零额外联网）；开启后需自行配置兼容搜索引擎 URL 与 API Key，Key 严守仅存当前浏览器 localStorage、请求时内存透传用完即弃、零服务端落盘。',
    }));

    searchCard.appendChild(el('label', { className: 'lca-check-item', style: { marginBottom: '10px' } }, [
      el('input', {
        type: 'checkbox',
        checked: webSearchDraft.enabled,
        onChange: (e) => {
          webSearchDraft.enabled = e.target.checked;
          if (!webSearchDraft.enabled) {
            updateSettings({
              webSearch: {
                ...getSettings().webSearch,
                enabled: false,
              },
            });
            notifyChange('已关闭联网搜索：Agent 工具协议不再暴露 web_search。');
          } else {
            render();
          }
        },
      }),
      el('div', { className: 'lca-check-meta' }, [
        el('div', { className: 'lca-check-title', textContent: '启用自定义联网搜索工具（web_search）' }),
        el('div', { className: 'lca-check-preview', textContent: '开启并保存有效 URL 后生效；结果自动截断防撑爆上下文' }),
      ]),
    ]));

    if (webSearchDraft.enabled) {
      const methodSelect = el('select', {
        className: 'lca-select',
        onChange: (e) => {
          webSearchDraft.method = e.target.value;
          render();
        },
      }, [
        el('option', { value: 'POST', textContent: 'POST JSON（Tavily / Exa / Serper / 自定义代理）' }),
        el('option', { value: 'GET', textContent: 'GET Query（Brave / SearXNG / 含 {query} 模板）' }),
      ]);
      methodSelect.value = webSearchDraft.method;

      const authModeSelect = el('select', {
        className: 'lca-select',
        onChange: (e) => {
          webSearchDraft.authMode = e.target.value;
          render();
        },
      }, [
        el('option', { value: WEB_SEARCH_AUTH_MODES.BEARER, textContent: 'Bearer Header（默认，Authorization: Bearer）' }),
        el('option', { value: WEB_SEARCH_AUTH_MODES.X_API_KEY, textContent: 'X-API-Key Header（如 Serper / Brave）' }),
        el('option', { value: WEB_SEARCH_AUTH_MODES.BODY, textContent: 'POST JSON Body（api_key 字段，如 Tavily）' }),
      ]);
      authModeSelect.value = webSearchDraft.authMode || WEB_SEARCH_AUTH_MODES.BEARER;

      const isGetEffective = webSearchDraft.method === 'GET'
        || /(?:\{query\}|%7bquery%7d)/i.test(webSearchDraft.endpointUrl || '');

      const searchKeyInput = el('input', {
        className: 'lca-input',
        type: showSearchKeyPlain ? 'text' : 'password',
        autocomplete: 'off',
        placeholder: 'tvly-... / sk-...（留空表示无需密钥）',
        value: webSearchDraft.apiKey,
        onInput: (e) => { webSearchDraft.apiKey = e.target.value; },
      });
      const toggleSearchKeyBtn = el('button', {
        type: 'button',
        className: 'lca-btn is-sm',
        textContent: showSearchKeyPlain ? '隐藏' : '显示',
        onClick: () => {
          showSearchKeyPlain = !showSearchKeyPlain;
          searchKeyInput.type = showSearchKeyPlain ? 'text' : 'password';
          toggleSearchKeyBtn.textContent = showSearchKeyPlain ? '隐藏' : '显示';
        },
      });

      searchCard.append(
        el('div', { className: 'lca-field' }, [
          el('label', { textContent: '搜索引擎 Endpoint URL（必填）' }),
          el('input', {
            className: 'lca-input',
            placeholder: '例如：https://api.tavily.com/search 或 https://search.example.com/search?q={query}',
            value: webSearchDraft.endpointUrl,
            onInput: (e) => { webSearchDraft.endpointUrl = e.target.value; },
          }),
        ]),
        el('div', { className: 'lca-field' }, [
          el('label', { textContent: 'API Key（可选，严格仅存浏览器 localStorage，零落盘）' }),
          el('div', { className: 'lca-input-with-btn' }, [
            searchKeyInput,
            toggleSearchKeyBtn,
          ]),
        ]),
        el('div', { className: 'lca-field' }, [
          el('label', { textContent: '密钥传递方式（严格单通道发送，绝不重复外泄）' }),
          authModeSelect,
        ]),
        isGetEffective && webSearchDraft.authMode === WEB_SEARCH_AUTH_MODES.BODY
          ? el('div', {
              className: 'lca-callout is-warn',
              textContent: '提示：POST JSON Body（api_key）仅适用于 POST 请求。当前为 GET 模式或 URL 含 {query}，请改选 Bearer Header 或 X-API-Key Header。',
            })
          : null,
        el('div', { className: 'lca-param-grid' }, [
          el('div', { className: 'lca-field' }, [
            el('label', { textContent: '请求方式' }),
            methodSelect,
          ]),
          el('div', { className: 'lca-field' }, [
            el('label', { textContent: `最多结果条数 (1–${DEFAULT_LIMITS.WEB_SEARCH_MAX_RESULTS})` }),
            el('input', {
              className: 'lca-input',
              type: 'number',
              min: '1',
              max: String(DEFAULT_LIMITS.WEB_SEARCH_MAX_RESULTS),
              value: String(webSearchDraft.maxResults),
              onInput: (e) => { webSearchDraft.maxResults = e.target.value; },
            }),
          ]),
        ]),
        webSearchDraft.method === 'GET'
          ? el('div', { className: 'lca-field' }, [
              el('label', { textContent: 'GET 查询参数名（URL 不含 {query} 时使用）' }),
              el('input', {
                className: 'lca-input',
                placeholder: 'q',
                value: webSearchDraft.queryParam,
                onInput: (e) => { webSearchDraft.queryParam = e.target.value; },
              }),
            ])
          : null,
        el('div', { className: 'lca-row', style: { marginTop: '8px' } }, [
          el('button', {
            type: 'button',
            className: 'lca-btn is-sm is-primary',
            textContent: '保存搜索配置',
            onClick: () => {
              const url = webSearchDraft.endpointUrl.trim();
              if (!url) {
                notifyChange('开启联网搜索前请填写有效的搜索引擎 URL。', true);
                return;
              }
              try {
                const parsed = new URL(url);
                if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
                  throw new Error('bad protocol');
                }
              } catch {
                notifyChange('搜索 URL 格式无效，必须以 http:// 或 https:// 开头。', true);
                return;
              }
              const effGet = webSearchDraft.method === 'GET'
                || /(?:\{query\}|%7bquery%7d)/i.test(url);
              if (effGet && webSearchDraft.authMode === WEB_SEARCH_AUTH_MODES.BODY && webSearchDraft.apiKey.trim()) {
                notifyChange('GET 请求不支持 body 传递 API Key，请改用 Bearer Header 或 X-API-Key Header。', true);
                return;
              }
              updateSettings({
                webSearch: {
                  enabled: true,
                  endpointUrl: url,
                  method: webSearchDraft.method,
                  authMode: webSearchDraft.authMode || WEB_SEARCH_AUTH_MODES.BEARER,
                  queryParam: webSearchDraft.queryParam,
                  maxResults: Number(webSearchDraft.maxResults) || DEFAULT_LIMITS.WEB_SEARCH_DEFAULT_RESULTS,
                },
              });
              setWebSearchApiKey(webSearchDraft.apiKey);
              notifyChange('已保存联网搜索配置（API Key 仅存于本机浏览器 localStorage）。');
            },
          }),
        ]),
      );
    }

    scroll.appendChild(searchCard);
  }

  function renderStorageSubPage(scroll) {
    scroll.appendChild(makeSubHeader('存储、备份与排错诊断'));
    if (statusBanner) {
      scroll.appendChild(el('div', {
        className: `lca-callout ${statusIsError ? 'is-danger' : 'is-info'}`,
        textContent: statusBanner,
      }));
    }

    const triggerDownload = (filename, content, mime) => {
      const blob = new Blob([content], { type: mime });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    };

    // Scheme 1A locked read-only path
    const h = currentHealth();
    const storagePathText = h?.workspacePathDisplay || '<酒馆用户数据目录>/local-card-agent';
    scroll.appendChild(el('div', { className: 'lca-card' }, [
      el('div', { className: 'lca-card-title' }, [
        el('span', { textContent: '工作区存储位置（方案 1A 锁定只读）' }),
        el('span', { className: 'lca-pill is-ok', textContent: '多用户隔离' }),
      ]),
      el('div', { className: 'lca-code-box', textContent: storagePathText }),
      el('div', {
        className: 'lca-muted',
        textContent: '为守住云酒馆多用户防越权、Docker 卷持久化与手机 Termux 权限安全，存储目录固定不可改；外部编辑请通过导出卡/源码包获取。',
      }),
    ]));

    // Export 2: Development Diagnostics Report
    const counts = diagnostics?.getCounts?.() || { requests: 0, tools: 0, errors: 0, hasParseSnippet: false };
    const snippetCb = el('input', {
      type: 'checkbox',
      checked: includeParseSnippet,
      onChange: (e) => { includeParseSnippet = e.target.checked; },
    });

    scroll.appendChild(el('div', { className: 'lca-card' }, [
      el('div', { className: 'lca-card-title' }, [
        el('span', { textContent: '导出 2 · 开发排错诊断报告' }),
        el('span', { className: 'lca-pill is-accent', textContent: '永久脱敏' }),
      ]),
      el('div', {
        className: 'lca-muted',
        style: { marginBottom: '8px' },
        textContent: `严禁包含 API Key、Token、角色卡正文、对话内容与破限原文；仅记录 ST 能力矩阵、健康态、去内容 SSE 骨架、工具错误码与异常栈。缓冲：请求 ${counts.requests} · 工具 ${counts.tools} · 异常 ${counts.errors}。`,
      }),
      el('label', { className: 'lca-row', style: { fontSize: '12px', marginBottom: '10px', cursor: 'pointer' } }, [
        snippetCb,
        el('span', {
          textContent: `附带最后一次工具解析失败的脱敏截断片段（≤500字，默认关闭${counts.hasParseSnippet ? '，有记录' : '，无记录'}）`,
        }),
      ]),
      el('div', { className: 'lca-row' }, [
        el('button', {
          type: 'button',
          className: 'lca-btn is-sm is-primary',
          textContent: '一键复制报告 (Markdown)',
          onClick: async () => {
            if (!buildDiagnosticBundle) return;
            const { markdown } = buildDiagnosticBundle({ includeLastParseSnippet: includeParseSnippet });
            try {
              await navigator.clipboard.writeText(markdown);
              if (destroyed) return;
              notifyChange('排错诊断报告（Markdown，已脱敏）已复制到剪贴板。');
            } catch {
              if (destroyed) return;
              triggerDownload(
                `local-card-agent-diagnostics-${new Date().toISOString().slice(0, 10)}.md`,
                markdown,
                'text/markdown;charset=utf-8',
              );
              notifyChange('剪贴板受限，已自动下载 Markdown 排错报告。');
            }
          },
        }),
        el('button', {
          type: 'button',
          className: 'lca-btn is-sm',
          textContent: '下载 .md',
          onClick: () => {
            if (!buildDiagnosticBundle) return;
            const { markdown } = buildDiagnosticBundle({ includeLastParseSnippet: includeParseSnippet });
            triggerDownload(`local-card-agent-diagnostics-${new Date().toISOString().slice(0, 10)}.md`, markdown, 'text/markdown;charset=utf-8');
          },
        }),
        el('button', {
          type: 'button',
          className: 'lca-btn is-sm',
          textContent: '下载 .json',
          onClick: () => {
            if (!buildDiagnosticBundle) return;
            const { report } = buildDiagnosticBundle({ includeLastParseSnippet: includeParseSnippet });
            triggerDownload(`local-card-agent-diagnostics-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(report, null, 2), 'application/json;charset=utf-8');
          },
        }),
        el('button', {
          type: 'button',
          className: 'lca-btn is-sm',
          textContent: '清空缓冲',
          onClick: () => {
            diagnostics?.clearBuffers?.();
            notifyChange('已清空本次内存诊断记录。');
          },
        }),
      ]),
    ]));

    // Export 1: Collapsible Local Config Backup / Migration
    const includeKeyCb = el('input', { type: 'checkbox', checked: false });
    const fileInput = el('input', {
      type: 'file',
      accept: '.json,application/json',
      style: { display: 'none' },
      onChange: async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        try {
          const text = await file.text();
          if (destroyed) return;
          importLocalConfigBundle(text);
          notifyChange('已成功导入本地配置文件。');
        } catch (err) {
          if (destroyed) return;
          notifyChange(`导入失败：${err.message}`, true);
        } finally {
          fileInput.value = '';
        }
      },
    });

    const backupFold = el('details', {
      className: 'lca-fold',
      open: openFolds.has('export-backup'),
      onToggle: (e) => {
        if (e.target.open) openFolds.add('export-backup');
        else openFolds.delete('export-backup');
      },
    }, [
      el('summary', { className: 'lca-fold-summary' }, [
        el('span', { textContent: '导出 1 · 本地配置备份 / 迁移（JSON）' }),
        el('span', { className: 'lca-pill', textContent: '零云同步' }),
      ]),
      el('div', { className: 'lca-fold-body' }, [
        el('label', { className: 'lca-row', style: { fontSize: '12px', marginBottom: '8px', cursor: 'pointer' } }, [
          includeKeyCb,
          el('span', { textContent: '导出时包含本机浏览器保存的 API Key（请妥善保管导出文件）' }),
        ]),
        el('div', { className: 'lca-row' }, [
          el('button', {
            type: 'button',
            className: 'lca-btn is-sm',
            textContent: '导出本地 JSON',
            onClick: () => {
              const json = exportLocalConfigBundle({ includeSecrets: includeKeyCb.checked });
              triggerDownload(`local-card-agent-config-${new Date().toISOString().slice(0, 10)}.json`, json, 'application/json');
            },
          }),
          el('button', {
            type: 'button',
            className: 'lca-btn is-sm',
            textContent: '导入本地 JSON',
            onClick: () => fileInput.click(),
          }),
          fileInput,
        ]),
      ]),
    ]);

    scroll.appendChild(backupFold);
  }

  function renderUninstallSubPage(scroll) {
    scroll.appendChild(makeSubHeader('彻底卸载与缓存擦除', {
      rightBadge: el('span', { className: 'lca-pill is-danger', textContent: '防误伤' }),
    }));
    if (statusBanner) {
      scroll.appendChild(el('div', { className: 'lca-callout is-info', textContent: statusBanner }));
    }

    const UNINSTALL_PREVIEW_CMD =
      `f=$(find data public/scripts/extensions -maxdepth 6 -path '*/local-card-agent/scripts/uninstall.mjs' 2>/dev/null | head -n 1); [ -n "$f" ] && node "$f" --dry-run || echo "[local-card-agent] 未找到脚本：请先 cd 到 SillyTavern 根目录"`;
    const UNINSTALL_RUN_CMD =
      `f=$(find data public/scripts/extensions -maxdepth 6 -path '*/local-card-agent/scripts/uninstall.mjs' 2>/dev/null | head -n 1); [ -n "$f" ] && node "$f" --yes || echo "[local-card-agent] 未找到脚本：请先 cd 到 SillyTavern 根目录"`;

    const cleanBrowserBtn = el('button', {
      type: 'button',
      className: 'lca-btn is-sm is-danger',
      textContent: armedBrowserClean ? '再点一次确认擦除（不可恢复）' : '1. 擦除本机浏览器缓存与密钥',
      onClick: async () => {
        if (!armedBrowserClean) {
          armedBrowserClean = true;
          render();
          return;
        }
        await cleanAllLocalExtensionData();
        if (destroyed) return;
        diagnostics?.clearBuffers?.();
        armedBrowserClean = false;
        notifyChange('已擦除本机浏览器 localStorage（API Key / 悬浮球位置）、localforage 缓存与内存诊断记录。');
      },
    });

    scroll.appendChild(el('div', { className: 'lca-card' }, [
      el('div', { className: 'lca-callout is-danger' }, [
        el('div', { style: { fontWeight: '600', marginBottom: '4px' }, textContent: '两步彻底卸载（三重指纹校验，零误伤）' }),
        el('div', {
          className: 'lca-muted',
          style: { color: 'var(--lca-danger)' },
          textContent: '第一步擦除浏览器本地 Key 与缓存；第二步在 SillyTavern 根目录运行一键卸载脚本即可清除扩展本体、后端垫片、工作区及 settings.json 残留键——绝不误伤酒馆原角色卡、世界书、聊天记录与其他插件（加 --keep-workspaces 可保留卡源码）。',
        }),
      ]),
      el('div', { className: 'lca-code-box', textContent: UNINSTALL_RUN_CMD }),
      el('div', { className: 'lca-row' }, [
        cleanBrowserBtn,
        el('button', {
          type: 'button',
          className: 'lca-btn is-sm',
          textContent: '复制预览命令 (--dry-run)',
          onClick: async () => {
            try {
              await navigator.clipboard.writeText(UNINSTALL_PREVIEW_CMD);
              notifyChange('已复制 --dry-run 预览命令，可先安全查看所有将删除的路径。');
            } catch {
              notifyChange('剪贴板不可用，请手动复制命令行。');
            }
          },
        }),
        el('button', {
          type: 'button',
          className: 'lca-btn is-sm',
          textContent: '复制完整卸载命令 (--yes)',
          onClick: async () => {
            try {
              await navigator.clipboard.writeText(UNINSTALL_RUN_CMD);
              notifyChange('已复制一键完整卸载命令，在 ST 根目录执行并重启酒馆即可彻底卸载。');
            } catch {
              notifyChange('剪贴板不可用，请手动复制上方命令行。');
            }
          },
        }),
      ]),
    ]));
  }

  function render({ resetScroll = false } = {}) {
    if (destroyed) return;
    const prevScrollTop = resetScroll ? 0 : scrollEl.scrollTop;
    const settings = getSettings();
    const scroll = document.createDocumentFragment();

    if (subPage === 'api') renderApiSubPage(scroll, settings);
    else if (subPage === 'api-editor') renderApiEditorSubPage(scroll);
    else if (subPage === 'presets') renderPresetsSubPage(scroll, settings);
    else if (subPage === 'tw') renderTwSubPage(scroll, settings);
    else if (subPage === 'ui') renderUiSubPage(scroll, settings);
    else if (subPage === 'agent') renderAgentSubPage(scroll, settings);
    else if (subPage === 'subagent-search') renderSubagentAndSearchSubPage(scroll, settings);
    else if (subPage === 'storage') renderStorageSubPage(scroll);
    else if (subPage === 'uninstall') renderUninstallSubPage(scroll);
    else renderRootMenu(scroll, settings);

    scrollEl.replaceChildren(scroll);
    scrollEl.scrollTop = prevScrollTop;
  }

  render();
  return {
    refresh(opts = {}) {
      if (destroyed) return;
      if (opts?.reason === 'theme' && subPage !== 'ui' && subPage !== 'root') {
        return;
      }
      if (opts?.schemeOnly && subPage !== 'api' && subPage !== 'root') {
        return;
      }
      render(opts);
    },
    handleEscape() {
      if (destroyed) return false;
      if (showSmartConfirmModal) {
        showSmartConfirmModal = false;
        render();
        return true;
      }
      return false;
    },
    destroy() {
      destroyed = true;
      activeFetchCtrl?.abort('VIEW_UNMOUNTED');
      activeFetchCtrl = null;
      container.innerHTML = '';
    },
  };
}
