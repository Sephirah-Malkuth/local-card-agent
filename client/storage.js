import {
  CHANNEL_MODES,
  DEFAULT_LIMITS,
  DEFAULT_LLM_PARAMS,
  DEFAULT_WORKSPACE_ID,
  PERMISSION_MODES,
  STORAGE_KEYS,
  WINDOW_MODES,
  normalizeLlmParams,
  pickExplicitLlmParams,
} from '../shared/constants.js';
import { getChatCompletionSettings, getContextSafe, getLibsSafe } from './st-bridge.js';

const MAX_CACHED_MODELS = 200;

export const DEFAULT_SETTINGS = Object.freeze({
  onboardingCompleted: false,
  channel: CHANNEL_MODES.ST,
  stParams: { ...DEFAULT_LLM_PARAMS },
  activeCustomProfileId: '',
  customProfiles: [], // [{ id, name, baseUrl, model, fetchedModelsCache, params }] — NEVER stores apiKey!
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
  homeSessionsCollapsed: false,
  showArchivedSessions: false,
  sidebarCollapsed: false,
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

function sanitizeFetchedModelsCache(models) {
  if (!Array.isArray(models)) return [];
  const seen = new Set();
  const out = [];
  for (const item of models) {
    const id = typeof item === 'string'
      ? item.trim()
      : (item && typeof item === 'object' ? String(item.id || '').trim() : '');
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= MAX_CACHED_MODELS) break;
  }
  return out;
}

function normalizeCustomProfileMeta(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const id = String(src.id || '').trim() || `prof_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const rawParams = src.params && typeof src.params === 'object' ? src.params : src;
  return {
    id,
    name: String(src.name || '自定义方案').trim().slice(0, 60) || '自定义方案',
    baseUrl: String(src.baseUrl || '').trim(),
    model: String(src.model || '').trim(),
    fetchedModelsCache: sanitizeFetchedModelsCache(src.fetchedModelsCache),
    params: normalizeLlmParams(rawParams),
  };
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

  target.stParams = normalizeLlmParams(target.stParams);
  target.homeSessionsCollapsed = Boolean(target.homeSessionsCollapsed);
  target.showArchivedSessions = Boolean(target.showArchivedSessions);
  target.sidebarCollapsed = Boolean(target.sidebarCollapsed);

  if (!Array.isArray(target.customProfiles)) {
    target.customProfiles = [];
  } else {
    // Hard invariant: strip any apiKey field & normalize params before saving to ST extensionSettings
    target.customProfiles = target.customProfiles.map((p) => normalizeCustomProfileMeta(p));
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
  const safePatch = { ...(patch || {}) };
  if (Object.prototype.hasOwnProperty.call(safePatch, 'stParams')) {
    safePatch.stParams = normalizeLlmParams(safePatch.stParams);
  }
  if (Array.isArray(safePatch.customProfiles)) {
    safePatch.customProfiles = safePatch.customProfiles.map((p) => normalizeCustomProfileMeta(p));
  }
  Object.assign(settings, safePatch);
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
    params: normalizeLlmParams(profile.params),
    apiKey: getProfileApiKey(profile.id),
  };
}

export function getActiveApiSchemeSummary() {
  const settings = getSettings();
  if (settings.channel === CHANNEL_MODES.CUSTOM) {
    const prof = getActiveCustomProfile();
    const explicitCount = prof ? Object.keys(pickExplicitLlmParams(prof.params)).length : 0;
    return {
      channel: CHANNEL_MODES.CUSTOM,
      isCustom: true,
      profileId: prof?.id || '',
      label: prof ? `独立:${prof.name}` : '自定义API（未配置）',
      name: prof?.name || '自定义 API',
      model: prof?.model || '未填模型',
      hasKey: Boolean(prof?.apiKey),
      explicitParamCount: explicitCount,
    };
  }
  const oai = getChatCompletionSettings();
  const source = oai?.chat_completion_source || 'openai';
  const explicitCount = Object.keys(pickExplicitLlmParams(settings.stParams)).length;
  return {
    channel: CHANNEL_MODES.ST,
    isCustom: false,
    profileId: 'st',
    label: '酒馆同款',
    name: '复用酒馆同款 API',
    model: source,
    hasKey: true,
    explicitParamCount: explicitCount,
  };
}

export function upsertCustomProfile(profileInput) {
  const settings = getSettings();
  const id = profileInput.id || `prof_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const existing = settings.customProfiles.find((p) => p.id === id) || null;
  const rawParams = profileInput.params !== undefined ? profileInput.params : profileInput;
  const meta = {
    id,
    name: String(profileInput.name || '自定义方案').trim().slice(0, 60) || '自定义方案',
    baseUrl: String(profileInput.baseUrl || '').trim(),
    model: String(profileInput.model || '').trim(),
    fetchedModelsCache: profileInput.fetchedModelsCache !== undefined
      ? sanitizeFetchedModelsCache(profileInput.fetchedModelsCache)
      : (existing ? sanitizeFetchedModelsCache(existing.fetchedModelsCache) : []),
    params: normalizeLlmParams(rawParams),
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

export function duplicateCustomProfile(profileId) {
  const settings = getSettings();
  const source = settings.customProfiles.find((p) => p.id === profileId);
  if (!source) return null;
  const sourceKey = getProfileApiKey(source.id);
  const baseName = source.name.replace(/\s*\(副本(?:\s*\d+)?\)$/, '');
  const copy = upsertCustomProfile({
    name: `${baseName} (副本)`.slice(0, 60),
    baseUrl: source.baseUrl,
    model: source.model,
    fetchedModelsCache: source.fetchedModelsCache,
    params: { ...source.params },
    apiKey: sourceKey,
  });
  return copy;
}

export function updateProfileFetchedModels(profileId, models) {
  if (!profileId) return [];
  const settings = getSettings();
  const target = settings.customProfiles.find((p) => p.id === profileId);
  const cleaned = sanitizeFetchedModelsCache(models);
  if (!target) return cleaned;
  target.fetchedModelsCache = cleaned;
  saveSettings();
  return cleaned;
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
    ? incoming.customProfiles.map((p) => normalizeCustomProfileMeta(p))
    : [];

  updateSettings({
    channel: incoming.channel === CHANNEL_MODES.CUSTOM ? CHANNEL_MODES.CUSTOM : CHANNEL_MODES.ST,
    stParams: normalizeLlmParams(incoming.stParams),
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
    customConcurrency: Math.max(
      1,
      Math.min(
        DEFAULT_LIMITS.CUSTOM_CHANNEL_MAX_CONCURRENCY,
        Number(incoming.customConcurrency) || DEFAULT_LIMITS.CUSTOM_CHANNEL_CONCURRENCY,
      ),
    ),
    homeSessionsCollapsed: Boolean(incoming.homeSessionsCollapsed),
    showArchivedSessions: Boolean(incoming.showArchivedSessions),
    sidebarCollapsed: Boolean(incoming.sidebarCollapsed),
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
