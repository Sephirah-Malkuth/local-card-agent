import {
  detectModelProvider,
  isClaudeNoSamplingModel,
  normalizeMessageContentForUpstream,
  toUpstreamLlmParams,
} from '../shared/constants.js';

/**
 * Defensive capability-probing adapter for SillyTavern 1.19+ frontend APIs.
 * Redlines:
 * - Zero fragile relative imports (`../../../../script.js` forbidden).
 * - NEVER calls Generate(), generateQuietPrompt(), generateRaw(), or saveChat().
 * - NEVER mutates context.chat.
 */

const SOURCE_MODEL_KEY_MAP = Object.freeze({
  openai: 'openai_model',
  claude: 'claude_model',
  openrouter: 'openrouter_model',
  ai21: 'ai21_model',
  makersuite: 'google_model',
  vertexai: 'vertexai_model',
  mistralai: 'mistralai_model',
  custom: 'custom_model',
  cohere: 'cohere_model',
  perplexity: 'perplexity_model',
  groq: 'groq_model',
  deepseek: 'deepseek_model',
  aimlapi: 'aimlapi_model',
  xai: 'xai_model',
  pollinations: 'pollinations_model',
  moonshot: 'moonshot_model',
  fireworks: 'fireworks_model',
  cometapi: 'cometapi_model',
  azure_openai: 'azure_openai_model',
  zai: 'zai_model',
  siliconflow: 'siliconflow_model',
});

const SOURCE_SELECT_ID_MAP = Object.freeze({
  openai: 'model_openai_select',
  claude: 'model_claude_select',
  openrouter: 'model_openrouter_select',
  ai21: 'model_ai21_select',
  makersuite: 'model_google_select',
  vertexai: 'model_vertexai_select',
  mistralai: 'model_mistralai_select',
  custom: 'model_custom_select',
  cohere: 'model_cohere_select',
  perplexity: 'model_perplexity_select',
  groq: 'model_groq_select',
  deepseek: 'model_deepseek_select',
  aimlapi: 'model_aimlapi_select',
  xai: 'model_xai_select',
  pollinations: 'model_pollinations_select',
  moonshot: 'model_moonshot_select',
  fireworks: 'model_fireworks_select',
  cometapi: 'model_cometapi_select',
  azure_openai: 'model_azure_openai_select',
  zai: 'model_zai_select',
  siliconflow: 'model_siliconflow_select',
});

export function getContextSafe() {
  try {
    if (typeof globalThis.SillyTavern?.getContext === 'function') {
      return globalThis.SillyTavern.getContext();
    }
  } catch {
    // ignore
  }
  return null;
}

export function getLibsSafe() {
  return globalThis.SillyTavern?.libs || {};
}

export function getRequestHeadersSafe() {
  const ctx = getContextSafe();
  let base = {};
  try {
    if (typeof ctx?.getRequestHeaders === 'function') {
      base = ctx.getRequestHeaders() || {};
    }
  } catch {
    base = {};
  }
  return {
    'Content-Type': 'application/json',
    ...base,
  };
}

export function getMainApi() {
  const ctx = getContextSafe();
  return String(ctx?.mainApi ?? globalThis.main_api ?? '');
}

export function getChatCompletionSettings() {
  const ctx = getContextSafe();
  if (ctx?.chatCompletionSettings && typeof ctx.chatCompletionSettings === 'object') {
    return ctx.chatCompletionSettings;
  }
  if (ctx?.oai_settings && typeof ctx.oai_settings === 'object') {
    return ctx.oai_settings;
  }
  return null;
}

export function getActiveStModelName() {
  const oai = getChatCompletionSettings();
  if (!oai) return '';
  const source = String(oai.chat_completion_source || 'openai');
  const modelKey = SOURCE_MODEL_KEY_MAP[source] || `${source}_model`;
  return String(oai[modelKey] || oai.model || '').trim();
}

function normalizeModelOptionList(rawItems) {
  const byId = new Map();
  for (const item of (rawItems || [])) {
    let id = '';
    let label = '';
    if (typeof item === 'string') {
      id = item.trim();
      label = id;
    } else if (item && typeof item === 'object') {
      id = String(item.id ?? item.value ?? item.model ?? item.name ?? '').trim();
      const rawLabel = String(item.label ?? item.display_name ?? item.displayName ?? item.text ?? '').trim();
      label = rawLabel && rawLabel !== id ? `${id} (${rawLabel})` : id;
    }
    if (!id || byId.has(id)) continue;
    byId.set(id, { id, label: label || id });
  }
  return [...byId.values()];
}

/**
 * Strictly read-only discovery of available models in the current ST Chat Completion channel.
 * Reads ST's existing DOM model <select> options + active oai_settings value without EVER
 * mutating ST DOM or ST global configuration.
 */
export function listStChannelModels({ doc = null, sourceOverride = '' } = {}) {
  const oai = getChatCompletionSettings();
  const explicitSource = String(sourceOverride || '').trim();
  const source = explicitSource || String(oai?.chat_completion_source || 'openai');
  const modelKey = SOURCE_MODEL_KEY_MAP[source] || `${source}_model`;
  const activeModel = explicitSource
    ? String(oai?.[modelKey] || '').trim()
    : getActiveStModelName();
  const collected = [];

  const targetDoc = doc || (typeof globalThis.document !== 'undefined' ? globalThis.document : null);
  if (targetDoc && typeof targetDoc.getElementById === 'function') {
    const selectId = SOURCE_SELECT_ID_MAP[source] || `model_${source}_select`;
    const selectEl = targetDoc.getElementById(selectId);
    const options = selectEl?.options
      ? Array.from(selectEl.options)
      : (typeof selectEl?.querySelectorAll === 'function' ? selectEl.querySelectorAll('option') : []);
    for (const opt of options) {
      const val = String(opt?.value ?? '').trim();
      const txt = String(opt?.textContent ?? '').trim();
      if (!val || opt?.disabled) continue;
      collected.push({ id: val, label: txt || val });
    }
  }

  // Optional read-only inspect of ST cached arrays if present on oai_settings
  const cachedKey = `${source}_models`;
  if (Array.isArray(oai?.[cachedKey])) {
    for (const m of oai[cachedKey]) collected.push(m);
  }

  if (activeModel) {
    collected.unshift({ id: activeModel, label: activeModel });
  }

  return {
    source,
    activeModel,
    models: normalizeModelOptionList(collected),
  };
}

/**
 * Safely queries ST's same-origin read-only `/api/backends/chat-completions/status` endpoint
 * to refresh the model list for the current or overridden ST Chat Completion source,
 * merging with DOM options. Strictly NEVER mutates ST `chatCompletionSettings`.
 */
export async function fetchStChannelModels({
  fetchImpl = null,
  doc = null,
  signal = undefined,
  sourceOverride = '',
  customUrlOverride = '',
} = {}) {
  const local = listStChannelModels({ doc, sourceOverride });
  const oai = getChatCompletionSettings();
  if (!oai) {
    return { ...local, fetchedRemote: false, warning: '未检测到 SillyTavern Chat Completion 设置。' };
  }

  const doFetch = typeof fetchImpl === 'function'
    ? fetchImpl
    : (typeof globalThis.fetch === 'function' ? (...args) => globalThis.fetch(...args) : null);
  if (!doFetch) {
    return { ...local, fetchedRemote: false, warning: '' };
  }

  const source = local.source;
  const explicitSource = String(sourceOverride || '').trim();
  const sameAsActiveStSource = !explicitSource || explicitSource === String(oai.chat_completion_source || 'openai');
  const body = { chat_completion_source: source };
  const stCustomUrlTrimmed = typeof oai.custom_url === 'string' ? oai.custom_url.trim() : '';
  const explicitCustomUrl = String(customUrlOverride || '').trim();
  const effectiveCustomUrl = explicitCustomUrl || stCustomUrlTrimmed;
  const sameCustomUrlAsSt = !explicitCustomUrl || explicitCustomUrl === stCustomUrlTrimmed;
  if (source === 'custom' && effectiveCustomUrl) {
    body.custom_url = effectiveCustomUrl;
    if (sameCustomUrlAsSt && typeof oai.custom_include_headers === 'string' && oai.custom_include_headers.trim()) {
      body.custom_include_headers = oai.custom_include_headers;
    }
  }
  if (sameAsActiveStSource && typeof oai.reverse_proxy === 'string' && oai.reverse_proxy.trim()) {
    body.reverse_proxy = oai.reverse_proxy.trim();
    if (typeof oai.proxy_password === 'string' && oai.proxy_password) {
      body.proxy_password = oai.proxy_password;
    }
  }

  try {
    const resp = await doFetch('/api/backends/chat-completions/status', {
      method: 'POST',
      headers: getRequestHeadersSafe(),
      body: JSON.stringify(body),
      signal,
    });
    if (!resp.ok) {
      return {
        ...local,
        fetchedRemote: false,
        warning: `酒馆状态接口返回 HTTP ${resp.status}，已回退展示当前酒馆面板读取到的模型列表。`,
      };
    }
    const json = await resp.json().catch(() => null);
    let remoteList = [];
    if (Array.isArray(json?.data)) remoteList = json.data;
    else if (Array.isArray(json?.models)) remoteList = json.models;
    else if (Array.isArray(json?.data?.data)) remoteList = json.data.data;
    else if (Array.isArray(json)) remoteList = json;

    const merged = normalizeModelOptionList([
      ...(local.activeModel ? [{ id: local.activeModel, label: local.activeModel }] : []),
      ...remoteList,
      ...local.models,
    ]);
    return {
      source,
      activeModel: local.activeModel,
      models: merged,
      fetchedRemote: remoteList.length > 0,
      warning: '',
    };
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    return {
      ...local,
      fetchedRemote: false,
      warning: `读取酒馆远端模型列表失败（${err?.message || '网络异常'}），已展示本地面板选项。`,
    };
  }
}

export function getActivePresetName() {
  const ctx = getContextSafe();
  try {
    const pm = ctx?.getPresetManager?.('openai');
    if (typeof pm?.getSelectedPresetName === 'function') {
      return String(pm.getSelectedPresetName() || '');
    }
  } catch {
    // ignore
  }
  const oai = getChatCompletionSettings();
  return String(oai?.preset_settings_openai || '');
}

/**
 * Extracts non-marker prompt entries from the currently active ST Chat Completion preset,
 * preserving order relative to `chatHistory` so jailbreak entries keep pre/post-history placement.
 */
export function listPresetPromptEntries() {
  const oai = getChatCompletionSettings();
  const rawPrompts = Array.isArray(oai?.prompts) ? oai.prompts : [];
  if (rawPrompts.length === 0) return [];

  const promptById = new Map();
  for (const item of rawPrompts) {
    if (item && typeof item.identifier === 'string') {
      promptById.set(item.identifier, item);
    }
  }

  // Locate global default order (100001 or 100000)
  let orderList = [];
  if (Array.isArray(oai?.prompt_order)) {
    const preferred =
      oai.prompt_order.find((g) => g?.character_id === 100001) ||
      oai.prompt_order.find((g) => g?.character_id === 100000) ||
      oai.prompt_order[0];
    if (Array.isArray(preferred?.order)) {
      orderList = preferred.order;
    }
  }

  const orderedEntries = [];
  const seen = new Set();
  let seenChatHistory = false;

  const pushEntry = (prompt, enabledInPreset, placement) => {
    if (!prompt || prompt.marker) return;
    if (seen.has(prompt.identifier)) return;
    seen.add(prompt.identifier);
    const content = typeof prompt.content === 'string' ? prompt.content : '';
    orderedEntries.push({
      identifier: prompt.identifier,
      name: String(prompt.name || prompt.identifier),
      role: String(prompt.role || 'system'),
      content,
      enabledInPreset: Boolean(enabledInPreset),
      injection_position: Number(prompt.injection_position) || 0,
      injection_depth: Number.isFinite(Number(prompt.injection_depth)) ? Number(prompt.injection_depth) : 4,
      injection_order: Number.isFinite(Number(prompt.injection_order)) ? Number(prompt.injection_order) : 100,
      relativePlacement: placement, // 'before_history' | 'after_history'
      preview: content.replace(/\s+/g, ' ').trim().slice(0, 90),
    });
  };

  for (const orderItem of orderList) {
    if (!orderItem?.identifier) continue;
    if (orderItem.identifier === 'chatHistory') {
      seenChatHistory = true;
      continue;
    }
    const prompt = promptById.get(orderItem.identifier);
    if (prompt) {
      pushEntry(
        prompt,
        orderItem.enabled ?? prompt.enabled ?? false,
        seenChatHistory ? 'after_history' : 'before_history',
      );
    }
  }

  for (const prompt of rawPrompts) {
    if (prompt?.identifier && !seen.has(prompt.identifier) && !prompt.marker) {
      pushEntry(prompt, Boolean(prompt.enabled), 'before_history');
    }
  }

  return orderedEntries;
}

/**
 * Builds an ST-compatible `/api/backends/chat-completions/generate` payload
 * from the active ST Chat Completion settings.
 * Strictly omits `dryRun`, `type: 'quiet'`, `tools`, and `response_format`.
 * Strictly omits optional inference parameters (`temperature`, `top_p`, `max_tokens`,
 * `presence_penalty`, `frequency_penalty`, `reasoning_effort`) unless explicitly provided
 * as non-empty overrides by the user.
 */
export function buildStGeneratePayload(messages, overrides = {}) {
  const mainApi = getMainApi();
  if (mainApi && mainApi !== 'openai') {
    const err = new Error(
      `当前酒馆主 API 为 "${mainApi}"，酒馆通道（跟随酒馆 / 酒馆穿透方案）需要 Chat Completion（main_api === "openai"）。请切换至 Chat Completion，或在设置面板选择自定义独立 API。`,
    );
    err.code = 'ST_MAIN_API_UNSUPPORTED';
    err.mainApi = mainApi;
    throw err;
  }

  const oai = getChatCompletionSettings();
  if (!oai) {
    throw new Error('无法读取 SillyTavern chatCompletionSettings，请确认当前酒馆版本为 1.19+ 且已初始化完成。');
  }

  const stSourceOverride = String(overrides?.stSourceOverride ?? overrides?.source ?? '').trim();
  const activeStSource = String(oai.chat_completion_source || 'openai');
  const source = stSourceOverride || activeStSource;
  const sameAsActiveStSource = !stSourceOverride || stSourceOverride === activeStSource;
  const modelKey = SOURCE_MODEL_KEY_MAP[source] || `${source}_model`;
  // Local plugin-only model override (NEVER mutates ST global oai_settings!)
  const stModelOverride = String(overrides?.stModelOverride ?? overrides?.model ?? '').trim();
  const model = stModelOverride || String(oai[modelKey] || (sameAsActiveStSource ? oai.model : '') || '').trim();
  const stCustomUrlOverride = String(overrides?.stCustomUrlOverride ?? overrides?.customUrl ?? '').trim();

  // Cross-provider reasoning parameter mapping & Claude 4.7+ sampling guard
  const provider = detectModelProvider(model, { source });
  const disableSampling = isClaudeNoSamplingModel(model);
  const explicitParams = toUpstreamLlmParams(overrides, {
    disableSampling,
    omitTopP: source === 'claude',
    provider,
    model,
    includeProviderReasoning: true,
  });

  const payload = {
    messages: messages.map((m) => ({
      role: String(m.role || 'user'),
      content: normalizeMessageContentForUpstream(m.content),
    })),
    model,
    chat_completion_source: source,
    stream: true,
    ...explicitParams,
  };

  const stCustomUrlTrimmed = typeof oai.custom_url === 'string' ? oai.custom_url.trim() : '';
  const effectiveCustomUrl = stCustomUrlOverride || stCustomUrlTrimmed;
  const sameCustomUrlAsSt = !stCustomUrlOverride || stCustomUrlOverride === stCustomUrlTrimmed;
  if (source === 'custom' && effectiveCustomUrl) {
    payload.custom_url = effectiveCustomUrl;
    if (sameCustomUrlAsSt && typeof oai.custom_include_body === 'string' && oai.custom_include_body.trim()) {
      payload.custom_include_body = oai.custom_include_body;
    }
    if (sameCustomUrlAsSt && typeof oai.custom_exclude_body === 'string' && oai.custom_exclude_body.trim()) {
      payload.custom_exclude_body = oai.custom_exclude_body;
    }
    if (sameCustomUrlAsSt && typeof oai.custom_include_headers === 'string' && oai.custom_include_headers.trim()) {
      payload.custom_include_headers = oai.custom_include_headers;
    }
  }

  // Only forward ST's global reverse_proxy when following ST's active source (avoid leaking proxy across overridden sources)
  if (sameAsActiveStSource && typeof oai.reverse_proxy === 'string' && oai.reverse_proxy.trim()) {
    payload.reverse_proxy = oai.reverse_proxy.trim();
    if (typeof oai.proxy_password === 'string' && oai.proxy_password) {
      payload.proxy_password = oai.proxy_password;
    }
  }

  if (source === 'vertexai') {
    if (typeof oai.vertexai_auth_mode === 'string' && oai.vertexai_auth_mode) {
      payload.vertexai_auth_mode = oai.vertexai_auth_mode;
    }
    if (typeof oai.vertexai_region === 'string' && oai.vertexai_region) {
      payload.vertexai_region = oai.vertexai_region;
    }
    if (typeof oai.vertexai_express_project_id === 'string' && oai.vertexai_express_project_id) {
      payload.vertexai_express_project_id = oai.vertexai_express_project_id;
    }
  }

  if (typeof oai.custom_prompt_post_processing === 'string' && oai.custom_prompt_post_processing) {
    payload.custom_prompt_post_processing = oai.custom_prompt_post_processing;
  }
  if (typeof oai.use_sysprompt === 'boolean') {
    payload.use_sysprompt = oai.use_sysprompt;
  } else if (source === 'claude' && typeof oai.claude_use_sysprompt === 'boolean') {
    payload.use_sysprompt = oai.claude_use_sysprompt;
  } else if ((source === 'makersuite' || source === 'vertexai') && typeof oai.use_makersuite_sysprompt === 'boolean') {
    payload.use_sysprompt = oai.use_makersuite_sysprompt;
  }
  if (typeof oai.claude_use_sysprompt === 'boolean') {
    payload.claude_use_sysprompt = oai.claude_use_sysprompt;
  }
  if (typeof oai.use_makersuite_sysprompt === 'boolean') {
    payload.use_makersuite_sysprompt = oai.use_makersuite_sysprompt;
  }

  // ST v1.20.1 backend (src/endpoints/backends/chat-completions.js) reads `include_reasoning`
  // (mapped from oai.show_thoughts in public/scripts/openai.js) rather than `show_thoughts`.
  // Keep `show_thoughts` as well for legacy fetch-intercept extensions.
  const hasExplicitReasoningEffort = Boolean(explicitParams.reasoning_effort);
  if (hasExplicitReasoningEffort || oai.show_thoughts === true) {
    payload.include_reasoning = true;
  } else if (typeof oai.show_thoughts === 'boolean') {
    payload.include_reasoning = oai.show_thoughts;
  }
  if (typeof oai.show_thoughts === 'boolean') {
    payload.show_thoughts = oai.show_thoughts;
  }

  return payload;
}

/**
 * Strictly read-only inspection of current ST frontend context.
 */
export function inspectStContextSnapshot({ includeRecentMessages = 0 } = {}) {
  const ctx = getContextSafe();
  if (!ctx) {
    return { available: false, reason: 'SillyTavern.getContext() 不可用' };
  }
  const chid = ctx.characterId;
  const currentChar =
    typeof chid === 'number' && Array.isArray(ctx.characters) ? ctx.characters[chid] : null;
  const oai = getChatCompletionSettings();
  const chatArr = Array.isArray(ctx.chat) ? ctx.chat : [];

  const snapshot = {
    available: true,
    mainApi: getMainApi(),
    chatCompletionSource: oai?.chat_completion_source || null,
    activePresetName: getActivePresetName() || null,
    character: currentChar
      ? {
          index: chid,
          name: currentChar.name || '',
          avatar: currentChar.avatar || '',
          boundWorld: currentChar.data?.extensions?.world || '',
        }
      : null,
    isGroup: Boolean(ctx.groupId),
    chatLength: chatArr.length,
  };

  const count = Math.max(0, Math.min(10, Number(includeRecentMessages) || 0));
  if (count > 0 && chatArr.length > 0) {
    snapshot.recentMessages = chatArr.slice(-count).map((msg, idx) => ({
      floor: chatArr.length - Math.min(count, chatArr.length) + idx,
      name: msg?.name || '',
      isUser: Boolean(msg?.is_user),
      preview: String(msg?.mes || '').slice(0, 800),
    }));
  }

  return snapshot;
}

/**
 * Strictly read-only MVU / chat variable snapshot (never mutates gameplay state).
 */
export function readMvuVariablesSnapshot() {
  const ctx = getContextSafe();
  const sources = [];
  let variables = null;

  try {
    const helper = globalThis.TavernHelper;
    if (typeof helper?.getVariables === 'function') {
      const chatVars = helper.getVariables({ type: 'chat' });
      if (chatVars && typeof chatVars === 'object' && Object.keys(chatVars).length > 0) {
        variables = chatVars;
        sources.push('TavernHelper.getVariables(chat)');
      }
    }
  } catch {
    // ignore
  }

  if (!variables && ctx?.chatMetadata?.variables && typeof ctx.chatMetadata.variables === 'object') {
    if (Object.keys(ctx.chatMetadata.variables).length > 0) {
      variables = ctx.chatMetadata.variables;
      sources.push('context.chatMetadata.variables');
    }
  }

  // Also check latest floor's variables/stat_data (common MVU storage pattern)
  let latestFloorStatData = null;
  const chatArr = Array.isArray(ctx?.chat) ? ctx.chat : [];
  for (let i = chatArr.length - 1; i >= Math.max(0, chatArr.length - 5); i -= 1) {
    const msg = chatArr[i];
    const msgVars = Array.isArray(msg?.variables)
      ? msg.variables[msg.swipe_id ?? 0] || msg.variables[0]
      : msg?.variables;
    if (msgVars && typeof msgVars === 'object' && Object.keys(msgVars).length > 0) {
      latestFloorStatData = {
        floor: i,
        data: msgVars,
      };
      sources.push(`context.chat[${i}].variables`);
      break;
    }
  }

  if (!variables && !latestFloorStatData) {
    return {
      available: false,
      sources: [],
      note: '当前聊天未检测到 MVU / stat_data 变量数据（或尚未进入含变量的试玩对话）。',
    };
  }

  return {
    available: true,
    sources,
    chatVariables: variables,
    latestFloorVariables: latestFloorStatData,
  };
}

/**
 * Refreshes SillyTavern's in-memory character & worldbook caches after an in-place hot writeback
 * so edits take effect immediately without a full browser F5 reload.
 * Redline: strictly NEVER calls Generate(), saveChat(), or substituteParams().
 */
export async function refreshStCachesAfterApply({ avatar = '', worldName = '', fetchImpl = null } = {}) {
  const ctx = getContextSafe();
  const result = {
    refreshedCharacters: false,
    refreshedWorldInfo: false,
    refreshedWorldInfoCache: false,
    emittedEvents: [],
    stepErrors: [],
    needsManualReload: false,
  };

  // 1. Refresh ST character list in memory
  try {
    const getCharsFn = ctx?.getCharacters || globalThis.getCharacters;
    if (typeof getCharsFn === 'function') {
      await getCharsFn();
      result.refreshedCharacters = true;
    }
  } catch (err) {
    result.stepErrors.push(`getCharacters: ${err?.message || String(err)}`);
  }

  // 2. Refresh ST worldbook list & bust stale `worldInfoCache`
  // In ST v1.20.1 (`public/scripts/world-info.js`), `loadWorldInfo(name)` returns stale cached
  // data whenever `worldInfoCache.has(name)` is true, and `updateWorldInfoList()` does not clear
  // the cache. Fetching fresh JSON from `/api/worldinfo/get` and passing it to ST's official
  // `ctx.saveWorldInfo(name, freshData, true)` updates `worldInfoCache` immediately and emits
  // `WORLDINFO_UPDATED(name, freshData)` with identical 4-space disk formatting (zero 409 drift).
  let loadedWorldData = null;
  let worldInfoUpdatedBySave = false;
  if (worldName) {
    try {
      const updateWiList = ctx?.updateWorldInfoList || globalThis.updateWorldInfoList;
      if (typeof updateWiList === 'function') {
        await updateWiList();
        result.refreshedWorldInfo = true;
      }
    } catch {
      // ignore
    }

    const saveWi = ctx?.saveWorldInfo || globalThis.saveWorldInfo;
    if (typeof saveWi === 'function') {
      try {
        const doFetch = typeof fetchImpl === 'function'
          ? fetchImpl
          : (typeof globalThis.fetch === 'function' ? (...args) => globalThis.fetch(...args) : null);
        if (doFetch) {
          const resp = await doFetch('/api/worldinfo/get', {
            method: 'POST',
            headers: getRequestHeadersSafe(),
            body: JSON.stringify({ name: worldName }),
            cache: 'no-cache',
          });
          if (resp?.ok) {
            const freshData = await resp.json().catch(() => null);
            if (freshData && typeof freshData === 'object' && 'entries' in freshData) {
              loadedWorldData = freshData;
              await saveWi(worldName, freshData, true);
              worldInfoUpdatedBySave = true;
              result.refreshedWorldInfo = true;
              result.refreshedWorldInfoCache = true;
            }
          }
        }
      } catch {
        // Fallback to loadWorldInfo below
      }
    }

    if (!worldInfoUpdatedBySave) {
      try {
        const loadWi = ctx?.loadWorldInfo || globalThis.loadWorldInfo;
        if (typeof loadWi === 'function') {
          const loaded = await loadWi(worldName);
          if (loaded && typeof loaded === 'object') {
            loadedWorldData = loaded;
          }
          result.refreshedWorldInfo = true;
        }
      } catch {
        // ignore
      }
    }

    // Refresh ST's World Info editor UI in-place ONLY if this book is currently open there
    try {
      const reloadWiEditor = ctx?.reloadWorldInfoEditor;
      if (typeof reloadWiEditor === 'function') {
        reloadWiEditor(worldName, false);
      }
    } catch {
      // ignore
    }
  }

  // 3. Emit ST UI update events defensively (prefer ST v1.20.1 `eventTypes`, fallback `event_types`)
  try {
    const eventSource = ctx?.eventSource;
    const eventTypes = ctx?.eventTypes || ctx?.event_types || {};
    if (eventSource?.emit) {
      if (eventTypes.CHARACTER_EDITED && avatar) {
        const chid = Array.isArray(ctx?.characters)
          ? ctx.characters.findIndex((c) => c?.avatar === avatar)
          : -1;
        if (chid >= 0) {
          await eventSource.emit(eventTypes.CHARACTER_EDITED, { detail: { id: chid, character: ctx.characters[chid] } });
          result.emittedEvents.push('CHARACTER_EDITED');
        }
      }
      if (worldName && eventTypes.WORLDINFO_UPDATED) {
        if (worldInfoUpdatedBySave) {
          // ST's saveWorldInfo(..., true) already emitted WORLDINFO_UPDATED(worldName, freshData)
          result.emittedEvents.push('WORLDINFO_UPDATED');
        } else if (loadedWorldData) {
          await eventSource.emit(eventTypes.WORLDINFO_UPDATED, worldName, loadedWorldData);
          result.emittedEvents.push('WORLDINFO_UPDATED');
        } else {
          await eventSource.emit(eventTypes.WORLDINFO_UPDATED, worldName);
          result.emittedEvents.push('WORLDINFO_UPDATED');
        }
      }
    }
  } catch {
    // ignore
  }

  result.needsManualReload = !result.refreshedCharacters && Boolean(avatar);
  return result;
}

export function isFetchWrapped() {
  try {
    if (typeof globalThis.fetch !== 'function') return false;
    const src = Function.prototype.toString.call(globalThis.fetch);
    return !/\{\s*\[native code\]\s*\}/.test(src);
  } catch {
    return false;
  }
}

/**
 * Capability matrix for development diagnostics (zero secrets, zero prose).
 */
export function probeStCapabilities() {
  const ctx = getContextSafe();
  const libs = getLibsSafe();
  return {
    hasSillyTavernGlobal: Boolean(globalThis.SillyTavern),
    hasGetContext: typeof globalThis.SillyTavern?.getContext === 'function',
    hasGetRequestHeaders: typeof ctx?.getRequestHeaders === 'function',
    hasChatCompletionSettings: Boolean(ctx?.chatCompletionSettings || ctx?.oai_settings),
    hasExtensionSettings: Boolean(ctx?.extensionSettings),
    hasSaveSettingsDebounced: typeof ctx?.saveSettingsDebounced === 'function',
    hasExtensionPrompts: Boolean(ctx?.extensionPrompts),
    fetchWrapped: isFetchWrapped(),
    hasEventSource: Boolean(ctx?.eventSource),
    hasPresetManager: typeof ctx?.getPresetManager === 'function',
    libs: {
      DOMPurify: typeof libs.DOMPurify?.sanitize === 'function',
      showdown: typeof libs.showdown?.Converter === 'function',
      morphdom: typeof libs.morphdom === 'function',
      hljs: Boolean(libs.hljs),
      DiffMatchPatch: Boolean(libs.DiffMatchPatch),
      lodash: Boolean(libs.lodash),
      localforage: Boolean(libs.localforage),
      yaml: Boolean(libs.yaml),
    },
  };
}
