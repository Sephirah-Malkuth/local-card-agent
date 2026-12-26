export const PLUGIN_ID = 'local-card-agent';
export const PLUGIN_DISPLAY_NAME = '本地Agent写卡器';
export const PLUGIN_VERSION = '0.1.0';
export const API_BASE = `/api/plugins/${PLUGIN_ID}`;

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
  ST_CHANNEL_CONCURRENCY: 1,
  CUSTOM_CHANNEL_CONCURRENCY: 2,
  CUSTOM_CHANNEL_MAX_CONCURRENCY: 3,
  STREAM_RENDER_THROTTLE_MS: 100,
  MAX_JSON_BODY_BYTES: 4 * 1024 * 1024,
  MAX_SESSION_MESSAGES: 200,
});

export const DEFAULT_WORKSPACE_ID = '_sandbox';

export const RESERVED_CARD_DIRS = Object.freeze([
  '.sessions',
  '.backups',
  '.checkpoints',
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

export const PERMISSION_MODES = Object.freeze({
  WORKSPACE_AUTO: 'workspace_auto',
  STRICT: 'strict',
});

export const WINDOW_MODES = Object.freeze({
  FULLSCREEN: 'fullscreen',
  DRAWER: 'drawer',
  FLOATING: 'floating',
});

export const CHANNEL_MODES = Object.freeze({
  ST: 'st',
  CUSTOM: 'custom',
});
