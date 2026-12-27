import {
  DEFAULT_LIMITS,
  PERMISSION_MODES,
  PLUGIN_VERSION,
  SUBAGENT_MODES,
  THEME_MODES,
  WEB_SEARCH_AUTH_MODES,
  normalizeLlmParams,
} from '../shared/constants.js';
import { createIcon } from './icons.js';
import {
  getActiveApiSchemeSummary,
  getProfileApiKey,
  getSettings,
  getWebSearchApiKey,
} from './storage.js';
import {
  WINDOW_MODE_NAMES,
  el,
  makeSubHeader,
} from './settings/dom-helpers.js';
import {
  renderApiEditorSubPage,
  renderApiSubPage,
  renderStProfileEditorSubPage,
} from './settings/api-pages.js';
import {
  renderPresetsSubPage,
  renderTwSubPage,
} from './settings/presets-tw-pages.js';
import { renderSubagentAndSearchSubPage } from './settings/subagent-search-page.js';
import {
  renderAgentSubPage,
  renderStorageSubPage,
  renderUiSubPage,
  renderUninstallSubPage,
} from './settings/agent-ui-storage-pages.js';

/**
 * Layered Mobile-First Settings Panel (modular coordinator):
 * - Level 1 ('root'): Compact grouped navigation list with live summaries
 * - Level 2: 'api' | 'presets' | 'tw' | 'subagent-search' | 'ui' | 'agent' | 'storage' | 'uninstall'
 * - Level 3: 'api-editor' & collapsible `<details>` advanced params / custom prompt folds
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
  const state = {
    subPage: initialSubpage || 'root',
    statusBanner: '',
    statusIsError: false,
    includeParseSnippet: false,
    presetFilter: '',
    confirmDeleteProfileId: '',
    confirmDeleteStProfileId: '',
    armedBrowserClean: false,
    twBusy: false,
    twActionMsg: '',
    twActionErr: false,
    twSmartStaged: null,
    showSmartConfirmModal: false,
    editorDraft: null,
    stProfileEditorDraft: null,
    fetchedModels: [],
    modelSearch: '',
    fetchingModels: false,
    fetchModelsMsg: '',
    fetchModelsErr: false,
    showApiKeyPlain: false,
    destroyed: false,
    activeFetchCtrl: null,
    stParamsDraft: { ...normalizeLlmParams(getSettings().stParams) },
    webSearchDraft: null,
    showSearchKeyPlain: false,
    customPromptDraft: null,
    openFolds: new Set(),
  };

  // Persistent scroll container so same-page actions NEVER jump scroll back to top
  container.innerHTML = '';
  const scrollEl = el('div', { className: 'lca-scroll' });
  container.appendChild(scrollEl);

  const handleBackExit = () => {
    if (onBackHome) onBackHome();
    else onBackToChat?.();
  };

  function currentHealth() {
    return (typeof getHealth === 'function' ? getHealth() : null) || health;
  }

  function notifyChange(msg = '', isError = false, { resetScroll = false } = {}) {
    state.statusBanner = msg;
    state.statusIsError = isError;
    onSettingsChanged?.();
    render({ resetScroll });
  }

  function navigateTo(nextPage) {
    const changed = nextPage !== state.subPage;
    if (changed && state.activeFetchCtrl) {
      state.activeFetchCtrl.abort('NAVIGATED');
      state.activeFetchCtrl = null;
      state.fetchingModels = false;
    }
    state.subPage = nextPage;
    state.statusBanner = '';
    state.statusIsError = false;
    state.confirmDeleteProfileId = '';
    state.confirmDeleteStProfileId = '';
    state.armedBrowserClean = false;
    if (nextPage === 'api') {
      state.stParamsDraft = { ...normalizeLlmParams(getSettings().stParams) };
    }
    if (nextPage === 'agent') {
      state.customPromptDraft = getSettings().customSystemPrompt || '';
    }
    if (nextPage === 'subagent-search') {
      const ws = getSettings().webSearch || {};
      state.webSearchDraft = {
        enabled: Boolean(ws.enabled),
        endpointUrl: ws.endpointUrl || '',
        method: ws.method || 'POST',
        authMode: ws.authMode || WEB_SEARCH_AUTH_MODES.BEARER,
        queryParam: ws.queryParam || 'q',
        maxResults: ws.maxResults || DEFAULT_LIMITS.WEB_SEARCH_DEFAULT_RESULTS,
        apiKey: getWebSearchApiKey(),
      };
      state.showSearchKeyPlain = false;
    }
    render({ resetScroll: changed });
  }

  function openStProfileEditor(profile = null) {
    state.stProfileEditorDraft = {
      id: profile?.id || '',
      name: profile?.name || '',
      source: profile?.source || 'custom',
      model: profile?.model || '',
      customUrl: profile?.customUrl || '',
      params: { ...normalizeLlmParams(profile?.params) },
    };
    state.fetchedModels = Array.isArray(profile?.fetchedModelsCache)
      ? profile.fetchedModelsCache.map((id) => ({ id, label: id }))
      : [];
    state.modelSearch = '';
    state.fetchingModels = false;
    state.fetchModelsMsg = state.fetchedModels.length > 0
      ? `已载入上次缓存的 ${state.fetchedModels.length} 个模型，可点击重新拉取。`
      : '';
    state.fetchModelsErr = false;
    navigateTo('st-profile-editor');
  }

  function openProfileEditor(profile = null) {
    state.editorDraft = {
      id: profile?.id || '',
      name: profile?.name || '',
      baseUrl: profile?.baseUrl || '',
      model: profile?.model || '',
      apiKey: profile?.id ? getProfileApiKey(profile.id) : '',
      params: { ...normalizeLlmParams(profile?.params) },
    };
    state.fetchedModels = Array.isArray(profile?.fetchedModelsCache)
      ? profile.fetchedModelsCache.map((id) => ({ id, label: id }))
      : [];
    state.modelSearch = '';
    state.fetchingModels = false;
    state.fetchModelsMsg = state.fetchedModels.length > 0
      ? `已载入上次缓存的 ${state.fetchedModels.length} 个模型，可点击重新拉取。`
      : '';
    state.fetchModelsErr = false;
    state.showApiKeyPlain = false;
    navigateTo('api-editor');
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
      rightBadge: el('span', { className: 'lca-pill', textContent: `v${PLUGIN_VERSION}` }),
    }));

    if (state.statusBanner) {
      scroll.appendChild(el('div', {
        className: `lca-callout ${state.statusIsError ? 'is-danger' : 'is-info'}`,
        textContent: state.statusBanner,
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
          ? `自定义独立：${scheme.name} · ${scheme.model}（不穿透拦截插件）`
          : (scheme.isStProfile
            ? `酒馆穿透方案：${scheme.name} · ${scheme.source}/${scheme.model}（穿透拦截插件）`
            : `跟随酒馆当前 API (${scheme.model} · 穿透拦截插件)`),
        badge: `${1 + (settings.stProfiles?.length || 0) + (settings.customProfiles?.length || 0)} 方案`,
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
        title: 'TavernWeave 写卡规则库',
        desc: twInstalled
          ? `已安装 ${tw.skillCount || 0} 项技能 · 支持直接更新或 Agent 智能迁移`
          : '直连官方 LiarMTTT/TavernWeave 在线拉取（免费 · 0 Token）',
        badge: twInstalled ? (tw.frontDoorVersion ? `v${tw.frontDoorVersion}` : '已就绪') : '待拉取',
        badgeCls: twInstalled ? 'is-ok' : 'is-warn',
      },
      {
        id: 'subagent-search',
        icon: 'cpu',
        title: '子代理模型池与联网搜索',
        desc: (() => {
          const subEnabled = settings.subagent?.enabled !== false;
          const subMode = settings.subagent?.mode || SUBAGENT_MODES.FOLLOW_MAIN;
          const subLabel = !subEnabled
            ? '已关闭'
            : (subMode === SUBAGENT_MODES.MODEL_POOL
              ? `模型池 (${settings.subagent?.pool?.length || 0})`
              : (subMode === SUBAGENT_MODES.FIXED_PROFILE ? '固定指定方案' : '跟随主模型'));
          const searchLabel = settings.webSearch?.enabled ? '搜索已开启' : '搜索默认关闭';
          return `子代理：${subLabel} · ${searchLabel}`;
        })(),
        badge: settings.subagent?.enabled === false
          ? (settings.webSearch?.enabled ? '子代理关 · 搜索开' : '子代理关')
          : (settings.webSearch?.enabled ? '搜索开' : '0搜索出网'),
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
        desc: '查看隔离存储路径 · 配置备份与排错报告',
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

  const pageCtx = {
    state,
    apiClient,
    diagnostics,
    buildDiagnosticBundle,
    currentHealth,
    onRecheckHealth,
    onStartSmartUpdateSession,
    onSettingsChanged,
    onResetOrb,
    onReopenOnboarding,
    render,
    notifyChange,
    navigateTo,
    openStProfileEditor,
    openProfileEditor,
  };

  function render({ resetScroll = false } = {}) {
    if (state.destroyed) return;
    const prevScrollTop = resetScroll ? 0 : scrollEl.scrollTop;
    const settings = getSettings();
    const scroll = document.createDocumentFragment();

    if (state.subPage === 'api') renderApiSubPage(scroll, settings, pageCtx);
    else if (state.subPage === 'st-profile-editor') renderStProfileEditorSubPage(scroll, pageCtx);
    else if (state.subPage === 'api-editor') renderApiEditorSubPage(scroll, pageCtx);
    else if (state.subPage === 'presets') renderPresetsSubPage(scroll, settings, pageCtx);
    else if (state.subPage === 'tw') renderTwSubPage(scroll, settings, pageCtx);
    else if (state.subPage === 'ui') renderUiSubPage(scroll, settings, pageCtx);
    else if (state.subPage === 'agent') renderAgentSubPage(scroll, settings, pageCtx);
    else if (state.subPage === 'subagent-search') renderSubagentAndSearchSubPage(scroll, settings, pageCtx);
    else if (state.subPage === 'storage') renderStorageSubPage(scroll, pageCtx);
    else if (state.subPage === 'uninstall') renderUninstallSubPage(scroll, pageCtx);
    else renderRootMenu(scroll, settings);

    scrollEl.replaceChildren(scroll);
    scrollEl.scrollTop = prevScrollTop;
  }

  render();
  return {
    refresh(opts = {}) {
      if (state.destroyed) return;
      if (opts?.reason === 'theme' && state.subPage !== 'ui' && state.subPage !== 'root') {
        return;
      }
      if (opts?.schemeOnly && state.subPage !== 'api' && state.subPage !== 'root') {
        return;
      }
      render(opts);
    },
    handleEscape() {
      if (state.destroyed) return false;
      if (state.showSmartConfirmModal) {
        state.showSmartConfirmModal = false;
        render();
        return true;
      }
      return false;
    },
    destroy() {
      state.destroyed = true;
      state.activeFetchCtrl?.abort('VIEW_UNMOUNTED');
      state.activeFetchCtrl = null;
      container.innerHTML = '';
    },
  };
}
