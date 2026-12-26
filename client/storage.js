import {
  CHANNEL_MODES,
  DEFAULT_LIMITS,
  DEFAULT_WORKSPACE_ID,
  PERMISSION_MODES,
  STORAGE_KEYS,
  WINDOW_MODES,
} from '../shared/constants.js';
import { getContextSafe, getLibsSafe } from './st-bridge.js';

export const DEFAULT_SETTINGS = Object.freeze({
  onboardingCompleted: false,
  channel: CHANNEL_MODES.ST,
  activeCustomProfileId: '',
  customProfiles: [], // [{ id, name, baseUrl, model, temperature, topP, maxTokens }] — NEVER stores apiKey!
  selectedPresetPromptIds: [],
  selectedExtensionPromptKeys: [],
  entries: {
    orb: true,
    topbar: true,
    extensionMenu: true,
  },
  windowMode: WINDOW_MODES.FULLSCREEN,
  permissionMode: PERMISSION_MODES.WORKSPACE_AUTO,
  maxSteps: DEFAULT_LIMITS.MAX_AGENT_STEPS,
  customConcurrency: DEFAULT_LIMITS.CUSTOM_CHANNEL_CONCURRENCY,
  activeWorkspaceId: DEFAULT_WORKSPACE_ID,
  activeSessionId: '',
});

const DEFAULT_ORB_PLACEMENT = Object.freeze({
  version: 1,
  fx: 0.94,
  fy: 0.62,
  side: 'right',
  docked: true,
});

let fallbackSettingsCache = null;

function cloneDefaultSettings() {
  return JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
}

function getLocalStorageSafe() {
  try {
    return globalThis.localStorage || null;
  } catch {
    return null;
  }
}

/**
 * Returns non-secret plugin settings stored in ST `extensionSettings['local-card-agent']`.
 * Defensively strips any accidental `apiKey` field so secrets NEVER touch server `settings.json`.
 */
export function getSettings() {
  const ctx = getContextSafe();
  let target;

  if (ctx?.extensionSettings) {
    if (!ctx.extensionSettings[STORAGE_KEYS.EXTENSION_SETTINGS]) {
      ctx.extensionSettings[STORAGE_KEYS.EXTENSION_SETTINGS] = cloneDefaultSettings();
    }
    target = ctx.extensionSettings[STORAGE_KEYS.EXTENSION_SETTINGS];
  } else {
    if (!fallbackSettingsCache) {
      fallbackSettingsCache = cloneDefaultSettings();
    }
    target = fallbackSettingsCache;
  }

  // Ensure all default fields exist without clobbering user values
  const defaults = cloneDefaultSettings();
  for (const [key, val] of Object.entries(defaults)) {
    if (!Object.prototype.hasOwnProperty.call(target, key) || target[key] === undefined) {
      target[key] = val;
    }
  }
  if (!target.entries || typeof target.entries !== 'object') {
    target.entries = { ...defaults.entries };
  } else {
    target.entries = { ...defaults.entries, ...target.entries };
  }
  if (!Array.isArray(target.customProfiles)) {
    target.customProfiles = [];
  } else {
    // Hard invariant: strip any apiKey field before saving to ST extensionSettings
    target.customProfiles = target.customProfiles.map((p) => {
      const { apiKey: _stripped, ...rest } = p || {};
      return rest;
    });
  }
  if (!Array.isArray(target.selectedPresetPromptIds)) {
    target.selectedPresetPromptIds = [];
  }
  if (!Array.isArray(target.selectedExtensionPromptKeys)) {
    target.selectedExtensionPromptKeys = [];
  }

  return target;
}

export function saveSettings() {
  const settings = getSettings();
  // Re-enforce zero apiKey inside ST extensionSettings
  if (Array.isArray(settings.customProfiles)) {
    for (const profile of settings.customProfiles) {
      if (profile && Object.prototype.hasOwnProperty.call(profile, 'apiKey')) {
        delete profile.apiKey;
      }
    }
  }
  const ctx = getContextSafe();
  try {
    ctx?.saveSettingsDebounced?.();
  } catch {
    // ignore outside ST runtime
  }
}

export function updateSettings(patch) {
  const settings = getSettings();
  Object.assign(settings, patch);
  saveSettings();
  return settings;
}

// ── Browser-only Secret Storage (`localStorage`, NEVER written to backend server) ──

function readSecretsStore() {
  const ls = getLocalStorageSafe();
  if (!ls) return { version: 1, apiKeys: {} };
  try {
    const raw = ls.getItem(STORAGE_KEYS.LOCAL_SECRETS);
    if (!raw) return { version: 1, apiKeys: {} };
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || typeof parsed.apiKeys !== 'object') {
      return { version: 1, apiKeys: {} };
    }
    return { version: 1, apiKeys: { ...parsed.apiKeys } };
  } catch {
    return { version: 1, apiKeys: {} };
  }
}

function writeSecretsStore(store) {
  const ls = getLocalStorageSafe();
  if (!ls) return;
  try {
    ls.setItem(STORAGE_KEYS.LOCAL_SECRETS, JSON.stringify({
      version: 1,
      apiKeys: store.apiKeys || {},
    }));
  } catch {
    // ignore quota error
  }
}

export function getProfileApiKey(profileId) {
  if (!profileId) return '';
  const store = readSecretsStore();
  return typeof store.apiKeys[profileId] === 'string' ? store.apiKeys[profileId] : '';
}

export function setProfileApiKey(profileId, apiKey) {
  if (!profileId) return;
  const store = readSecretsStore();
  const trimmed = String(apiKey || '').trim();
  if (trimmed) {
    store.apiKeys[profileId] = trimmed;
  } else {
    delete store.apiKeys[profileId];
  }
  writeSecretsStore(store);
}

export function deleteProfileApiKey(profileId) {
  if (!profileId) return;
  const store = readSecretsStore();
  delete store.apiKeys[profileId];
  writeSecretsStore(store);
}

export function getActiveCustomProfile() {
  const settings = getSettings();
  const profile = settings.customProfiles.find((p) => p.id === settings.activeCustomProfileId)
    || settings.customProfiles[0]
    || null;
  if (!profile) return null;
  return {
    ...profile,
    apiKey: getProfileApiKey(profile.id),
  };
}

export function upsertCustomProfile(profileInput) {
  const settings = getSettings();
  const id = profileInput.id || `prof_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const meta = {
    id,
    name: String(profileInput.name || '自定义模型').trim().slice(0, 60),
    baseUrl: String(profileInput.baseUrl || '').trim(),
    model: String(profileInput.model || '').trim(),
    temperature: profileInput.temperature === '' || profileInput.temperature == null
      ? null
      : Number(profileInput.temperature),
    topP: profileInput.topP === '' || profileInput.topP == null
      ? null
      : Number(profileInput.topP),
    maxTokens: profileInput.maxTokens === '' || profileInput.maxTokens == null
      ? 4096
      : Math.max(64, Math.floor(Number(profileInput.maxTokens) || 4096)),
  };

  const idx = settings.customProfiles.findIndex((p) => p.id === id);
  if (idx >= 0) {
    settings.customProfiles[idx] = meta;
  } else {
    settings.customProfiles.push(meta);
  }
  if (!settings.activeCustomProfileId) {
    settings.activeCustomProfileId = id;
  }
  saveSettings();

  if (typeof profileInput.apiKey === 'string') {
    setProfileApiKey(id, profileInput.apiKey);
  }
  return meta;
}

export function removeCustomProfile(profileId) {
  const settings = getSettings();
  settings.customProfiles = settings.customProfiles.filter((p) => p.id !== profileId);
  if (settings.activeCustomProfileId === profileId) {
    settings.activeCustomProfileId = settings.customProfiles[0]?.id || '';
  }
  saveSettings();
  deleteProfileApiKey(profileId);
}

/**
 * Local-only config export/import for migrating between browsers/devices (zero network sync).
 */
export function exportLocalConfigBundle({ includeSecrets = false } = {}) {
  const settings = getSettings();
  const payload = {
    schema: 'local-card-agent-config',
    version: 1,
    exportedAt: new Date().toISOString(),
    settings: JSON.parse(JSON.stringify(settings)),
  };
  if (includeSecrets) {
    payload.localSecrets = readSecretsStore();
  }
  return JSON.stringify(payload, null, 2);
}

export function importLocalConfigBundle(jsonText) {
  const parsed = JSON.parse(String(jsonText || ''));
  if (!parsed || parsed.schema !== 'local-card-agent-config' || !parsed.settings) {
    throw new Error('配置文件格式不匹配（需要 local-card-agent-config JSON）。');
  }
  const incoming = parsed.settings;
  const safeProfiles = Array.isArray(incoming.customProfiles)
    ? incoming.customProfiles.map(({ apiKey: _drop, ...rest }) => rest)
    : [];

  updateSettings({
    channel: incoming.channel === CHANNEL_MODES.CUSTOM ? CHANNEL_MODES.CUSTOM : CHANNEL_MODES.ST,
    activeCustomProfileId: String(incoming.activeCustomProfileId || ''),
    customProfiles: safeProfiles,
    selectedPresetPromptIds: Array.isArray(incoming.selectedPresetPromptIds)
      ? incoming.selectedPresetPromptIds.map(String)
      : [],
    selectedExtensionPromptKeys: Array.isArray(incoming.selectedExtensionPromptKeys)
      ? incoming.selectedExtensionPromptKeys.map(String)
      : [],
    entries: { ...DEFAULT_SETTINGS.entries, ...(incoming.entries || {}) },
    windowMode: Object.values(WINDOW_MODES).includes(incoming.windowMode)
      ? incoming.windowMode
      : WINDOW_MODES.FULLSCREEN,
    permissionMode: Object.values(PERMISSION_MODES).includes(incoming.permissionMode)
      ? incoming.permissionMode
      : PERMISSION_MODES.WORKSPACE_AUTO,
    maxSteps: Math.max(
      DEFAULT_LIMITS.MIN_AGENT_STEPS,
      Math.min(DEFAULT_LIMITS.MAX_ALLOWED_AGENT_STEPS, Number(incoming.maxSteps) || DEFAULT_LIMITS.MAX_AGENT_STEPS),
    ),
  });

  if (parsed.localSecrets?.apiKeys && typeof parsed.localSecrets.apiKeys === 'object') {
    const store = readSecretsStore();
    for (const [id, key] of Object.entries(parsed.localSecrets.apiKeys)) {
      if (typeof key === 'string' && key.trim()) {
        store.apiKeys[id] = key.trim();
      }
    }
    writeSecretsStore(store);
  }
  return getSettings();
}

// ── Orb Placement (Browser-local, normalized 0..1 coordinates per C11 §5.3) ──

export function loadOrbPlacement() {
  const ls = getLocalStorageSafe();
  if (!ls) return { ...DEFAULT_ORB_PLACEMENT };
  try {
    const raw = ls.getItem(STORAGE_KEYS.ORB_PLACEMENT);
    if (!raw) return { ...DEFAULT_ORB_PLACEMENT };
    const parsed = JSON.parse(raw);
    const fx = Number(parsed?.fx);
    const fy = Number(parsed?.fy);
    return {
      version: 1,
      fx: Number.isFinite(fx) ? Math.max(0, Math.min(1, fx)) : DEFAULT_ORB_PLACEMENT.fx,
      fy: Number.isFinite(fy) ? Math.max(0, Math.min(1, fy)) : DEFAULT_ORB_PLACEMENT.fy,
      side: parsed?.side === 'left' ? 'left' : 'right',
      docked: parsed?.docked !== false,
    };
  } catch {
    return { ...DEFAULT_ORB_PLACEMENT };
  }
}

export function saveOrbPlacement(state) {
  const ls = getLocalStorageSafe();
  if (!ls) return;
  try {
    ls.setItem(STORAGE_KEYS.ORB_PLACEMENT, JSON.stringify({
      version: 1,
      fx: Math.max(0, Math.min(1, Number(state.fx) || DEFAULT_ORB_PLACEMENT.fx)),
      fy: Math.max(0, Math.min(1, Number(state.fy) || DEFAULT_ORB_PLACEMENT.fy)),
      side: state.side === 'left' ? 'left' : 'right',
      docked: state.docked !== false,
    }));
  } catch {
    // ignore
  }
}

export function resetOrbPlacement() {
  saveOrbPlacement(DEFAULT_ORB_PLACEMENT);
  return { ...DEFAULT_ORB_PLACEMENT };
}

export async function cleanAllLocalExtensionData() {
  const ls = getLocalStorageSafe();
  try {
    ls?.removeItem(STORAGE_KEYS.LOCAL_SECRETS);
    ls?.removeItem(STORAGE_KEYS.ORB_PLACEMENT);
  } catch {
    // ignore
  }
  const { localforage } = getLibsSafe();
  if (localforage?.removeItem) {
    await localforage.removeItem(`${STORAGE_KEYS.EXTENSION_SETTINGS}_cache`).catch(() => {});
  }
}
