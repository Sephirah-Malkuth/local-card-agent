import {
  CHANNEL_MODES,
  DEFAULT_LIMITS,
  DEFAULT_WORKSPACE_ID,
  PERMISSION_MODES,
  SUBAGENT_MODES,
  TOOL_NAMES,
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
  inspectStContextSnapshot,
  listPresetPromptEntries,
} from './st-bridge.js';
import {
  getCustomProfileWithKey,
  getSubagentPoolDescriptors,
  getWebSearchApiKey,
} from './storage.js';

const MUTATING_TOOLS = new Set([
  TOOL_NAMES.WRITE_FILE,
  TOOL_NAMES.EDIT_FILE,
  TOOL_NAMES.RUN_TW_CARD,
]);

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
  requestedModelId = '',
  getCustomProfileFn = getCustomProfileWithKey,
}) {
  const sub = settings?.subagent || { mode: SUBAGENT_MODES.FOLLOW_MAIN, fixedProfileId: 'st', pool: [] };
  const resolveById = (profileId) => {
    if (!profileId || profileId === 'st') {
      return {
        channel: CHANNEL_MODES.ST,
        profile: null,
        stParams: settings?.stParams,
        label: '酒馆同款 (ST)',
      };
    }
    const prof = getCustomProfileFn(profileId);
    if (!prof || !prof.baseUrl || !prof.model) {
      return null;
    }
    return {
      channel: CHANNEL_MODES.CUSTOM,
      profile: prof,
      stParams: null,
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
            stParams: null,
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

  return {
    channel: mainChannel,
    profile: mainCustomProfile,
    stParams: mainChannel === CHANNEL_MODES.ST ? settings?.stParams : null,
    label: mainChannel === CHANNEL_MODES.CUSTOM
      ? `${mainCustomProfile?.name || '自定义API'} (${mainCustomProfile?.model || ''})`
      : '跟随主模型 (ST)',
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
  getCustomProfileById = getCustomProfileWithKey,
  getWebSearchApiKeyFn = getWebSearchApiKey,
  getHealthSnapshot,
  frontendInspector = null,
  diagnostics = null,
  listPresetEntriesFn = listPresetPromptEntries,
  inspectStContextFn = inspectStContextSnapshot,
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
    const allowSubagent = depth < DEFAULT_LIMITS.SUBAGENT_MAX_DEPTH;
    const enableWebSearch = Boolean(
      settings?.webSearch?.enabled && String(settings.webSearch.endpointUrl || '').trim(),
    );
    return resolveEnabledTools({ allowSubagent, enableWebSearch });
  }

  async function runSubagentTask({
    workspaceId,
    taskText,
    requestedModelId,
    settings,
    mainChannel,
    mainCustomProfile,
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
      requestedModelId,
      getCustomProfileFn: getCustomProfileById,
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
          presetEntries: listPresetEntriesFn(),
          selectedPresetPromptIds: settings.selectedPresetPromptIds || [],
          extensionPrompts: [],
          selectedExtensionPromptKeys: [],
          sessionMessages: childMessages,
        });

        const completion = await llmDispatcher.runCompletion({
          channel: target.channel,
          profile: target.profile,
          stParams: target.stParams,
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
    twInstalled,
    depth = 0,
    permissionMode,
    onConfirmTool,
    signal,
  }) {
    const startedAt = Date.now();

    if (permissionMode === PERMISSION_MODES.STRICT && MUTATING_TOOLS.has(call.name) && onConfirmTool) {
      const approved = await onConfirmTool(call);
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

    if (call.name === TOOL_NAMES.SPAWN_SUBAGENT) {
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

  async function runLoop(session, callbacks = {}) {
    if (running) {
      throw new Error('已有正在运行的 Agent 任务，请先停止或等待完成。');
    }

    const settings = getSettings();
    const workspaceId = session.workspaceId || settings.activeWorkspaceId || DEFAULT_WORKSPACE_ID;
    const maxSteps = Math.max(
      DEFAULT_LIMITS.MIN_AGENT_STEPS,
      Math.min(DEFAULT_LIMITS.MAX_ALLOWED_AGENT_STEPS, Number(settings.maxSteps) || DEFAULT_LIMITS.MAX_AGENT_STEPS),
    );
    const channel = settings.channel === CHANNEL_MODES.CUSTOM ? CHANNEL_MODES.CUSTOM : CHANNEL_MODES.ST;
    const customProfile = channel === CHANNEL_MODES.CUSTOM ? getActiveCustomProfile() : null;
    const health = getHealthSnapshot?.() || null;
    const twInstalled = Boolean(health?.twWorkspace?.installed);
    const allowedTools = computeAllowedTools(settings, 0);
    const subagentPool = getSubagentPoolDescriptors(settings);

    running = true;
    activeAbortController = new AbortController();
    const signal = activeAbortController.signal;

    let stepIndex = Number(session.stepCount) || 0;
    let formatRetries = 0;
    const touchedFiles = new Set(session.touchedFiles || []);

    const persistSafe = async (patch) => {
      try {
        const resp = await apiClient.persistSessionStep(workspaceId, session.id, patch);
        if (resp?.session) {
          Object.assign(session, resp.session);
        }
      } catch (err) {
        callbacks.onWarn?.(`会话落盘提示：${err?.message || err}`);
      }
    };

    try {
      callbacks.onStatusChange?.('running', session);

      for (let turn = 0; turn < maxSteps; turn += 1) {
        if (signal.aborted) {
          throw new DOMException('用户已停止生成', 'AbortError');
        }

        stepIndex += 1;
        await persistSafe({
          status: 'running',
          stepCount: stepIndex,
          messages: session.messages,
          touchedFiles: [...touchedFiles],
          resumeState: { canResume: true, reason: 'in_progress', stepIndex },
        });

        const messages = assembleAgentMessages({
          workspaceId,
          twInstalled,
          enabledTools: allowedTools,
          subagentPool,
          presetEntries: listPresetEntriesFn(),
          selectedPresetPromptIds: settings.selectedPresetPromptIds || [],
          extensionPrompts: [],
          selectedExtensionPromptKeys: [],
          sessionMessages: session.messages,
        });

        callbacks.onTurnStart?.({ stepIndex, channel });

        const completion = await llmDispatcher.runCompletion({
          channel,
          profile: customProfile,
          stParams: settings.stParams,
          messages,
          signal,
          onDelta: (delta, cleanSoFar) => {
            callbacks.onStreamDelta?.({ delta, cleanSoFar, stepIndex });
          },
          onReasoning: (delta, fullReasoning) => {
            callbacks.onReasoningDelta?.({ delta, fullReasoning, stepIndex });
          },
        });

        const parsed = parseAssistantTurn(completion.text, {
          allowedTools,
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
              toolCalls: parsed.toolCalls.map((c) => ({
                id: c.id,
                name: c.name,
                args: c.args,
              })),
            },
          };
          session.messages.push(assistantMsg);
          callbacks.onTurnParsed?.({ stepIndex, parsed, assistantMsg, session });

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
          meta: { kind: 'final', stepIndex },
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

  async function sendUserMessage(session, { text, attachments = [] }, callbacks = {}) {
    const content = formatUserMessageWithAttachments(text, attachments);
    if (!content) return session;

    if (!Array.isArray(session.messages)) {
      session.messages = [];
    }
    session.messages.push({
      role: 'user',
      content,
      ts: Date.now(),
      meta: { kind: 'user_input' },
    });

    // Derive nice title from first user message
    const shouldRetitle = session.messages.length === 1 && (!session.title || session.title === '写卡对话');
    if (shouldRetitle) {
      session.title = String(text || '').trim().slice(0, 32) || '写卡对话';
      await apiClient.persistSessionStep(
        session.workspaceId || DEFAULT_WORKSPACE_ID,
        session.id,
        { title: session.title, messages: session.messages },
      ).catch(() => {});
    }

    return runLoop(session, callbacks);
  }

  async function resumeSession(session, callbacks = {}) {
    return runLoop(session, callbacks);
  }

  return {
    sendUserMessage,
    resumeSession,
    stop,
    isRunning,
  };
}
