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
  MULTIMODAL_IMAGE_MAX_BYTES: 800 * 1024,
  MULTIMODAL_TOTAL_IMAGE_MAX_BYTES: Math.floor(2.6 * 1024 * 1024),
  MULTIMODAL_IMAGE_MAX_DIM: 1280,
  MULTIMODAL_MAX_IMAGES_PER_MSG: 4,
  ASSET_UPLOAD_MAX_BYTES: Math.floor(2.5 * 1024 * 1024),
  REGEX_TEST_TIMEOUT_MS: 1000,
  REGEX_TEST_MAX_SAMPLE_BYTES: 100 * 1024,
  REGEX_TEST_MAX_OUTPUT_CHARS: 16 * 1024,
  REGEX_TEST_DEFAULT_MAX_MATCHES: 20,
  REGEX_TEST_MAX_MATCHES: 50,
  CONTEXT_FOLD_THRESHOLD: 0.72,
  CONTEXT_COMPACT_THRESHOLD: 0.85,
  CONTEXT_FOLD_KEEP_RECENT: 6,
  CONTEXT_FOLD_MIN_BLOCK_CHARS: 600,
  CONTEXT_COMPACT_KEEP_RECENT: 6,
  CONTEXT_COMPACT_COOLDOWN_STEPS: 3,
  CUSTOM_SYSTEM_PROMPT_MAX_CHARS: 8000,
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
  TEST_REGEX: 'test_regex',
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
  TOOL_NAMES.TEST_REGEX,
]);

export const MUTATING_TOOL_NAMES = Object.freeze([
  TOOL_NAMES.WRITE_FILE,
  TOOL_NAMES.EDIT_FILE,
  TOOL_NAMES.RUN_TW_CARD,
]);

export const PERMISSION_MODES = Object.freeze({
  WORKSPACE_AUTO: 'workspace_auto',
  STRICT: 'strict',
  READ_ONLY: 'read_only',
});

export function resolveEnabledTools({
  allowSubagent = false,
  enableWebSearch = false,
  permissionMode = PERMISSION_MODES.WORKSPACE_AUTO,
} = {}) {
  const isReadOnly = permissionMode === PERMISSION_MODES.READ_ONLY;
  const list = isReadOnly
    ? PHASE1_DEFAULT_TOOLS.filter((name) => !MUTATING_TOOL_NAMES.includes(name))
    : [...PHASE1_DEFAULT_TOOLS];
  if (allowSubagent) {
    list.push(TOOL_NAMES.SPAWN_SUBAGENT);
  }
  if (enableWebSearch) {
    list.push(TOOL_NAMES.WEB_SEARCH);
  }
  return list;
}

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
  ST_PROFILE: 'st_profile',
  CUSTOM: 'custom',
});

export const ST_COMPLETION_SOURCES = Object.freeze([
  { value: 'custom', label: 'Custom (OpenAI 兼容反代 / 中转站)' },
  { value: 'openai', label: 'OpenAI' },
  { value: 'claude', label: 'Claude (Anthropic)' },
  { value: 'makersuite', label: 'Google AI Studio (MakerSuite)' },
  { value: 'vertexai', label: 'Google Vertex AI' },
  { value: 'openrouter', label: 'OpenRouter' },
  { value: 'deepseek', label: 'DeepSeek' },
  { value: 'xai', label: 'xAI (Grok)' },
  { value: 'moonshot', label: 'Moonshot (Kimi)' },
  { value: 'zai', label: 'Z.AI / 智谱' },
  { value: 'siliconflow', label: 'SiliconFlow (硅基流动)' },
  { value: 'groq', label: 'Groq' },
  { value: 'mistralai', label: 'Mistral AI' },
  { value: 'cohere', label: 'Cohere' },
  { value: 'perplexity', label: 'Perplexity' },
  { value: 'ai21', label: 'AI21' },
  { value: 'aimlapi', label: 'AIML API' },
  { value: 'fireworks', label: 'Fireworks' },
  { value: 'cometapi', label: 'CometAPI' },
  { value: 'pollinations', label: 'Pollinations' },
  { value: 'azure_openai', label: 'Azure OpenAI' },
]);

export const WEB_SEARCH_AUTH_MODES = Object.freeze({
  BEARER: 'bearer',
  X_API_KEY: 'x-api-key',
  BODY: 'body',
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
  { value: 'max', label: 'max（最高）', shortLabel: 'max' },
]);

export const HIGH_TIER_REASONING_EFFORTS = Object.freeze(['xhigh', 'max']);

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
  const reasoningEffort = typeof effortRaw === 'string' ? effortRaw.trim().toLowerCase() : '';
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

export function toUpstreamLlmParams(
  raw,
  {
    disableSampling = false,
    omitTopP = false,
    provider = '',
    model = '',
    includeProviderReasoning = false,
  } = {},
) {
  const norm = normalizeLlmParams(raw);
  const effProvider = provider || (model ? detectModelProvider(model) : 'openai');
  const anthropicThinkingActive = Boolean(
    effProvider === 'anthropic' && includeProviderReasoning && norm.reasoningEffort !== '',
  );
  const effDisableSampling = Boolean(
    disableSampling || isClaudeNoSamplingModel(model) || anthropicThinkingActive,
  );
  const effOmitTopP = Boolean(omitTopP || (effProvider === 'anthropic' && norm.temperature !== null));

  const out = {};
  if (!effDisableSampling) {
    if (norm.temperature !== null) out.temperature = norm.temperature;
    if (!effOmitTopP && norm.topP !== null) out.top_p = norm.topP;
  }
  if (norm.maxTokens !== null) out.max_tokens = norm.maxTokens;
  if (norm.presencePenalty !== null) out.presence_penalty = norm.presencePenalty;
  if (norm.frequencyPenalty !== null) out.frequency_penalty = norm.frequencyPenalty;
  if (norm.reasoningEffort !== '') {
    Object.assign(
      out,
      buildReasoningUpstreamParams(norm.reasoningEffort, {
        provider: effProvider,
        model,
        maxTokens: norm.maxTokens,
        includeProviderNative: includeProviderReasoning,
      }),
    );
  }
  return out;
}

// ── Cross-Provider Reasoning Effort & Claude 4.7+ Sampling Guard (P1-5) ──

export const CLAUDE_NO_SAMPLING_RE = /claude-(?:opus-4[.-][789]|fable-5|mythos-5)/i;

export const ANTHROPIC_THINKING_BUDGETS = Object.freeze({
  low: 2048,
  medium: 8192,
  high: 16384,
  xhigh: 32768,
  max: 65536,
});

export const GEMINI_THINKING_BUDGETS = Object.freeze({
  low: 2048,
  medium: 8192,
  high: 16384,
  xhigh: 24576,
  max: 32768,
});

export const GEMINI_FLASH_MAX_THINKING_BUDGET = 24576;

export const GEMINI_THINKING_LEVELS = Object.freeze({
  low: 'LOW',
  medium: 'MEDIUM',
  high: 'HIGH',
  xhigh: 'HIGH',
  max: 'HIGH',
});

export function isClaudeNoSamplingModel(model) {
  return CLAUDE_NO_SAMPLING_RE.test(String(model || ''));
}

export function detectModelProvider(model = '', { source = '', baseUrl = '' } = {}) {
  const src = String(source || '').trim().toLowerCase();
  if (src === 'claude') return 'anthropic';
  if (src === 'makersuite' || src === 'vertexai') return 'gemini';
  if (src === 'openai' || src === 'azure_openai') return 'openai';

  const m = String(model || '').trim().toLowerCase();
  const u = String(baseUrl || '').trim().toLowerCase();
  if (/\bclaude\b|anthropic/i.test(m) || /api\.anthropic\.com/i.test(u)) {
    return 'anthropic';
  }
  if (/\bgemini\b/i.test(m) || /generativelanguage\.googleapis\.com/i.test(u)) {
    return 'gemini';
  }
  return 'openai';
}

export function buildReasoningUpstreamParams(
  reasoningEffort,
  { provider = 'openai', model = '', maxTokens = null, includeProviderNative = true } = {},
) {
  const effort = typeof reasoningEffort === 'string' ? reasoningEffort.trim().toLowerCase() : '';
  if (!effort) return {};

  const out = { reasoning_effort: effort };
  if (!includeProviderNative) return out;

  if (provider === 'anthropic') {
    let budget = ANTHROPIC_THINKING_BUDGETS[effort] || ANTHROPIC_THINKING_BUDGETS.medium;
    const maxTok = Number(maxTokens);
    if (Number.isFinite(maxTok) && maxTok > 0 && budget >= maxTok) {
      budget = maxTok > 1024 ? Math.max(1024, Math.floor(maxTok - 1024)) : 1024;
    }
    out.thinking = { type: 'enabled', budget_tokens: budget };
    return out;
  }

  if (provider === 'gemini') {
    const modelStr = String(model || '');
    if (/gemini[-_]?3/i.test(modelStr)) {
      out.thinkingConfig = {
        thinkingLevel: GEMINI_THINKING_LEVELS[effort] || 'HIGH',
      };
    } else {
      let budget = GEMINI_THINKING_BUDGETS[effort] || GEMINI_THINKING_BUDGETS.medium;
      if (/flash/i.test(modelStr) && budget > GEMINI_FLASH_MAX_THINKING_BUDGET) {
        budget = GEMINI_FLASH_MAX_THINKING_BUDGET;
      }
      out.thinkingConfig = {
        thinkingBudget: budget,
      };
    }
    return out;
  }

  return out;
}

export function formatReasoningEffortUnsupportedHint(status, errText = '', reasoningEffort = '') {
  const effort = String(reasoningEffort || '').trim().toLowerCase();
  if (Number(status) !== 400 || !HIGH_TIER_REASONING_EFFORTS.includes(effort)) {
    return {
      isUnsupported: false,
      isXhighUnsupported: false,
      isMaxUnsupported: false,
      effort,
      code: null,
      suggestedEffort: null,
      alternateEffort: null,
      hint: '',
    };
  }
  const text = String(errText || '').toLowerCase();
  const looksLikeReasoningReject = !text
    || /reasoning|xhigh|\bmax\b|effort|thinking|budget|enum|invalid|unsupported|allowed|one of|must be/i.test(text);
  if (!looksLikeReasoningReject) {
    return {
      isUnsupported: false,
      isXhighUnsupported: false,
      isMaxUnsupported: false,
      effort,
      code: null,
      suggestedEffort: null,
      alternateEffort: null,
      hint: '',
    };
  }
  const alternateEffort = effort === 'max' ? 'xhigh' : 'max';
  const code = effort === 'max' ? 'REASONING_MAX_UNSUPPORTED' : 'REASONING_XHIGH_UNSUPPORTED';
  return {
    isUnsupported: true,
    isXhighUnsupported: effort === 'xhigh',
    isMaxUnsupported: effort === 'max',
    effort,
    code,
    suggestedEffort: 'high',
    alternateEffort,
    hint: `提示：当前上游接口或反代可能不识别思考档位 "${effort}"（HTTP 400），建议在底部输入栏改试 "${alternateEffort}"、降级为 "high" 或切换为 "AUTO" 默认档位后重试。`,
  };
}

export function formatXhighUnsupportedHint(status, errText = '', reasoningEffort = '') {
  const res = formatReasoningEffortUnsupportedHint(status, errText, reasoningEffort);
  if (!res.isXhighUnsupported) {
    return { isXhighUnsupported: false, hint: '' };
  }
  return {
    isXhighUnsupported: true,
    suggestedEffort: res.suggestedEffort,
    alternateEffort: res.alternateEffort,
    hint: res.hint,
  };
}

// ── Multimodal Message Content Helpers (P1-3) ──

export const LCA_MEDIA_REF_PREFIX = 'lca-media://';
export const IMAGE_DATA_URL_RE = /^data:(image\/(?:png|jpeg|jpg|webp));base64,([A-Za-z0-9+/=\s]+)$/i;

export function isValidImageDataUrl(url) {
  return typeof url === 'string' && IMAGE_DATA_URL_RE.test(url.trim());
}

/**
 * Normalizes message content for upstream LLM APIs:
 * - Pure text stays strictly `string` for 100% legacy/proxy compatibility.
 * - Multimodal array with valid `image_url` parts returns OpenAI-standard content part array.
 * - Unresolved `lca-media://` refs degrade gracefully to text markers instead of invalid URLs.
 */
export function normalizeMessageContentForUpstream(content, { resolveMediaUrl = null } = {}) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return String(content ?? '');

  const normalizedParts = [];
  let hasImage = false;

  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'text') {
      const txt = String(part.text ?? '');
      if (txt) normalizedParts.push({ type: 'text', text: txt });
      continue;
    }
    if (part.type === 'image_url') {
      const rawUrl = typeof part.image_url === 'string'
        ? part.image_url
        : String(part.image_url?.url || '');
      const trimmedUrl = rawUrl.trim();
      let resolvedUrl = '';
      if (isValidImageDataUrl(trimmedUrl)) {
        resolvedUrl = trimmedUrl;
      } else if (trimmedUrl.startsWith(LCA_MEDIA_REF_PREFIX) && typeof resolveMediaUrl === 'function') {
        const candidate = resolveMediaUrl(trimmedUrl.slice(LCA_MEDIA_REF_PREFIX.length), part);
        if (isValidImageDataUrl(candidate)) {
          resolvedUrl = candidate.trim();
        }
      }
      if (resolvedUrl) {
        hasImage = true;
        const imgObj = { url: resolvedUrl };
        if (part.image_url && typeof part.image_url === 'object' && typeof part.image_url.detail === 'string') {
          imgObj.detail = part.image_url.detail;
        }
        normalizedParts.push({ type: 'image_url', image_url: imgObj });
      } else {
        const name = String(part.name || 'image').trim();
        normalizedParts.push({ type: 'text', text: `[历史图片附件: ${name}]` });
      }
    }
  }

  if (!hasImage) {
    return normalizedParts
      .filter((p) => p.type === 'text' && p.text)
      .map((p) => p.text)
      .join('\n');
  }
  return normalizedParts;
}

export function extractPlainTextFromMessageContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return String(content ?? '');
  const segments = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'text' && part.text) {
      segments.push(String(part.text));
    } else if (part.type === 'image_url') {
      const name = String(part.name || '图片附件').trim();
      segments.push(`[图片: ${name}]`);
    }
  }
  return segments.join('\n');
}

// ── Model Context Window Auto-Detection & Upstream Usage Normalization (P1-6) ──

const MODEL_CONTEXT_WINDOW_RULES = Object.freeze([
  { re: /gemini[-_ ]?(?:1\.5|2(?:\.\d)?|3(?:\.\d)?)/i, tokens: 1_000_000 },
  { re: /gpt-4\.1/i, tokens: 1_000_000 },
  { re: /llama[-_ ]?4/i, tokens: 1_000_000 },
  { re: /gpt-5/i, tokens: 400_000 },
  { re: /grok[-_ ]?4/i, tokens: 256_000 },
  { re: /claude[-_ ]?(?:3|4|opus|sonnet|haiku)/i, tokens: 200_000 },
  { re: /(?:^|\/)(?:o1|o3|o4)(?:$|[-_ ])/i, tokens: 200_000 },
  { re: /gpt-4o|gpt-4-turbo/i, tokens: 128_000 },
  { re: /deepseek/i, tokens: 128_000 },
  { re: /grok[-_ ]?[23]/i, tokens: 128_000 },
  { re: /qwen[-_ ]?(?:2\.5|3|max|plus|turbo)|qwq/i, tokens: 128_000 },
  { re: /kimi|moonshot-v1-128k/i, tokens: 128_000 },
  { re: /glm-4/i, tokens: 128_000 },
  { re: /llama[-_ ]?3\.[123]/i, tokens: 128_000 },
  { re: /mistral-large|codestral/i, tokens: 128_000 },
  { re: /moonshot-v1-32k|gpt-4-32k/i, tokens: 32_000 },
  { re: /moonshot-v1-8k/i, tokens: 8_192 },
]);

export function inferModelContextWindow(modelId) {
  const clean = String(modelId || '').trim();
  if (!clean) return null;
  for (const rule of MODEL_CONTEXT_WINDOW_RULES) {
    if (rule.re.test(clean)) return rule.tokens;
  }
  return null;
}

function parseNonNegInt(val) {
  if (val === null || val === undefined || val === '' || typeof val === 'boolean') return null;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

export function normalizeTokenUsage(raw, sourceHint = '') {
  if (!raw || typeof raw !== 'object') return null;

  // Already normalized shape
  const normPrompt = parseNonNegInt(raw.promptTokens);
  const normComp = parseNonNegInt(raw.completionTokens);
  const normTotal = parseNonNegInt(raw.totalTokens);
  if (normPrompt !== null || normComp !== null || normTotal !== null) {
    const promptTokens = normPrompt ?? 0;
    const completionTokens = normComp ?? 0;
    const totalTokens = normTotal ?? (promptTokens + completionTokens);
    if (promptTokens === 0 && completionTokens === 0 && totalTokens === 0) return null;
    return {
      promptTokens,
      completionTokens,
      totalTokens,
      source: String(raw.source || sourceHint || 'upstream'),
    };
  }

  // OpenAI / OpenRouter / DeepSeek / Compatible shape
  const oaiPrompt = parseNonNegInt(raw.prompt_tokens);
  const oaiComp = parseNonNegInt(raw.completion_tokens);
  const oaiTotal = parseNonNegInt(raw.total_tokens);
  if (oaiPrompt !== null || oaiComp !== null || oaiTotal !== null) {
    const promptTokens = oaiPrompt ?? 0;
    const completionTokens = oaiComp ?? 0;
    const totalTokens = oaiTotal ?? (promptTokens + completionTokens);
    if (promptTokens === 0 && completionTokens === 0 && totalTokens === 0) return null;
    return {
      promptTokens,
      completionTokens,
      totalTokens,
      source: sourceHint || 'openai',
    };
  }

  // Anthropic Messages API shape
  const anthIn = parseNonNegInt(raw.input_tokens);
  const anthOut = parseNonNegInt(raw.output_tokens);
  const anthCacheRead = parseNonNegInt(raw.cache_read_input_tokens) ?? 0;
  const anthCacheCreate = parseNonNegInt(raw.cache_creation_input_tokens) ?? 0;
  if (anthIn !== null || anthOut !== null || anthCacheRead > 0 || anthCacheCreate > 0) {
    const promptTokens = (anthIn ?? 0) + anthCacheRead + anthCacheCreate;
    const completionTokens = anthOut ?? 0;
    const totalTokens = promptTokens + completionTokens;
    if (totalTokens === 0) return null;
    return {
      promptTokens,
      completionTokens,
      totalTokens,
      source: sourceHint || 'anthropic',
    };
  }

  // Gemini usageMetadata shape
  const gemPrompt = parseNonNegInt(raw.promptTokenCount);
  const gemCand = parseNonNegInt(raw.candidatesTokenCount);
  const gemThoughts = parseNonNegInt(raw.thoughtsTokenCount) ?? 0;
  const gemTotal = parseNonNegInt(raw.totalTokenCount);
  if (gemPrompt !== null || gemCand !== null || gemTotal !== null) {
    const promptTokens = gemPrompt ?? 0;
    const completionTokens = (gemCand ?? 0) + gemThoughts;
    const totalTokens = gemTotal ?? (promptTokens + completionTokens);
    if (totalTokens === 0) return null;
    return {
      promptTokens,
      completionTokens,
      totalTokens,
      source: sourceHint || 'gemini',
    };
  }

  return null;
}

export function mergeTokenUsage(prev, next) {
  if (!next) return prev || null;
  if (!prev) return { ...next };
  const promptTokens = Math.max(prev.promptTokens || 0, next.promptTokens || 0);
  const completionTokens = Math.max(prev.completionTokens || 0, next.completionTokens || 0);
  const rawTotal = Math.max(prev.totalTokens || 0, next.totalTokens || 0);
  return {
    promptTokens,
    completionTokens,
    totalTokens: Math.max(rawTotal, promptTokens + completionTokens),
    source: next.source || prev.source || 'upstream',
  };
}
