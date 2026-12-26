import { toUpstreamLlmParams } from '../shared/constants.js';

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

const CLAUDE_NO_SAMPLING_RE = /claude-(?:opus-4-[789]|fable-5|mythos-5)/i;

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

export function listExtensionPrompts() {
  const ctx = getContextSafe();
  const extPrompts = ctx?.extensionPrompts;
  if (!extPrompts || typeof extPrompts !== 'object') return [];

  const ROLE_MAP = { 0: 'system', 1: 'user', 2: 'assistant' };
  const result = [];

  for (const [key, item] of Object.entries(extPrompts)) {
    const value = typeof item?.value === 'string' ? item.value.trim() : '';
    if (!value) continue;
    const roleNum = Number(item?.role);
    const role = ROLE_MAP[roleNum] || (typeof item?.role === 'string' ? item.role : 'system');
    result.push({
      key,
      role,
      position: Number(item?.position) || 0,
      depth: Number.isFinite(Number(item?.depth)) ? Number(item.depth) : 4,
      value,
      length: value.length,
      preview: value.replace(/\s+/g, ' ').slice(0, 90),
    });
  }

  result.sort((a, b) => a.key.localeCompare(b.key));
  return result;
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
    throw new Error(
      `当前酒馆主 API 为 "${mainApi}"，复用酒馆同款模式需要 Chat Completion（main_api === "openai"）。请切换至 Chat Completion，或在设置面板选择自定义独立 API。`,
    );
  }

  const oai = getChatCompletionSettings();
  if (!oai) {
    throw new Error('无法读取 SillyTavern chatCompletionSettings，请确认当前酒馆版本为 1.19+ 且已初始化完成。');
  }

  const source = String(oai.chat_completion_source || 'openai');
  const modelKey = SOURCE_MODEL_KEY_MAP[source] || `${source}_model`;
  const model = String(oai[modelKey] || oai.model || '').trim();

  // Respect Anthropic Opus 4.7+ / Fable / Mythos sampling restriction (D3 §4.2)
  const disableSampling = source === 'claude' && CLAUDE_NO_SAMPLING_RE.test(model);
  const explicitParams = toUpstreamLlmParams(overrides, {
    disableSampling,
    omitTopP: source === 'claude',
  });

  const payload = {
    messages: messages.map((m) => ({
      role: String(m.role || 'user'),
      content: typeof m.content === 'string' ? m.content : String(m.content ?? ''),
    })),
    model,
    chat_completion_source: source,
    stream: true,
    ...explicitParams,
  };

  if (source === 'custom' && typeof oai.custom_url === 'string' && oai.custom_url.trim()) {
    payload.custom_url = oai.custom_url.trim();
    if (typeof oai.custom_include_body === 'string' && oai.custom_include_body.trim()) {
      payload.custom_include_body = oai.custom_include_body;
    }
    if (typeof oai.custom_exclude_body === 'string' && oai.custom_exclude_body.trim()) {
      payload.custom_exclude_body = oai.custom_exclude_body;
    }
    if (typeof oai.custom_include_headers === 'string' && oai.custom_include_headers.trim()) {
      payload.custom_include_headers = oai.custom_include_headers;
    }
  }

  if (typeof oai.reverse_proxy === 'string' && oai.reverse_proxy.trim()) {
    payload.reverse_proxy = oai.reverse_proxy.trim();
    if (typeof oai.proxy_password === 'string' && oai.proxy_password) {
      payload.proxy_password = oai.proxy_password;
    }
  }

  if (typeof oai.custom_prompt_post_processing === 'string' && oai.custom_prompt_post_processing) {
    payload.custom_prompt_post_processing = oai.custom_prompt_post_processing;
  }
  if (typeof oai.claude_use_sysprompt === 'boolean') {
    payload.claude_use_sysprompt = oai.claude_use_sysprompt;
  }
  if (typeof oai.use_makersuite_sysprompt === 'boolean') {
    payload.use_makersuite_sysprompt = oai.use_makersuite_sysprompt;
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
export async function refreshStCachesAfterApply({ avatar = '', worldName = '' } = {}) {
  const ctx = getContextSafe();
  const result = {
    refreshedCharacters: false,
    refreshedWorldInfo: false,
    emittedEvents: [],
    needsManualReload: false,
  };

  // 1. Refresh ST character list in memory
  try {
    const getCharsFn = ctx?.getCharacters || globalThis.getCharacters;
    if (typeof getCharsFn === 'function') {
      await getCharsFn();
      result.refreshedCharacters = true;
    }
  } catch {
    // ignore
  }

  // 2. Refresh ST worldbook list & cached world data
  let loadedWorldData = null;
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

  // 3. Emit ST UI update events defensively if available
  try {
    const eventSource = ctx?.eventSource;
    const eventTypes = ctx?.event_types || ctx?.eventTypes || {};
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
        if (loadedWorldData) {
          await eventSource.emit(eventTypes.WORLDINFO_UPDATED, worldName, loadedWorldData);
        } else {
          await eventSource.emit(eventTypes.WORLDINFO_UPDATED, worldName);
        }
        result.emittedEvents.push('WORLDINFO_UPDATED');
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
