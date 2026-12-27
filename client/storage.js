import {
  CHANNEL_MODES,
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  DEFAULT_LIMITS,
  DEFAULT_LLM_PARAMS,
  DEFAULT_WORKSPACE_ID,
  PERMISSION_MODES,
  STORAGE_KEYS,
  SUBAGENT_MODES,
  THEME_MODES,
  WEB_SEARCH_AUTH_MODES,
  WINDOW_MODES,
  WORKBENCH_VIEW_MODES,
  normalizeLlmParams,
  pickExplicitLlmParams,
} from '../shared/constants.js';
import {
  getActiveStModelName,
  getChatCompletionSettings,
  getContextSafe,
  getLibsSafe,
} from './st-bridge.js';

const MAX_CACHED_MODELS = 200;

export const DEFAULT_SETTINGS = Object.freeze({
  onboardingCompleted: false,
  channel: CHANNEL_MODES.ST,
  stModelOverride: '', // Empty = follow active ST model; non-empty = local plugin-only override (NEVER mutates ST)
  stParams: { ...DEFAULT_LLM_PARAMS },
  activeStProfileId: '',
  stProfiles: [], // [{ id, name, source, model, customUrl, fetchedModelsCache, params }] — passthrough ST profiles, zero apiKey!
  activeCustomProfileId: '',
  customProfiles: [], // [{ id, name, baseUrl, model, fetchedModelsCache, params }] — NEVER stores apiKey!
  selectedPresetPromptIds: [],
  customSystemPrompt: '',
  enableBuiltinChecklist: false,
  entries: {
    orb: true,
    topbar: true,
    extensionMenu: true,
  },
  windowMode: WINDOW_MODES.FULLSCREEN,
  workbenchViewMode: WORKBENCH_VIEW_MODES.CHAT,
  theme: THEME_MODES.LIGHT,
  contextWindowAuto: true,
  contextWindowTokens: DEFAULT_CONTEXT_WINDOW_TOKENS,
  permissionMode: PERMISSION_MODES.WORKSPACE_AUTO,
  maxSteps: DEFAULT_LIMITS.MAX_AGENT_STEPS,
  customConcurrency: DEFAULT_LIMITS.CUSTOM_CHANNEL_CONCURRENCY,
  subagent: {
    enabled: true,
    mode: SUBAGENT_MODES.FOLLOW_MAIN,
    fixedProfileId: 'st',
    pool: [], // [{ profileId: 'st' | '<customProfileId>', specialty: '' }]
  },
  webSearch: {
    enabled: false, // STRICTLY disabled by default; NEVER stores apiKey!
    endpointUrl: '',
    method: 'POST',
    authMode: WEB_SEARCH_AUTH_MODES.BEARER,
    queryParam: 'q',
    maxResults: DEFAULT_LIMITS.WEB_SEARCH_DEFAULT_RESULTS,
  },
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

function normalizeStProfileMeta(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const id = String(src.id || '').trim() || `stprof_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const rawParams = src.params && typeof src.params === 'object' ? src.params : src;
  return {
    id,
    name: String(src.name || '酒馆穿透方案').trim().slice(0, 60) || '酒馆穿透方案',
    source: String(src.source || 'custom').trim().slice(0, 60) || 'custom',
    model: String(src.model || '').trim().slice(0, 160),
    customUrl: String(src.customUrl || '').trim().slice(0, 512),
    fetchedModelsCache: sanitizeFetchedModelsCache(src.fetchedModelsCache),
    params: normalizeLlmParams(rawParams),
  };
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

function normalizeSubagentConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const enabled = src.enabled !== false;
  const mode = Object.values(SUBAGENT_MODES).includes(src.mode)
    ? src.mode
    : SUBAGENT_MODES.FOLLOW_MAIN;
  const fixedProfileId = String(src.fixedProfileId || 'st').trim() || 'st';
  const rawPool = Array.isArray(src.pool) ? src.pool : [];
  const seen = new Set();
  const pool = [];
  for (const item of rawPool) {
    if (!item || typeof item !== 'object') continue;
    const profileId = String(item.profileId || '').trim();
    if (!profileId || seen.has(profileId)) continue;
    seen.add(profileId);
    pool.push({
      profileId,
      specialty: String(item.specialty || '').trim().slice(0, 120),
    });
  }
  return { enabled, mode, fixedProfileId, pool };
}

function normalizeWebSearchConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const rawAuthMode = String(src.authMode || WEB_SEARCH_AUTH_MODES.BEARER).trim().toLowerCase();
  const authMode = Object.values(WEB_SEARCH_AUTH_MODES).includes(rawAuthMode)
    ? rawAuthMode
    : WEB_SEARCH_AUTH_MODES.BEARER;
  return {
    enabled: Boolean(src.enabled),
    endpointUrl: String(src.endpointUrl || '').trim(),
    method: String(src.method || 'POST').toUpperCase() === 'GET' ? 'GET' : 'POST',
    authMode,
    queryParam: String(src.queryParam || 'q').trim().slice(0, 40) || 'q',
    maxResults: Math.max(
      1,
      Math.min(
        DEFAULT_LIMITS.WEB_SEARCH_MAX_RESULTS,
        Number(src.maxResults) || DEFAULT_LIMITS.WEB_SEARCH_DEFAULT_RESULTS,
      ),
    ),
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

  target.stModelOverride = typeof target.stModelOverride === 'string'
    ? target.stModelOverride.trim().slice(0, 160)
    : '';
  target.stParams = normalizeLlmParams(target.stParams);
  target.workbenchViewMode = Object.values(WORKBENCH_VIEW_MODES).includes(target.workbenchViewMode)
    ? target.workbenchViewMode
    : WORKBENCH_VIEW_MODES.CHAT;
  target.theme = Object.values(THEME_MODES).includes(target.theme)
    ? target.theme
    : THEME_MODES.LIGHT;
  target.contextWindowAuto = target.contextWindowAuto !== false;
  const ctxWin = Number(target.contextWindowTokens);
  target.contextWindowTokens = Number.isFinite(ctxWin) && ctxWin >= 4096
    ? Math.floor(ctxWin)
    : DEFAULT_CONTEXT_WINDOW_TOKENS;
  target.permissionMode = Object.values(PERMISSION_MODES).includes(target.permissionMode)
    ? target.permissionMode
    : PERMISSION_MODES.WORKSPACE_AUTO;
  target.subagent = normalizeSubagentConfig(target.subagent);
  target.webSearch = normalizeWebSearchConfig(target.webSearch);
  target.homeSessionsCollapsed = Boolean(target.homeSessionsCollapsed);
  target.showArchivedSessions = Boolean(target.showArchivedSessions);
  target.sidebarCollapsed = Boolean(target.sidebarCollapsed);

  if (!Array.isArray(target.stProfiles)) {
    target.stProfiles = [];
  } else {
    target.stProfiles = target.stProfiles.map((p) => normalizeStProfileMeta(p));
  }
  if (!Array.isArray(target.customProfiles)) {
    target.customProfiles = [];
  } else {
    // Hard invariant: strip any apiKey field & normalize params before saving to ST extensionSettings
    target.customProfiles = target.customProfiles.map((p) => normalizeCustomProfileMeta(p));
  }
  if (!Array.isArray(target.selectedPresetPromptIds)) {
    target.selectedPresetPromptIds = [];
  }
  target.customSystemPrompt = typeof target.customSystemPrompt === 'string'
    ? target.customSystemPrompt.slice(0, DEFAULT_LIMITS.CUSTOM_SYSTEM_PROMPT_MAX_CHARS)
    : '';
  target.enableBuiltinChecklist = Boolean(target.enableBuiltinChecklist);
  // Clean up deprecated legacy field if present in older settings.json
  if (Object.prototype.hasOwnProperty.call(target, 'selectedExtensionPromptKeys')) {
    delete target.selectedExtensionPromptKeys;
  }

  return target;
}

export function saveSettings() {
  const settings = getSettings();
  // Re-enforce zero apiKey inside ST extensionSettings
  if (Array.isArray(settings.stProfiles)) {
    for (const profile of settings.stProfiles) {
      if (profile && Object.prototype.hasOwnProperty.call(profile, 'apiKey')) {
        delete profile.apiKey;
      }
    }
  }
  if (Array.isArray(settings.customProfiles)) {
    for (const profile of settings.customProfiles) {
      if (profile && Object.prototype.hasOwnProperty.call(profile, 'apiKey')) {
        delete profile.apiKey;
      }
    }
  }
  if (settings.webSearch && Object.prototype.hasOwnProperty.call(settings.webSearch, 'apiKey')) {
    delete settings.webSearch.apiKey;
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
  if (Object.prototype.hasOwnProperty.call(safePatch, 'stModelOverride')) {
    safePatch.stModelOverride = typeof safePatch.stModelOverride === 'string'
      ? safePatch.stModelOverride.trim().slice(0, 160)
      : '';
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'stParams')) {
    safePatch.stParams = normalizeLlmParams(safePatch.stParams);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'subagent')) {
    safePatch.subagent = normalizeSubagentConfig(safePatch.subagent);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'webSearch')) {
    safePatch.webSearch = normalizeWebSearchConfig(safePatch.webSearch);
  }
  if (Array.isArray(safePatch.stProfiles)) {
    safePatch.stProfiles = safePatch.stProfiles.map((p) => normalizeStProfileMeta(p));
  }
  if (Array.isArray(safePatch.customProfiles)) {
    safePatch.customProfiles = safePatch.customProfiles.map((p) => normalizeCustomProfileMeta(p));
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'theme')) {
    safePatch.theme = Object.values(THEME_MODES).includes(safePatch.theme)
      ? safePatch.theme
      : THEME_MODES.LIGHT;
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'contextWindowTokens')) {
    const n = Number(safePatch.contextWindowTokens);
    safePatch.contextWindowTokens = Number.isFinite(n) && n >= 4096
      ? Math.floor(n)
      : DEFAULT_CONTEXT_WINDOW_TOKENS;
    if (!Object.prototype.hasOwnProperty.call(safePatch, 'contextWindowAuto')) {
      safePatch.contextWindowAuto = false;
    }
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'contextWindowAuto')) {
    safePatch.contextWindowAuto = Boolean(safePatch.contextWindowAuto);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'permissionMode')) {
    safePatch.permissionMode = Object.values(PERMISSION_MODES).includes(safePatch.permissionMode)
      ? safePatch.permissionMode
      : PERMISSION_MODES.WORKSPACE_AUTO;
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'customSystemPrompt')) {
    safePatch.customSystemPrompt = typeof safePatch.customSystemPrompt === 'string'
      ? safePatch.customSystemPrompt.slice(0, DEFAULT_LIMITS.CUSTOM_SYSTEM_PROMPT_MAX_CHARS)
      : '';
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'enableBuiltinChecklist')) {
    safePatch.enableBuiltinChecklist = Boolean(safePatch.enableBuiltinChecklist);
  }
  if (
    Object.prototype.hasOwnProperty.call(safePatch, 'activeWorkspaceId')
    && safePatch.activeWorkspaceId !== settings.activeWorkspaceId
    && !Object.prototype.hasOwnProperty.call(safePatch, 'activeSessionId')
  ) {
    safePatch.activeSessionId = '';
  }
  delete safePatch.selectedExtensionPromptKeys;
  Object.assign(settings, safePatch);
  saveSettings();
  return settings;
}

// ── Browser-only Secret Storage (`localStorage`, NEVER written to backend server) ──

function readSecretsStore() {
  const ls = getLocalStorageSafe();
  if (!ls) return { version: 1, apiKeys: {}, webSearchApiKey: '' };
  try {
    const raw = ls.getItem(STORAGE_KEYS.LOCAL_SECRETS);
    if (!raw) return { version: 1, apiKeys: {}, webSearchApiKey: '' };
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') {
      return { version: 1, apiKeys: {}, webSearchApiKey: '' };
    }
    return {
      version: 1,
      apiKeys: parsed.apiKeys && typeof parsed.apiKeys === 'object' ? { ...parsed.apiKeys } : {},
      webSearchApiKey: typeof parsed.webSearchApiKey === 'string' ? parsed.webSearchApiKey : '',
    };
  } catch {
    return { version: 1, apiKeys: {}, webSearchApiKey: '' };
  }
}

function writeSecretsStore(store) {
  const ls = getLocalStorageSafe();
  if (!ls) return;
  try {
    ls.setItem(STORAGE_KEYS.LOCAL_SECRETS, JSON.stringify({
      version: 1,
      apiKeys: store.apiKeys || {},
      webSearchApiKey: typeof store.webSearchApiKey === 'string' ? store.webSearchApiKey : '',
    }));
  } catch {
    // ignore quota error
  }
}

export function getWebSearchApiKey() {
  const store = readSecretsStore();
  return store.webSearchApiKey || '';
}

export function setWebSearchApiKey(apiKey) {
  const store = readSecretsStore();
  store.webSearchApiKey = String(apiKey || '').trim();
  writeSecretsStore(store);
}

export function getStProfileById(profileId) {
  if (!profileId || profileId === 'st') return null;
  const settings = getSettings();
  const profile = (settings.stProfiles || []).find((p) => p.id === profileId) || null;
  if (!profile) return null;
  return {
    ...profile,
    params: normalizeLlmParams(profile.params),
  };
}

export function getActiveStProfile() {
  const settings = getSettings();
  const list = settings.stProfiles || [];
  const profile = list.find((p) => p.id === settings.activeStProfileId) || list[0] || null;
  if (!profile) return null;
  return {
    ...profile,
    params: normalizeLlmParams(profile.params),
  };
}

export function getCustomProfileWithKey(profileId) {
  if (!profileId || profileId === 'st') return null;
  const settings = getSettings();
  const profile = settings.customProfiles.find((p) => p.id === profileId) || null;
  if (!profile) return null;
  return {
    ...profile,
    params: normalizeLlmParams(profile.params),
    apiKey: getProfileApiKey(profile.id),
  };
}

export function getSubagentPoolDescriptors(settingsOverride = null) {
  const settings = settingsOverride || getSettings();
  const sub = normalizeSubagentConfig(settings.subagent);
  if (!sub.enabled || sub.mode !== SUBAGENT_MODES.MODEL_POOL || sub.pool.length === 0) {
    return [];
  }
  const customById = new Map((settings.customProfiles || []).map((p) => [p.id, p]));
  const stById = new Map((settings.stProfiles || []).map((p) => [p.id, p]));
  const out = [];
  for (const item of sub.pool) {
    if (item.profileId === 'st') {
      out.push({ id: 'st', name: '跟随酒馆当前 API（穿透拦截）', model: 'ST', specialty: item.specialty });
    } else if (stById.has(item.profileId)) {
      const sp = stById.get(item.profileId);
      out.push({ id: sp.id, name: `${sp.name} [酒馆穿透:${sp.source}]`, model: sp.model || sp.source, specialty: item.specialty });
    } else {
      const prof = customById.get(item.profileId);
      if (prof) {
        out.push({ id: prof.id, name: prof.name, model: prof.model, specialty: item.specialty });
      }
    }
  }
  return out;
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
      isStProfile: false,
      passesThroughStHooks: false,
      profileId: prof?.id || '',
      label: prof ? `独立:${prof.name}` : '自定义API（未配置）',
      name: prof?.name || '自定义独立 API',
      model: prof?.model || '未填模型',
      hasKey: Boolean(prof?.apiKey),
      explicitParamCount: explicitCount,
    };
  }
  if (settings.channel === CHANNEL_MODES.ST_PROFILE) {
    const stProf = getActiveStProfile();
    if (stProf) {
      const explicitCount = Object.keys(pickExplicitLlmParams(stProf.params)).length;
      return {
        channel: CHANNEL_MODES.ST_PROFILE,
        isCustom: false,
        isStProfile: true,
        passesThroughStHooks: true,
        profileId: stProf.id,
        label: `酒馆方案:${stProf.name}`,
        name: stProf.name,
        source: stProf.source,
        customUrl: stProf.customUrl || '',
        stFollowModel: '',
        stModelOverride: '',
        isModelOverridden: false,
        model: stProf.model || stProf.source,
        hasKey: true,
        explicitParamCount: explicitCount,
      };
    }
  }
  const oai = getChatCompletionSettings();
  const source = oai?.chat_completion_source || 'openai';
  const stFollowModel = getActiveStModelName() || source;
  const stModelOverride = String(settings.stModelOverride || '').trim();
  const explicitCount = Object.keys(pickExplicitLlmParams(settings.stParams)).length;
  return {
    channel: CHANNEL_MODES.ST,
    isCustom: false,
    isStProfile: false,
    passesThroughStHooks: true,
    profileId: 'st',
    label: '跟随酒馆',
    name: '跟随酒馆',
    source,
    stFollowModel,
    stModelOverride,
    isModelOverridden: Boolean(stModelOverride),
    model: stModelOverride || stFollowModel,
    hasKey: true,
    explicitParamCount: explicitCount,
  };
}

export function setActiveStProfileModel(modelId) {
  const clean = String(modelId || '').trim().slice(0, 160);
  if (!clean) return false;
  const settings = getSettings();
  const list = settings.stProfiles || [];
  const prof = list.find((p) => p.id === settings.activeStProfileId) || list[0] || null;
  if (!prof) return false;
  prof.model = clean;
  saveSettings();
  return true;
}

export function upsertStProfile(profileInput) {
  const settings = getSettings();
  const id = profileInput.id || `stprof_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const existing = (settings.stProfiles || []).find((p) => p.id === id) || null;
  const rawParams = profileInput.params !== undefined ? profileInput.params : profileInput;
  const meta = {
    id,
    name: String(profileInput.name || '酒馆穿透方案').trim().slice(0, 60) || '酒馆穿透方案',
    source: String(profileInput.source || 'custom').trim().slice(0, 60) || 'custom',
    model: String(profileInput.model || '').trim().slice(0, 160),
    customUrl: String(profileInput.customUrl || '').trim().slice(0, 512),
    fetchedModelsCache: profileInput.fetchedModelsCache !== undefined
      ? sanitizeFetchedModelsCache(profileInput.fetchedModelsCache)
      : (existing ? sanitizeFetchedModelsCache(existing.fetchedModelsCache) : []),
    params: normalizeLlmParams(rawParams),
  };

  if (!Array.isArray(settings.stProfiles)) settings.stProfiles = [];
  const idx = settings.stProfiles.findIndex((p) => p.id === id);
  if (idx >= 0) {
    settings.stProfiles[idx] = meta;
  } else {
    settings.stProfiles.push(meta);
  }
  if (!settings.activeStProfileId) {
    settings.activeStProfileId = id;
  }
  saveSettings();
  return meta;
}

export function duplicateStProfile(profileId) {
  const settings = getSettings();
  const source = (settings.stProfiles || []).find((p) => p.id === profileId);
  if (!source) return null;
  const baseName = source.name.replace(/\s*\(副本(?:\s*\d+)?\)$/, '');
  return upsertStProfile({
    name: `${baseName} (副本)`.slice(0, 60),
    source: source.source,
    model: source.model,
    customUrl: source.customUrl,
    fetchedModelsCache: source.fetchedModelsCache,
    params: { ...source.params },
  });
}

export function updateStProfileFetchedModels(profileId, models) {
  if (!profileId) return [];
  const settings = getSettings();
  const target = (settings.stProfiles || []).find((p) => p.id === profileId);
  const cleaned = sanitizeFetchedModelsCache(models);
  if (!target) return cleaned;
  target.fetchedModelsCache = cleaned;
  saveSettings();
  return cleaned;
}

export function removeStProfile(profileId) {
  const settings = getSettings();
  settings.stProfiles = (settings.stProfiles || []).filter((p) => p.id !== profileId);
  if (settings.activeStProfileId === profileId) {
    settings.activeStProfileId = settings.stProfiles[0]?.id || '';
  }
  if (settings.stProfiles.length === 0 && settings.channel === CHANNEL_MODES.ST_PROFILE) {
    settings.channel = CHANNEL_MODES.ST;
  }
  if (settings.subagent && typeof settings.subagent === 'object') {
    if (settings.subagent.fixedProfileId === profileId) {
      settings.subagent.fixedProfileId = 'st';
    }
    if (Array.isArray(settings.subagent.pool)) {
      settings.subagent.pool = settings.subagent.pool.filter((item) => item?.profileId !== profileId);
    }
  }
  saveSettings();
}

export function getStModelOverride() {
  return String(getSettings().stModelOverride || '').trim();
}

export function setStModelOverride(modelId) {
  const clean = typeof modelId === 'string' ? modelId.trim().slice(0, 160) : '';
  updateSettings({ stModelOverride: clean });
  return clean;
}

export function setActiveCustomProfileModel(modelId) {
  const clean = String(modelId || '').trim();
  if (!clean) return false;
  const settings = getSettings();
  const prof = settings.customProfiles.find((p) => p.id === settings.activeCustomProfileId)
    || settings.customProfiles[0]
    || null;
  if (!prof) return false;
  prof.model = clean;
  saveSettings();
  return true;
}

export function getActiveReasoningEffort() {
  const settings = getSettings();
  if (settings.channel === CHANNEL_MODES.CUSTOM) {
    const prof = settings.customProfiles.find((p) => p.id === settings.activeCustomProfileId)
      || settings.customProfiles[0]
      || null;
    return normalizeLlmParams(prof?.params).reasoningEffort || '';
  }
  if (settings.channel === CHANNEL_MODES.ST_PROFILE) {
    const stProf = (settings.stProfiles || []).find((p) => p.id === settings.activeStProfileId)
      || (settings.stProfiles || [])[0]
      || null;
    if (stProf) {
      return normalizeLlmParams(stProf.params).reasoningEffort || '';
    }
  }
  return normalizeLlmParams(settings.stParams).reasoningEffort || '';
}

export function setActiveReasoningEffort(effort) {
  const clean = typeof effort === 'string' ? effort.trim().toLowerCase() : '';
  const settings = getSettings();
  if (settings.channel === CHANNEL_MODES.CUSTOM) {
    const prof = settings.customProfiles.find((p) => p.id === settings.activeCustomProfileId)
      || settings.customProfiles[0]
      || null;
    if (prof) {
      prof.params = normalizeLlmParams({ ...(prof.params || {}), reasoningEffort: clean });
      saveSettings();
      return clean;
    }
  }
  if (settings.channel === CHANNEL_MODES.ST_PROFILE) {
    const stProf = (settings.stProfiles || []).find((p) => p.id === settings.activeStProfileId)
      || (settings.stProfiles || [])[0]
      || null;
    if (stProf) {
      stProf.params = normalizeLlmParams({ ...(stProf.params || {}), reasoningEffort: clean });
      saveSettings();
      return clean;
    }
  }
  settings.stParams = normalizeLlmParams({ ...(settings.stParams || {}), reasoningEffort: clean });
  saveSettings();
  return clean;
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
  if (settings.customProfiles.length === 0 && settings.channel === CHANNEL_MODES.CUSTOM) {
    settings.channel = CHANNEL_MODES.ST;
  }
  // Clean up dangling references in sub-agent config
  if (settings.subagent && typeof settings.subagent === 'object') {
    if (settings.subagent.fixedProfileId === profileId) {
      settings.subagent.fixedProfileId = 'st';
    }
    if (Array.isArray(settings.subagent.pool)) {
      settings.subagent.pool = settings.subagent.pool.filter((item) => item?.profileId !== profileId);
    }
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
  const safeStProfiles = Array.isArray(incoming.stProfiles)
    ? incoming.stProfiles.map((p) => normalizeStProfileMeta(p))
    : [];
  const incomingActiveStId = String(incoming.activeStProfileId || '');
  const resolvedActiveStId = safeStProfiles.some((p) => p.id === incomingActiveStId)
    ? incomingActiveStId
    : (safeStProfiles[0]?.id || '');

  const safeProfiles = Array.isArray(incoming.customProfiles)
    ? incoming.customProfiles.map((p) => normalizeCustomProfileMeta(p))
    : [];

  const incomingActiveId = String(incoming.activeCustomProfileId || '');
  const resolvedActiveId = safeProfiles.some((p) => p.id === incomingActiveId)
    ? incomingActiveId
    : (safeProfiles[0]?.id || '');

  let resolvedChannel = CHANNEL_MODES.ST;
  if (incoming.channel === CHANNEL_MODES.CUSTOM && safeProfiles.length > 0) {
    resolvedChannel = CHANNEL_MODES.CUSTOM;
  } else if (incoming.channel === CHANNEL_MODES.ST_PROFILE && safeStProfiles.length > 0) {
    resolvedChannel = CHANNEL_MODES.ST_PROFILE;
  }

  updateSettings({
    channel: resolvedChannel,
    stModelOverride: typeof incoming.stModelOverride === 'string' ? incoming.stModelOverride.trim().slice(0, 160) : '',
    stParams: normalizeLlmParams(incoming.stParams),
    activeStProfileId: resolvedActiveStId,
    stProfiles: safeStProfiles,
    activeCustomProfileId: resolvedActiveId,
    customProfiles: safeProfiles,
    selectedPresetPromptIds: Array.isArray(incoming.selectedPresetPromptIds)
      ? incoming.selectedPresetPromptIds.map(String)
      : [],
    // Legacy `selectedExtensionPromptKeys` in old backups is silently ignored for backward compatibility
    customSystemPrompt: typeof incoming.customSystemPrompt === 'string'
      ? incoming.customSystemPrompt.slice(0, DEFAULT_LIMITS.CUSTOM_SYSTEM_PROMPT_MAX_CHARS)
      : '',
    enableBuiltinChecklist: Boolean(incoming.enableBuiltinChecklist),
    entries: { ...DEFAULT_SETTINGS.entries, ...(incoming.entries || {}) },
    windowMode: Object.values(WINDOW_MODES).includes(incoming.windowMode)
      ? incoming.windowMode
      : WINDOW_MODES.FULLSCREEN,
    workbenchViewMode: Object.values(WORKBENCH_VIEW_MODES).includes(incoming.workbenchViewMode)
      ? incoming.workbenchViewMode
      : WORKBENCH_VIEW_MODES.CHAT,
    theme: Object.values(THEME_MODES).includes(incoming.theme)
      ? incoming.theme
      : THEME_MODES.LIGHT,
    contextWindowAuto: incoming.contextWindowAuto !== false,
    contextWindowTokens: Number.isFinite(Number(incoming.contextWindowTokens)) && Number(incoming.contextWindowTokens) >= 4096
      ? Math.floor(Number(incoming.contextWindowTokens))
      : DEFAULT_CONTEXT_WINDOW_TOKENS,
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
    subagent: normalizeSubagentConfig(incoming.subagent),
    webSearch: normalizeWebSearchConfig(incoming.webSearch),
    homeSessionsCollapsed: Boolean(incoming.homeSessionsCollapsed),
    showArchivedSessions: Boolean(incoming.showArchivedSessions),
    sidebarCollapsed: Boolean(incoming.sidebarCollapsed),
  });

  if (parsed.localSecrets && typeof parsed.localSecrets === 'object') {
    const store = readSecretsStore();
    if (parsed.localSecrets.apiKeys && typeof parsed.localSecrets.apiKeys === 'object') {
      for (const [id, key] of Object.entries(parsed.localSecrets.apiKeys)) {
        if (typeof key === 'string' && key.trim()) {
          store.apiKeys[id] = key.trim();
        }
      }
    }
    if (typeof parsed.localSecrets.webSearchApiKey === 'string' && parsed.localSecrets.webSearchApiKey.trim()) {
      store.webSearchApiKey = parsed.localSecrets.webSearchApiKey.trim();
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
