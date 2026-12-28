import {
  CHANNEL_MODES,
  DEFAULT_LIMITS,
  DEFAULT_WORKSPACE_ID,
  LCA_MEDIA_REF_PREFIX,
  MUTATING_TOOL_NAMES,
  PERMISSION_MODES,
  SUBAGENT_MODES,
  TOOL_NAMES,
  extractPlainTextFromMessageContent,
  isValidImageDataUrl,
  resolveEnabledTools,
} from '../shared/constants.js';
import {
  buildFormatCorrectionMessage,
  formatToolResultsMessage,
  parseAssistantTurn,
} from '../shared/tool-protocol.js';
import {
  assembleAgentMessages,
  formatUserMessageWithAttachments,
} from './prompt-assembler.js';
import {
  buildCompactionSummaryMessage,
  buildDeterministicCompactionSummary,
  buildLlmCompactionMessages,
  estimateMessagesArrayTokens,
  foldToolResultsView,
  isContextLengthExceededError,
  selectCompactionSplit,
} from './context-compactor.js';
import { estimateContextUsage } from './context-meter.js';
import { runRegexInSandboxWorker } from './regex-tester.js';
import {
  getActiveStModelName,
  inspectStContextSnapshot,
  listPresetPromptEntries,
} from './st-bridge.js';
import {
  getActiveStProfile as defaultGetActiveStProfile,
  getCustomProfileWithKey,
  getStProfileById as defaultGetStProfileById,
  getSubagentPoolDescriptors,
  getWebSearchApiKey,
} from './storage.js';

const MUTATING_TOOLS = new Set(MUTATING_TOOL_NAMES);

export function isRealUserMessage(msg) {
  if (!msg || msg.role !== 'user') return false;
  const kind = msg?.meta?.kind;
  return !kind || kind === 'user_input';
}

export function findLastRealUserMessageIndex(messages) {
  if (!Array.isArray(messages)) return -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (isRealUserMessage(messages[i])) return i;
  }
  return -1;
}

export function extractEditableUserText(content) {
  if (Array.isArray(content)) {
    const textParts = [];
    let hasImages = false;
    for (const part of content) {
      if (!part || typeof part !== 'object') continue;
      if (part.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
        textParts.push(part.text);
      } else if (part.type === 'image_url') {
        hasImages = true;
      }
    }
    return { text: textParts.join('\n\n').trim(), hasImages };
  }
  return {
    text: typeof content === 'string' ? content.trim() : '',
    hasImages: false,
  };
}

function computeStepCountFromMessages(messages) {
  if (!Array.isArray(messages)) return 0;
  let maxStep = 0;
  for (const msg of messages) {
    const s = Number(msg?.meta?.stepIndex);
    if (Number.isFinite(s) && s > maxStep) {
      maxStep = Math.floor(s);
    }
  }
  return maxStep;
}

/**
 * Resolves the target LLM dispatch config for a sub-agent according to the 3-mode policy:
 * 1. `follow_main` (default) -> same channel/profile as main agent
 * 2. `fixed_profile` -> user-chosen ST or specific custom profile
 * 3. `model_pool` -> main agent picks `model_id` from user's configured pool
 */
export function resolveSubagentTarget({
  settings,
  mainChannel,
  mainCustomProfile,
  mainStProfile = null,
  requestedModelId = '',
  getCustomProfileFn = getCustomProfileWithKey,
  getStProfileFn = defaultGetStProfileById,
}) {
  const sub = settings?.subagent || { mode: SUBAGENT_MODES.FOLLOW_MAIN, fixedProfileId: 'st', pool: [] };
  const resolveById = (profileId) => {
    if (!profileId || profileId === 'st') {
      return {
        channel: CHANNEL_MODES.ST,
        profile: null,
        stProfile: null,
        stParams: settings?.stParams,
        stModelOverride: settings?.stModelOverride || '',
        label: settings?.stModelOverride ? `跟随酒馆 (${settings.stModelOverride})` : '跟随酒馆 (ST)',
      };
    }
    const stProf = getStProfileFn?.(profileId);
    if (stProf && stProf.source) {
      const effModel = stProf.effectiveModel || stProf.model || stProf.source;
      return {
        channel: CHANNEL_MODES.ST_PROFILE,
        profile: null,
        stProfile: stProf,
        stParams: null,
        stModelOverride: '',
        label: `${stProf.name} [酒馆连接:${stProf.source}] (${effModel})`,
      };
    }
    const prof = getCustomProfileFn(profileId);
    if (!prof || !prof.baseUrl || !prof.model) {
      return null;
    }
    return {
      channel: CHANNEL_MODES.CUSTOM,
      profile: prof,
      stProfile: null,
      stParams: null,
      stModelOverride: '',
      label: `${prof.name} (${prof.model})`,
    };
  };

  if (sub.mode === SUBAGENT_MODES.FIXED_PROFILE) {
    const fixed = resolveById(sub.fixedProfileId);
    if (fixed) return fixed;
  }

  if (sub.mode === SUBAGENT_MODES.MODEL_POOL && Array.isArray(sub.pool) && sub.pool.length > 0) {
    const req = String(requestedModelId || '').trim();
    const reqLower = req.toLowerCase();

    // 1. Try exact profileId match first, then match by model name or profile display name
    if (req) {
      const exact = sub.pool.find((p) => p?.profileId === req);
      if (exact) {
        const resolved = resolveById(exact.profileId);
        if (resolved) return resolved;
      }
      for (const item of sub.pool) {
        if (!item?.profileId || item.profileId === 'st') continue;
        const stProf = getStProfileFn?.(item.profileId);
        if (
          stProf
          && stProf.source
          && (
            (stProf.effectiveModel && stProf.effectiveModel.toLowerCase() === reqLower)
            || (stProf.model && stProf.model.toLowerCase() === reqLower)
            || stProf.name.toLowerCase() === reqLower
          )
        ) {
          const effModel = stProf.effectiveModel || stProf.model || stProf.source;
          return {
            channel: CHANNEL_MODES.ST_PROFILE,
            profile: null,
            stProfile: stProf,
            stParams: null,
            stModelOverride: '',
            label: `${stProf.name} [酒馆连接:${stProf.source}] (${effModel})`,
          };
        }
        const prof = getCustomProfileFn(item.profileId);
        if (
          prof
          && prof.baseUrl
          && prof.model
          && (prof.model.toLowerCase() === reqLower || prof.name.toLowerCase() === reqLower)
        ) {
          return {
            channel: CHANNEL_MODES.CUSTOM,
            profile: prof,
            stProfile: null,
            stParams: null,
            stModelOverride: '',
            label: `${prof.name} (${prof.model})`,
          };
        }
      }
    }

    // 2. Fallback to the first valid entry in the pool (skipping deleted/incomplete profiles)
    for (const item of sub.pool) {
      if (!item?.profileId) continue;
      const resolved = resolveById(item.profileId);
      if (resolved) return resolved;
    }
  }

  if (mainChannel === CHANNEL_MODES.ST_PROFILE && mainStProfile) {
    const effModel = mainStProfile.effectiveModel || mainStProfile.model || mainStProfile.source;
    return {
      channel: CHANNEL_MODES.ST_PROFILE,
      profile: null,
      stProfile: mainStProfile,
      stParams: null,
      stModelOverride: '',
      label: `${mainStProfile.name} [酒馆连接:${mainStProfile.source}] (${effModel})`,
    };
  }

  return {
    channel: mainChannel,
    profile: mainCustomProfile,
    stProfile: null,
    stParams: mainChannel === CHANNEL_MODES.ST ? settings?.stParams : null,
    stModelOverride: mainChannel === CHANNEL_MODES.ST ? (settings?.stModelOverride || '') : '',
    label: mainChannel === CHANNEL_MODES.CUSTOM
      ? `${mainCustomProfile?.name || '自定义API'} (${mainCustomProfile?.model || ''})`
      : (settings?.stModelOverride ? `跟随主模型 (${settings.stModelOverride})` : '跟随主模型 (ST)'),
  };
}

/**
 * Multi-turn local Agent loop runner.
 * - Executes sandbox tools, read-only ST context / on-demand frontend inspection,
 *   opt-in web_search (ONLY when explicitly enabled), and single-level spawn_subagent (hard depth cap = 1).
 * - Persists every single step to backend session store for mobile background resume.
 * - Auto-recovers malformed tool syntax up to MAX_FORMAT_RETRIES (2).
 * - Supports instant AbortController stop cascading cleanly to all active sub-agents.
 */
export function createAgentRunner({
  apiClient,
  llmDispatcher,
  getSettings,
  getActiveCustomProfile,
  getActiveStProfile = defaultGetActiveStProfile,
  getCustomProfileById = getCustomProfileWithKey,
  getStProfileById = defaultGetStProfileById,
  getWebSearchApiKeyFn = getWebSearchApiKey,
  getHealthSnapshot,
  frontendInspector = null,
  diagnostics = null,
  listPresetEntriesFn = listPresetPromptEntries,
  inspectStContextFn = inspectStContextSnapshot,
  runRegexTestFn = runRegexInSandboxWorker,
}) {
  let activeAbortController = null;
  let running = false;

  function isRunning() {
    return running;
  }

  function stop() {
    if (activeAbortController && !activeAbortController.signal.aborted) {
      activeAbortController.abort('USER_STOP');
    }
  }

  function computeAllowedTools(settings, depth) {
    const subagentEnabled = settings?.subagent?.enabled !== false;
    const allowSubagent = subagentEnabled && depth < DEFAULT_LIMITS.SUBAGENT_MAX_DEPTH;
    const enableWebSearch = Boolean(
      settings?.webSearch?.enabled && String(settings.webSearch.endpointUrl || '').trim(),
    );
    return resolveEnabledTools({
      allowSubagent,
      enableWebSearch,
      permissionMode: settings?.permissionMode || PERMISSION_MODES.WORKSPACE_AUTO,
    });
  }

  async function runSubagentTask({
    workspaceId,
    taskText,
    requestedModelId,
    settings,
    mainChannel,
    mainCustomProfile,
    mainStProfile = null,
    twInstalled,
    depth,
    parentSignal,
    onConfirmTool,
  }) {
    if (depth >= DEFAULT_LIMITS.SUBAGENT_MAX_DEPTH) {
      return {
        ok: false,
        error: `子代理已达最大嵌套深度（硬限 ${DEFAULT_LIMITS.SUBAGENT_MAX_DEPTH} 层），禁止递归调用 spawn_subagent。`,
      };
    }

    const childDepth = depth + 1;
    const childTools = computeAllowedTools(settings, childDepth);
    const target = resolveSubagentTarget({
      settings,
      mainChannel,
      mainCustomProfile,
      mainStProfile,
      requestedModelId,
      getCustomProfileFn: getCustomProfileById,
      getStProfileFn: getStProfileById,
    });

    const childController = new AbortController();
    const onParentAbort = () => childController.abort('PARENT_ABORT');
    if (parentSignal?.aborted) {
      childController.abort('PARENT_ABORT');
    } else {
      parentSignal?.addEventListener?.('abort', onParentAbort, { once: true });
    }

    const childMessages = [
      { role: 'user', content: String(taskText || '').trim(), ts: Date.now() },
    ];
    const childTouchedFiles = new Set();
    let formatRetries = 0;

    try {
      const maxChildSteps = DEFAULT_LIMITS.SUBAGENT_MAX_STEPS;
      for (let step = 1; step <= maxChildSteps; step += 1) {
        if (childController.signal.aborted) {
          throw new DOMException('子代理已随主任务停止', 'AbortError');
        }

        const assembled = assembleAgentMessages({
          workspaceId,
          twInstalled,
          enabledTools: childTools,
          isSubagent: true,
          permissionMode: settings.permissionMode,
          customSystemPrompt: settings.customSystemPrompt || '',
          enableBuiltinChecklist: Boolean(settings.enableBuiltinChecklist),
          presetEntries: listPresetEntriesFn(),
          selectedPresetPromptIds: settings.selectedPresetPromptIds || [],
          sessionMessages: childMessages,
        });

        const completion = await llmDispatcher.runCompletion({
          channel: target.channel,
          profile: target.profile,
          stProfile: target.stProfile || null,
          stParams: target.stParams,
          stModelOverride: target.stModelOverride || '',
          messages: assembled,
          signal: childController.signal,
        });

        const parsed = parseAssistantTurn(completion.text, {
          allowedTools: childTools,
        });

        if (parsed.errors.length > 0 && parsed.toolCalls.length === 0) {
          childMessages.push({ role: 'assistant', content: completion.text });
          if (formatRetries < DEFAULT_LIMITS.MAX_FORMAT_RETRIES) {
            formatRetries += 1;
            childMessages.push({ role: 'user', content: buildFormatCorrectionMessage(parsed.errors) });
            continue;
          }
          return {
            ok: false,
            error: `子代理工具格式错误：${parsed.errors.join('；')}`,
          };
        }

        if (parsed.toolCalls.length > 0) {
          formatRetries = 0;
          childMessages.push({ role: 'assistant', content: completion.text });
          const results = [];
          for (const call of parsed.toolCalls) {
            if (childController.signal.aborted) {
              throw new DOMException('子代理已停止', 'AbortError');
            }
            const res = await executeSingleTool(workspaceId, call, {
              settings,
              mainChannel: target.channel,
              mainCustomProfile: target.profile,
              mainStProfile: target.stProfile || null,
              twInstalled,
              depth: childDepth,
              permissionMode: settings.permissionMode,
              onConfirmTool,
              signal: childController.signal,
            });
            if (res.ok && res.output?.touched_file) {
              childTouchedFiles.add(res.output.touched_file);
            }
            results.push(res);
          }
          if (parsed.errors.length > 0) {
            results.push({
              id: 'parse_warning',
              name: 'protocol_parser',
              ok: false,
              error: `本轮部分工具块格式错误已被忽略：${parsed.errors.join('；')}`,
              durationMs: 0,
            });
          }
          childMessages.push({ role: 'user', content: formatToolResultsMessage(results) });
          continue;
        }

        return {
          ok: true,
          output: {
            model_used: target.label,
            channel: target.channel,
            depth: childDepth,
            steps: step,
            touched_files: [...childTouchedFiles],
            result: completion.text,
          },
        };
      }

      return {
        ok: true,
        output: {
          model_used: target.label,
          channel: target.channel,
          depth: childDepth,
          steps: DEFAULT_LIMITS.SUBAGENT_MAX_STEPS,
          touched_files: [...childTouchedFiles],
          result: '子代理已达到单次最大步数上限，请主代理基于已有改动继续处理。',
        },
      };
    } finally {
      parentSignal?.removeEventListener?.('abort', onParentAbort);
    }
  }

  async function executeSingleTool(workspaceId, call, {
    settings,
    mainChannel,
    mainCustomProfile,
    mainStProfile = null,
    twInstalled,
    depth = 0,
    permissionMode,
    onConfirmTool,
    signal,
  }) {
    const startedAt = Date.now();
    // Re-read live permissionMode so mid-run switches to read_only/strict take effect immediately
    const livePermissionMode = getSettings?.()?.permissionMode || permissionMode;

    if (livePermissionMode === PERMISSION_MODES.READ_ONLY && MUTATING_TOOLS.has(call.name)) {
      const durationMs = Date.now() - startedAt;
      const errMsg = `当前处于「纯只读问答」权限模式，已禁止执行写/改/校验工具 ${call.name}。`;
      diagnostics?.recordTool({
        name: call.name,
        ok: false,
        durationMs,
        code: 'READ_ONLY_BLOCKED',
        error: errMsg,
      });
      return {
        id: call.id,
        name: call.name,
        ok: false,
        error: errMsg,
        durationMs,
      };
    }

    if (livePermissionMode === PERMISSION_MODES.STRICT && MUTATING_TOOLS.has(call.name) && onConfirmTool) {
      if (signal?.aborted) {
        throw new DOMException('用户已停止执行工具', 'AbortError');
      }
      let approved;
      if (signal) {
        approved = await new Promise((resolve, reject) => {
          const onAbort = () => reject(new DOMException('用户已停止执行工具', 'AbortError'));
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener('abort', onAbort, { once: true });
          Promise.resolve(onConfirmTool(call, { signal })).then(
            (val) => {
              signal.removeEventListener('abort', onAbort);
              resolve(val);
            },
            (err) => {
              signal.removeEventListener('abort', onAbort);
              reject(err);
            },
          );
        });
      } else {
        approved = await onConfirmTool(call, { signal });
      }
      if (signal?.aborted) {
        throw new DOMException('用户已停止执行工具', 'AbortError');
      }
      if (!approved) {
        return {
          id: call.id,
          name: call.name,
          ok: false,
          error: '用户在严格模式下拒绝执行该工具调用。',
          durationMs: Date.now() - startedAt,
        };
      }
    }

    if (call.name === TOOL_NAMES.INSPECT_ST_CONTEXT) {
      const snap = inspectStContextFn({
        includeRecentMessages: call.args?.include_recent_messages || 0,
      });
      if (call.args?.include_frontend_errors && frontendInspector?.inspectViewportOnDemand) {
        snap.frontendInspection = frontendInspector.inspectViewportOnDemand();
      }
      return {
        id: call.id,
        name: call.name,
        ok: true,
        output: snap,
        durationMs: Date.now() - startedAt,
      };
    }

    if (call.name === TOOL_NAMES.TEST_REGEX) {
      try {
        const regexRes = await runRegexTestFn(call.args || {}, { signal });
        const durationMs = regexRes?.duration_ms ?? (Date.now() - startedAt);
        diagnostics?.recordTool({
          name: call.name,
          ok: Boolean(regexRes?.ok),
          durationMs,
          code: regexRes?.ok ? undefined : regexRes?.code,
          error: regexRes?.ok ? null : regexRes?.error,
        });
        if (!regexRes?.ok) {
          return {
            id: call.id,
            name: call.name,
            ok: false,
            error: regexRes?.error || '正则测试失败',
            output: regexRes,
            durationMs,
          };
        }
        return {
          id: call.id,
          name: call.name,
          ok: true,
          output: regexRes,
          durationMs,
        };
      } catch (error) {
        if (error?.name === 'AbortError' || signal?.aborted) throw error;
        const durationMs = Date.now() - startedAt;
        diagnostics?.recordTool({
          name: call.name,
          ok: false,
          durationMs,
          code: 'REGEX_TEST_ERROR',
          error: error?.message || '正则测试异常',
        });
        return {
          id: call.id,
          name: call.name,
          ok: false,
          error: error?.message || '正则测试异常',
          durationMs,
        };
      }
    }

    if (call.name === TOOL_NAMES.SPAWN_SUBAGENT) {
      const liveSubSettings = getSettings?.() || settings;
      if (liveSubSettings?.subagent?.enabled === false) {
        const durationMs = Date.now() - startedAt;
        const errMsg = '子代理功能已在设置中关闭，请直接由当前主代理完成任务。';
        diagnostics?.recordTool({
          name: call.name,
          ok: false,
          durationMs,
          code: 'SUBAGENT_DISABLED',
          error: errMsg,
        });
        return {
          id: call.id,
          name: call.name,
          ok: false,
          error: errMsg,
          durationMs,
        };
      }
      if (depth >= DEFAULT_LIMITS.SUBAGENT_MAX_DEPTH) {
        diagnostics?.recordTool({
          name: call.name,
          ok: false,
          durationMs: Date.now() - startedAt,
          code: 'SUBAGENT_DEPTH_EXCEEDED',
          error: '子代理硬限嵌套深度 1',
        });
        return {
          id: call.id,
          name: call.name,
          ok: false,
          error: `禁止递归调用 spawn_subagent（硬限嵌套深度 ${DEFAULT_LIMITS.SUBAGENT_MAX_DEPTH}）。`,
          durationMs: Date.now() - startedAt,
        };
      }
      try {
        const subRes = await runSubagentTask({
          workspaceId,
          taskText: call.args?.task,
          requestedModelId: call.args?.model_id || '',
          settings,
          mainChannel,
          mainCustomProfile,
          mainStProfile,
          twInstalled,
          depth,
          parentSignal: signal,
          onConfirmTool,
        });
        const durationMs = Date.now() - startedAt;
        diagnostics?.recordTool({
          name: call.name,
          ok: subRes.ok,
          durationMs,
          error: subRes.ok ? null : subRes.error,
        });
        return {
          id: call.id,
          name: call.name,
          ok: subRes.ok,
          output: subRes.output,
          error: subRes.error,
          durationMs,
        };
      } catch (error) {
        if (error?.name === 'AbortError' || signal?.aborted) throw error;
        const durationMs = Date.now() - startedAt;
        diagnostics?.recordTool({
          name: call.name,
          ok: false,
          durationMs,
          code: 'SUBAGENT_ERROR',
          error: error?.message || '子代理执行失败',
        });
        return {
          id: call.id,
          name: call.name,
          ok: false,
          error: error?.message || '子代理执行失败',
          durationMs,
        };
      }
    }

    if (call.name === TOOL_NAMES.WEB_SEARCH) {
      const wsCfg = settings?.webSearch;
      if (!wsCfg?.enabled || !String(wsCfg.endpointUrl || '').trim()) {
        return {
          id: call.id,
          name: call.name,
          ok: false,
          error: '联网搜索默认关闭且尚未在设置中启用。',
          durationMs: Date.now() - startedAt,
        };
      }
      try {
        const resp = await apiClient.executeWebSearch({
          endpointUrl: wsCfg.endpointUrl,
          apiKey: getWebSearchApiKeyFn(),
          method: wsCfg.method,
          authMode: wsCfg.authMode,
          queryParam: wsCfg.queryParam,
          query: call.args?.query,
          maxResults: call.args?.max_results || wsCfg.maxResults,
        }, signal);
        const durationMs = resp.durationMs ?? (Date.now() - startedAt);
        diagnostics?.recordTool({ name: call.name, ok: true, durationMs });
        return {
          id: call.id,
          name: call.name,
          ok: true,
          output: resp.text || resp,
          durationMs,
        };
      } catch (error) {
        if (error?.name === 'AbortError' || signal?.aborted) throw error;
        const durationMs = Date.now() - startedAt;
        diagnostics?.recordTool({
          name: call.name,
          ok: false,
          durationMs,
          code: error?.code || 'WEB_SEARCH_ERROR',
          error: error?.message || '联网搜索失败',
        });
        return {
          id: call.id,
          name: call.name,
          ok: false,
          error: error?.message || '联网搜索失败',
          durationMs,
        };
      }
    }

    try {
      const resp = await apiClient.executeTool(workspaceId, call.name, call.args, signal);
      const durationMs = resp.durationMs ?? (Date.now() - startedAt);
      diagnostics?.recordTool({ name: call.name, ok: true, durationMs });
      return {
        id: call.id,
        name: call.name,
        ok: true,
        output: resp.output,
        durationMs,
      };
    } catch (error) {
      if (error?.name === 'AbortError' || signal?.aborted) throw error;
      const durationMs = Date.now() - startedAt;
      diagnostics?.recordTool({
        name: call.name,
        ok: false,
        durationMs,
        code: error?.code || 'TOOL_ERROR',
        error: error?.message || '工具执行失败',
      });
      return {
        id: call.id,
        name: call.name,
        ok: false,
        error: error?.message || '工具执行失败',
        durationMs,
      };
    }
  }

  async function runLoop(session, callbacks = {}, { pendingTitle = '' } = {}) {
    if (running) {
      throw new Error('已有正在运行的 Agent 任务，请先停止或等待完成。');
    }

    const settings = getSettings();
    const workspaceId = session.workspaceId || settings.activeWorkspaceId || DEFAULT_WORKSPACE_ID;
    const maxSteps = Math.max(
      DEFAULT_LIMITS.MIN_AGENT_STEPS,
      Math.min(DEFAULT_LIMITS.MAX_ALLOWED_AGENT_STEPS, Number(settings.maxSteps) || DEFAULT_LIMITS.MAX_AGENT_STEPS),
    );
    let channel = CHANNEL_MODES.ST;
    if (settings.channel === CHANNEL_MODES.CUSTOM) {
      channel = CHANNEL_MODES.CUSTOM;
    } else if (settings.channel === CHANNEL_MODES.ST_PROFILE) {
      channel = CHANNEL_MODES.ST_PROFILE;
    }
    const customProfile = channel === CHANNEL_MODES.CUSTOM ? getActiveCustomProfile() : null;
    let stProfile = channel === CHANNEL_MODES.ST_PROFILE ? getActiveStProfile() : null;
    if (channel === CHANNEL_MODES.ST_PROFILE && !stProfile) {
      channel = CHANNEL_MODES.ST;
    }
    const health = getHealthSnapshot?.() || null;
    const twInstalled = Boolean(health?.twWorkspace?.installed);
    const subagentPool = getSubagentPoolDescriptors(settings);

    running = true;
    activeAbortController = new AbortController();
    const signal = activeAbortController.signal;

    let stepIndex = Number(session.stepCount) || 0;
    let formatRetries = 0;
    let lastCompactedTurn = -Infinity;
    let lastOverflowCompactedTurn = -Infinity;
    const touchedFiles = new Set(session.touchedFiles || []);
    // Ephemeral in-memory cache mapping persisted `lca-media://<id>` refs back to live dataUrls
    // during multi-step runs without ever storing raw base64 inside `.sessions/<sid>.json`
    const mediaDataUrlCache = new Map();

    const captureInlineMediaBeforePersist = (msgs) => {
      const snapshots = [];
      const total = Array.isArray(msgs) ? msgs.length : 0;
      for (let mIdx = 0; mIdx < total; mIdx += 1) {
        const msg = msgs[mIdx];
        if (!Array.isArray(msg?.content)) continue;
        const fromEnd = total - mIdx;
        for (let pIdx = 0; pIdx < msg.content.length; pIdx += 1) {
          const part = msg.content[pIdx];
          const url = part?.image_url?.url;
          if (part?.type === 'image_url' && isValidImageDataUrl(url)) {
            snapshots.push({ fromEnd, pIdx, url });
          }
        }
      }
      return snapshots;
    };

    const bindPersistedMediaRefs = (snapshots, persistedMsgs) => {
      if (!snapshots.length || !Array.isArray(persistedMsgs)) return;
      const total = persistedMsgs.length;
      for (const snap of snapshots) {
        const targetIdx = total - snap.fromEnd;
        if (targetIdx < 0 || targetIdx >= total) continue;
        const part = persistedMsgs[targetIdx]?.content?.[snap.pIdx];
        const url = String(part?.image_url?.url || '');
        if (url.startsWith(LCA_MEDIA_REF_PREFIX)) {
          mediaDataUrlCache.set(url.slice(LCA_MEDIA_REF_PREFIX.length), snap.url);
        }
      }
    };

    const hydrateLatestUserMediaIfNeeded = async () => {
      if (typeof apiClient?.getSessionMedia !== 'function') return;
      const msgs = Array.isArray(session.messages) ? session.messages : [];
      // Only hydrate images on the most recent user message to avoid re-sending stale images
      for (let i = msgs.length - 1; i >= 0; i -= 1) {
        const m = msgs[i];
        if (m?.role !== 'user' || m?.meta?.kind === 'tool_result' || m?.meta?.kind === 'format_correction') {
          continue;
        }
        if (Array.isArray(m.content)) {
          for (const part of m.content) {
            const rawUrl = String(part?.image_url?.url || '');
            if (part?.type === 'image_url' && rawUrl.startsWith(LCA_MEDIA_REF_PREFIX)) {
              const mediaId = rawUrl.slice(LCA_MEDIA_REF_PREFIX.length);
              if (!mediaDataUrlCache.has(mediaId)) {
                if (signal.aborted) return;
                try {
                  const fetched = await apiClient.getSessionMedia(workspaceId, session.id, mediaId, signal);
                  if (fetched?.dataUrl && isValidImageDataUrl(fetched.dataUrl)) {
                    mediaDataUrlCache.set(mediaId, fetched.dataUrl);
                  }
                } catch (err) {
                  if (err?.name === 'AbortError' || signal.aborted) throw err;
                  // Degrades cleanly to text marker inside normalizeMessageContentForUpstream
                }
              }
            }
          }
        }
        break;
      }
    };

    const activeModelForUsage = channel === CHANNEL_MODES.CUSTOM
      ? (customProfile?.model || '')
      : (channel === CHANNEL_MODES.ST_PROFILE
        ? (stProfile?.effectiveModel || stProfile?.model || stProfile?.source || '')
        : (settings.stModelOverride || getActiveStModelName() || ''));

    const recordCompletionUsage = (usage, nextMessageCount) => {
      if (!usage) return;
      session.lastUsage = {
        ...usage,
        model: activeModelForUsage,
        channel,
        messageCount: nextMessageCount,
        updatedAt: Date.now(),
      };
      callbacks.onUsageUpdate?.(session.lastUsage, session);
    };

    const persistSafe = async (patch) => {
      const inlineSnaps = Array.isArray(patch?.messages)
        ? captureInlineMediaBeforePersist(patch.messages)
        : [];
      const payload = session.lastUsage && !Object.prototype.hasOwnProperty.call(patch, 'lastUsage')
        ? { ...patch, lastUsage: session.lastUsage }
        : patch;
      try {
        const resp = await apiClient.persistSessionStep(workspaceId, session.id, payload);
        if (resp?.session) {
          bindPersistedMediaRefs(inlineSnaps, resp.session.messages);
          Object.assign(session, resp.session);
        }
      } catch (err) {
        callbacks.onWarn?.(`会话落盘提示：${err?.message || err}`);
      }
    };

    const performLayer2Compaction = async ({
      reason,
      liveSettings,
      forceDeterministic = false,
      turnIndex = 0,
      isOverflowRetry = false,
    }) => {
      if (isOverflowRetry) {
        if (lastOverflowCompactedTurn === turnIndex) return { compacted: false };
      } else if (turnIndex - lastCompactedTurn < DEFAULT_LIMITS.CONTEXT_COMPACT_COOLDOWN_STEPS) {
        return { compacted: false };
      }
      const split = selectCompactionSplit(session.messages, {
        keepRecent: DEFAULT_LIMITS.CONTEXT_COMPACT_KEEP_RECENT,
      });
      if (!split.canCompact) return { compacted: false };

      const beforeTokens = estimateMessagesArrayTokens(split.toArchive);
      let summaryText = '';
      let mode = 'deterministic';

      if (!forceDeterministic) {
        try {
          const compactMsgs = buildLlmCompactionMessages({
            archivedMessages: split.toArchive,
            touchedFiles: [...touchedFiles],
          });
          const summaryResp = await llmDispatcher.runCompletion({
            channel,
            profile: customProfile,
            stProfile,
            stParams: liveSettings.stParams,
            stModelOverride: liveSettings.stModelOverride || '',
            messages: compactMsgs,
            signal,
          });
          if (summaryResp?.text && summaryResp.text.trim().length > 20) {
            summaryText = summaryResp.text.trim();
            mode = 'llm';
          }
        } catch (err) {
          if (err?.name === 'AbortError' || signal.aborted) throw err;
          // Seamlessly fall back to zero-token deterministic summary so long sessions NEVER deadlock
          summaryText = '';
        }
      }

      if (!summaryText) {
        summaryText = buildDeterministicCompactionSummary({
          archivedMessages: split.toArchive,
          touchedFiles: [...touchedFiles],
        });
        mode = 'deterministic';
      }

      const afterTokens = estimateMessagesArrayTokens([{ role: 'user', content: summaryText }]);
      const savedTokens = Math.max(0, beforeTokens - afterTokens);
      const summaryMsg = buildCompactionSummaryMessage({
        summaryText,
        archivedCount: split.toArchive.length,
        archiveFile: '',
        mode,
      });
      const nextKept = [summaryMsg, ...split.toKeep];

      let archiveFile = '';
      if (typeof apiClient?.archiveSessionMessages === 'function') {
        const inlineSnaps = captureInlineMediaBeforePersist(nextKept);
        const archived = await apiClient.archiveSessionMessages(
          workspaceId,
          session.id,
          {
            archivedMessages: split.toArchive,
            keptMessages: nextKept,
            reason,
            savedTokens,
          },
          signal,
        );
        archiveFile = archived?.archiveFile || '';
        if (archived?.session) {
          bindPersistedMediaRefs(inlineSnaps, archived.session.messages);
          Object.assign(session, archived.session);
        } else {
          summaryMsg.meta.archiveFile = archiveFile;
          session.messages = nextKept;
          session.lastUsage = null;
        }
      } else {
        session.messages = nextKept;
        session.lastUsage = null;
        await persistSafe({
          status: 'running',
          stepCount: stepIndex,
          messages: session.messages,
          lastUsage: null,
          touchedFiles: [...touchedFiles],
          resumeState: { canResume: true, reason: 'compacted', stepIndex },
        });
      }

      lastCompactedTurn = turnIndex;
      if (isOverflowRetry) {
        lastOverflowCompactedTurn = turnIndex;
      }
      callbacks.onUsageUpdate?.(session.lastUsage || null, session);
      callbacks.onContextCompacted?.({
        layer: 2,
        archivedCount: split.toArchive.length,
        archiveFile,
        mode,
        savedTokens,
        reason,
        session,
      });
      return { compacted: true, archivedCount: split.toArchive.length, archiveFile, mode, savedTokens };
    };

    try {
      callbacks.onStatusChange?.('running', session);

      for (let turn = 0; turn < maxSteps; turn += 1) {
        if (signal.aborted) {
          throw new DOMException('用户已停止生成', 'AbortError');
        }

        stepIndex += 1;
        const liveSettings = getSettings();
        const liveAllowedTools = computeAllowedTools(liveSettings, 0);
        const livePresetEntries = listPresetEntriesFn();
        const stepPersistPatch = {
          status: 'running',
          stepCount: stepIndex,
          messages: session.messages,
          touchedFiles: [...touchedFiles],
          resumeState: { canResume: true, reason: 'in_progress', stepIndex },
        };
        if (pendingTitle) {
          stepPersistPatch.title = pendingTitle;
          pendingTitle = '';
        }
        await persistSafe(stepPersistPatch);
        await hydrateLatestUserMediaIfNeeded();

        const evalContextUsage = () => estimateContextUsage({
          sessionMessages: session.messages,
          lastUsage: session.lastUsage || null,
          modelId: activeModelForUsage,
          settings: liveSettings,
          presetEntries: livePresetEntries,
          workspaceId,
          twInstalled,
        });

        // Layer 2: Automatic history archival + summary compaction at >=85% context window (repeatable after cooldown)
        const preCtx = evalContextUsage();
        if (
          turn - lastCompactedTurn >= DEFAULT_LIMITS.CONTEXT_COMPACT_COOLDOWN_STEPS
          && preCtx.ratio >= DEFAULT_LIMITS.CONTEXT_COMPACT_THRESHOLD
        ) {
          await performLayer2Compaction({
            reason: 'threshold_85',
            liveSettings,
            turnIndex: turn,
            isOverflowRetry: false,
          });
          await hydrateLatestUserMediaIfNeeded();
        }

        // Layer 1: Zero-token non-destructive folding of older read-only tool outputs at >=72%
        const buildMessagesForPrompt = () => {
          const postCtx = evalContextUsage();
          let promptSessionMsgs = session.messages;
          if (postCtx.ratio >= DEFAULT_LIMITS.CONTEXT_FOLD_THRESHOLD) {
            const folded = foldToolResultsView(session.messages);
            if (folded.foldedCount > 0) {
              promptSessionMsgs = folded.messages;
              callbacks.onContextCompacted?.({
                layer: 1,
                foldedCount: folded.foldedCount,
                savedChars: folded.savedChars,
                savedTokens: folded.savedTokens,
                reason: 'threshold_72',
                session,
              });
            }
          }
          return assembleAgentMessages({
            workspaceId,
            twInstalled,
            enabledTools: liveAllowedTools,
            subagentPool: getSubagentPoolDescriptors(liveSettings),
            permissionMode: liveSettings.permissionMode,
            customSystemPrompt: liveSettings.customSystemPrompt || '',
            enableBuiltinChecklist: Boolean(liveSettings.enableBuiltinChecklist),
            presetEntries: livePresetEntries,
            selectedPresetPromptIds: liveSettings.selectedPresetPromptIds || [],
            sessionMessages: promptSessionMsgs,
            resolveMediaUrl: (mediaId) => mediaDataUrlCache.get(mediaId) || '',
          });
        };

        let messages = buildMessagesForPrompt();
        callbacks.onTurnStart?.({ stepIndex, channel, model: activeModelForUsage });

        let completion;
        try {
          completion = await llmDispatcher.runCompletion({
            channel,
            profile: customProfile,
            stProfile,
            stParams: liveSettings.stParams,
            stModelOverride: liveSettings.stModelOverride || '',
            messages,
            signal,
            onDelta: (delta, cleanSoFar) => {
              callbacks.onStreamDelta?.({ delta, cleanSoFar, stepIndex });
            },
            onReasoning: (delta, fullReasoning) => {
              callbacks.onReasoningDelta?.({ delta, fullReasoning, stepIndex });
            },
          });
        } catch (llmErr) {
          if (
            !signal.aborted
            && llmErr?.name !== 'AbortError'
            && lastOverflowCompactedTurn !== turn
            && isContextLengthExceededError(llmErr)
          ) {
            const recovered = await performLayer2Compaction({
              reason: 'upstream_context_overflow',
              liveSettings,
              forceDeterministic: true,
              turnIndex: turn,
              isOverflowRetry: true,
            });
            if (recovered.compacted) {
              await hydrateLatestUserMediaIfNeeded();
              messages = buildMessagesForPrompt();
              completion = await llmDispatcher.runCompletion({
                channel,
                profile: customProfile,
                stProfile,
                stParams: liveSettings.stParams,
                stModelOverride: liveSettings.stModelOverride || '',
                messages,
                signal,
                onDelta: (delta, cleanSoFar) => {
                  callbacks.onStreamDelta?.({ delta, cleanSoFar, stepIndex });
                },
                onReasoning: (delta, fullReasoning) => {
                  callbacks.onReasoningDelta?.({ delta, fullReasoning, stepIndex });
                },
              });
            } else {
              throw llmErr;
            }
          } else {
            throw llmErr;
          }
        }

        if (completion.usage) {
          recordCompletionUsage(completion.usage, session.messages.length + 1);
        }

        const parsed = parseAssistantTurn(completion.text, {
          allowedTools: liveAllowedTools,
        });

        // Case 1: Malformed tool syntax — auto-heal up to MAX_FORMAT_RETRIES (2)
        if (parsed.errors.length > 0 && parsed.toolCalls.length === 0) {
          diagnostics?.recordParseFailure({
            errors: parsed.errors,
            rawSnippet: completion.text,
          });
          session.messages.push({
            role: 'assistant',
            content: completion.text,
            ts: Date.now(),
            meta: { kind: 'format_error', stepIndex, abortedBySentinel: completion.abortedBySentinel },
          });

          if (formatRetries < DEFAULT_LIMITS.MAX_FORMAT_RETRIES) {
            formatRetries += 1;
            const correction = buildFormatCorrectionMessage(parsed.errors);
            session.messages.push({
              role: 'user',
              content: correction,
              ts: Date.now(),
              meta: { kind: 'format_correction', stepIndex },
            });
            await persistSafe({
              status: 'running',
              stepCount: stepIndex,
              messages: session.messages,
              appendStep: {
                stepIndex,
                type: 'format_retry',
                attempt: formatRetries,
                errors: parsed.errors,
              },
              resumeState: { canResume: true, reason: 'format_retry', stepIndex },
            });
            callbacks.onStepUpdate?.({
              stepIndex,
              type: 'format_retry',
              attempt: formatRetries,
              errors: parsed.errors,
              session,
            });
            continue;
          }

          await persistSafe({
            status: 'error',
            stepCount: stepIndex,
            messages: session.messages,
            resumeState: { canResume: true, reason: 'format_error_limit', stepIndex },
          });
          throw new Error(`模型工具格式连续 ${DEFAULT_LIMITS.MAX_FORMAT_RETRIES} 次纠错仍无效：${parsed.errors.join('；')}`);
        }

        const boundedReasoning = typeof completion.reasoning === 'string' && completion.reasoning.trim()
          ? completion.reasoning.trim().slice(0, 24_000)
          : '';

        // Case 2: Valid tool calls
        if (parsed.toolCalls.length > 0) {
          formatRetries = 0;
          const assistantMsg = {
            role: 'assistant',
            content: completion.text,
            ts: Date.now(),
            meta: {
              kind: 'tool_turn',
              stepIndex,
              abortedBySentinel: completion.abortedBySentinel,
              ...(boundedReasoning ? { reasoning: boundedReasoning } : {}),
              toolCalls: parsed.toolCalls.map((c) => ({
                id: c.id,
                name: c.name,
                args: c.args,
              })),
            },
          };
          session.messages.push(assistantMsg);
          callbacks.onTurnParsed?.({ stepIndex, parsed, reasoning: boundedReasoning, assistantMsg, session });

          const toolResults = [];
          for (const call of parsed.toolCalls) {
            if (signal.aborted) {
              throw new DOMException('用户已停止执行工具', 'AbortError');
            }
            callbacks.onToolStart?.({ stepIndex, call });
            const res = await executeSingleTool(workspaceId, call, {
              settings,
              mainChannel: channel,
              mainCustomProfile: customProfile,
              mainStProfile: stProfile,
              twInstalled,
              depth: 0,
              permissionMode: settings.permissionMode,
              onConfirmTool: callbacks.onConfirmTool,
              signal,
            });
            if (res.ok && res.output?.touched_file) {
              touchedFiles.add(res.output.touched_file);
            }
            if (res.ok && Array.isArray(res.output?.touched_files)) {
              for (const tf of res.output.touched_files) touchedFiles.add(tf);
            }
            toolResults.push(res);
            callbacks.onToolFinish?.({ stepIndex, call, result: res });
          }

          if (parsed.errors.length > 0) {
            diagnostics?.recordParseFailure({
              errors: parsed.errors,
              rawSnippet: completion.text,
            });
            toolResults.push({
              id: 'parse_warning',
              name: 'protocol_parser',
              ok: false,
              error: `本轮中另有格式错误的工具调用块未能执行：${parsed.errors.join('；')}`,
              durationMs: 0,
            });
          }

          const toolResultMsg = {
            role: 'user',
            content: formatToolResultsMessage(toolResults),
            ts: Date.now(),
            meta: {
              kind: 'tool_result',
              stepIndex,
              toolResults: toolResults.map((r) => ({
                id: r.id,
                name: r.name,
                ok: r.ok,
                durationMs: r.durationMs,
                error: r.error,
                summary: r.ok
                  ? (r.output?.path
                    || r.output?.model_used
                    || (Array.isArray(r.output?.entries) ? `${r.output.entries.length} 项` : 'ok'))
                  : r.error,
              })),
            },
          };
          session.messages.push(toolResultMsg);

          await persistSafe({
            status: 'running',
            stepCount: stepIndex,
            messages: session.messages,
            touchedFiles: [...touchedFiles],
            appendStep: {
              stepIndex,
              type: 'tool_step',
              prose: parsed.prose,
              toolCalls: parsed.toolCalls.map((c) => ({ id: c.id, name: c.name, args: c.args })),
              toolResults: toolResultMsg.meta.toolResults,
            },
            resumeState: { canResume: true, reason: 'after_tools', stepIndex },
          });

          callbacks.onStepUpdate?.({
            stepIndex,
            type: 'tool_step',
            session,
          });
          continue;
        }

        // Case 3: Pure final prose response (loop complete)
        session.messages.push({
          role: 'assistant',
          content: completion.text,
          ts: Date.now(),
          meta: {
            kind: 'final',
            stepIndex,
            ...(boundedReasoning ? { reasoning: boundedReasoning } : {}),
          },
        });

        await persistSafe({
          status: 'completed',
          stepCount: stepIndex,
          messages: session.messages,
          touchedFiles: [...touchedFiles],
          appendStep: { stepIndex, type: 'final' },
          resumeState: null,
        });

        callbacks.onComplete?.(session);
        return session;
      }

      // Reached maxSteps safety ceiling
      await persistSafe({
        status: 'paused',
        stepCount: stepIndex,
        messages: session.messages,
        touchedFiles: [...touchedFiles],
        resumeState: { canResume: true, reason: 'max_steps_reached', stepIndex },
      });
      callbacks.onMaxStepsReached?.({ maxSteps, session });
      return session;
    } catch (error) {
      const isAbort = error?.name === 'AbortError' || signal.aborted;
      await persistSafe({
        status: isAbort ? 'paused' : 'error',
        stepCount: stepIndex,
        messages: session.messages,
        touchedFiles: [...touchedFiles],
        resumeState: {
          canResume: true,
          reason: isAbort ? 'aborted_or_suspended' : (error?.message || 'error'),
          stepIndex,
        },
      });
      if (isAbort) {
        callbacks.onAborted?.(session);
        return session;
      }
      diagnostics?.recordError('agent-runner', error);
      callbacks.onError?.(error, session);
      throw error;
    } finally {
      running = false;
      activeAbortController = null;
      callbacks.onStatusChange?.(session.status || 'idle', session);
    }
  }

  async function sendUserMessage(session, { text, attachments = [], titleHint = '' }, callbacks = {}) {
    if (running) {
      throw new Error('已有正在运行的 Agent 任务，请先停止或等待完成。');
    }

    const content = formatUserMessageWithAttachments(text, attachments);
    const hasContent = typeof content === 'string'
      ? content.trim().length > 0
      : (Array.isArray(content) && content.length > 0);
    if (!hasContent) return session;

    if (!Array.isArray(session.messages)) {
      session.messages = [];
    }
    session.messages.push({
      role: 'user',
      content,
      ts: Date.now(),
      meta: { kind: 'user_input' },
    });

    // Derive nice title from first user message (or attachment name when text is blank)
    // Persisted inside runLoop's first step so `running = true` is set synchronously BEFORE any await!
    let pendingTitle = '';
    const shouldRetitle = session.messages.length === 1 && (!session.title || session.title === '写卡对话');
    if (shouldRetitle) {
      const cleanRaw = String(titleHint || text || '').trim();
      const firstAtt = attachments[0]?.path || attachments[0]?.chipLabel || '';
      const fallbackPlain = extractPlainTextFromMessageContent(content).trim();
      session.title = (cleanRaw || (firstAtt ? `附件: ${firstAtt}` : fallbackPlain) || '写卡对话').slice(0, 32);
      pendingTitle = session.title;
    }

    return runLoop(session, callbacks, { pendingTitle });
  }

  async function rewindSession(session, targetIndex, { includeTarget = true } = {}) {
    if (running) {
      throw new Error('已有正在运行的 Agent 任务，请先停止后再回退会话。');
    }
    if (!session || !Array.isArray(session.messages)) {
      throw new Error('当前会话不可用，无法回退。');
    }
    const idx = Number(targetIndex);
    if (!Number.isInteger(idx) || idx < 0 || idx >= session.messages.length) {
      throw new Error('回退目标消息索引无效。');
    }

    const cutEnd = includeTarget ? idx + 1 : idx;
    const targetMessage = session.messages[idx];
    const removedCount = Math.max(0, session.messages.length - cutEnd);
    const nextMessages = session.messages.slice(0, cutEnd);
    const nextStepCount = computeStepCountFromMessages(nextMessages);
    const settings = getSettings();
    const workspaceId = session.workspaceId || settings.activeWorkspaceId || DEFAULT_WORKSPACE_ID;

    session.messages = nextMessages;
    session.stepCount = nextStepCount;
    session.status = 'idle';
    session.lastUsage = null;
    session.resumeState = null;

    if (typeof apiClient?.persistSessionStep === 'function') {
      const resp = await apiClient.persistSessionStep(workspaceId, session.id, {
        status: 'idle',
        stepCount: nextStepCount,
        messages: nextMessages,
        lastUsage: null,
        resumeState: null,
      });
      if (resp?.session) {
        Object.assign(session, resp.session);
      }
    }

    return {
      session,
      targetMessage,
      removedCount,
      keptCount: session.messages.length,
    };
  }

  async function retryLastTurn(session, callbacks = {}) {
    if (running) {
      throw new Error('已有正在运行的 Agent 任务，请先停止或等待完成。');
    }
    const lastUserIdx = findLastRealUserMessageIndex(session?.messages);
    if (lastUserIdx < 0) {
      throw new Error('当前会话没有可重试的用户指令。');
    }
    await rewindSession(session, lastUserIdx, { includeTarget: true });
    return runLoop(session, callbacks);
  }

  async function resumeSession(session, callbacks = {}) {
    return runLoop(session, callbacks);
  }

  return {
    sendUserMessage,
    resumeSession,
    rewindSession,
    retryLastTurn,
    stop,
    isRunning,
  };
}
