import {
  DEFAULT_WORKSPACE_ID,
  PLUGIN_DISPLAY_NAME,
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
import { createIdeView } from './ide-view.js';
import { createLlmDispatcher } from './llm-dispatcher.js';
import { renderOnboardingView } from './onboarding.js';
import { renderSettingsPanel } from './settings-panel.js';
import {
  getActiveApiSchemeSummary,
  getActiveCustomProfile,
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

export function createWorkbench() {
  let isOpen = false;
  let hasMountedView = false;
  let activeView = 'home'; // 'onboarding' | 'home' | 'library' | 'chat' | 'settings'
  let health = null;
  let healthError = '';
  let activeViewInstance = null;
  let chatViewInstance = null;
  let onboardingInstance = null;
  let lastKnownSessionMeta = null;
  let sidebarSessions = [];
  const disposers = [];

  const diagnostics = createDiagnosticsCollector();
  diagnostics.attachGlobalErrorListeners();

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

  // Header
  const header = document.createElement('header');
  header.className = 'lca-header';

  const headerLeft = document.createElement('div');
  headerLeft.className = 'lca-header-left';
  const brandDot = document.createElement('span');
  brandDot.className = 'lca-brand-dot';
  const titleEl = document.createElement('span');
  titleEl.className = 'lca-title';
  titleEl.textContent = PLUGIN_DISPLAY_NAME;
  const channelBadge = document.createElement('span');
  channelBadge.className = 'lca-pill is-accent';
  headerLeft.append(brandDot, titleEl, channelBadge);

  const headerActions = document.createElement('div');
  headerActions.className = 'lca-header-actions';

  const sidebarToggleBtn = document.createElement('button');
  sidebarToggleBtn.type = 'button';
  sidebarToggleBtn.className = 'lca-icon-btn lca-wide-only';
  sidebarToggleBtn.title = '折叠 / 展开左侧边栏（宽屏）';
  sidebarToggleBtn.textContent = '侧栏';

  const homeBtn = document.createElement('button');
  homeBtn.type = 'button';
  homeBtn.className = 'lca-icon-btn';
  homeBtn.title = '返回工作台首页';
  homeBtn.textContent = '首页';

  const modeBtn = document.createElement('button');
  modeBtn.type = 'button';
  modeBtn.className = 'lca-icon-btn';
  modeBtn.title = '切换窗口形态（全屏 / 抽屉 / 浮窗）';

  const settingsBtn = document.createElement('button');
  settingsBtn.type = 'button';
  settingsBtn.className = 'lca-icon-btn';
  settingsBtn.title = '设置面板';
  settingsBtn.textContent = '设置';

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'lca-icon-btn';
  closeBtn.title = '收起工作台';
  closeBtn.setAttribute('aria-label', '收起工作台');
  closeBtn.textContent = '✕';

  headerActions.append(sidebarToggleBtn, homeBtn, modeBtn, settingsBtn, closeBtn);
  header.append(headerLeft, headerActions);

  // Body layout: optional wide-screen collapsible AGY sidebar + main view pane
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

  shell.append(header, body);
  document.body.append(backdrop, shell);

  const viewport = createViewportController(shell, header, {
    onViewportChange: (info) => {
      chatViewInstance?.onKeyboardStateChange?.(info);
    },
  });

  const commandRegistry = createCommandRegistry();
  const entries = createEntryManager(commandRegistry, { getSettings });

  function renderSidebar() {
    const settings = getSettings();
    const shouldHideSidebar = activeView === 'onboarding' || Boolean(settings.sidebarCollapsed);
    sidebar.classList.toggle('is-collapsed', shouldHideSidebar);
    sidebarToggleBtn.classList.toggle('is-active', !shouldHideSidebar);
    sidebarToggleBtn.style.display = activeView === 'onboarding' ? 'none' : '';

    if (shouldHideSidebar) return;

    sidebar.innerHTML = '';

    const navGroup = document.createElement('div');
    navGroup.className = 'lca-sidebar-nav';

    const navItems = [
      { id: 'home', label: '首页总览', onClick: () => { if (!agentRunner.isRunning()) showView('home'); } },
      { id: 'library', label: '卡库与工作区', onClick: () => { if (!agentRunner.isRunning()) showView('library'); } },
      {
        id: 'chat',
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
        label: 'IDE 工作台',
        onClick: () => {
          if (agentRunner.isRunning()) return;
          const sid = chatViewInstance?.getActiveSessionId?.() || '';
          const draft = chatViewInstance?.getDraftText?.() || '';
          updateSettings({ workbenchViewMode: WORKBENCH_VIEW_MODES.IDE });
          showView('ide', { workspaceId: getSettings().activeWorkspaceId || DEFAULT_WORKSPACE_ID, sessionId: sid, draftText: draft });
        },
      },
      { id: 'diff', label: 'Diff 与检查点', onClick: () => { if (!agentRunner.isRunning()) showView('diff'); } },
      { id: 'settings', label: '设置与诊断', onClick: () => { if (!agentRunner.isRunning()) showView('settings'); } },
    ];
    for (const item of navItems) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `lca-sidebar-nav-btn ${activeView === item.id ? 'is-active' : ''}`;
      btn.textContent = item.label;
      btn.addEventListener('click', item.onClick);
      navGroup.appendChild(btn);
    }
    sidebar.appendChild(navGroup);

    // Collapsible recent sessions block in sidebar
    const sessionsWrap = document.createElement('div');
    sessionsWrap.className = 'lca-sidebar-sessions';

    const sessHead = document.createElement('div');
    sessHead.className = 'lca-sidebar-sessions-head';
    const sessTitle = document.createElement('span');
    sessTitle.textContent = `最近会话 (${sidebarSessions.length})`;
    const newBtn = document.createElement('button');
    newBtn.type = 'button';
    newBtn.className = 'lca-btn is-sm';
    newBtn.textContent = '+';
    newBtn.title = '新建写卡会话';
    newBtn.disabled = !health?.ok;
    newBtn.addEventListener('click', () => {
      if (agentRunner.isRunning()) return;
      const ws = getSettings().activeWorkspaceId || DEFAULT_WORKSPACE_ID;
      openPreferredChatOrIde({ workspaceId: ws, createNew: true });
    });
    sessHead.append(sessTitle, newBtn);
    sessionsWrap.appendChild(sessHead);

    const listEl = document.createElement('div');
    listEl.className = 'lca-sidebar-session-list';
    if (sidebarSessions.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'lca-muted';
      empty.style.padding = '6px 8px';
      empty.textContent = '暂无活跃会话';
      listEl.appendChild(empty);
    } else {
      const activeSessId = settings.activeSessionId;
      for (const s of sidebarSessions.slice(0, 20)) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `lca-sidebar-session-btn ${activeView === 'chat' && s.id === activeSessId ? 'is-active' : ''}`;
        const t = document.createElement('span');
        t.className = 'lca-sidebar-session-title';
        t.textContent = s.title || '未命名会话';
        const m = document.createElement('span');
        m.className = 'lca-muted';
        m.textContent = s.workspaceId;
        btn.append(t, m);
        btn.addEventListener('click', () => {
          if (agentRunner.isRunning()) return;
          openPreferredChatOrIde({ workspaceId: s.workspaceId, sessionId: s.id });
        });
        listEl.appendChild(btn);
      }
    }
    sessionsWrap.appendChild(listEl);
    sidebar.appendChild(sessionsWrap);
  }

  async function refreshSidebarSessions() {
    if (!health?.ok) {
      sidebarSessions = [];
      renderSidebar();
      return;
    }
    try {
      const resp = await apiClient.listAllSessions({ includeArchived: false, limit: 25 });
      sidebarSessions = resp?.sessions || [];
    } catch {
      sidebarSessions = [];
    }
    renderSidebar();
  }

  function refreshHeaderMeta() {
    const settings = getSettings();
    const scheme = getActiveApiSchemeSummary();
    channelBadge.textContent = scheme.label;
    modeBtn.textContent = WINDOW_LABELS[settings.windowMode] || '全屏';
    settingsBtn.classList.toggle('is-active', activeView === 'settings');
    homeBtn.style.display = activeView === 'home' || activeView === 'onboarding' ? 'none' : '';

    brandDot.classList.remove('is-ok', 'is-err');
    if (health?.ok) brandDot.classList.add('is-ok');
    else if (healthError) brandDot.classList.add('is-err');

    renderSidebar();
  }

  async function probeHealth() {
    try {
      health = await apiClient.getHealth();
      healthError = '';
    } catch (err) {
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
        onOpenSettings: () => showView('settings'),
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
        onOpenLibrary: () => showView('library'),
        onOpenSettings: () => showView('settings'),
        onStartSmartUpdateSession: ({ workspaceId, title, initialPrompt }) => showView('chat', {
          workspaceId,
          createNew: true,
          title,
          initialPrompt,
        }),
        onSessionMutated: () => refreshSidebarSessions(),
      });
      activeViewInstance = homeView;
      await homeView.activate();
      refreshSidebarSessions();
      return;
    }

    if (viewName === 'library') {
      const libraryView = createCardLibraryView(mainPane, {
        apiClient,
        getHealth: () => health,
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
        onWorkspaceChanged: () => refreshHeaderMeta(),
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
        onOpenSettings: () => showView('settings'),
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
      refreshSidebarSessions();
      return;
    }

    if (viewName === 'settings') {
      activeViewInstance = renderSettingsPanel(mainPane, {
        apiClient,
        health,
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
      onOpenSettings: () => showView('settings'),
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
      onSessionArchived: () => {
        refreshSidebarSessions();
        showView('home');
      },
      onSessionMutated: () => refreshSidebarSessions(),
    });
    await chatViewInstance.activate(viewOptions);
    refreshSidebarSessions();
  }

  function openPreferredChatOrIde(opts = {}) {
    const mode = getSettings().workbenchViewMode;
    const target = mode === WORKBENCH_VIEW_MODES.IDE ? 'ide' : 'chat';
    return showView(target, opts);
  }

  async function open(preferredView = null) {
    isOpen = true;
    const settings = getSettings();
    viewport.setMode(settings.windowMode);
    backdrop.classList.toggle('is-open', settings.windowMode === WINDOW_MODES.FULLSCREEN);
    shell.classList.add('is-open');
    entries.setWorkbenchOpenState(true);
    viewport.syncViewport();

    await probeHealth();

    const targetView = preferredView
      || (!settings.onboardingCompleted || !health?.ok ? 'onboarding' : 'home');

    // If re-opening the workbench while already mounted on the same healthy target view,
    // silently refresh in place instead of unmounting and resetting scroll position.
    if (hasMountedView && activeView === targetView && targetView !== 'onboarding' && !preferredView) {
      refreshHeaderMeta();
      activeViewInstance?.refresh?.();
      refreshSidebarSessions();
      return;
    }

    await showView(targetView);
  }

  function close() {
    isOpen = false;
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
  const onHomeClick = () => {
    if (agentRunner.isRunning()) return;
    showView('home');
  };
  const onModeClick = () => {
    const current = getSettings().windowMode;
    const idx = WINDOW_CYCLE.indexOf(current);
    const next = WINDOW_CYCLE[(idx + 1) % WINDOW_CYCLE.length];
    updateSettings({ windowMode: next });
    viewport.setMode(next);
    backdrop.classList.toggle('is-open', isOpen && next === WINDOW_MODES.FULLSCREEN);
    refreshHeaderMeta();
  };
  const onSettingsClick = () => {
    if (agentRunner.isRunning()) return;
    if (activeView === 'settings') showView('home');
    else showView('settings');
  };
  const onCloseClick = () => close();
  const onBackdropClick = () => close();
  const onKeyDown = (e) => {
    if (e.key === 'Escape' && isOpen) {
      close();
    }
  };

  sidebarToggleBtn.addEventListener('click', onSidebarToggle);
  homeBtn.addEventListener('click', onHomeClick);
  modeBtn.addEventListener('click', onModeClick);
  settingsBtn.addEventListener('click', onSettingsClick);
  closeBtn.addEventListener('click', onCloseClick);
  backdrop.addEventListener('click', onBackdropClick);
  document.addEventListener('keydown', onKeyDown);

  disposers.push(() => {
    sidebarToggleBtn.removeEventListener('click', onSidebarToggle);
    homeBtn.removeEventListener('click', onHomeClick);
    modeBtn.removeEventListener('click', onModeClick);
    settingsBtn.removeEventListener('click', onSettingsClick);
    closeBtn.removeEventListener('click', onCloseClick);
    backdrop.removeEventListener('click', onBackdropClick);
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
      agentRunner.stop();
      diagnostics.detachGlobalErrorListeners();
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
