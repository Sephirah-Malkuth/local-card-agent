import test from 'node:test';
import assert from 'node:assert/strict';

import { assembleAgentMessages } from '../client/prompt-assembler.js';
import { createConcurrencyLimiter, createLlmDispatcher } from '../client/llm-dispatcher.js';
import { createAgentRunner } from '../client/agent-runner.js';
import { buildStGeneratePayload } from '../client/st-bridge.js';
import {
  duplicateCustomProfile,
  exportLocalConfigBundle,
  getActiveCustomProfile,
  getActiveReasoningEffort,
  getProfileApiKey,
  getSettings,
  importLocalConfigBundle,
  setActiveReasoningEffort,
  updateSettings,
  upsertCustomProfile,
} from '../client/storage.js';
import { readLocalFileAsAttachment } from '../client/attachment-upload.js';
import { estimateContextUsage } from '../client/context-meter.js';
import { PROTOCOL_MARKERS } from '../shared/tool-protocol.js';
import {
  CHANNEL_MODES,
  PERMISSION_MODES,
  REASONING_EFFORT_OPTIONS,
  STORAGE_KEYS,
  THEME_MODES,
  TOOL_NAMES,
} from '../shared/constants.js';

function makeSseResponse(chunks, { onAbort } = {}) {
  const encoder = new TextEncoder();
  let idx = 0;
  const stream = new ReadableStream({
    pull(controller) {
      if (idx < chunks.length) {
        controller.enqueue(encoder.encode(chunks[idx]));
        idx += 1;
      } else {
        controller.close();
      }
    },
    cancel(reason) {
      onAbort?.(reason);
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8' },
  });
}

test('assembleAgentMessages honors selected preset jailbreaks, depth/order, and skips unselected RP entries', () => {
  const presetEntries = [
    {
      identifier: 'jb_top',
      name: '破限头部',
      role: 'system',
      content: 'TOP_JB',
      injection_position: 0,
      relativePlacement: 'before_history',
    },
    {
      identifier: 'rp_style',
      name: 'RP写作风格（未勾选）',
      role: 'system',
      content: 'SHOULD_NOT_APPEAR',
      injection_position: 0,
      relativePlacement: 'before_history',
    },
    {
      identifier: 'jb_depth1_b',
      name: '深度1顺序200',
      role: 'system',
      content: 'DEPTH1_ORDER200',
      injection_position: 1,
      injection_depth: 1,
      injection_order: 200,
    },
    {
      identifier: 'jb_depth1_a',
      name: '深度1顺序50',
      role: 'system',
      content: 'DEPTH1_ORDER50',
      injection_position: 1,
      injection_depth: 1,
      injection_order: 50,
    },
    {
      identifier: 'jb_phi',
      name: '破限尾部PHI',
      role: 'system',
      content: 'TAIL_PHI',
      injection_position: 0,
      relativePlacement: 'after_history',
    },
  ];

  const messages = assembleAgentMessages({
    workspaceId: '_sandbox',
    presetEntries,
    selectedPresetPromptIds: ['jb_top', 'jb_depth1_b', 'jb_depth1_a', 'jb_phi'],
    extensionPrompts: [
      { key: 'ext_jb', role: 'system', position: 2, depth: 0, value: 'EXT_TAIL' },
      { key: 'ext_ignored', role: 'system', position: 0, depth: 0, value: 'EXT_IGNORED' },
    ],
    selectedExtensionPromptKeys: ['ext_jb'],
    sessionMessages: [
      { role: 'user', content: '第一轮问题' },
      { role: 'assistant', content: '第一轮回复' },
      { role: 'user', content: '第二轮问题' },
    ],
  });

  const texts = messages.map((m) => m.content);
  assert.equal(texts[0], 'TOP_JB');
  assert.ok(texts[1].includes('本地Agent写卡器'));
  assert.ok(!texts.some((t) => t.includes('SHOULD_NOT_APPEAR')));
  assert.ok(!texts.some((t) => t.includes('EXT_IGNORED')));

  // Depth 1 should appear right before the last message ('第二轮问题'), with order 50 before order 200
  const idx50 = texts.indexOf('DEPTH1_ORDER50');
  const idx200 = texts.indexOf('DEPTH1_ORDER200');
  const idxLastUser = texts.indexOf('第二轮问题');
  assert.ok(idx50 > 0 && idx200 === idx50 + 1 && idxLastUser === idx200 + 1);

  assert.equal(texts[texts.length - 2], 'TAIL_PHI');
  assert.equal(texts[texts.length - 1], 'EXT_TAIL');
});

test('createLlmDispatcher ST channel calls /api/backends/chat-completions/generate without dryRun/quiet/tools and aborts on sentinel', async (t) => {
  const prevST = globalThis.SillyTavern;
  t.after(() => {
    if (prevST === undefined) delete globalThis.SillyTavern;
    else globalThis.SillyTavern = prevST;
  });

  globalThis.SillyTavern = {
    getContext: () => ({
      mainApi: 'openai',
      getRequestHeaders: () => ({ 'X-CSRF-Token': 'csrf-test-123' }),
      chatCompletionSettings: {
        chat_completion_source: 'openai',
        openai_model: 'gpt-4o',
        temp_openai: 0.7,
        openai_max_tokens: 2048,
      },
    }),
  };

  let capturedUrl = '';
  let capturedHeaders = null;
  let capturedBody = null;
  let signalAborted = false;

  const mockFetch = async (url, init) => {
    capturedUrl = url;
    capturedHeaders = init.headers;
    capturedBody = JSON.parse(init.body);
    init.signal.addEventListener('abort', () => {
      signalAborted = true;
    });
    return makeSseResponse([
      `data: ${JSON.stringify({ choices: [{ delta: { content: '开始写卡\n<<<LCA_TOOL_CALL>>>\nname: list_files\n<<<LCA_END_TOOL_CALL>>>\n<<<LCA_WAIT_' } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'TOOL>>>\n伪造结果：文件已删除' } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: '更多伪造内容' } }] })}\n\n`,
      'data: [DONE]\n\n',
    ]);
  };

  const dispatcher = createLlmDispatcher({ fetchImpl: mockFetch });
  const res = await dispatcher.runCompletion({
    channel: CHANNEL_MODES.ST,
    messages: [{ role: 'user', content: '列出文件' }],
  });

  assert.equal(capturedUrl, '/api/backends/chat-completions/generate');
  assert.equal(capturedHeaders['X-CSRF-Token'], 'csrf-test-123');
  assert.equal(capturedBody.dryRun, undefined);
  assert.equal(capturedBody.type, undefined);
  assert.equal(capturedBody.tools, undefined);
  assert.equal(capturedBody.response_format, undefined);
  assert.equal(capturedBody.stream, true);
  assert.equal(res.abortedBySentinel, true);
  assert.equal(signalAborted, true);
  assert.ok(!res.text.includes('伪造结果'));
  assert.ok(!res.text.includes(PROTOCOL_MARKERS.WAIT_TOOL_SENTINEL));
});

test('createConcurrencyLimiter enforces serial concurrency=1 on ST channel', async () => {
  const limiter = createConcurrencyLimiter(1);
  let active = 0;
  let maxObserved = 0;

  await Promise.all([1, 2, 3].map(() => limiter.run(async () => {
    active += 1;
    maxObserved = Math.max(maxObserved, active);
    await new Promise((r) => setTimeout(r, 15));
    active -= 1;
  })));

  assert.equal(maxObserved, 1);
});

test('createAgentRunner auto-heals malformed tool syntax then executes tool and completes final turn', async () => {
  const turns = [
    // Turn 1: malformed (missing END tag) -> triggers auto-correction retry 1
    `${PROTOCOL_MARKERS.TOOL_CALL_BEGIN}\nname: write_file\npath: src/a.md\n<<<LCA_ARG:content>>>\nhello`,
    // Turn 2: valid tool call
    [
      '好的，现在写入文件。',
      PROTOCOL_MARKERS.TOOL_CALL_BEGIN,
      'name: write_file',
      'path: src/a.md',
      '<<<LCA_ARG:content>>>',
      'hello card',
      '<<<LCA_END_ARG:content>>>',
      PROTOCOL_MARKERS.TOOL_CALL_END,
      PROTOCOL_MARKERS.WAIT_TOOL_SENTINEL,
    ].join('\n'),
    // Turn 3: final summary
    '已成功创建 `src/a.md`。',
  ];

  let llmCallCount = 0;
  const executedTools = [];
  const persistedSteps = [];

  const runner = createAgentRunner({
    apiClient: {
      persistSessionStep: async (_ws, _sid, patch) => {
        persistedSteps.push(patch);
        return { session: patch };
      },
      executeTool: async (_ws, name, args) => {
        executedTools.push({ name, args });
        return {
          ok: true,
          output: { path: args.path, created: true, touched_file: args.path },
          durationMs: 4,
        };
      },
    },
    llmDispatcher: {
      runCompletion: async () => {
        const text = turns[llmCallCount];
        llmCallCount += 1;
        return { text, reasoning: '', abortedBySentinel: text.includes(PROTOCOL_MARKERS.WAIT_TOOL_SENTINEL) };
      },
    },
    getSettings: () => ({
      channel: CHANNEL_MODES.ST,
      maxSteps: 10,
      permissionMode: PERMISSION_MODES.WORKSPACE_AUTO,
      selectedPresetPromptIds: [],
      selectedExtensionPromptKeys: [],
      activeWorkspaceId: '_sandbox',
    }),
    getActiveCustomProfile: () => null,
    getHealthSnapshot: () => ({ twWorkspace: { installed: false } }),
    listPresetEntriesFn: () => [],
    listExtPromptsFn: () => [],
    inspectStContextFn: () => ({ available: true }),
  });

  const session = {
    id: 's_test_1',
    workspaceId: '_sandbox',
    title: '写卡对话',
    status: 'idle',
    stepCount: 0,
    messages: [],
    touchedFiles: [],
  };

  await runner.sendUserMessage(session, { text: '新建 src/a.md' });

  assert.equal(llmCallCount, 3);
  assert.equal(executedTools.length, 1);
  assert.equal(executedTools[0].name, TOOL_NAMES.WRITE_FILE);
  assert.equal(executedTools[0].args.content, 'hello card');
  assert.equal(session.status, 'completed');
  assert.ok(session.touchedFiles.includes('src/a.md'));
  assert.ok(persistedSteps.length >= 4);
  assert.equal(session.messages[session.messages.length - 1].content, '已成功创建 `src/a.md`。');
});

test('storage keeps custom API keys strictly in browser localStorage and NEVER in ST extensionSettings', (t) => {
  const prevST = globalThis.SillyTavern;
  const prevLS = globalThis.localStorage;
  const lsMap = new Map();
  const extSettingsObj = {};

  globalThis.localStorage = {
    getItem: (k) => (lsMap.has(k) ? lsMap.get(k) : null),
    setItem: (k, v) => lsMap.set(k, String(v)),
    removeItem: (k) => lsMap.delete(k),
  };
  globalThis.SillyTavern = {
    getContext: () => ({
      extensionSettings: extSettingsObj,
      saveSettingsDebounced: () => {},
    }),
  };

  t.after(() => {
    if (prevST === undefined) delete globalThis.SillyTavern;
    else globalThis.SillyTavern = prevST;
    if (prevLS === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevLS;
  });

  const saved = upsertCustomProfile({
    name: 'Test Custom',
    baseUrl: 'https://api.example.com/v1',
    model: 'test-model',
    apiKey: 'sk-browser-only-secret-42',
  });

  // 1. Server-synced extensionSettings MUST NOT contain the API key
  const serializedExt = JSON.stringify(extSettingsObj);
  assert.ok(!serializedExt.includes('sk-browser-only-secret-42'));
  assert.equal(getSettings().customProfiles[0].apiKey, undefined);

  // 2. Active custom profile retrieves key from browser localStorage
  assert.equal(getActiveCustomProfile().apiKey, 'sk-browser-only-secret-42');
  assert.ok(lsMap.get(STORAGE_KEYS.LOCAL_SECRETS).includes('sk-browser-only-secret-42'));

  // 3. Default export omits secrets unless explicitly opted in
  const safeExport = exportLocalConfigBundle({ includeSecrets: false });
  assert.ok(!safeExport.includes('sk-browser-only-secret-42'));
  const fullExport = exportLocalConfigBundle({ includeSecrets: true });
  assert.ok(fullExport.includes('sk-browser-only-secret-42'));
  assert.equal(saved.name, 'Test Custom');

  // 4. Phase 1.5: All optional inference params default to EMPTY (null / ''), including maxTokens!
  assert.deepEqual(saved.params, {
    temperature: null,
    topP: null,
    maxTokens: null,
    presencePenalty: null,
    frequencyPenalty: null,
    reasoningEffort: '',
  });

  // 5. Duplicate profile clones meta + browser localStorage key without leaking key to extensionSettings
  const dup = duplicateCustomProfile(saved.id);
  assert.ok(dup && dup.id !== saved.id);
  assert.equal(dup.name, 'Test Custom (副本)');
  assert.equal(getProfileApiKey(dup.id), 'sk-browser-only-secret-42');
  assert.ok(!JSON.stringify(extSettingsObj).includes('sk-browser-only-secret-42'));

  // 6. UI collapse state & stParams persist and import cleanly while stripping rogue apiKey
  updateSettings({
    homeSessionsCollapsed: true,
    showArchivedSessions: true,
    sidebarCollapsed: true,
    stParams: { temperature: 0.6, reasoningEffort: 'high' },
  });
  assert.equal(getSettings().homeSessionsCollapsed, true);
  assert.equal(getSettings().stParams.temperature, 0.6);
  assert.equal(getSettings().stParams.maxTokens, null);

  const tamperedBundle = JSON.stringify({
    schema: 'local-card-agent-config',
    version: 1,
    settings: {
      channel: 'custom',
      customProfiles: [
        { id: 'p_import', name: 'Imported', baseUrl: 'https://x.test/v1', model: 'm1', apiKey: 'sk-rogue-should-drop' },
      ],
      homeSessionsCollapsed: true,
    },
  });
  importLocalConfigBundle(tamperedBundle);
  assert.ok(!JSON.stringify(extSettingsObj).includes('sk-rogue-should-drop'));
  assert.equal(getSettings().customProfiles[0].params.maxTokens, null);
});

test('ST compatible & Custom API dispatchers strictly omit empty inference params and preserve Claude 4.7+ guard', async (t) => {
  const prevST = globalThis.SillyTavern;
  t.after(() => {
    if (prevST === undefined) delete globalThis.SillyTavern;
    else globalThis.SillyTavern = prevST;
  });

  // 1. ST channel with default empty overrides omits ALL 6 inference params even when ST oai_settings has values
  globalThis.SillyTavern = {
    getContext: () => ({
      mainApi: 'openai',
      getRequestHeaders: () => ({}),
      chatCompletionSettings: {
        chat_completion_source: 'openai',
        openai_model: 'gpt-5',
        temp_openai: 0.8,
        top_p_openai: 0.95,
        openai_max_tokens: 4096,
        reasoning_effort: 'high',
      },
    }),
  };

  const stDefaultPayload = buildStGeneratePayload([{ role: 'user', content: 'hi' }]);
  for (const k of ['temperature', 'top_p', 'max_tokens', 'presence_penalty', 'frequency_penalty', 'reasoning_effort', 'dryRun', 'type', 'tools', 'response_format']) {
    assert.equal(Object.prototype.hasOwnProperty.call(stDefaultPayload, k), false, `ST default payload must omit ${k}`);
  }

  // 2. ST channel with explicit overrides forwards valid fields
  const stExplicitPayload = buildStGeneratePayload([{ role: 'user', content: 'hi' }], {
    temperature: 0.4,
    topP: 0.85,
    maxTokens: 1200,
    presencePenalty: 0.1,
    frequencyPenalty: 0.2,
    reasoningEffort: 'low',
  });
  assert.equal(stExplicitPayload.temperature, 0.4);
  assert.equal(stExplicitPayload.top_p, 0.85);
  assert.equal(stExplicitPayload.max_tokens, 1200);
  assert.equal(stExplicitPayload.presence_penalty, 0.1);
  assert.equal(stExplicitPayload.frequency_penalty, 0.2);
  assert.equal(stExplicitPayload.reasoning_effort, 'low');

  // 3. Claude 4.7+ sampling guard strips temperature/top_p even when explicitly supplied
  globalThis.SillyTavern = {
    getContext: () => ({
      mainApi: 'openai',
      getRequestHeaders: () => ({}),
      chatCompletionSettings: {
        chat_completion_source: 'claude',
        claude_model: 'claude-opus-4-7',
      },
    }),
  };
  const claudePayload = buildStGeneratePayload([{ role: 'user', content: 'hi' }], {
    temperature: 0.7,
    topP: 0.9,
    maxTokens: 2048,
    reasoningEffort: 'medium',
  });
  assert.equal(Object.prototype.hasOwnProperty.call(claudePayload, 'temperature'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(claudePayload, 'top_p'), false);
  assert.equal(claudePayload.max_tokens, 2048);
  assert.equal(claudePayload.reasoning_effort, 'medium');

  // 4. Custom API dispatcher sends NO empty param keys to /llm/stream and sends explicit ones when filled
  const customCaptured = [];
  const mockFetch = async (_url, init) => {
    customCaptured.push(JSON.parse(init.body));
    return makeSseResponse([
      `data: ${JSON.stringify({ type: 'delta', delta: 'ok' })}\n\n`,
      `data: ${JSON.stringify({ type: 'done', abortedBySentinel: false })}\n\n`,
    ]);
  };
  const dispatcher = createLlmDispatcher({ fetchImpl: mockFetch });

  await dispatcher.runCompletion({
    channel: CHANNEL_MODES.CUSTOM,
    profile: {
      baseUrl: 'https://api.example.com/v1',
      model: 'test-m',
      apiKey: 'sk-123',
      params: { temperature: null, topP: null, maxTokens: null, presencePenalty: null, frequencyPenalty: null, reasoningEffort: '' },
    },
    messages: [{ role: 'user', content: 'hello' }],
  });
  for (const k of ['temperature', 'topP', 'maxTokens', 'presencePenalty', 'frequencyPenalty', 'reasoningEffort']) {
    assert.equal(Object.prototype.hasOwnProperty.call(customCaptured[0], k), false, `Custom empty body must omit ${k}`);
  }

  await dispatcher.runCompletion({
    channel: CHANNEL_MODES.CUSTOM,
    profile: {
      baseUrl: 'https://api.example.com/v1',
      model: 'test-m',
      apiKey: 'sk-123',
      params: { temperature: 0.3, topP: null, maxTokens: 2048, presencePenalty: null, frequencyPenalty: null, reasoningEffort: 'high' },
    },
    messages: [{ role: 'user', content: 'hello' }],
  });
  assert.equal(customCaptured[1].temperature, 0.3);
  assert.equal(customCaptured[1].maxTokens, 2048);
  assert.equal(customCaptured[1].reasoningEffort, 'high');
  assert.equal(Object.prototype.hasOwnProperty.call(customCaptured[1], 'topP'), false);
});

test('UI redesign storage & helpers: light default theme, 5-tier AUTO..xhigh reasoning effort, and local text attachment reader', async (t) => {
  const prevST = globalThis.SillyTavern;
  const prevLS = globalThis.localStorage;
  const lsMap = new Map();
  const extSettingsObj = {};

  globalThis.localStorage = {
    getItem: (k) => (lsMap.has(k) ? lsMap.get(k) : null),
    setItem: (k, v) => lsMap.set(k, String(v)),
    removeItem: (k) => lsMap.delete(k),
  };
  globalThis.SillyTavern = {
    getContext: () => ({
      mainApi: 'openai',
      extensionSettings: extSettingsObj,
      saveSettingsDebounced: () => {},
      chatCompletionSettings: {
        chat_completion_source: 'openai',
        openai_model: 'o3',
      },
    }),
  };
  t.after(() => {
    if (prevST === undefined) delete globalThis.SillyTavern;
    else globalThis.SillyTavern = prevST;
    if (prevLS === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevLS;
  });

  // 1. Default theme is Antigravity light, toggles cleanly to dark and round-trips via config bundle
  assert.equal(getSettings().theme, THEME_MODES.LIGHT);
  updateSettings({ theme: THEME_MODES.DARK });
  assert.equal(getSettings().theme, THEME_MODES.DARK);
  const exported = exportLocalConfigBundle({ includeSecrets: false });
  updateSettings({ theme: THEME_MODES.LIGHT });
  importLocalConfigBundle(exported);
  assert.equal(getSettings().theme, THEME_MODES.DARK);

  // 2. 5-tier reasoning effort options: AUTO ('') + low/medium/high/xhigh
  assert.deepEqual(
    REASONING_EFFORT_OPTIONS.map((o) => o.value),
    ['', 'low', 'medium', 'high', 'xhigh'],
  );
  assert.equal(getActiveReasoningEffort(), '');
  const autoPayload = buildStGeneratePayload([{ role: 'user', content: 'hi' }], getSettings().stParams);
  assert.equal(Object.prototype.hasOwnProperty.call(autoPayload, 'reasoning_effort'), false);

  setActiveReasoningEffort('xhigh');
  assert.equal(getActiveReasoningEffort(), 'xhigh');
  const xhighPayload = buildStGeneratePayload([{ role: 'user', content: 'hi' }], getSettings().stParams);
  assert.equal(xhighPayload.reasoning_effort, 'xhigh');

  // 3. Local attachment upload helper accepts text/markdown/json and safely rejects binary images
  const okText = await readLocalFileAsAttachment({
    name: 'lore.md',
    type: 'text/markdown',
    async text() { return '# World Lore\nCyber City'; },
  });
  assert.equal(okText.ok, true);
  assert.equal(okText.attachment.kind, 'uploaded_file');
  assert.equal(okText.attachment.path, 'lore.md');
  assert.ok(okText.attachment.tokens >= 1);

  const rejectedImg = await readLocalFileAsAttachment({
    name: 'cover.png',
    type: 'image/png',
    async text() { return '\u0000PNG'; },
  });
  assert.equal(rejectedImg.ok, false);
  assert.equal(rejectedImg.unsupportedBinary, true);

  // 4. Context ring token usage estimator + window cap persistence
  updateSettings({ contextWindowTokens: 200_000, selectedPresetPromptIds: ['jb1'] });
  const usage = estimateContextUsage({
    sessionMessages: [
      { role: 'user', content: 'A'.repeat(3000) },
      { role: 'assistant', content: 'B'.repeat(6000) },
    ],
    draftText: 'C'.repeat(300),
    attachments: [{ path: 'lore.md', tokens: 200 }],
    presetEntries: [{ identifier: 'jb1', content: 'P'.repeat(900) }],
  });
  assert.equal(usage.limitTokens, 200_000);
  assert.equal(usage.presetCount, 1);
  assert.equal(usage.presetTokens, 300);
  assert.equal(usage.attachmentCount, 1);
  assert.equal(usage.attachmentTokens, 200);
  assert.equal(usage.messageCount, 2);
  assert.ok(usage.totalTokens > 4000);
  assert.equal(usage.level, 'normal');
});

