import {
  CHANNEL_MODES,
  PLUGIN_DISPLAY_NAME,
  WINDOW_MODES,
} from '../shared/constants.js';
import * as apiClient from './api-client.js';
import { createAgentRunner } from './agent-runner.js';
import { createChatView } from './chat-view.js';
import { createDiagnosticsCollector } from './diagnostics.js';
import { createCommandRegistry, createEntryManager } from './entries.js';
import { createLlmDispatcher } from './llm-dispatcher.js';
import { renderOnboardingView } from './onboarding.js';
import { renderSettingsPanel } from './settings-panel.js';
import {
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
  let activeView = 'chat'; // 'onboarding' | 'chat' | 'settings'
  let health = null;
  let healthError = '';
  let chatViewInstance = null;
  let onboardingInstance = null;
  let lastKnownSessionMeta = null;
  const disposers = [];

  const diagnostics = createDiagnosticsCollector();
  diagnostics.attachGlobalErrorListeners();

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

  headerActions.append(modeBtn, settingsBtn, closeBtn);
  header.append(headerLeft, headerActions);

  const body = document.createElement('div');
  body.className = 'lca-body';

  shell.append(header, body);
  document.body.append(backdrop, shell);

  const viewport = createViewportController(shell, header, {
    onViewportChange: (info) => {
      chatViewInstance?.onKeyboardStateChange?.(info);
    },
  });

  const commandRegistry = createCommandRegistry();
  const entries = createEntryManager(commandRegistry, { getSettings });

  function refreshHeaderMeta() {
    const settings = getSettings();
    const isCustom = settings.channel === CHANNEL_MODES.CUSTOM;
    const customProf = isCustom ? getActiveCustomProfile() : null;
    channelBadge.textContent = isCustom
      ? (customProf?.name ? `独立:${customProf.name}` : '自定义API')
      : '酒馆同款';
    modeBtn.textContent = WINDOW_LABELS[settings.windowMode] || '全屏';
    settingsBtn.classList.toggle('is-active', activeView === 'settings');

    brandDot.classList.remove('is-ok', 'is-err');
    if (health?.ok) brandDot.classList.add('is-ok');
    else if (healthError) brandDot.classList.add('is-err');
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
    if (chatViewInstance) {
      lastKnownSessionMeta = chatViewInstance.getActiveSessionMeta?.() || lastKnownSessionMeta;
      chatViewInstance.destroy();
      chatViewInstance = null;
    }
    onboardingInstance = null;
    body.innerHTML = '';
  }

  async function showView(viewName) {
    activeView = viewName;
    unmountActiveView();
    refreshHeaderMeta();

    if (viewName === 'onboarding') {
      onboardingInstance = renderOnboardingView(body, {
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
        onFinishOnboarding: () => showView('chat'),
      });
      return;
    }

    if (viewName === 'settings') {
      renderSettingsPanel(body, {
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
        onBackToChat: () => showView('chat'),
      });
      return;
    }

    chatViewInstance = createChatView(body, {
      apiClient,
      agentRunner,
      getSettings,
      getHealth: () => health,
      onOpenSettings: () => showView('settings'),
    });
    await chatViewInstance.activate();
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
      || (!settings.onboardingCompleted || !health?.ok ? 'onboarding' : 'chat');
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
    if (activeView === 'settings') showView('chat');
    else showView('settings');
  };
  const onCloseClick = () => close();
  const onBackdropClick = () => close();
  const onKeyDown = (e) => {
    if (e.key === 'Escape' && isOpen) {
      close();
    }
  };

  modeBtn.addEventListener('click', onModeClick);
  settingsBtn.addEventListener('click', onSettingsClick);
  closeBtn.addEventListener('click', onCloseClick);
  backdrop.addEventListener('click', onBackdropClick);
  document.addEventListener('keydown', onKeyDown);

  disposers.push(() => {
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
