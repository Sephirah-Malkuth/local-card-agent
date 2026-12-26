import {
  CHANNEL_MODES,
  DEFAULT_LIMITS,
  DEFAULT_WORKSPACE_ID,
  PERMISSION_MODES,
  PHASE1_DEFAULT_TOOLS,
  TOOL_NAMES,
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
  listExtensionPrompts,
  listPresetPromptEntries,
} from './st-bridge.js';

const MUTATING_TOOLS = new Set([
  TOOL_NAMES.WRITE_FILE,
  TOOL_NAMES.EDIT_FILE,
  TOOL_NAMES.RUN_TW_CARD,
]);

/**
 * Multi-turn local Agent loop runner.
 * - Executes tool calls via backend sandbox API (or local read-only ST context inspect).
 * - Persists every single step to backend session store for mobile background resume.
 * - Auto-recovers malformed tool syntax up to MAX_FORMAT_RETRIES (2).
 * - Supports instant AbortController stop and seamless resume.
 */
export function createAgentRunner({
  apiClient,
  llmDispatcher,
  getSettings,
  getActiveCustomProfile,
  getHealthSnapshot,
  diagnostics = null,
  listPresetEntriesFn = listPresetPromptEntries,
  listExtPromptsFn = listExtensionPrompts,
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

  async function executeSingleTool(workspaceId, call, { permissionMode, onConfirmTool, signal }) {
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
      return {
        id: call.id,
        name: call.name,
        ok: true,
        output: snap,
        durationMs: Date.now() - startedAt,
      };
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
          enabledTools: PHASE1_DEFAULT_TOOLS,
          presetEntries: listPresetEntriesFn(),
          selectedPresetPromptIds: settings.selectedPresetPromptIds || [],
          extensionPrompts: listExtPromptsFn(),
          selectedExtensionPromptKeys: settings.selectedExtensionPromptKeys || [],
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
          allowedTools: PHASE1_DEFAULT_TOOLS,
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
              permissionMode: settings.permissionMode,
              onConfirmTool: callbacks.onConfirmTool,
              signal,
            });
            if (res.ok && res.output?.touched_file) {
              touchedFiles.add(res.output.touched_file);
            }
            toolResults.push(res);
            callbacks.onToolFinish?.({ stepIndex, call, result: res });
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
                  ? (r.output?.path || (Array.isArray(r.output?.entries) ? `${r.output.entries.length} 项` : 'ok'))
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
