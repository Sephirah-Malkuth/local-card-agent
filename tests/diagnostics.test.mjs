import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildSseSkeleton,
  createDiagnosticsCollector,
  redactSensitiveText,
  sanitizeUrlToOrigin,
} from '../client/diagnostics.js';
import { createLlmDispatcher } from '../client/llm-dispatcher.js';
import * as apiClient from '../client/api-client.js';
import { CHANNEL_MODES } from '../shared/constants.js';

test('redactSensitiveText permanently strips API keys, Bearer tokens, CSRF tokens, and URL query strings', () => {
  const dirty = [
    'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secret',
    'apiKey=sk-proj-abc1234567890xyz',
    'proxy_password: my_secret_pass',
    'X-CSRF-Token: csrf_99887766',
    'https://user:pass@proxy.example.com/v1/chat?api_key=AIzaSySecretKey1234567890&foo=bar',
  ].join('\n');

  const clean = redactSensitiveText(dirty);
  assert.ok(!clean.includes('eyJhbGciOiJIUzI1NiJ9'));
  assert.ok(!clean.includes('sk-proj-abc1234567890xyz'));
  assert.ok(!clean.includes('my_secret_pass'));
  assert.ok(!clean.includes('csrf_99887766'));
  assert.ok(!clean.includes('user:pass'));
  assert.ok(!clean.includes('AIzaSySecretKey'));
  assert.ok(clean.includes('https://proxy.example.com/v1/chat?[REDACTED_QUERY]'));
  assert.equal(sanitizeUrlToOrigin('https://proxy.example.com:8443/v1?token=abc'), 'https://proxy.example.com:8443');
});

test('buildSseSkeleton preserves JSON structure & discriminators while stripping all generated prose', () => {
  const sampleChunk = {
    id: 'chatcmpl-123',
    object: 'chat.completion.chunk',
    choices: [
      {
        index: 0,
        delta: {
          role: 'assistant',
          content: '机密的角色卡私密剧情正文绝对不能泄露',
        },
        finish_reason: null,
      },
    ],
  };

  const skeleton = buildSseSkeleton(sampleChunk);
  const serialized = JSON.stringify(skeleton);
  assert.ok(!serialized.includes('机密的角色卡'));
  assert.equal(skeleton.object, 'chat.completion.chunk');
  assert.equal(skeleton.choices[0].delta.role, 'assistant');
  assert.equal(skeleton.choices[0].delta.content, '<str:len=18>');
});

test('diagnostics collector enforces ring buffer caps and excludes private preset content & secrets from report', (t) => {
  const prevST = globalThis.SillyTavern;
  const prevLS = globalThis.localStorage;
  const lsMap = new Map();
  lsMap.set('local-card-agent:secrets:v1', JSON.stringify({ version: 1, apiKeys: { p1: 'sk-never-export-me-12345' } }));

  globalThis.localStorage = {
    getItem: (k) => (lsMap.has(k) ? lsMap.get(k) : null),
    setItem: (k, v) => lsMap.set(k, String(v)),
    removeItem: (k) => lsMap.delete(k),
  };
  globalThis.SillyTavern = {
    getContext: () => ({
      mainApi: 'openai',
      extensionSettings: {
        'local-card-agent': {
          channel: 'custom',
          activeCustomProfileId: 'p1',
          customProfiles: [{ id: 'p1', name: 'MyProxy', baseUrl: 'https://my.proxy.test/v1?secret=999', model: 'claude-sonnet' }],
          selectedPresetPromptIds: ['jb_1'],
          customSystemPrompt: 'PRIVATE_CUSTOM_SYSTEM_PROMPT_NEVER_EXPORT',
          enableBuiltinChecklist: true,
          entries: { orb: true, topbar: true, extensionMenu: true },
          windowMode: 'fullscreen',
          permissionMode: 'workspace_auto',
          maxSteps: 25,
        },
      },
      chatCompletionSettings: {
        chat_completion_source: 'openai',
        prompts: [
          {
            identifier: 'jb_1',
            name: '私密破限',
            role: 'system',
            content: 'PRIVATE_JAILBREAK_BODY_DO_NOT_LEAK',
            injection_position: 0,
            enabled: true,
          },
        ],
      },
      extensionPrompts: {
        ext_1: { value: 'PRIVATE_EXT_PROMPT_BODY', role: 0, position: 0, depth: 0 },
      },
      getRequestHeaders: () => ({ 'X-CSRF-Token': 'secret-csrf' }),
    }),
    libs: {
      DOMPurify: { sanitize: (x) => x },
      morphdom: () => {},
    },
  };

  t.after(() => {
    if (prevST === undefined) delete globalThis.SillyTavern;
    else globalThis.SillyTavern = prevST;
    if (prevLS === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevLS;
  });

  const diag = createDiagnosticsCollector();

  // Overfill all 3 ring buffers to verify strict caps (15 / 15 / 30)
  for (let i = 0; i < 25; i += 1) {
    diag.recordRequest({ channel: 'st', endpoint: `/api/test?k=sk-test1234567890&i=${i}`, status: 200, ok: true });
    diag.recordTool({ name: 'read_file', ok: true, durationMs: i });
  }
  for (let i = 0; i < 40; i += 1) {
    diag.recordError('test', new Error(`err ${i} Bearer super_secret_token_999`));
  }
  diag.recordParseFailure({
    errors: ['缺少结束标记'],
    rawSnippet: `PARSE_SNIPPET_MARKER sk-snippetsecret12345 ${'x'.repeat(700)}`,
  });

  assert.equal(diag.getCounts().requests, 15);
  assert.equal(diag.getCounts().tools, 15);
  assert.equal(diag.getCounts().errors, 30);

  // Default report omits parse snippet and leaks ZERO secrets / private content
  const defaultReport = diag.buildReport({
    health: { ok: true, workspacePathDisplay: './data/default-user/local-card-agent', nodeVersion: 'v24' },
    activeView: 'chat',
    includeLastParseSnippet: false,
  });
  const mdDefault = diag.formatMarkdown(defaultReport);

  assert.equal(defaultReport.optionalLastParseFailureSnippet, undefined);
  assert.equal(defaultReport.pipeline.selectedPresetEntriesMeta[0].charLength, 'PRIVATE_JAILBREAK_BODY_DO_NOT_LEAK'.length);
  assert.equal(defaultReport.pipeline.hasCustomSystemPrompt, true);
  assert.equal(defaultReport.pipeline.customSystemPromptLength, 'PRIVATE_CUSTOM_SYSTEM_PROMPT_NEVER_EXPORT'.length);
  assert.equal(defaultReport.pipeline.enableBuiltinChecklist, true);
  assert.equal(defaultReport.pipeline.selectedExtensionPromptMeta, undefined);
  assert.equal(defaultReport.pipeline.customProfileSummary.origin, 'https://my.proxy.test');
  assert.ok(!mdDefault.includes('PRIVATE_JAILBREAK_BODY_DO_NOT_LEAK'));
  assert.ok(!mdDefault.includes('PRIVATE_CUSTOM_SYSTEM_PROMPT_NEVER_EXPORT'));
  assert.ok(!mdDefault.includes('PRIVATE_EXT_PROMPT_BODY'));
  assert.ok(!mdDefault.includes('sk-never-export-me-12345'));
  assert.ok(!mdDefault.includes('super_secret_token_999'));
  assert.ok(!mdDefault.includes('PARSE_SNIPPET_MARKER'));
  assert.ok(mdDefault.includes('./data/default-user/local-card-agent'));

  // Opt-in parse snippet is capped <= 500 chars and redacted
  const optInReport = diag.buildReport({ includeLastParseSnippet: true });
  assert.ok(optInReport.optionalLastParseFailureSnippet.includes('PARSE_SNIPPET_MARKER'));
  assert.ok(!optInReport.optionalLastParseFailureSnippet.includes('sk-snippetsecret12345'));
  assert.ok(optInReport.optionalLastParseFailureSnippet.length <= 500);
});

test('llm-dispatcher records content-free SSE frame skeletons into diagnostics', async (t) => {
  const prevST = globalThis.SillyTavern;
  t.after(() => {
    if (prevST === undefined) delete globalThis.SillyTavern;
    else globalThis.SillyTavern = prevST;
  });

  globalThis.SillyTavern = {
    getContext: () => ({
      mainApi: 'openai',
      getRequestHeaders: () => ({}),
      chatCompletionSettings: { chat_completion_source: 'openai', openai_model: 'gpt-4o' },
    }),
  };

  const diag = createDiagnosticsCollector();
  const encoder = new TextEncoder();
  const mockFetch = async () => new Response(
    new ReadableStream({
      start(ctrl) {
        ctrl.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: '绝密剧情回复内容' } }] })}\n\n`));
        ctrl.enqueue(encoder.encode('data: [DONE]\n\n'));
        ctrl.close();
      },
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );

  const dispatcher = createLlmDispatcher({ fetchImpl: mockFetch, diagnostics: diag });
  await dispatcher.runCompletion({
    channel: CHANNEL_MODES.ST,
    messages: [{ role: 'user', content: 'hi' }],
  });

  const report = diag.buildReport();
  assert.equal(report.recentRequests.length, 1);
  assert.equal(report.recentRequests[0].ok, true);
  assert.equal(report.recentRequests[0].model, 'gpt-4o');
  assert.equal(report.recentRequests[0].streamChars, 8);
  assert.equal(report.recentRequests[0].chunkCount, 1);
  assert.equal(report.recentRequests[0].sseFrames.length, 1);
  const serialized = JSON.stringify(report.recentRequests[0]);
  assert.ok(!serialized.includes('绝密剧情回复内容'));
  assert.ok(serialized.includes('<str:len=8>'));
});

test('diagnostics captures real plugin-api failures (TW 502, apply 409, export 400) & pipeline metadata without leaking secrets', async (t) => {
  const prevST = globalThis.SillyTavern;
  const prevFetch = globalThis.fetch;
  const diag = createDiagnosticsCollector();
  apiClient.setApiDiagnosticsSink(diag);
  t.after(() => {
    apiClient.setApiDiagnosticsSink(null);
    if (prevST === undefined) delete globalThis.SillyTavern;
    else globalThis.SillyTavern = prevST;
    globalThis.fetch = prevFetch;
  });

  globalThis.SillyTavern = {
    getContext: () => ({
      mainApi: 'openai',
      getRequestHeaders: () => ({ 'X-CSRF-Token': 'csrf-secret-999' }),
      chatCompletionSettings: {
        chat_completion_source: 'claude',
        claude_model: 'claude-opus-4-7',
        show_thoughts: true,
      },
    }),
  };

  globalThis.fetch = async (url) => {
    if (String(url).includes('/tw/pull')) {
      return new Response(
        JSON.stringify({ ok: false, code: 'TW_FETCH_FAILED', error: '拉取官方 TW 失败 Bearer secret_leak_abc' }),
        { status: 502, headers: { 'content-type': 'application/json' } },
      );
    }
    if (String(url).includes('/export?format=png')) {
      return new Response(
        JSON.stringify({ ok: false, code: 'CARD_VALIDATION_FAILED', error: '缺少必填字段 name' }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(
      JSON.stringify({ ok: false, code: 'ST_CONFLICT', error: '检测到酒馆外部修改冲突' }),
      { status: 409, headers: { 'content-type': 'application/json' } },
    );
  };

  await assert.rejects(() => apiClient.pullTw());
  await assert.rejects(() => apiClient.applyCardToSt('ws1'));
  await assert.rejects(() => apiClient.downloadCardExport('ws1', 'png'));

  const report = diag.buildReport({
    health: {
      ok: true,
      nodePngFallbackAvailable: true,
      ssrfPolicy: { mode: 'allow_private', allowlistCount: 0 },
    },
    activeView: 'diff',
  });
  const md = diag.formatMarkdown(report);

  assert.equal(report.recentRequests.length, 3);
  assert.deepEqual(
    report.recentRequests.map((r) => ({ status: r.status, code: r.code })),
    [
      { status: 502, code: 'TW_FETCH_FAILED' },
      { status: 409, code: 'ST_CONFLICT' },
      { status: 400, code: 'CARD_VALIDATION_FAILED' },
    ],
  );
  assert.equal(report.recentErrors.length, 3);
  assert.equal(report.recentErrors[0].code, 'TW_FETCH_FAILED');
  assert.equal(report.recentErrors[0].status, 502);
  assert.equal(report.backendHealth.nodePngFallbackAvailable, true);
  assert.equal(report.backendHealth.ssrfPolicy.mode, 'allow_private');
  assert.equal(report.pipeline.stActiveModel, 'claude-opus-4-7');
  assert.equal(report.pipeline.stShowThoughts, true);
  assert.ok(!md.includes('secret_leak_abc'), 'Must redact Bearer secret even inside backend error message');
  assert.ok(!md.includes('csrf-secret-999'), 'Must never include CSRF token');
  assert.ok(md.includes('TW_FETCH_FAILED') && md.includes('CARD_VALIDATION_FAILED') && md.includes('ST_CONFLICT'));
});
