import {
  CHANNEL_MODES,
  DEFAULT_WORKSPACE_ID,
  PLUGIN_DISPLAY_NAME,
  THEME_MODES,
  WINDOW_MODES,
  WORKBENCH_VIEW_MODES,
} from '../shared/constants.js';
import * as apiClient from './api-client.js';
import { createAgentRunner } from './agent-runner.js';
import { createCardLibraryView } from './card-library-view.js';
import { createChatView } from './chat-view.js';
import { createDiagnosticsCollector } from './diagnostics.js';
import { createDiffAndCheckpointsView } from './diff-view.js';
import { createCommandRegistry, createEntryManager } from './entries.js';
import { createFrontendInspector } from './frontend-inspector.js';
import { createHomeView } from './home-view.js';
import { ICON_MARKUP, createIcon } from './icons.js';
import { createIdeView } from './ide-view.js';
import { createLlmDispatcher } from './llm-dispatcher.js';
import { renderOnboardingView } from './onboarding.js';
import { renderSettingsPanel } from './settings-panel.js';
import { getMainApi, hydrateStProxyPresets, listStConnectionProfiles } from './st-bridge.js';
import {
  getActiveApiSchemeSummary,
  getActiveCustomProfile,
  getActiveStProfile,
  getSettings,
  updateSettings,
} from './storage.js';
import { createViewportController } from './viewport.js';

const WINDOW_CYCLE = [WINDOW_MODES.FULLSCREEN, WINDOW_MODES.DRAWER, WINDOW_MODES.FLOATING];
const WINDOW_LABELS = {
  [WINDOW_MODES.FULLSCREEN]: '全屏',
  [WINDOW_MODES.DRAWER]: '抽屉',
  [WINDOW_MODES.FLOATING]: '浮窗',
};
const WINDOW_ICONS = {
  [WINDOW_MODES.FULLSCREEN]: ICON_MARKUP.windowFullscreen,
  [WINDOW_MODES.DRAWER]: ICON_MARKUP.windowDrawer,
  [WINDOW_MODES.FLOATING]: ICON_MARKUP.windowFloating,
};
const WINDOW_TOAST_TEXT = {
  [WINDOW_MODES.FULLSCREEN]: '全屏模式',
  [WINDOW_MODES.DRAWER]: '抽屉模式',
  [WINDOW_MODES.FLOATING]: '浮窗模式 · 可拖动顶栏移动',
};

export function createWorkbench() {
  let isOpen = false;
  let hasMountedView = false;
  let destroyed = false;
  let activeView = 'home'; // 'onboarding' | 'home' | 'library' | 'chat' | 'ide' | 'diff' | 'settings'
  let health = null;
  let healthError = '';
  let activeViewInstance = null;
  let chatViewInstance = null;
  let onboardingInstance = null;
  let lastKnownSessionMeta = null;
  let sidebarSessions = [];
  let envPopoverOpen = false;
  let viewSeq = 0;
  let healthSeq = 0;
  let sidebarSeq = 0;
  let refreshing = false;
  let modeToastTimer = null;
  const disposers = [];

  const diagnostics = createDiagnosticsCollector();
  diagnostics.attachGlobalErrorListeners();
  apiClient.setApiDiagnosticsSink(diagnostics);
  hydrateStProxyPresets().catch(() => {});

  // Zero-idle-cost on-demand frontend inspector (only 2 passive error listeners at idle; 0 DOM scan)
  const frontendInspector = createFrontendInspector();
  frontendInspector.attach();

  const llmDispatcher = createLlmDispatcher({
    customConcurrency: getSettings().customConcurrency,
    diagnostics,
  });

  const agentRunner = createAgentRunner({
    apiClient,
    llmDispatcher,
    getSettings,
    getActiveCustomProfile,
    getActiveStProfile,
    getHealthSnapshot: () => health,
    frontendInspector,
    diagnostics,
  });

  function buildDiagnosticBundle({ includeLastParseSnippet = false } = {}) {
    const activeSessionMeta = chatViewInstance?.getActiveSessionMeta?.() || lastKnownSessionMeta;
    const report = diagnostics.buildReport({
      health,
      healthError,
      activeView,
      activeSessionMeta,
      includeLastParseSnippet,
    });
    return {
      report,
      markdown: diagnostics.formatMarkdown(report),
    };
  }

  // Build root backdrop & shell DOM (idempotent removal of stale nodes first)
  document.getElementById('lca-workbench-backdrop')?.remove();
  document.getElementById('lca-workbench-shell')?.remove();

  const backdrop = document.createElement('div');
  backdrop.id = 'lca-workbench-backdrop';
  backdrop.className = 'lca-backdrop';

  const shell = document.createElement('section');
  shell.id = 'lca-workbench-shell';
  shell.className = 'lca-shell';
  shell.setAttribute('role', 'dialog');
  shell.setAttribute('aria-label', PLUGIN_DISPLAY_NAME);

  // ── 52px Antigravity Minimalist Header ──
  const header = document.createElement('header');
  header.className = 'lca-header';

  const headerLeft = document.createElement('div');
  headerLeft.className = 'lca-header-left';

  const sidebarToggleBtn = document.createElement('button');
  sidebarToggleBtn.type = 'button';
  sidebarToggleBtn.className = 'lca-icon-btn lca-wide-only';
  sidebarToggleBtn.title = '折叠 / 展开左侧导航栏';
  sidebarToggleBtn.setAttribute('aria-label', '折叠或展开左侧导航栏');
  sidebarToggleBtn.innerHTML = ICON_MARKUP.sidebar;

  const brandBtn = document.createElement('button');
  brandBtn.type = 'button';
  brandBtn.className = 'lca-brand-btn';
  brandBtn.title = `${PLUGIN_DISPLAY_NAME} · 返回首页`;
  brandBtn.setAttribute('aria-label', '返回首页');
  brandBtn.innerHTML = ICON_MARKUP.brand;

  const envPillBtn = document.createElement('button');
  envPillBtn.type = 'button';
  envPillBtn.className = 'lca-env-pill';
  envPillBtn.title = '切换 API 通道 / 方案（模型请在底部输入栏选择）';
  const envCloudIcon = createIcon('cloud');
  const envPillText = document.createElement('span');
  envPillText.className = 'lca-env-pill-text';
  const envChevron = createIcon('chevronDown');
  envPillBtn.append(envCloudIcon, envPillText, envChevron);

  headerLeft.append(sidebarToggleBtn, brandBtn, envPillBtn);

  const headerActions = document.createElement('div');
  headerActions.className = 'lca-header-actions';

  const settingsBtn = document.createElement('button');
  settingsBtn.type = 'button';
  settingsBtn.className = 'lca-icon-btn';
  settingsBtn.title = '设置与诊断';
  settingsBtn.setAttribute('aria-label', '设置与诊断');
  settingsBtn.innerHTML = ICON_MARKUP.settings;

  const refreshBtn = document.createElement('button');
  refreshBtn.type = 'button';
  refreshBtn.className = 'lca-icon-btn';
  refreshBtn.title = '刷新后端与工作区状态';
  refreshBtn.setAttribute('aria-label', '刷新状态');
  refreshBtn.innerHTML = ICON_MARKUP.refresh;

  const modeBtn = document.createElement('button');
  modeBtn.type = 'button';
  modeBtn.className = 'lca-icon-btn';
  modeBtn.setAttribute('aria-label', '切换窗口形态');
  modeBtn.innerHTML = ICON_MARKUP.windowMode;

  // Top-right Day/Night theme switch (Light -> Moon icon, Dark -> Sun icon; replaces avatar ring)
  const themeBtn = document.createElement('button');
  themeBtn.type = 'button';
  themeBtn.className = 'lca-icon-btn';
  themeBtn.setAttribute('aria-label', '切换日间/夜间模式');

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'lca-icon-btn';
  closeBtn.title = '收起工作台';
  closeBtn.setAttribute('aria-label', '收起工作台');
  closeBtn.innerHTML = ICON_MARKUP.close;

  headerActions.append(settingsBtn, refreshBtn, modeBtn, themeBtn, closeBtn);

  const envPopover = document.createElement('div');
  envPopover.className = 'lca-popover';
  envPopover.style.top = '48px';
  envPopover.style.left = '12px';
  envPopover.style.minWidth = '232px';
  envPopover.style.maxWidth = 'calc(100% - 24px)';
  envPopover.style.display = 'none';

  header.append(headerLeft, headerActions, envPopover);

  // Body layout: wide-screen collapsible Antigravity sidebar + main pane
  const body = document.createElement('div');
  body.className = 'lca-body';

  const layout = document.createElement('div');
  layout.className = 'lca-layout';

  const sidebar = document.createElement('aside');
  sidebar.className = 'lca-sidebar';
  sidebar.setAttribute('aria-label', '工作台侧栏导航');

  const mainPane = document.createElement('div');
  mainPane.className = 'lca-main-pane';

  layout.append(sidebar, mainPane);
  body.appendChild(layout);

  const modeToast = document.createElement('div');
  modeToast.className = 'lca-mode-toast';
  modeToast.setAttribute('aria-live', 'polite');

  shell.append(header, body, modeToast);
  document.body.append(backdrop, shell);

  function showModeToast(text) {
    if (destroyed) return;
    modeToast.textContent = text;
    modeToast.classList.add('is-visible');
    if (modeToastTimer !== null) clearTimeout(modeToastTimer);
    modeToastTimer = setTimeout(() => {
      modeToastTimer = null;
      modeToast.classList.remove('is-visible');
    }, 1500);
  }

  const viewport = createViewportController(shell, header, {
    onViewportChange: (info) => {
      chatViewInstance?.onKeyboardStateChange?.(info);
    },
  });

  const commandRegistry = createCommandRegistry();
  const entries = createEntryManager(commandRegistry, { getSettings });

  function applyTheme() {
    const theme = getSettings().theme === THEME_MODES.DARK ? THEME_MODES.DARK : THEME_MODES.LIGHT;
    shell.setAttribute('data-theme', theme);
    // Light mode shows Moon (to switch to Dark); Dark mode shows Sun (to switch to Light)
    if (theme === THEME_MODES.DARK) {
      themeBtn.innerHTML = ICON_MARKUP.sun;
      themeBtn.title = '当前夜间模式 · 点击切换日间模式';
    } else {
      themeBtn.innerHTML = ICON_MARKUP.moon;
      themeBtn.title = '当前日间模式 · 点击切换夜间模式';
    }
  }

  function closeEnvPopover() {
    envPopoverOpen = false;
    envPopover.style.display = 'none';
  }

  function renderEnvPopover() {
    envPopover.innerHTML = '';
    if (!envPopoverOpen) {
      envPopover.style.display = 'none';
      return;
    }
    envPopover.style.display = 'block';

    const settings = getSettings();
    const mainApi = getMainApi();
    const stMainApiUnsupported = Boolean(mainApi && mainApi !== 'openai');
    const head = document.createElement('div');
    head.className = 'lca-popover-head';
    const statusLabel = document.createElement('span');
    statusLabel.textContent = health?.ok
      ? `API 方案 · 后端正常 (${health.userHandle || 'user'})`
      : (healthError ? 'API 方案 · 后端未连接' : 'API 方案 · 检测中...');
    const statusDot = document.createElement('span');
    statusDot.className = `lca-halo-dot ${health?.ok ? 'is-ok' : (healthError ? 'is-err' : '')}`;
    head.append(statusLabel, statusDot);
    envPopover.appendChild(head);

    const stProfiles = listStConnectionProfiles().profiles;
    const customProfiles = Array.isArray(settings.customProfiles) ? settings.customProfiles : [];
    const isStProfileMode = settings.channel === CHANNEL_MODES.ST_PROFILE && stProfiles.length > 0;
    const isFollowStMode = settings.channel !== CHANNEL_MODES.CUSTOM && !isStProfileMode;
    const activeStProfId = isStProfileMode ? (getActiveStProfile()?.id || '') : '';
    const activeCustomProfId = settings.channel === CHANNEL_MODES.CUSTOM ? (getActiveCustomProfile()?.id || '') : '';

    if (stMainApiUnsupported && isFollowStMode) {
      const warn = document.createElement('div');
      warn.className = 'lca-callout is-warn';
      warn.style.margin = '4px 6px 6px';
      warn.style.fontSize = '12px';
      warn.textContent = `当前酒馆主 API 为 "${mainApi}"（非 Chat Completion），跟随酒馆模式不可用，请选下方已保存的酒馆连接配置或自定义独立方案。`;
      envPopover.appendChild(warn);
    }

    const schemes = [
      {
        id: 'st',
        name: stMainApiUnsupported ? `跟随酒馆当前 API（${mainApi} 不兼容）` : '跟随酒馆当前 API',
        sub: stMainApiUnsupported
          ? '需要酒馆主 API 为 Chat Completion (openai)'
          : '复用酒馆当前插头 · 穿透双马尾等拦截插件',
        active: isFollowStMode,
        onSelect: () => {
          updateSettings({ channel: CHANNEL_MODES.ST });
          closeEnvPopover();
          refreshHeaderMeta();
          activeViewInstance?.refresh?.({ schemeOnly: true });
        },
      },
      ...stProfiles.map((sp) => ({
        id: sp.id,
        name: sp.name || '酒馆连接配置',
        sub: `酒馆插头配置 (${sp.source} · ${sp.model || '默认'}) · 穿透拦截插件`,
        active: isStProfileMode && activeStProfId === sp.id,
        onSelect: () => {
          updateSettings({ channel: CHANNEL_MODES.ST_PROFILE, activeStProfileId: sp.id });
          closeEnvPopover();
          refreshHeaderMeta();
          activeViewInstance?.refresh?.({ schemeOnly: true });
        },
      })),
      ...customProfiles.map((prof) => ({
        id: prof.id,
        name: prof.name || '自定义方案',
        sub: `自定义独立 (${prof.model || prof.baseUrl || '未填模型'}) · 不穿透拦截插件`,
        active: settings.channel === CHANNEL_MODES.CUSTOM && activeCustomProfId === prof.id,
        onSelect: () => {
          updateSettings({ channel: CHANNEL_MODES.CUSTOM, activeCustomProfileId: prof.id });
          closeEnvPopover();
          refreshHeaderMeta();
          activeViewInstance?.refresh?.({ schemeOnly: true });
        },
      })),
    ];

    for (const sc of schemes) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'lca-popover-item';
      const info = document.createElement('div');
      info.style.minWidth = '0';
      info.style.flex = '1';
      const t = document.createElement('div');
      t.style.fontWeight = sc.active ? '500' : '400';
      t.textContent = sc.name;
      const sub = document.createElement('div');
      sub.className = 'lca-popover-item-sub';
      sub.textContent = sc.sub;
      info.append(t, sub);
      btn.appendChild(info);
      if (sc.active) {
        const dot = document.createElement('span');
        dot.className = 'lca-halo-dot';
        btn.appendChild(dot);
      }
      btn.addEventListener('click', sc.onSelect);
      envPopover.appendChild(btn);
    }

    const sep = document.createElement('div');
    sep.className = 'lca-popover-sep';
    envPopover.appendChild(sep);

    const manageBtn = document.createElement('button');
    manageBtn.type = 'button';
    manageBtn.className = 'lca-popover-item';
    const manageLeft = document.createElement('span');
    manageLeft.className = 'lca-popover-item-left';
    manageLeft.append(createIcon('sliders'), document.createTextNode('管理 API 方案与参数...'));
    manageBtn.appendChild(manageLeft);
    manageBtn.addEventListener('click', () => {
      closeEnvPopover();
      if (!agentRunner.isRunning()) showView('settings', { initialSubpage: 'api' });
    });
    envPopover.appendChild(manageBtn);
  }

  function renderSidebar() {
    const settings = getSettings();
    const shouldHideSidebar = activeView === 'onboarding' || Boolean(settings.sidebarCollapsed);
    sidebar.classList.toggle('is-collapsed', shouldHideSidebar);
    sidebarToggleBtn.classList.toggle('is-active', !shouldHideSidebar);
    sidebarToggleBtn.style.display = activeView === 'onboarding' ? 'none' : '';

    // Skip rebuilding invisible desktop sidebar DOM on narrow mobile viewports (<860px)
    const viewportWidth = Number(globalThis.innerWidth) || 0;
    if (shouldHideSidebar || (viewportWidth > 0 && viewportWidth < 860)) return;

    const prevSidebarTop = sidebar.querySelector('.lca-sidebar-scroll')?.scrollTop || 0;
    sidebar.innerHTML = '';
    const scroll = document.createElement('div');
    scroll.className = 'lca-sidebar-scroll';

    const nav = document.createElement('nav');
    nav.className = 'lca-home-nav';

    const navItems = [
      { id: 'home', icon: 'home', label: '首页', onClick: () => { if (!agentRunner.isRunning()) showView('home'); } },
      { id: 'library', icon: 'layers', label: '卡库与工作区', onClick: () => { if (!agentRunner.isRunning()) showView('library'); } },
      {
        id: 'chat',
        icon: 'chat',
        label: '写卡对话',
        onClick: () => {
          if (agentRunner.isRunning()) return;
          const sid = chatViewInstance?.getActiveSessionId?.() || '';
          const draft = chatViewInstance?.getDraftText?.() || '';
          updateSettings({ workbenchViewMode: WORKBENCH_VIEW_MODES.CHAT });
          showView('chat', { workspaceId: getSettings().activeWorkspaceId || DEFAULT_WORKSPACE_ID, sessionId: sid, draftText: draft });
        },
      },
      {
        id: 'ide',
        icon: 'code',
        label: 'IDE 工作台',
        onClick: () => {
          if (agentRunner.isRunning()) return;
          const sid = chatViewInstance?.getActiveSessionId?.() || '';
          const draft = chatViewInstance?.getDraftText?.() || '';
          updateSettings({ workbenchViewMode: WORKBENCH_VIEW_MODES.IDE });
          showView('ide', { workspaceId: getSettings().activeWorkspaceId || DEFAULT_WORKSPACE_ID, sessionId: sid, draftText: draft });
        },
      },
      { id: 'diff', icon: 'diff', label: 'Diff 与检查点', onClick: () => { if (!agentRunner.isRunning()) showView('diff'); } },
      { id: 'settings', icon: 'settings', label: '设置与诊断', onClick: () => { if (!agentRunner.isRunning()) showView('settings'); } },
    ];

    for (const item of navItems) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `lca-home-nav-item ${activeView === item.id ? 'is-active' : ''}`;
      const left = document.createElement('span');
      left.className = 'lca-home-nav-left';
      const ico = document.createElement('span');
      ico.className = 'lca-home-nav-icon';
      ico.innerHTML = ICON_MARKUP[item.icon] || '';
      const txt = document.createElement('span');
      txt.textContent = item.label;
      left.append(ico, txt);
      btn.appendChild(left);
      btn.addEventListener('click', item.onClick);
      nav.appendChild(btn);
    }
    scroll.appendChild(nav);

    // Recent sessions in sidebar
    const head = document.createElement('div');
    head.className = 'lca-projects-head';
    const title = document.createElement('span');
    title.className = 'lca-projects-toggle';
    title.style.cursor = 'default';
    title.textContent = `最近会话 (${sidebarSessions.length})`;
    const newBtn = document.createElement('button');
    newBtn.type = 'button';
    newBtn.className = 'lca-mini-icon-btn';
    newBtn.title = '新建写卡会话';
    newBtn.disabled = !health?.ok;
    newBtn.innerHTML = ICON_MARKUP.plus;
    newBtn.addEventListener('click', () => {
      if (agentRunner.isRunning()) return;
      const ws = getSettings().activeWorkspaceId || DEFAULT_WORKSPACE_ID;
      openPreferredChatOrIde({ workspaceId: ws, createNew: true });
    });
    head.append(title, newBtn);
    scroll.appendChild(head);

    if (sidebarSessions.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'lca-muted';
      empty.style.padding = '8px 18px';
      empty.textContent = '暂无活跃会话';
      scroll.appendChild(empty);
    } else {
      const activeSessId = settings.activeSessionId;
      for (const s of sidebarSessions.slice(0, 20)) {
        const row = document.createElement('div');
        const isCurrent = (activeView === 'chat' || activeView === 'ide') && s.id === activeSessId;
        row.className = `lca-session-row ${isCurrent ? 'is-current' : ''}`;
        row.style.paddingLeft = '20px';

        const t = document.createElement('span');
        t.className = 'lca-session-row-title';
        t.textContent = s.title || '未命名会话';

        const right = document.createElement('div');
        right.className = 'lca-session-row-right';
        if (s.status === 'running' || s.canResume) {
          const dot = document.createElement('span');
          dot.className = 'lca-halo-dot';
          right.appendChild(dot);
        } else {
          const wsTag = document.createElement('span');
          wsTag.className = 'lca-session-time';
          wsTag.textContent = s.workspaceId;
          right.appendChild(wsTag);
        }

        row.append(t, right);
        row.addEventListener('click', () => {
          if (agentRunner.isRunning()) return;
          openPreferredChatOrIde({ workspaceId: s.workspaceId, sessionId: s.id });
        });
        scroll.appendChild(row);
      }
    }

    sidebar.appendChild(scroll);
    scroll.scrollTop = prevSidebarTop;
  }

  async function refreshSidebarSessions() {
    const seq = ++sidebarSeq;
    if (!health?.ok) {
      sidebarSessions = [];
      if (!destroyed) renderSidebar();
      return;
    }
    try {
      const resp = await apiClient.listAllSessions({ includeArchived: false, limit: 25 });
      if (destroyed || seq !== sidebarSeq) return;
      sidebarSessions = resp?.sessions || [];
    } catch {
      if (destroyed || seq !== sidebarSeq) return;
      sidebarSessions = [];
    }
    renderSidebar();
  }

  function refreshHeaderMeta() {
    if (destroyed) return;
    const settings = getSettings();
    const scheme = getActiveApiSchemeSummary();
    const winMode = WINDOW_LABELS[settings.windowMode] ? settings.windowMode : WINDOW_MODES.FULLSCREEN;
    const winLabel = WINDOW_LABELS[winMode];
    envPillText.textContent = scheme.isCustom
      ? scheme.name
      : (scheme.isStProfile ? scheme.name : '跟随酒馆');
    envPillBtn.title = scheme.isCustom
      ? `当前：自定义独立 API · ${scheme.name}（不穿透拦截插件 · 点击切换方案）`
      : (scheme.isStProfile
        ? `当前：酒馆连接配置 · ${scheme.name}（来自酒馆插头 · 穿透双马尾等拦截插件 · 点击切换方案）`
        : '当前：跟随酒馆当前 API（穿透双马尾等拦截插件 · 点击切换方案）');
    modeBtn.innerHTML = WINDOW_ICONS[winMode] || ICON_MARKUP.windowMode;
    modeBtn.title = `当前窗口形态：${winLabel}（点击切换全屏 / 抽屉 / 浮窗）`;
    modeBtn.setAttribute('aria-label', `切换窗口形态（当前：${winLabel}）`);
    settingsBtn.classList.toggle('is-active', activeView === 'settings');

    applyTheme();
    renderEnvPopover();
    renderSidebar();
  }

  async function probeHealth() {
    const seq = ++healthSeq;
    try {
      const nextHealth = await apiClient.getHealth();
      if (destroyed || seq !== healthSeq) return health;
      health = nextHealth;
      healthError = '';
    } catch (err) {
      if (destroyed || seq !== healthSeq) return health;
      health = null;
      healthError = err?.message || '无法连接 Server Plugin';
      diagnostics.recordError('health-check', err);
    }
    refreshHeaderMeta();
    onboardingInstance?.updateHealth?.(health, healthError);
    return health;
  }

  function unmountActiveView() {
    const prevChat = chatViewInstance;
    const prevActive = activeViewInstance;
    if (prevChat) {
      lastKnownSessionMeta = prevChat.getActiveSessionMeta?.() || lastKnownSessionMeta;
      prevChat.destroy();
      chatViewInstance = null;
    }
    if (prevActive && prevActive !== prevChat && typeof prevActive.destroy === 'function') {
      prevActive.destroy();
    }
    activeViewInstance = null;
    onboardingInstance = null;
    mainPane.innerHTML = '';
  }

  async function showView(viewName, viewOptions = {}) {
    if (destroyed) return;
    const seq = ++viewSeq;
    closeEnvPopover();
    activeView = viewName;
    hasMountedView = true;
    unmountActiveView();
    refreshHeaderMeta();

    if (viewName === 'onboarding') {
      onboardingInstance = renderOnboardingView(mainPane, {
        apiClient,
        health,
        healthError,
        onRecheckHealth: () => probeHealth(),
        onCopyDiagnostics: async () => {
          const { markdown } = buildDiagnosticBundle({ includeLastParseSnippet: false });
          try {
            await navigator.clipboard.writeText(markdown);
            return true;
          } catch {
            return false;
          }
        },
        onOpenSettings: (subpage = 'root') => showView('settings', { initialSubpage: subpage }),
        onFinishOnboarding: () => showView('home'),
      });
      activeViewInstance = onboardingInstance;
      return;
    }

    if (viewName === 'home') {
      const homeView = createHomeView(mainPane, {
        apiClient,
        getHealth: () => health,
        onRecheckHealth: () => probeHealth(),
        onOpenChat: ({ workspaceId, sessionId }) => openPreferredChatOrIde({ workspaceId, sessionId }),
        onCreateNewChat: (workspaceId) => openPreferredChatOrIde({ workspaceId, createNew: true }),
        onQuickStartPrompt: ({ workspaceId, text, attachments = [], openAtMenu = false }) => {
          updateSettings({ workbenchViewMode: WORKBENCH_VIEW_MODES.CHAT });
          const hasPayload = Boolean(String(text || '').trim() || attachments.length > 0);
          showView('chat', {
            workspaceId: workspaceId || getSettings().activeWorkspaceId || DEFAULT_WORKSPACE_ID,
            createNew: hasPayload,
            initialPrompt: text || '',
            initialAttachments: attachments,
            autoSend: hasPayload && !openAtMenu,
            openAtMenu,
          });
        },
        onOpenLibrary: (panel = 'workspaces') => showView('library', { initialPanel: panel }),
        onOpenIde: () => {
          updateSettings({ workbenchViewMode: WORKBENCH_VIEW_MODES.IDE });
          showView('ide', { workspaceId: getSettings().activeWorkspaceId || DEFAULT_WORKSPACE_ID });
        },
        onOpenSettings: (initialSubpage = 'root') => showView('settings', { initialSubpage }),
        onSettingsChanged: () => refreshHeaderMeta(),
        onSessionMutated: () => refreshSidebarSessions(),
        onCloseGlobalPopovers: () => closeEnvPopover(),
      });
      activeViewInstance = homeView;
      await homeView.activate();
      if (destroyed || seq !== viewSeq) return;
      refreshSidebarSessions();
      return;
    }

    if (viewName === 'library') {
      const libraryView = createCardLibraryView(mainPane, {
        apiClient,
        getHealth: () => health,
        initialPanel: viewOptions.initialPanel || 'workspaces',
        onBackHome: () => showView('home'),
        onOpenWorkspaceChat: (workspaceId, opts = {}) => openPreferredChatOrIde({
          workspaceId,
          createNew: Boolean(opts.createNew),
        }),
        onOpenWorkspaceDiff: (workspaceId) => showView('diff', { workspaceId }),
        onOpenWorkspaceIde: (workspaceId) => {
          updateSettings({ workbenchViewMode: WORKBENCH_VIEW_MODES.IDE });
          showView('ide', { workspaceId });
        },
        onWorkspaceChanged: () => {
          refreshHeaderMeta();
          refreshSidebarSessions();
        },
        onWorkspaceDeleted: () => {
          refreshHeaderMeta();
          refreshSidebarSessions();
        },
        onCloseGlobalPopovers: () => closeEnvPopover(),
      });
      activeViewInstance = libraryView;
      await libraryView.activate();
      return;
    }

    if (viewName === 'diff') {
      const ws = viewOptions.workspaceId || getSettings().activeWorkspaceId || DEFAULT_WORKSPACE_ID;
      const diffView = createDiffAndCheckpointsView(mainPane, {
        apiClient,
        workspaceId: ws,
        initialTab: viewOptions.initialTab || 'diff',
        showHeader: true,
        onBack: () => showView('home'),
        onApplied: () => refreshHeaderMeta(),
        onFixWithAgent: ({ workspaceId: targetWs, prompt }) => {
          updateSettings({ activeWorkspaceId: targetWs || ws, workbenchViewMode: WORKBENCH_VIEW_MODES.CHAT });
          showView('chat', {
            workspaceId: targetWs || ws,
            initialPrompt: prompt,
            autoSend: false,
          });
        },
        onCloseGlobalPopovers: () => closeEnvPopover(),
      });
      activeViewInstance = diffView;
      await diffView.activate();
      return;
    }

    if (viewName === 'ide') {
      const ideView = createIdeView(mainPane, {
        apiClient,
        agentRunner,
        getSettings,
        getHealth: () => health,
        frontendInspector,
        onBackHome: () => showView('home'),
        onOpenSettings: (initialSubpage = 'root') => showView('settings', { initialSubpage }),
        onSettingsChanged: () => refreshHeaderMeta(),
        onCloseGlobalPopovers: () => closeEnvPopover(),
        onSwitchToPureChat: ({ workspaceId, sessionId, draftText }) => {
          updateSettings({ workbenchViewMode: WORKBENCH_VIEW_MODES.CHAT });
          showView('chat', { workspaceId, sessionId, draftText });
        },
        onSessionArchived: () => {
          refreshSidebarSessions();
          showView('home');
        },
        onSessionMutated: () => refreshSidebarSessions(),
      });
      chatViewInstance = ideView;
      activeViewInstance = ideView;
      await ideView.activate(viewOptions);
      if (destroyed || seq !== viewSeq) return;
      refreshSidebarSessions();
      return;
    }

    if (viewName === 'settings') {
      activeViewInstance = renderSettingsPanel(mainPane, {
        apiClient,
        health,
        getHealth: () => health,
        onRecheckHealth: () => probeHealth(),
        onStartSmartUpdateSession: ({ workspaceId, title, initialPrompt }) => showView('chat', {
          workspaceId,
          createNew: true,
          title,
          initialPrompt,
        }),
        initialSubpage: viewOptions.initialSubpage || 'root',
        diagnostics,
        buildDiagnosticBundle,
        onSettingsChanged: () => {
          const s = getSettings();
          viewport.setMode(s.windowMode);
          entries.applyVisibility();
          llmDispatcher.setCustomConcurrency(s.customConcurrency);
          refreshHeaderMeta();
        },
        onResetOrb: () => entries.resetOrb(),
        onReopenOnboarding: () => showView('onboarding'),
        onBackHome: () => showView('home'),
      });
      return;
    }

    chatViewInstance = createChatView(mainPane, {
      apiClient,
      agentRunner,
      getSettings,
      getHealth: () => health,
      frontendInspector,
      onOpenSettings: (initialSubpage = 'root') => showView('settings', { initialSubpage }),
      onBackHome: () => showView('home'),
      onToggleIde: () => {
        const sid = chatViewInstance?.getActiveSessionId?.() || '';
        const draft = chatViewInstance?.getDraftText?.() || '';
        updateSettings({ workbenchViewMode: WORKBENCH_VIEW_MODES.IDE });
        showView('ide', {
          workspaceId: getSettings().activeWorkspaceId || DEFAULT_WORKSPACE_ID,
          sessionId: sid,
          draftText: draft,
        });
      },
      onSettingsChanged: () => refreshHeaderMeta(),
      onCloseGlobalPopovers: () => closeEnvPopover(),
      onSessionArchived: () => {
        refreshSidebarSessions();
        showView('home');
      },
      onSessionMutated: () => refreshSidebarSessions(),
    });
    activeViewInstance = chatViewInstance;
    await chatViewInstance.activate(viewOptions);
    if (destroyed || seq !== viewSeq) return;
    refreshSidebarSessions();
  }

  function openPreferredChatOrIde(opts = {}) {
    const mode = getSettings().workbenchViewMode;
    const target = mode === WORKBENCH_VIEW_MODES.IDE ? 'ide' : 'chat';
    return showView(target, opts);
  }

  async function open(preferredView = null) {
    if (destroyed) return;
    isOpen = true;
    const settings = getSettings();
    applyTheme();
    viewport.setMode(settings.windowMode);
    backdrop.classList.toggle('is-open', settings.windowMode === WINDOW_MODES.FULLSCREEN);
    shell.classList.add('is-open');
    entries.setWorkbenchOpenState(true);
    viewport.syncViewport();

    await probeHealth();
    if (destroyed || !isOpen) return;

    const needsOnboarding = !settings.onboardingCompleted || !health?.ok;

    // Preserve mounted view (especially running/completed chat or IDE!) when reopening without explicit target
    if (hasMountedView && !preferredView && !needsOnboarding && activeView !== 'onboarding') {
      refreshHeaderMeta();
      if (!agentRunner.isRunning()) {
        activeViewInstance?.refresh?.();
        refreshSidebarSessions();
      } else {
        chatViewInstance?.onWorkbenchReopened?.();
      }
      return;
    }

    const targetView = preferredView || (needsOnboarding ? 'onboarding' : 'home');

    if (hasMountedView && activeView === targetView && targetView !== 'onboarding') {
      refreshHeaderMeta();
      if (!agentRunner.isRunning()) {
        activeViewInstance?.refresh?.();
        refreshSidebarSessions();
      } else {
        chatViewInstance?.onWorkbenchReopened?.();
      }
      return;
    }

    await showView(targetView);
  }

  function close() {
    isOpen = false;
    closeEnvPopover();
    backdrop.classList.remove('is-open');
    shell.classList.remove('is-open');
    entries.setWorkbenchOpenState(false);
  }

  function toggle() {
    if (isOpen) close();
    else open();
  }

  // Register unified commands
  commandRegistry.register('workbench.open', () => open());
  commandRegistry.register('workbench.close', () => close());
  commandRegistry.register('workbench.toggle', () => toggle());
  commandRegistry.register('workbench.openSettings', () => open('settings'));
  commandRegistry.register('orb.reset', () => entries.resetOrb());

  // Wire header controls
  const onSidebarToggle = () => {
    const next = !getSettings().sidebarCollapsed;
    updateSettings({ sidebarCollapsed: next });
    renderSidebar();
  };
  const onBrandClick = () => {
    if (agentRunner.isRunning()) return;
    if (activeView !== 'onboarding') showView('home');
  };
  const onEnvClick = (e) => {
    e.stopPropagation();
    const opening = !envPopoverOpen;
    if (opening) {
      activeViewInstance?.closePopovers?.();
    }
    envPopoverOpen = opening;
    renderEnvPopover();
  };
  const onRefreshClick = async () => {
    if (refreshing || destroyed) return;
    refreshing = true;
    refreshBtn.classList.add('lca-spinning');
    try {
      await probeHealth();
      if (destroyed) return;
      await activeViewInstance?.refresh?.();
      if (destroyed) return;
      await refreshSidebarSessions();
    } finally {
      refreshing = false;
      refreshBtn.classList.remove('lca-spinning');
    }
  };
  const onModeClick = () => {
    const current = getSettings().windowMode;
    const idx = WINDOW_CYCLE.indexOf(current);
    const next = WINDOW_CYCLE[(idx + 1) % WINDOW_CYCLE.length];
    updateSettings({ windowMode: next });
    viewport.setMode(next);
    backdrop.classList.toggle('is-open', isOpen && next === WINDOW_MODES.FULLSCREEN);
    refreshHeaderMeta();
    showModeToast(WINDOW_TOAST_TEXT[next] || WINDOW_LABELS[next] || '已切换');
  };
  const onThemeClick = () => {
    const cur = getSettings().theme === THEME_MODES.DARK ? THEME_MODES.DARK : THEME_MODES.LIGHT;
    const next = cur === THEME_MODES.DARK ? THEME_MODES.LIGHT : THEME_MODES.DARK;
    updateSettings({ theme: next });
    applyTheme();
    if (activeView === 'settings') {
      activeViewInstance?.refresh?.({ reason: 'theme' });
    }
  };
  const onSettingsClick = () => {
    if (agentRunner.isRunning()) return;
    if (activeView === 'settings') showView('home');
    else showView('settings');
  };
  const onCloseClick = () => close();
  const onBackdropClick = () => close();
  const onDocClick = (e) => {
    if (envPopoverOpen && !header.contains(e.target)) {
      closeEnvPopover();
    }
  };
  const onKeyDown = (e) => {
    if (e.key === 'Escape' && isOpen) {
      if (envPopoverOpen) {
        closeEnvPopover();
        return;
      }
      if (activeViewInstance?.handleEscape?.()) {
        return;
      }
      close();
    }
  };

  sidebarToggleBtn.addEventListener('click', onSidebarToggle);
  brandBtn.addEventListener('click', onBrandClick);
  envPillBtn.addEventListener('click', onEnvClick);
  refreshBtn.addEventListener('click', onRefreshClick);
  modeBtn.addEventListener('click', onModeClick);
  themeBtn.addEventListener('click', onThemeClick);
  settingsBtn.addEventListener('click', onSettingsClick);
  closeBtn.addEventListener('click', onCloseClick);
  backdrop.addEventListener('click', onBackdropClick);
  document.addEventListener('click', onDocClick);
  document.addEventListener('keydown', onKeyDown);

  disposers.push(() => {
    sidebarToggleBtn.removeEventListener('click', onSidebarToggle);
    brandBtn.removeEventListener('click', onBrandClick);
    envPillBtn.removeEventListener('click', onEnvClick);
    refreshBtn.removeEventListener('click', onRefreshClick);
    modeBtn.removeEventListener('click', onModeClick);
    themeBtn.removeEventListener('click', onThemeClick);
    settingsBtn.removeEventListener('click', onSettingsClick);
    closeBtn.removeEventListener('click', onCloseClick);
    backdrop.removeEventListener('click', onBackdropClick);
    document.removeEventListener('click', onDocClick);
    document.removeEventListener('keydown', onKeyDown);
  });

  // Mount entry launchers & sync visual header
  entries.mountAll();
  refreshHeaderMeta();

  return {
    open,
    close,
    toggle,
    destroy() {
      destroyed = true;
      isOpen = false;
      if (modeToastTimer !== null) {
        clearTimeout(modeToastTimer);
        modeToastTimer = null;
      }
      agentRunner.stop();
      diagnostics.detachGlobalErrorListeners();
      apiClient.setApiDiagnosticsSink(null);
      frontendInspector.detach();
      unmountActiveView();
      viewport.destroy();
      entries.destroy();
      while (disposers.length) {
        try {
          disposers.pop()();
        } catch {
          // ignore
        }
      }
      backdrop.remove();
      shell.remove();
    },
  };
}
