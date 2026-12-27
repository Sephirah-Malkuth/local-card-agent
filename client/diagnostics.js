import { PLUGIN_ID, PLUGIN_VERSION, pickExplicitLlmParams } from '../shared/constants.js';
import { getActiveReasoningEffort, getActiveStProfile, getSettings } from './storage.js';
import {
  getActivePresetName,
  getActiveStModelName,
  getChatCompletionSettings,
  getMainApi,
  listPresetPromptEntries,
  listStConnectionProfiles,
  probeStCapabilities,
} from './st-bridge.js';
import { getVisibleViewport } from './viewport.js';

const MAX_REQUEST_LOGS = 15;
const MAX_TOOL_LOGS = 15;
const MAX_ERROR_LOGS = 30;
const MAX_PARSE_SNIPPET_CHARS = 500;

/**
 * Permanently redacts API keys, auth headers, bearer tokens, proxy secrets, and URL query params.
 * Diagnostic exports NEVER provide an "include secrets" toggle.
 */
export function redactSensitiveText(input) {
  let text = String(input ?? '');
  if (!text) return '';

  // Mask URL query strings & credentials in URLs (e.g. https://user:pass@host/path?key=123)
  text = text.replace(
    /(https?:\/\/)([^\s/@"'`<>]+@)?([^\s/?#"'`<>]+)([^\s?#"'`<>]*)(\?[^\s#"'`<>]*)?/gi,
    (_m, proto, _creds, host, pathname, query) => `${proto}${host}${pathname || ''}${query ? '?[REDACTED_QUERY]' : ''}`,
  );

  // Mask common Bearer / API key / token formats
  text = text.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 [REDACTED]');
  text = text.replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '[REDACTED_KEY]');
  text = text.replace(/\bAIza[0-9A-Za-z_-]{16,}/g, '[REDACTED_KEY]');
  text = text.replace(/\bgh[pousr]_[A-Za-z0-9]{16,}/g, '[REDACTED_KEY]');
  text = text.replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}/g, '[REDACTED_KEY]');
  text = text.replace(
    /((?:api[_-]?key|x-api-key|anthropic-api-key|authorization|proxy[_-]?password|x-csrf-token|access[_-]?token|cookie|secret)\s*[:=]\s*["']?)([^"'\s,;}\n]{4,})/gi,
    '$1[REDACTED]',
  );

  return text;
}

export function sanitizeUrlToOrigin(rawUrl) {
  if (!rawUrl) return '';
  try {
    const parsed = new URL(String(rawUrl).trim());
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return '[invalid-url]';
  }
}

/**
 * Converts an SSE JSON chunk into a content-free structural skeleton
 * so proxy/provider schema issues can be diagnosed without ever capturing prose.
 */
export function buildSseSkeleton(value, depth = 0) {
  if (depth > 5) return '<depth-limit>';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return `<str:len=${value.length}>`;
  if (typeof value === 'number') return '<num>';
  if (typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value.slice(0, 3).map((item) => buildSseSkeleton(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out = {};
    const keys = Object.keys(value).slice(0, 16);
    for (const k of keys) {
      // Preserve tiny enum-like discriminator keys (`type`, `role`, `finish_reason`, `object`)
      const v = value[k];
      if (
        (k === 'type' || k === 'role' || k === 'finish_reason' || k === 'object') &&
        typeof v === 'string' &&
        v.length <= 40
      ) {
        out[k] = v;
      } else {
        out[k] = buildSseSkeleton(v, depth + 1);
      }
    }
    return out;
  }
  return `<${typeof value}>`;
}

function pushRing(arr, item, maxLen) {
  arr.push(item);
  if (arr.length > maxLen) {
    arr.splice(0, arr.length - maxLen);
  }
}

export function createDiagnosticsCollector() {
  const requests = [];
  const tools = [];
  const errors = [];
  let lastParseFailureSnippet = null;
  let globalListenersAttached = false;
  let onWindowError = null;
  let onUnhandledRejection = null;

  function recordRequest(entry) {
    const item = {
      ts: new Date().toISOString(),
      channel: String(entry?.channel || ''),
      endpoint: redactSensitiveText(entry?.endpoint || ''),
      status: entry?.status ?? null,
      contentType: String(entry?.contentType || '').slice(0, 80),
      durationMs: Number.isFinite(Number(entry?.durationMs)) ? Math.round(Number(entry.durationMs)) : null,
      ok: Boolean(entry?.ok),
      abortedBySentinel: Boolean(entry?.abortedBySentinel),
      abortedByUser: Boolean(entry?.abortedByUser),
      usage: entry?.usage && typeof entry.usage === 'object' ? {
        promptTokens: Number(entry.usage.promptTokens) || 0,
        completionTokens: Number(entry.usage.completionTokens) || 0,
        totalTokens: Number(entry.usage.totalTokens) || 0,
        source: String(entry.usage.source || ''),
      } : null,
      sseFrames: Array.isArray(entry?.sseFrames) ? entry.sseFrames.slice(0, 2) : [],
      error: entry?.error ? redactSensitiveText(String(entry.error).slice(0, 300)) : null,
    };
    if (entry?.method) item.method = String(entry.method).toUpperCase().slice(0, 12);
    if (entry?.code) item.code = String(entry.code).slice(0, 64);
    if (entry?.model) item.model = redactSensitiveText(String(entry.model)).slice(0, 120);
    if (entry?.reasoningEffort) item.reasoningEffort = String(entry.reasoningEffort).slice(0, 24);
    if (typeof entry?.includeReasoning === 'boolean') item.includeReasoning = entry.includeReasoning;
    if (Number.isFinite(Number(entry?.streamChars))) item.streamChars = Math.max(0, Math.round(Number(entry.streamChars)));
    if (Number.isFinite(Number(entry?.reasoningChars))) item.reasoningChars = Math.max(0, Math.round(Number(entry.reasoningChars)));
    if (Number.isFinite(Number(entry?.chunkCount))) item.chunkCount = Math.max(0, Math.round(Number(entry.chunkCount)));

    pushRing(requests, item, MAX_REQUEST_LOGS);
  }

  function recordTool(entry) {
    pushRing(
      tools,
      {
        ts: new Date().toISOString(),
        name: String(entry?.name || ''),
        ok: Boolean(entry?.ok),
        durationMs: Number.isFinite(Number(entry?.durationMs)) ? Math.round(Number(entry.durationMs)) : null,
        code: entry?.code ? String(entry.code) : null,
        error: entry?.error ? redactSensitiveText(String(entry.error).slice(0, 300)) : null,
      },
      MAX_TOOL_LOGS,
    );
  }

  function recordParseFailure({ errors: parseErrors = [], rawSnippet = '' }) {
    pushRing(
      tools,
      {
        ts: new Date().toISOString(),
        name: 'protocol_parser',
        ok: false,
        durationMs: 0,
        code: 'FORMAT_ERROR',
        error: redactSensitiveText(parseErrors.join('；').slice(0, 300)),
      },
      MAX_TOOL_LOGS,
    );
    if (rawSnippet) {
      lastParseFailureSnippet = redactSensitiveText(String(rawSnippet)).slice(0, MAX_PARSE_SNIPPET_CHARS);
    }
  }

  function recordError(source, errorLike) {
    const message = errorLike instanceof Error
      ? errorLike.message
      : (typeof errorLike === 'string' ? errorLike : JSON.stringify(errorLike ?? ''));
    const stack = errorLike instanceof Error && errorLike.stack
      ? errorLike.stack.split('\n').slice(0, 6).join('\n')
      : null;
    const code = errorLike && typeof errorLike === 'object' && errorLike.code
      ? String(errorLike.code).slice(0, 64)
      : null;
    const status = errorLike && typeof errorLike === 'object' && Number.isFinite(Number(errorLike.status))
      ? Number(errorLike.status)
      : null;

    const item = {
      ts: new Date().toISOString(),
      source: String(source || 'plugin'),
      message: redactSensitiveText(message).slice(0, 300),
      stack: stack ? redactSensitiveText(stack).slice(0, 800) : null,
    };
    if (code) item.code = code;
    if (status !== null) item.status = status;

    pushRing(errors, item, MAX_ERROR_LOGS);
  }

  function attachGlobalErrorListeners() {
    if (globalListenersAttached || typeof globalThis.addEventListener !== 'function') return;
    globalListenersAttached = true;

    onWindowError = (event) => {
      const filename = String(event?.filename || '');
      const message = String(event?.message || '');
      const stack = String(event?.error?.stack || '');
      const relevant =
        filename.includes(PLUGIN_ID) ||
        stack.includes(PLUGIN_ID) ||
        message.includes('LCA_') ||
        message.includes('local-card-agent');
      if (!relevant) return;
      recordError('window.error', event?.error || `${message} (${filename}:${event?.lineno || 0})`);
    };

    onUnhandledRejection = (event) => {
      const reason = event?.reason;
      const text = reason instanceof Error ? `${reason.message}\n${reason.stack || ''}` : String(reason || '');
      const relevant =
        text.includes(PLUGIN_ID) ||
        text.includes('LCA_') ||
        text.includes('/api/plugins/local-card-agent');
      if (!relevant) return;
      recordError('unhandledrejection', reason || text);
    };

    globalThis.addEventListener('error', onWindowError);
    globalThis.addEventListener('unhandledrejection', onUnhandledRejection);
  }

  function detachGlobalErrorListeners() {
    if (!globalListenersAttached || typeof globalThis.removeEventListener !== 'function') return;
    if (onWindowError) globalThis.removeEventListener('error', onWindowError);
    if (onUnhandledRejection) globalThis.removeEventListener('unhandledrejection', onUnhandledRejection);
    onWindowError = null;
    onUnhandledRejection = null;
    globalListenersAttached = false;
  }

  function clearBuffers() {
    requests.length = 0;
    tools.length = 0;
    errors.length = 0;
    lastParseFailureSnippet = null;
  }

  function buildReport({
    health = null,
    healthError = '',
    activeView = '',
    activeSessionMeta = null,
    includeLastParseSnippet = false,
  } = {}) {
    const settings = getSettings();
    const oai = getChatCompletionSettings();
    const selectedPresetIds = new Set(settings.selectedPresetPromptIds || []);

    // Export ONLY structural metadata of checked preset entries — NEVER prompt content!
    const checkedPresetEntries = listPresetPromptEntries()
      .filter((e) => selectedPresetIds.has(e.identifier))
      .map((e) => ({
        identifier: e.identifier,
        role: e.role,
        injection_position: e.injection_position,
        injection_depth: e.injection_depth,
        injection_order: e.injection_order,
        relativePlacement: e.relativePlacement,
        charLength: e.content.length,
      }));

    const customPromptRaw = typeof settings.customSystemPrompt === 'string' ? settings.customSystemPrompt : '';

    const activeCustom = (settings.customProfiles || []).find(
      (p) => p.id === settings.activeCustomProfileId,
    );
    const activeStProf = getActiveStProfile();

    const vv = typeof globalThis.window !== 'undefined' ? getVisibleViewport() : null;

    const report = {
      schema: 'local-card-agent-diagnostics',
      version: 1,
      generatedAt: new Date().toISOString(),
      privacyNotice: '永久脱敏诊断报告：不含任何 API Key、Token、角色卡正文、聊天记录或私密破限原文。',
      plugin: {
        id: PLUGIN_ID,
        version: PLUGIN_VERSION,
      },
      environment: {
        userAgent: typeof navigator !== 'undefined' ? String(navigator.userAgent || '').slice(0, 240) : 'node',
        viewport: vv
          ? {
              innerWidth: globalThis.innerWidth || null,
              innerHeight: globalThis.innerHeight || null,
              visualViewport: {
                width: Math.round(vv.width),
                height: Math.round(vv.height),
                offsetTop: Math.round(vv.top),
              },
              coarsePointer: Boolean(globalThis.matchMedia?.('(pointer: coarse)')?.matches),
            }
          : null,
        stCapabilities: probeStCapabilities(),
      },
      backendHealth: health
        ? {
            ok: Boolean(health.ok),
            version: health.version || null,
            isolationActive: Boolean(health.isolationActive),
            workspacePathDisplay: health.workspacePathDisplay || null,
            nodeVersion: health.nodeVersion || null,
            python3: health.python3 || null,
            nodePngFallbackAvailable: health.nodePngFallbackAvailable ?? null,
            ssrfPolicy: health.ssrfPolicy || null,
            twWorkspace: health.twWorkspace || null,
          }
        : {
            ok: false,
            error: redactSensitiveText(healthError || '尚未探测或无法连接 Server Plugin'),
          },
      pipeline: {
        channel: settings.channel,
        stMainApi: getMainApi() || null,
        stChatCompletionSource: oai?.chat_completion_source || null,
        stActiveModel: getActiveStModelName() || null,
        stModelOverride: settings.stModelOverride || null,
        stShowThoughts: typeof oai?.show_thoughts === 'boolean' ? oai.show_thoughts : null,
        activeReasoningEffort: getActiveReasoningEffort() || 'auto',
        stActivePresetName: getActivePresetName() || null,
        stProfileSummary: activeStProf
          ? {
              source: activeStProf.source || null,
              model: activeStProf.effectiveModel || activeStProf.model || null,
              modelOverridden: Boolean(activeStProf.modelOverride),
              apiUrlOrigin: activeStProf.apiUrl ? sanitizeUrlToOrigin(activeStProf.apiUrl) : null,
              hasSecretRef: Boolean(activeStProf.hasSecretRef),
              hasCustomConnection: Boolean(activeStProf.customConnection),
              proxyName: activeStProf.proxyName || null,
              explicitParamKeys: Object.keys(pickExplicitLlmParams(activeStProf.params)),
            }
          : null,
        stConnectionProfileCount: listStConnectionProfiles().profiles.length,
        customProfileSummary: activeCustom
          ? {
              model: activeCustom.model || null,
              origin: sanitizeUrlToOrigin(activeCustom.baseUrl),
              explicitParamKeys: Object.keys(pickExplicitLlmParams(activeCustom.params)),
            }
          : null,
        stExplicitParamKeys: Object.keys(pickExplicitLlmParams(settings.stParams)),
        subagentEnabled: settings.subagent?.enabled !== false,
        subagentMode: settings.subagent?.mode || 'follow_main',
        subagentPoolCount: Array.isArray(settings.subagent?.pool) ? settings.subagent.pool.length : 0,
        webSearchEnabled: Boolean(settings.webSearch?.enabled),
        webSearchAuthMode: settings.webSearch?.enabled ? (settings.webSearch.authMode || 'bearer') : null,
        webSearchOrigin: settings.webSearch?.enabled ? sanitizeUrlToOrigin(settings.webSearch.endpointUrl) : null,
        selectedPresetPromptCount: checkedPresetEntries.length,
        selectedPresetEntriesMeta: checkedPresetEntries,
        hasCustomSystemPrompt: Boolean(customPromptRaw.trim()),
        customSystemPromptLength: customPromptRaw.length,
        enableBuiltinChecklist: Boolean(settings.enableBuiltinChecklist),
      },
      uiState: {
        activeView,
        theme: settings.theme || 'light',
        workbenchViewMode: settings.workbenchViewMode || 'chat',
        windowMode: settings.windowMode,
        entries: settings.entries,
        permissionMode: settings.permissionMode,
        maxSteps: settings.maxSteps,
        onboardingCompleted: Boolean(settings.onboardingCompleted),
        activeWorkspaceId: settings.activeWorkspaceId,
        activeSession: activeSessionMeta
          ? {
              status: activeSessionMeta.status || 'idle',
              stepCount: Number(activeSessionMeta.stepCount) || 0,
              messageCount: Number(activeSessionMeta.messageCount) || 0,
              touchedFileCount: Number(activeSessionMeta.touchedFileCount) || 0,
              canResume: Boolean(activeSessionMeta.canResume),
              resumeReason: activeSessionMeta.resumeReason || null,
            }
          : null,
      },
      recentRequests: requests.slice(),
      recentTools: tools.slice(),
      recentErrors: errors.slice(),
    };

    if (includeLastParseSnippet && lastParseFailureSnippet) {
      report.optionalLastParseFailureSnippet = lastParseFailureSnippet;
    }

    return report;
  }

  function formatMarkdown(report) {
    const lines = [
      `# 本地Agent写卡器 (${report.plugin.id} v${report.plugin.version}) 排错诊断报告`,
      '',
      `> 生成时间：${report.generatedAt}`,
      `> ${report.privacyNotice}`,
      '',
      '## 1. 运行环境与 ST 宿主能力矩阵',
      `- UA: \`${report.environment.userAgent}\``,
      report.environment.viewport
        ? `- 视口: inner=\`${report.environment.viewport.innerWidth}×${report.environment.viewport.innerHeight}\`, visualViewport=\`${report.environment.viewport.visualViewport.width}×${report.environment.viewport.visualViewport.height}\` (offsetTop=${report.environment.viewport.visualViewport.offsetTop}), 触屏=\`${report.environment.viewport.coarsePointer}\``
        : '- 视口: N/A',
      '```json',
      JSON.stringify(report.environment.stCapabilities, null, 2),
      '```',
      '',
      '## 2. 后端 Server Plugin 健康快照',
      '```json',
      JSON.stringify(report.backendHealth, null, 2),
      '```',
      '',
      '## 3. 兼容态管道与预设结构摘要（零正文）',
      '```json',
      JSON.stringify(report.pipeline, null, 2),
      '```',
      '',
      '## 4. UI 与会话状态元数据',
      '```json',
      JSON.stringify(report.uiState, null, 2),
      '```',
      '',
      `## 5. 最近请求与 SSE 骨架（${report.recentRequests.length} 条）`,
      report.recentRequests.length > 0
        ? `\`\`\`json\n${JSON.stringify(report.recentRequests, null, 2)}\n\`\`\``
        : '_暂无请求记录_',
      '',
      `## 6. 最近工具执行与协议解析记录（${report.recentTools.length} 条）`,
      report.recentTools.length > 0
        ? `\`\`\`json\n${JSON.stringify(report.recentTools, null, 2)}\n\`\`\``
        : '_暂无工具记录_',
      '',
      `## 7. 最近捕获的插件异常栈（${report.recentErrors.length} 条）`,
      report.recentErrors.length > 0
        ? `\`\`\`json\n${JSON.stringify(report.recentErrors, null, 2)}\n\`\`\``
        : '_暂无异常记录_',
    ];

    if (report.optionalLastParseFailureSnippet) {
      lines.push(
        '',
        '## 附：最后一次工具解析失败截断片段（用户主动勾选，≤500字已脱敏）',
        '```text',
        report.optionalLastParseFailureSnippet,
        '```',
      );
    }

    return lines.join('\n');
  }

  return {
    recordRequest,
    recordTool,
    recordParseFailure,
    recordError,
    attachGlobalErrorListeners,
    detachGlobalErrorListeners,
    clearBuffers,
    buildReport,
    formatMarkdown,
    getCounts: () => ({
      requests: requests.length,
      tools: tools.length,
      errors: errors.length,
      hasParseSnippet: Boolean(lastParseFailureSnippet),
    }),
  };
}
