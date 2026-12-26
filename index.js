/**
 * 本地Agent写卡器 (local-card-agent) — SillyTavern 1.19+ UI Extension Entry.
 * - Uses SillyTavern.getContext() + SillyTavern.libs (zero fragile relative imports)
 * - Exports ST 1.17+/1.18+/1.19+ lifecycle hooks: onActivate, onEnable, onDisable, onClean
 * - Idempotent singleton runtime with clean teardown on disable/reload
 */
import { createWorkbench } from './client/workbench.js';
import { getContextSafe } from './client/st-bridge.js';
import { cleanAllLocalExtensionData } from './client/storage.js';

const RUNTIME_KEY = '__LOCAL_CARD_AGENT_RUNTIME__';

let mounted = false;
let disabled = false;
let appReadyBound = false;
let appReadyHandler = null;
let fallbackTimer = null;

function mountRuntimeNow() {
  if (mounted || disabled) return;
  // Clean up any stale instance from a previous hot-reload
  try {
    globalThis[RUNTIME_KEY]?.destroy?.();
  } catch {
    // ignore
  }
  const workbench = createWorkbench();
  globalThis[RUNTIME_KEY] = workbench;
  mounted = true;
}

function unbindAppReady() {
  if (fallbackTimer !== null) {
    clearTimeout(fallbackTimer);
    fallbackTimer = null;
  }
  if (!appReadyBound || !appReadyHandler) return;
  const ctx = getContextSafe();
  const evt = ctx?.event_types?.APP_READY || ctx?.eventTypes?.APP_READY;
  try {
    if (ctx?.eventSource?.removeListener && evt) {
      ctx.eventSource.removeListener(evt, appReadyHandler);
    }
  } catch {
    // ignore
  }
  appReadyBound = false;
  appReadyHandler = null;
}

function scheduleBootstrap() {
  if (mounted || disabled) return;
  const ctx = getContextSafe();
  const evt = ctx?.event_types?.APP_READY || ctx?.eventTypes?.APP_READY;

  // If ST top bar or DOM is already present, mount immediately; otherwise wait for APP_READY/DOMContentLoaded
  if (document.readyState !== 'loading' && document.getElementById('top-settings-holder')) {
    mountRuntimeNow();
    return;
  }

  if (ctx?.eventSource && evt && !appReadyBound) {
    appReadyBound = true;
    appReadyHandler = () => {
      unbindAppReady();
      mountRuntimeNow();
    };
    ctx.eventSource.once(evt, appReadyHandler);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => mountRuntimeNow(), { once: true });
  } else {
    fallbackTimer = setTimeout(() => {
      fallbackTimer = null;
      mountRuntimeNow();
    }, 0);
  }
}

export async function onActivate() {
  disabled = false;
  scheduleBootstrap();
}

export async function onEnable() {
  disabled = false;
  scheduleBootstrap();
}

export async function onDisable() {
  disabled = true;
  unbindAppReady();
  try {
    globalThis[RUNTIME_KEY]?.destroy?.();
    delete globalThis[RUNTIME_KEY];
  } catch {
    // ignore
  }
  mounted = false;
}

export async function onClean() {
  await onDisable();
  await cleanAllLocalExtensionData();
}

// Defensive fallback for hosts that load index.js directly without firing manifest.hooks.activate
if (typeof document !== 'undefined') {
  scheduleBootstrap();
}
