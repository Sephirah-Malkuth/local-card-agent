export const PLUGIN_ID = 'local-card-agent';
export const PLUGIN_DISPLAY_NAME = '本地Agent写卡器';
export const PLUGIN_VERSION = '0.4.0';
export const API_BASE = `/api/plugins/${PLUGIN_ID}`;

export const TW_OFFICIAL = Object.freeze({
  REPO: 'LiarMTTT/TavernWeave',
  REPO_URL: 'https://github.com/LiarMTTT/TavernWeave',
  LICENSE: 'PolyForm Noncommercial License 1.0.0',
  TARBALL_URLS: Object.freeze([
    'https://codeload.github.com/LiarMTTT/TavernWeave/tar.gz/refs/heads/main',
    'https://github.com/LiarMTTT/TavernWeave/archive/refs/heads/main.tar.gz',
  ]),
});

export const STORAGE_KEYS = Object.freeze({
  EXTENSION_SETTINGS: PLUGIN_ID,
  LOCAL_SECRETS: `${PLUGIN_ID}:secrets:v1`,
  ORB_PLACEMENT: `${PLUGIN_ID}:orb-placement:v1`,
});

export const DEFAULT_LIMITS = Object.freeze({
  MAX_AGENT_STEPS: 25,
  MIN_AGENT_STEPS: 1,
  MAX_ALLOWED_AGENT_STEPS: 60,
  MAX_FORMAT_RETRIES: 2,
  READ_DEFAULT_LINES: 200,
  READ_MAX_LINES: 400,
  READ_MAX_BYTES: 24 * 1024,
  LIST_MAX_ENTRIES: 300,
  SEARCH_MAX_RESULTS: 50,
  SEARCH_MAX_FILES: 500,
  SEARCH_TIMEOUT_MS: 5000,
  TW_CARD_TIMEOUT_MS: 30000,
  TW_FETCH_TIMEOUT_MS: 60000,
  TW_TARBALL_MAX_BYTES: 64 * 1024 * 1024,
  ST_CHANNEL_CONCURRENCY: 1,
  CUSTOM_CHANNEL_CONCURRENCY: 2,
  CUSTOM_CHANNEL_MAX_CONCURRENCY: 3,
  STREAM_RENDER_THROTTLE_MS: 100,
  MAX_JSON_BODY_BYTES: 4 * 1024 * 1024,
  MAX_SESSION_MESSAGES: 200,
  MAX_CHECKPOINTS_PER_CARD: 10,
  DIFF_LARGE_FILE_BYTES: 50 * 1024,
  DIFF_LARGE_FILE_LINES: 1500,
  DIFF_CONTEXT_LINES: 5,
  SUBAGENT_MAX_DEPTH: 1,
  SUBAGENT_MAX_STEPS: 10,
  WEB_SEARCH_TIMEOUT_MS: 15000,
  WEB_SEARCH_MAX_CHARS: 8000,
  WEB_SEARCH_DEFAULT_RESULTS: 5,
  WEB_SEARCH_MAX_RESULTS: 10,
});

export const DEFAULT_WORKSPACE_ID = '_sandbox';

export const RESERVED_CARD_DIRS = Object.freeze([
  '.sessions',
  '.backups',
  '.checkpoints',
  '.baseline',
  '.meta.json',
]);

export const TW_CARD_ALLOWED_SUBCOMMANDS = Object.freeze([
  'inspect',
  'unpack',
  'unlock',
  'init',
  'add-kit',
  'update-kit',
  'remove-kit',
  'entry',
  'greeting',
  'regex',
  'script',
  'export-item',
  'export',
  'check',
]);

export const TOOL_NAMES = Object.freeze({
  LIST_FILES: 'list_files',
  READ_FILE: 'read_file',
  WRITE_FILE: 'write_file',
  EDIT_FILE: 'edit_file',
  SEARCH_FILES: 'search_files',
  RUN_TW_CARD: 'run_tw_card',
  INSPECT_ST_CONTEXT: 'inspect_st_context',
  SPAWN_SUBAGENT: 'spawn_subagent',
  WEB_SEARCH: 'web_search',
});

export const PHASE1_DEFAULT_TOOLS = Object.freeze([
  TOOL_NAMES.LIST_FILES,
  TOOL_NAMES.READ_FILE,
  TOOL_NAMES.WRITE_FILE,
  TOOL_NAMES.EDIT_FILE,
  TOOL_NAMES.SEARCH_FILES,
  TOOL_NAMES.RUN_TW_CARD,
  TOOL_NAMES.INSPECT_ST_CONTEXT,
]);

export function resolveEnabledTools({
  allowSubagent = false,
  enableWebSearch = false,
} = {}) {
  const list = [...PHASE1_DEFAULT_TOOLS];
  if (allowSubagent) {
    list.push(TOOL_NAMES.SPAWN_SUBAGENT);
  }
  if (enableWebSearch) {
    list.push(TOOL_NAMES.WEB_SEARCH);
  }
  return list;
}

export const PERMISSION_MODES = Object.freeze({
  WORKSPACE_AUTO: 'workspace_auto',
  STRICT: 'strict',
});

export const WINDOW_MODES = Object.freeze({
  FULLSCREEN: 'fullscreen',
  DRAWER: 'drawer',
  FLOATING: 'floating',
});

export const WORKBENCH_VIEW_MODES = Object.freeze({
  CHAT: 'chat',
  IDE: 'ide',
});

export const THEME_MODES = Object.freeze({
  LIGHT: 'light',
  DARK: 'dark',
});

export const DEFAULT_CONTEXT_WINDOW_TOKENS = 128_000;

export const CONTEXT_WINDOW_PRESETS = Object.freeze([
  { value: 32_000, label: '32K' },
  { value: 64_000, label: '64K' },
  { value: 128_000, label: '128K' },
  { value: 200_000, label: '200K' },
  { value: 1_000_000, label: '1M' },
]);

export const SUBAGENT_MODES = Object.freeze({
  FOLLOW_MAIN: 'follow_main',
  FIXED_PROFILE: 'fixed_profile',
  MODEL_POOL: 'model_pool',
});

export const CHANNEL_MODES = Object.freeze({
  ST: 'st',
  CUSTOM: 'custom',
});

export const DEFAULT_LLM_PARAMS = Object.freeze({
  temperature: null,
  topP: null,
  maxTokens: null,
  presencePenalty: null,
  frequencyPenalty: null,
  reasoningEffort: '',
});

export const REASONING_EFFORT_OPTIONS = Object.freeze([
  { value: '', label: 'AUTO（默认不发送）', shortLabel: 'AUTO' },
  { value: 'low', label: 'low（低）', shortLabel: 'low' },
  { value: 'medium', label: 'medium（中）', shortLabel: 'medium' },
  { value: 'high', label: 'high（高）', shortLabel: 'high' },
  { value: 'xhigh', label: 'xhigh（极高）', shortLabel: 'xhigh' },
]);

function parseOptionalFiniteNumber(raw, { positiveInt = false } = {}) {
  if (raw === '' || raw === null || raw === undefined || typeof raw === 'boolean') {
    return null;
  }
  const num = Number(raw);
  if (!Number.isFinite(num)) return null;
  if (positiveInt) {
    const floored = Math.floor(num);
    return floored > 0 ? floored : null;
  }
  return num;
}

export function normalizeLlmParams(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const effortRaw = src.reasoningEffort ?? src.reasoning_effort ?? '';
  const reasoningEffort = typeof effortRaw === 'string' ? effortRaw.trim() : '';
  return {
    temperature: parseOptionalFiniteNumber(src.temperature),
    topP: parseOptionalFiniteNumber(src.topP ?? src.top_p),
    maxTokens: parseOptionalFiniteNumber(src.maxTokens ?? src.max_tokens, { positiveInt: true }),
    presencePenalty: parseOptionalFiniteNumber(src.presencePenalty ?? src.presence_penalty),
    frequencyPenalty: parseOptionalFiniteNumber(src.frequencyPenalty ?? src.frequency_penalty),
    reasoningEffort,
  };
}

export function pickExplicitLlmParams(raw) {
  const norm = normalizeLlmParams(raw);
  const out = {};
  if (norm.temperature !== null) out.temperature = norm.temperature;
  if (norm.topP !== null) out.topP = norm.topP;
  if (norm.maxTokens !== null) out.maxTokens = norm.maxTokens;
  if (norm.presencePenalty !== null) out.presencePenalty = norm.presencePenalty;
  if (norm.frequencyPenalty !== null) out.frequencyPenalty = norm.frequencyPenalty;
  if (norm.reasoningEffort !== '') out.reasoningEffort = norm.reasoningEffort;
  return out;
}

export function toUpstreamLlmParams(raw, { disableSampling = false, omitTopP = false } = {}) {
  const norm = normalizeLlmParams(raw);
  const out = {};
  if (!disableSampling) {
    if (norm.temperature !== null) out.temperature = norm.temperature;
    if (!omitTopP && norm.topP !== null) out.top_p = norm.topP;
  }
  if (norm.maxTokens !== null) out.max_tokens = norm.maxTokens;
  if (norm.presencePenalty !== null) out.presence_penalty = norm.presencePenalty;
  if (norm.frequencyPenalty !== null) out.frequency_penalty = norm.frequencyPenalty;
  if (norm.reasoningEffort !== '') out.reasoning_effort = norm.reasoningEffort;
  return out;
}
