import test from 'node:test';
import assert from 'node:assert/strict';

import { assembleAgentMessages, formatUserMessageWithAttachments } from '../client/prompt-assembler.js';
import { createConcurrencyLimiter, createLlmDispatcher, extractUsageFromSsePayload } from '../client/llm-dispatcher.js';
import { createAgentRunner } from '../client/agent-runner.js';
import {
  buildStGeneratePayload,
  fetchStChannelModels,
  listStChannelModels,
} from '../client/st-bridge.js';
import {
  duplicateCustomProfile,
  exportLocalConfigBundle,
  getActiveApiSchemeSummary,
  getActiveCustomProfile,
  getActiveReasoningEffort,
  getProfileApiKey,
  getSettings,
  getStModelOverride,
  importLocalConfigBundle,
  setActiveReasoningEffort,
  setStModelOverride,
  updateSettings,
  upsertCustomProfile,
} from '../client/storage.js';
import { readLocalFileAsAttachment, readLocalFileForWorkspaceUpload } from '../client/attachment-upload.js';
import { estimateContextUsage } from '../client/context-meter.js';
import { PROTOCOL_MARKERS } from '../shared/tool-protocol.js';
import {
  CHANNEL_MODES,
  MUTATING_TOOL_NAMES,
  PERMISSION_MODES,
  REASONING_EFFORT_OPTIONS,
  STORAGE_KEYS,
  THEME_MODES,
  TOOL_NAMES,
  inferModelContextWindow,
  resolveEnabledTools,
} from '../shared/constants.js';
import { createMinimalPngBuffer } from '../server/png-card.mjs';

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

  // Depth 1 should appear right before the last message ('第二轮问题'), with order 50 before order 200
  const idx50 = texts.indexOf('DEPTH1_ORDER50');
  const idx200 = texts.indexOf('DEPTH1_ORDER200');
  const idxLastUser = texts.indexOf('第二轮问题');
  assert.ok(idx50 > 0 && idx200 === idx50 + 1 && idxLastUser === idx200 + 1);

  assert.equal(texts[texts.length - 1], 'TAIL_PHI');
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
      activeWorkspaceId: '_sandbox',
    }),
    getActiveCustomProfile: () => null,
    getHealthSnapshot: () => ({ twWorkspace: { installed: false } }),
    listPresetEntriesFn: () => [],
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

test('UI redesign storage & helpers: light default theme, 6-tier AUTO..xhigh/max reasoning effort, and local text attachment reader', async (t) => {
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

  // 2. 6-tier reasoning effort options: AUTO ('') + low/medium/high/xhigh/max
  assert.deepEqual(
    REASONING_EFFORT_OPTIONS.map((o) => o.value),
    ['', 'low', 'medium', 'high', 'xhigh', 'max'],
  );
  assert.equal(getActiveReasoningEffort(), '');
  const autoPayload = buildStGeneratePayload([{ role: 'user', content: 'hi' }], getSettings().stParams);
  assert.equal(Object.prototype.hasOwnProperty.call(autoPayload, 'reasoning_effort'), false);

  setActiveReasoningEffort('xhigh');
  assert.equal(getActiveReasoningEffort(), 'xhigh');
  const xhighPayload = buildStGeneratePayload([{ role: 'user', content: 'hi' }], getSettings().stParams);
  assert.equal(xhighPayload.reasoning_effort, 'xhigh');

  setActiveReasoningEffort('MAX');
  assert.equal(getActiveReasoningEffort(), 'max');
  const maxPayload = buildStGeneratePayload([{ role: 'user', content: 'hi' }], getSettings().stParams);
  assert.equal(maxPayload.reasoning_effort, 'max');

  // 3. Local attachment upload helper accepts text/markdown/json AND valid PNG/JPG/WebP images, while rejecting invalid binaries
  const okText = await readLocalFileAsAttachment({
    name: 'lore.md',
    type: 'text/markdown',
    async text() { return '# World Lore\nCyber City'; },
  });
  assert.equal(okText.ok, true);
  assert.equal(okText.attachment.kind, 'uploaded_file');
  assert.equal(okText.attachment.path, 'lore.md');
  assert.ok(okText.attachment.tokens >= 1);

  const validPngBuf = await createMinimalPngBuffer({ width: 4, height: 4 });
  const okImg = await readLocalFileAsAttachment({
    name: 'cover.png',
    type: 'image/png',
    async arrayBuffer() { return validPngBuf.buffer.slice(validPngBuf.byteOffset, validPngBuf.byteOffset + validPngBuf.byteLength); },
  });
  assert.equal(okImg.ok, true);
  assert.equal(okImg.attachment.kind, 'uploaded_image');
  assert.equal(okImg.attachment.mimeType, 'image/png');
  assert.ok(okImg.attachment.dataUrl.startsWith('data:image/png;base64,'));

  const spoofedImg = await readLocalFileAsAttachment({
    name: 'fake.png',
    type: 'image/png',
    async arrayBuffer() { return new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]).buffer; },
  });
  assert.equal(spoofedImg.ok, false);
  assert.equal(spoofedImg.unsupportedBinary, true);

  const rejectedBin = await readLocalFileAsAttachment({
    name: 'bundle.zip',
    type: 'application/zip',
    async text() { return 'PK\u0003\u0004'; },
  });
  assert.equal(rejectedBin.ok, false);
  assert.equal(rejectedBin.unsupportedBinary, true);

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

test('P1-3 multimodal message assembly keeps text as string, assembles image_url parts when images attached, and validates cover upload', async () => {
  // Pure text attachment -> strictly string content
  const textOnly = formatUserMessageWithAttachments('请检查设定', [
    { kind: 'uploaded_file', path: 'lore.md', content: 'Cyber Lore', tokens: 5 },
  ]);
  assert.equal(typeof textOnly, 'string');
  assert.ok(textOnly.includes('Cyber Lore'));

  // Valid PNG + JPEG attachments -> standard multimodal parts array
  const pngBuf = await createMinimalPngBuffer({ width: 4, height: 4 });
  const pngAtt = await readLocalFileAsAttachment({
    name: 'ref.png',
    type: 'image/png',
    async arrayBuffer() { return pngBuf.buffer.slice(pngBuf.byteOffset, pngBuf.byteOffset + pngBuf.byteLength); },
  });
  assert.equal(pngAtt.ok, true);

  const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1, 1, 0, 0, 1]);
  const jpgAtt = await readLocalFileAsAttachment({
    name: 'scene.jpg',
    type: 'image/jpeg',
    async arrayBuffer() { return jpegBytes.buffer; },
  });
  assert.equal(jpgAtt.ok, true);
  assert.equal(jpgAtt.attachment.mimeType, 'image/jpeg');

  const multiContent = formatUserMessageWithAttachments('', [pngAtt.attachment, jpgAtt.attachment]);
  assert.ok(Array.isArray(multiContent));
  assert.equal(multiContent[0].type, 'text');
  assert.equal(multiContent[1].type, 'image_url');
  assert.ok(multiContent[1].image_url.url.startsWith('data:image/png;base64,'));
  assert.equal(multiContent[2].type, 'image_url');
  assert.ok(multiContent[2].image_url.url.startsWith('data:image/jpeg;base64,'));

  // assembleAgentMessages keeps pure text messages as string, hydrates lca-media refs when provided, and degrades unresolved refs cleanly
  const assembled = assembleAgentMessages({
    sessionMessages: [
      { role: 'user', content: '纯文本消息' },
      {
        role: 'user',
        content: [
          { type: 'text', text: '看旧图' },
          { type: 'image_url', image_url: { url: 'lca-media://m_deadbeefdeadbeef.png' }, name: 'old.png' },
        ],
      },
      { role: 'user', content: multiContent },
    ],
  });
  const plainMsg = assembled.find((m) => m.content === '纯文本消息');
  assert.ok(plainMsg && typeof plainMsg.content === 'string');
  const degradedOld = assembled.find((m) => typeof m.content === 'string' && m.content.includes('[历史图片附件: old.png]'));
  assert.ok(degradedOld, 'Unresolved lca-media:// must degrade cleanly to string text');
  const liveMulti = assembled.find((m) => Array.isArray(m.content));
  assert.ok(liveMulti && liveMulti.content.filter((p) => p.type === 'image_url').length === 2);

  // readLocalFileForWorkspaceUpload rejects non-PNG when coverOnly=true
  const badCover = await readLocalFileForWorkspaceUpload(
    { name: 'notpng.jpg', type: 'image/jpeg', async arrayBuffer() { return jpegBytes.buffer; } },
    { coverOnly: true },
  );
  assert.equal(badCover.ok, false);
  const okCover = await readLocalFileForWorkspaceUpload(
    { name: 'good.png', type: 'image/png', async arrayBuffer() { return pngBuf.buffer.slice(pngBuf.byteOffset, pngBuf.byteOffset + pngBuf.byteLength); } },
    { coverOnly: true },
  );
  assert.equal(okCover.ok, true);
  assert.equal(okCover.payload.mimeType, 'image/png');
});

test('P1-4 ST channel read-only model list & local stModelOverride NEVER mutate ST chatCompletionSettings', async (t) => {
  const prevST = globalThis.SillyTavern;
  const prevLS = globalThis.localStorage;
  const lsMap = new Map();
  const extSettingsObj = {};
  const oaiSettings = {
    chat_completion_source: 'openai',
    openai_model: 'gpt-4o',
  };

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
      getRequestHeaders: () => ({ 'X-CSRF-Token': 'csrf-1' }),
      chatCompletionSettings: oaiSettings,
    }),
  };
  t.after(() => {
    if (prevST === undefined) delete globalThis.SillyTavern;
    else globalThis.SillyTavern = prevST;
    if (prevLS === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevLS;
  });

  const mockDoc = {
    getElementById: (id) => (id === 'model_openai_select' ? {
      options: [
        { value: 'gpt-4o', textContent: 'GPT-4o', disabled: false },
        { value: 'gpt-5', textContent: 'GPT-5', disabled: false },
        { value: '', textContent: 'Placeholder', disabled: true },
      ],
    } : null),
  };

  const localList = listStChannelModels({ doc: mockDoc });
  assert.equal(localList.source, 'openai');
  assert.equal(localList.activeModel, 'gpt-4o');
  assert.deepEqual(localList.models.map((m) => m.id), ['gpt-4o', 'gpt-5']);

  // Remote read-only status refresh merges models cleanly
  let statusUrl = '';
  const fetched = await fetchStChannelModels({
    doc: mockDoc,
    fetchImpl: async (url) => {
      statusUrl = url;
      return new Response(JSON.stringify({ data: [{ id: 'o3' }, { id: 'gpt-5' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  assert.equal(statusUrl, '/api/backends/chat-completions/status');
  assert.equal(fetched.fetchedRemote, true);
  assert.ok(fetched.models.some((m) => m.id === 'o3'));
  assert.ok(fetched.models.some((m) => m.id === 'gpt-4o'));

  // Local plugin-only override changes outgoing payload.model WITHOUT mutating ST oaiSettings
  setStModelOverride('gpt-5');
  assert.equal(getStModelOverride(), 'gpt-5');
  assert.equal(getActiveApiSchemeSummary().model, 'gpt-5');
  assert.equal(getActiveApiSchemeSummary().isModelOverridden, true);

  const overriddenPayload = buildStGeneratePayload([{ role: 'user', content: 'hi' }], {
    stModelOverride: getStModelOverride(),
  });
  assert.equal(overriddenPayload.model, 'gpt-5');
  assert.equal(oaiSettings.openai_model, 'gpt-4o', 'ST global oai_settings MUST NEVER be modified');

  // Clearing override falls back to ST active model
  setStModelOverride('');
  const followPayload = buildStGeneratePayload([{ role: 'user', content: 'hi' }], {
    stModelOverride: getStModelOverride(),
  });
  assert.equal(followPayload.model, 'gpt-4o');
});

test('P1-5 cross-provider xhigh & max reasoning mapping (OpenAI/Anthropic/Gemini) & HTTP 400 downgrade hint', async (t) => {
  const prevST = globalThis.SillyTavern;
  t.after(() => {
    if (prevST === undefined) delete globalThis.SillyTavern;
    else globalThis.SillyTavern = prevST;
  });

  // 1. Anthropic Claude: thinking.budget_tokens (xhigh=32768, max=65536, clamped by maxTokens) + sampling guard
  globalThis.SillyTavern = {
    getContext: () => ({
      mainApi: 'openai',
      getRequestHeaders: () => ({}),
      chatCompletionSettings: { chat_completion_source: 'claude', claude_model: 'claude-opus-4-7' },
    }),
  };
  const anthAuto = buildStGeneratePayload([{ role: 'user', content: 'hi' }], { reasoningEffort: '' });
  assert.equal(Object.prototype.hasOwnProperty.call(anthAuto, 'reasoning_effort'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(anthAuto, 'thinking'), false);

  const anthXhigh = buildStGeneratePayload([{ role: 'user', content: 'hi' }], {
    temperature: 0.8,
    topP: 0.9,
    reasoningEffort: 'xhigh',
  });
  assert.equal(anthXhigh.reasoning_effort, 'xhigh');
  assert.deepEqual(anthXhigh.thinking, { type: 'enabled', budget_tokens: 32768 });
  assert.equal(Object.prototype.hasOwnProperty.call(anthXhigh, 'temperature'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(anthXhigh, 'top_p'), false);

  const anthMax = buildStGeneratePayload([{ role: 'user', content: 'hi' }], {
    temperature: 0.7,
    reasoningEffort: 'Max',
  });
  assert.equal(anthMax.reasoning_effort, 'max');
  assert.deepEqual(anthMax.thinking, { type: 'enabled', budget_tokens: 65536 });
  assert.equal(Object.prototype.hasOwnProperty.call(anthMax, 'temperature'), false);

  const anthMaxClamped = buildStGeneratePayload([{ role: 'user', content: 'hi' }], {
    maxTokens: 16384,
    reasoningEffort: 'max',
  });
  assert.deepEqual(anthMaxClamped.thinking, { type: 'enabled', budget_tokens: 15360 });

  // 2. Gemini 2.5 Pro -> 32768 on max; Gemini 2.5 Flash -> capped at 24576; Gemini 3 -> thinkingLevel HIGH
  globalThis.SillyTavern = {
    getContext: () => ({
      mainApi: 'openai',
      getRequestHeaders: () => ({}),
      chatCompletionSettings: { chat_completion_source: 'makersuite', google_model: 'gemini-2.5-pro' },
    }),
  };
  const gem25 = buildStGeneratePayload([{ role: 'user', content: 'hi' }], { reasoningEffort: 'xhigh' });
  assert.equal(gem25.reasoning_effort, 'xhigh');
  assert.deepEqual(gem25.thinkingConfig, { thinkingBudget: 24576 });

  const gem25ProMax = buildStGeneratePayload([{ role: 'user', content: 'hi' }], { reasoningEffort: 'max' });
  assert.equal(gem25ProMax.reasoning_effort, 'max');
  assert.deepEqual(gem25ProMax.thinkingConfig, { thinkingBudget: 32768 });

  const gem25FlashMax = buildStGeneratePayload([{ role: 'user', content: 'hi' }], {
    stModelOverride: 'gemini-2.5-flash',
    reasoningEffort: 'max',
  });
  assert.equal(gem25FlashMax.reasoning_effort, 'max');
  assert.deepEqual(gem25FlashMax.thinkingConfig, { thinkingBudget: 24576 });

  const gem3 = buildStGeneratePayload([{ role: 'user', content: 'hi' }], {
    stModelOverride: 'gemini-3-pro',
    reasoningEffort: 'xhigh',
  });
  assert.equal(gem3.model, 'gemini-3-pro');
  assert.deepEqual(gem3.thinkingConfig, { thinkingLevel: 'HIGH' });

  const gem3Max = buildStGeneratePayload([{ role: 'user', content: 'hi' }], {
    stModelOverride: 'gemini-3-pro',
    reasoningEffort: 'max',
  });
  assert.equal(gem3Max.reasoning_effort, 'max');
  assert.deepEqual(gem3Max.thinkingConfig, { thinkingLevel: 'HIGH' });

  // 3. ST channel HTTP 400 rejecting xhigh or max produces clear downgrade hint, structured code & alternate effort
  globalThis.SillyTavern = {
    getContext: () => ({
      mainApi: 'openai',
      getRequestHeaders: () => ({}),
      chatCompletionSettings: { chat_completion_source: 'openai', openai_model: 'o3' },
    }),
  };
  const dispatcherXhigh = createLlmDispatcher({
    fetchImpl: async () => new Response('Invalid value for reasoning_effort: xhigh is not supported', { status: 400 }),
  });
  await assert.rejects(
    () => dispatcherXhigh.runCompletion({
      channel: CHANNEL_MODES.ST,
      stParams: { reasoningEffort: 'xhigh' },
      messages: [{ role: 'user', content: 'test' }],
    }),
    (err) => {
      assert.equal(err.code, 'REASONING_XHIGH_UNSUPPORTED');
      assert.equal(err.suggestedReasoningEffort, 'high');
      assert.equal(err.alternateReasoningEffort, 'max');
      assert.equal(err.failedReasoningEffort, 'xhigh');
      assert.ok(err.message.includes('xhigh') && err.message.includes('high') && err.message.includes('max'));
      return true;
    },
  );

  const dispatcherMax = createLlmDispatcher({
    fetchImpl: async () => new Response('Invalid value for reasoning_effort: max is not allowed', { status: 400 }),
  });
  await assert.rejects(
    () => dispatcherMax.runCompletion({
      channel: CHANNEL_MODES.ST,
      stParams: { reasoningEffort: 'max' },
      messages: [{ role: 'user', content: 'test' }],
    }),
    (err) => {
      assert.equal(err.code, 'REASONING_MAX_UNSUPPORTED');
      assert.equal(err.suggestedReasoningEffort, 'high');
      assert.equal(err.alternateReasoningEffort, 'xhigh');
      assert.equal(err.failedReasoningEffort, 'max');
      assert.ok(err.message.includes('max') && err.message.includes('xhigh') && err.message.includes('high'));
      return true;
    },
  );

  // 4. Custom channel SSE error frame preserves code + suggested/alternate/failed reasoning fields
  const sseBody = `data: ${JSON.stringify({
    type: 'error',
    status: 400,
    code: 'REASONING_MAX_UNSUPPORTED',
    suggestedReasoningEffort: 'high',
    alternateReasoningEffort: 'xhigh',
    failedReasoningEffort: 'max',
    error: '上游接口返回 HTTP 400：Invalid reasoning_effort: max',
  })}\n\n`;
  const customDispatcherMax = createLlmDispatcher({
    fetchImpl: async () => new Response(sseBody, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    }),
  });
  await assert.rejects(
    () => customDispatcherMax.runCompletion({
      channel: CHANNEL_MODES.CUSTOM,
      profile: { baseUrl: 'https://api.example.com/v1', model: 'gpt-5', params: { reasoningEffort: 'max' } },
      messages: [{ role: 'user', content: 'test' }],
    }),
    (err) => {
      assert.equal(err.code, 'REASONING_MAX_UNSUPPORTED');
      assert.equal(err.suggestedReasoningEffort, 'high');
      assert.equal(err.alternateReasoningEffort, 'xhigh');
      assert.equal(err.failedReasoningEffort, 'max');
      return true;
    },
  );
});

test('P1-6 real upstream usage extraction (OpenAI/Anthropic/Gemini), context-meter real priority, and model context window auto-detection', async (t) => {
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
      getRequestHeaders: () => ({}),
      chatCompletionSettings: { chat_completion_source: 'makersuite', google_model: 'gemini-2.5-pro' },
    }),
  };
  t.after(() => {
    if (prevST === undefined) delete globalThis.SillyTavern;
    else globalThis.SillyTavern = prevST;
    if (prevLS === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevLS;
  });

  // 1. Direct usage parsers across vendors
  assert.deepEqual(extractUsageFromSsePayload({ usage: { prompt_tokens: 1200, completion_tokens: 300, total_tokens: 1500 } }), {
    promptTokens: 1200,
    completionTokens: 300,
    totalTokens: 1500,
    source: 'openai',
  });
  assert.deepEqual(extractUsageFromSsePayload({ usageMetadata: { promptTokenCount: 2000, candidatesTokenCount: 400, thoughtsTokenCount: 100, totalTokenCount: 2500 } }), {
    promptTokens: 2000,
    completionTokens: 500,
    totalTokens: 2500,
    source: 'gemini',
  });

  // 2. Streaming Anthropic message_start + message_delta merges prompt & completion tokens in dispatcher
  const dispatcher = createLlmDispatcher({
    fetchImpl: async () => makeSseResponse([
      `data: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 3100, cache_read_input_tokens: 400 } } })}\n\n`,
      `data: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hello' } })}\n\n`,
      `data: ${JSON.stringify({ type: 'message_delta', usage: { output_tokens: 500 } })}\n\n`,
      'data: [DONE]\n\n',
    ]),
  });
  const res = await dispatcher.runCompletion({
    channel: CHANNEL_MODES.ST,
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(res.text, 'Hello');
  assert.deepEqual(res.usage, {
    promptTokens: 3500,
    completionTokens: 500,
    totalTokens: 4000,
    source: 'anthropic',
  });

  // 3. Model context window auto-detection rules
  assert.equal(inferModelContextWindow('gemini-2.5-pro'), 1_000_000);
  assert.equal(inferModelContextWindow('claude-opus-4-7'), 200_000);
  assert.equal(inferModelContextWindow('gpt-5'), 400_000);
  assert.equal(inferModelContextWindow('deepseek-reasoner'), 128_000);
  assert.equal(inferModelContextWindow('unknown-local-llm'), null);

  // 4. context-meter prefers real usage when present, adds draft delta, auto-detects model window, and falls back smoothly when absent
  updateSettings({ contextWindowAuto: true });
  const realMeter = estimateContextUsage({
    sessionMessages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'Hello' }],
    lastUsage: { ...res.usage, messageCount: 2 },
    modelId: 'claude-sonnet-4-5',
    draftText: '123456789', // 3 tokens
  });
  assert.equal(realMeter.isRealUsage, true);
  assert.equal(realMeter.realPromptTokens, 3500);
  assert.equal(realMeter.realCompletionTokens, 500);
  assert.equal(realMeter.totalTokens, 4003);
  assert.equal(realMeter.limitTokens, 200_000);
  assert.equal(realMeter.limitSource, 'auto_model');

  const fallbackMeter = estimateContextUsage({
    sessionMessages: [{ role: 'user', content: 'A'.repeat(300) }],
    lastUsage: null,
    modelId: 'gemini-2.5-pro',
  });
  assert.equal(fallbackMeter.isRealUsage, false);
  assert.equal(fallbackMeter.limitTokens, 1_000_000);
  assert.equal(fallbackMeter.limitSource, 'auto_model');
  // Dynamic base system prompt estimation (not hardcoded 1250) + 300-char user message (~100 tok)
  assert.ok(fallbackMeter.systemTokens > 300);
  assert.ok(fallbackMeter.totalTokens >= fallbackMeter.systemTokens + 100);
});

test('AgentRunner preserves live multimodal image across session media externalization and persists real usage', async () => {
  const pngBuf = await createMinimalPngBuffer({ width: 4, height: 4 });
  const imgDataUrl = `data:image/png;base64,${pngBuf.toString('base64')}`;
  const seenUpstreamMessages = [];
  const persistedLastUsages = [];
  let usageCallbackCount = 0;

  const runner = createAgentRunner({
    apiClient: {
      persistSessionStep: async (_ws, _sid, patch) => {
        if (patch.lastUsage) persistedLastUsages.push(patch.lastUsage);
        // Simulate server externalizing inline dataUrl to lca-media:// ref on disk!
        const nextMsgs = Array.isArray(patch.messages)
          ? patch.messages.map((m) => (Array.isArray(m.content)
              ? {
                  ...m,
                  content: m.content.map((p) => (p.type === 'image_url'
                    ? { ...p, image_url: { url: 'lca-media://m_0123456789abcdef.png' }, mediaId: 'm_0123456789abcdef.png' }
                    : p)),
                }
              : m))
          : undefined;
        return {
          session: {
            ...patch,
            ...(nextMsgs ? { messages: nextMsgs } : {}),
          },
        };
      },
      executeTool: async () => ({ ok: true, output: { entries: [] }, durationMs: 1 }),
    },
    llmDispatcher: {
      runCompletion: async ({ messages }) => {
        seenUpstreamMessages.push(messages);
        return {
          text: '已看到附带图片并完成分析。',
          reasoning: '',
          abortedBySentinel: false,
          usage: { promptTokens: 2100, completionTokens: 150, totalTokens: 2250, source: 'openai' },
        };
      },
    },
    getSettings: () => ({
      channel: CHANNEL_MODES.ST,
      stModelOverride: 'gpt-4o',
      maxSteps: 5,
      permissionMode: PERMISSION_MODES.WORKSPACE_AUTO,
      selectedPresetPromptIds: [],
      activeWorkspaceId: '_sandbox',
    }),
    getActiveCustomProfile: () => null,
    getHealthSnapshot: () => ({ twWorkspace: { installed: false } }),
    listPresetEntriesFn: () => [],
    inspectStContextFn: () => ({ available: true }),
  });

  const session = { id: 's_mm_usage', workspaceId: '_sandbox', title: '写卡对话', messages: [], stepCount: 0, touchedFiles: [] };
  await runner.sendUserMessage(
    session,
    {
      text: '',
      attachments: [{
        kind: 'uploaded_image',
        path: 'hero.png',
        mimeType: 'image/png',
        dataUrl: imgDataUrl,
        byteLength: pngBuf.length,
        tokens: 256,
      }],
    },
    {
      onUsageUpdate: () => { usageCallbackCount += 1; },
    },
  );

  // Even though persistSessionStep externalized dataUrl -> lca-media://, the upstream LLM MUST receive the live dataUrl!
  const userTurn = seenUpstreamMessages[0].find((m) => m.role === 'user');
  assert.ok(Array.isArray(userTurn.content));
  assert.equal(userTurn.content[1].image_url.url, imgDataUrl);
  assert.equal(session.title, '附件: hero.png');
  assert.equal(usageCallbackCount, 1);
  assert.equal(session.lastUsage.totalTokens, 2250);
  assert.ok(persistedLastUsages.some((u) => u.totalTokens === 2250));
});

test('P2-7 read_only permission tier strips mutating tools from prompt/parser, blocks write/edit/run_tw_card in main & subagent, and persists cleanly', async (t) => {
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
      chatCompletionSettings: { chat_completion_source: 'openai', openai_model: 'gpt-4o' },
    }),
  };
  t.after(() => {
    if (prevST === undefined) delete globalThis.SillyTavern;
    else globalThis.SillyTavern = prevST;
    if (prevLS === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevLS;
  });

  // 1. resolveEnabledTools hides write_file / edit_file / run_tw_card under READ_ONLY
  const roTools = resolveEnabledTools({
    allowSubagent: true,
    enableWebSearch: true,
    permissionMode: PERMISSION_MODES.READ_ONLY,
  });
  for (const mut of MUTATING_TOOL_NAMES) {
    assert.ok(!roTools.includes(mut), `READ_ONLY must exclude mutating tool ${mut}`);
  }
  assert.ok(roTools.includes(TOOL_NAMES.LIST_FILES));
  assert.ok(roTools.includes(TOOL_NAMES.READ_FILE));
  assert.ok(roTools.includes(TOOL_NAMES.SEARCH_FILES));
  assert.ok(roTools.includes(TOOL_NAMES.INSPECT_ST_CONTEXT));
  assert.ok(roTools.includes(TOOL_NAMES.SPAWN_SUBAGENT));
  assert.ok(roTools.includes(TOOL_NAMES.WEB_SEARCH));

  // 2. Storage persists and round-trips READ_ONLY via config export/import
  updateSettings({ permissionMode: PERMISSION_MODES.READ_ONLY });
  assert.equal(getSettings().permissionMode, PERMISSION_MODES.READ_ONLY);
  const bundle = exportLocalConfigBundle({ includeSecrets: false });
  updateSettings({ permissionMode: PERMISSION_MODES.WORKSPACE_AUTO });
  importLocalConfigBundle(bundle);
  assert.equal(getSettings().permissionMode, PERMISSION_MODES.READ_ONLY);

  // 3. System prompt clearly declares READ_ONLY boundary and excludes write/edit/run_tw_card schemas
  const msgs = assembleAgentMessages({
    workspaceId: '_sandbox',
    enabledTools: roTools,
    permissionMode: PERMISSION_MODES.READ_ONLY,
    sessionMessages: [{ role: 'user', content: '分析一下卡片结构' }],
  });
  const sysPrompt = msgs.find((m) => m.role === 'system').content;
  assert.ok(sysPrompt.includes('纯只读问答（read_only）'));
  assert.ok(!sysPrompt.includes('- `write_file`'));
  assert.ok(!sysPrompt.includes('- `edit_file`'));
  assert.ok(!sysPrompt.includes('- `run_tw_card`'));

  // 4. AgentRunner in READ_ONLY allows read_file + subagent read, while blocking any hallucinated write_file in both main & subagent!
  const executedTools = [];
  let turnIdx = 0;
  const turns = [
    // Turn 1: main agent tries read_file + hallucinated write_file (write_file rejected by allowedTools parser!)
    [
      PROTOCOL_MARKERS.TOOL_CALL_BEGIN,
      'name: read_file',
      'path: src/description.md',
      PROTOCOL_MARKERS.TOOL_CALL_END,
      PROTOCOL_MARKERS.TOOL_CALL_BEGIN,
      'name: write_file',
      'path: src/description.md',
      '<<<LCA_ARG:content>>>',
      'SHOULD_NOT_WRITE',
      '<<<LCA_END_ARG:content>>>',
      PROTOCOL_MARKERS.TOOL_CALL_END,
      PROTOCOL_MARKERS.WAIT_TOOL_SENTINEL,
    ].join('\n'),
    // Turn 2: main agent spawns a subagent
    [
      PROTOCOL_MARKERS.TOOL_CALL_BEGIN,
      'name: spawn_subagent',
      '<<<LCA_ARG:task>>>',
      '检查设定',
      '<<<LCA_END_ARG:task>>>',
      PROTOCOL_MARKERS.TOOL_CALL_END,
      PROTOCOL_MARKERS.WAIT_TOOL_SENTINEL,
    ].join('\n'),
    // Turn 3 (subagent): tries hallucinated edit_file -> rejected by subagent allowedTools!
    [
      PROTOCOL_MARKERS.TOOL_CALL_BEGIN,
      'name: edit_file',
      'path: src/description.md',
      '<<<LCA_ARG:old_text>>>',
      'a',
      '<<<LCA_END_ARG:old_text>>>',
      '<<<LCA_ARG:new_text>>>',
      'b',
      '<<<LCA_END_ARG:new_text>>>',
      PROTOCOL_MARKERS.TOOL_CALL_END,
      PROTOCOL_MARKERS.WAIT_TOOL_SENTINEL,
    ].join('\n'),
    // Turn 4 (subagent retry after format/permission feedback): completes read-only summary
    '只读检查完毕，未做任何写入。',
    // Turn 5 (main final)
    '已完成纯只读问答分析。',
  ];

  const runner = createAgentRunner({
    apiClient: {
      persistSessionStep: async (_ws, _sid, patch) => ({ session: patch }),
      executeTool: async (_ws, name, args) => {
        executedTools.push({ name, args });
        return { ok: true, output: { path: args.path, content: 'Bio text', start_line: 1, end_line: 1, total_lines: 1 }, durationMs: 2 };
      },
    },
    llmDispatcher: {
      runCompletion: async () => {
        const text = turns[turnIdx++];
        return { text, reasoning: '', abortedBySentinel: text.includes(PROTOCOL_MARKERS.WAIT_TOOL_SENTINEL) };
      },
    },
    getSettings: () => ({
      channel: CHANNEL_MODES.ST,
      maxSteps: 10,
      permissionMode: PERMISSION_MODES.READ_ONLY,
      selectedPresetPromptIds: [],
      activeWorkspaceId: '_sandbox',
    }),
    getActiveCustomProfile: () => null,
    getHealthSnapshot: () => ({ twWorkspace: { installed: false } }),
    listPresetEntriesFn: () => [],
    inspectStContextFn: () => ({ available: true }),
  });

  const session = { id: 's_ro_1', workspaceId: '_sandbox', title: '只读问答', messages: [], stepCount: 0, touchedFiles: [] };
  await runner.sendUserMessage(session, { text: '只读分析一下角色描述' });

  assert.equal(session.status, 'completed');
  assert.deepEqual(executedTools.map((x) => x.name), [TOOL_NAMES.READ_FILE]);
  assert.ok(!executedTools.some((x) => MUTATING_TOOL_NAMES.includes(x.name)), 'Zero mutating tools may execute in READ_ONLY mode');
});

