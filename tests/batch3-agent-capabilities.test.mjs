import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';

import {
  CHANNEL_MODES,
  DEFAULT_LIMITS,
  PERMISSION_MODES,
  SUBAGENT_MODES,
  TOOL_NAMES,
  resolveEnabledTools,
} from '../shared/constants.js';
import { PROTOCOL_MARKERS, formatToolResultsMessage } from '../shared/tool-protocol.js';
import { estimateContextUsage } from '../client/context-meter.js';
import {
  buildRegexWorkerSource,
  parseRegexInput,
  runRegexInSandboxWorker,
} from '../client/regex-tester.js';
import {
  buildDeterministicCompactionSummary,
  foldToolResultsView,
  isContextLengthExceededError,
  selectCompactionSplit,
} from '../client/context-compactor.js';
import { createAgentRunner } from '../client/agent-runner.js';
import * as serverPlugin from '../server/index.mjs';

function makeSimulatedBlobWorkerEnv({ delayMs = 0, hangForever = false } = {}) {
  const blobRegistry = new Map();
  let seq = 0;
  const stats = { created: 0, terminated: 0, revoked: 0 };

  class FakeBlob {
    constructor(parts) {
      this.text = parts.map(String).join('');
    }
  }

  const FakeURL = {
    createObjectURL(blob) {
      seq += 1;
      const url = `blob:lca-test-${seq}`;
      blobRegistry.set(url, blob.text);
      return url;
    },
    revokeObjectURL(url) {
      if (blobRegistry.delete(url)) {
        stats.revoked += 1;
      }
    },
  };

  class FakeWorker {
    constructor(blobUrl) {
      stats.created += 1;
      this.source = blobRegistry.get(blobUrl) || '';
      this.terminated = false;
      this.onmessage = null;
      this.onerror = null;
      this._timers = [];
    }

    postMessage(data) {
      if (this.terminated || hangForever) return;
      const run = () => {
        if (this.terminated) return;
        const selfObj = {
          onmessage: null,
          postMessage: (out) => {
            if (!this.terminated && typeof this.onmessage === 'function') {
              this.onmessage({ data: out });
            }
          },
        };
        try {
          vm.runInNewContext(this.source, { self: selfObj, Date, RegExp, String, Number, Math });
          if (typeof selfObj.onmessage === 'function') {
            selfObj.onmessage({ data });
          }
        } catch (err) {
          if (!this.terminated && typeof this.onerror === 'function') {
            this.onerror({ message: err.message, error: err });
          }
        }
      };
      const t = setTimeout(run, delayMs);
      this._timers.push(t);
    }

    terminate() {
      if (!this.terminated) {
        this.terminated = true;
        stats.terminated += 1;
        for (const t of this._timers) clearTimeout(t);
        this._timers = [];
      }
    }
  }

  return { WorkerCtor: FakeWorker, BlobCtor: FakeBlob, URLCtor: FakeURL, stats };
}

function createMockRouter() {
  const stack = [];
  const register = (method, routePath, handler) => stack.push({ method, routePath, handler });
  const router = {
    use(fn) { stack.push({ method: 'USE', routePath: null, handler: fn }); },
    get(p, fn) { register('GET', p, fn); },
    post(p, fn) { register('POST', p, fn); },
    patch(p, fn) { register('PATCH', p, fn); },
    delete(p, fn) { register('DELETE', p, fn); },
  };
  function matchRoute(pattern, pathname) {
    const pParts = pattern.split('/').filter(Boolean);
    const aParts = pathname.split('/').filter(Boolean);
    if (pParts.length !== aParts.length) return null;
    const params = {};
    for (let i = 0; i < pParts.length; i += 1) {
      if (pParts[i].startsWith(':')) params[pParts[i].slice(1)] = decodeURIComponent(aParts[i]);
      else if (pParts[i] !== aParts[i]) return null;
    }
    return params;
  }
  async function dispatch({ method = 'GET', url = '/', body = undefined, user = undefined, headers = {} }) {
    const parsedUrl = new URL(url, 'http://localhost');
    const req = Object.assign(new EventEmitter(), {
      method,
      url,
      headers,
      query: Object.fromEntries(parsedUrl.searchParams.entries()),
      params: {},
      body,
      user,
    });
    let resolveDone;
    const donePromise = new Promise((r) => { resolveDone = r; });
    const res = {
      statusCode: 200,
      headers: {},
      headersSent: false,
      writableEnded: false,
      jsonBody: null,
      status(code) { this.statusCode = code; return this; },
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
      json(obj) { this.headersSent = true; this.jsonBody = obj; this.writableEnded = true; resolveDone(this); return this; },
      end() { this.headersSent = true; this.writableEnded = true; resolveDone(this); return this; },
    };
    let idx = 0;
    const runNext = async (err) => {
      while (idx < stack.length) {
        const layer = stack[idx++];
        if (err) {
          if (layer.method === 'USE' && layer.handler.length === 4) {
            await layer.handler(err, req, res, (nextErr) => runNext(nextErr));
            return;
          }
          continue;
        }
        if (layer.method === 'USE') {
          if (layer.handler.length === 4) continue;
          let nextCalled = false;
          let nextErr;
          await layer.handler(req, res, (e) => { nextCalled = true; nextErr = e; });
          if (!nextCalled) return;
          if (nextErr) { await runNext(nextErr); return; }
          continue;
        }
        if (layer.method === method) {
          const params = matchRoute(layer.routePath, parsedUrl.pathname);
          if (params) {
            req.params = params;
            let nextErr;
            await layer.handler(req, res, (e) => { nextErr = e; });
            if (nextErr) await runNext(nextErr);
            return;
          }
        }
      }
      if (!res.writableEnded) res.status(404).json({ ok: false, error: 'Not found' });
    };
    await runNext();
    return donePromise;
  }
  return { router, dispatch };
}

test('#7 dynamic system prompt token estimation reacts to permissionMode, webSearch, and subagent pool', () => {
  const ro = estimateContextUsage({
    settings: {
      permissionMode: PERMISSION_MODES.READ_ONLY,
      webSearch: { enabled: false, endpointUrl: '' },
      subagent: { mode: SUBAGENT_MODES.FOLLOW_MAIN, pool: [] },
      customProfiles: [],
      selectedPresetPromptIds: [],
    },
  });
  const auto = estimateContextUsage({
    settings: {
      permissionMode: PERMISSION_MODES.WORKSPACE_AUTO,
      webSearch: { enabled: false, endpointUrl: '' },
      subagent: { mode: SUBAGENT_MODES.FOLLOW_MAIN, pool: [] },
      customProfiles: [],
      selectedPresetPromptIds: [],
    },
  });
  const full = estimateContextUsage({
    settings: {
      permissionMode: PERMISSION_MODES.WORKSPACE_AUTO,
      webSearch: { enabled: true, endpointUrl: 'https://search.example.com/api' },
      subagent: {
        mode: SUBAGENT_MODES.MODEL_POOL,
        pool: [
          { profileId: 'p1', specialty: '超长特长说明：擅长精写世界书与剧情开场白' },
          { profileId: 'p2', specialty: '超长特长说明：擅长极速检查 HTML/CSS/正则逻辑' },
        ],
      },
      customProfiles: [
        { id: 'p1', name: 'ProseModel', model: 'claude-sonnet-4-5', baseUrl: 'https://a.test/v1' },
        { id: 'p2', name: 'FastModel', model: 'gemini-2.5-flash', baseUrl: 'https://b.test/v1' },
      ],
      selectedPresetPromptIds: [],
    },
  });

  assert.ok(ro.systemTokens < auto.systemTokens, `read_only (${ro.systemTokens}) should be smaller than workspace_auto (${auto.systemTokens})`);
  assert.ok(auto.systemTokens < full.systemTokens, `workspace_auto (${auto.systemTokens}) should be smaller than webSearch+pool (${full.systemTokens})`);
  assert.notEqual(auto.systemTokens, 1250);
});

test('#6 test_regex sandbox Worker parses ST literals, defends zero-width loops, enforces hard timeout, AbortSignal, and NEVER falls back to main thread on CSP block', async () => {
  // 0. test_regex is read-only (present even in read_only permissionMode)
  const roTools = resolveEnabledTools({ permissionMode: PERMISSION_MODES.READ_ONLY });
  assert.ok(roTools.includes(TOOL_NAMES.TEST_REGEX));

  // 1. Parser checks
  assert.deepEqual(parseRegexInput('/<hp>(\\d+)<\\/hp>/gi'), {
    ok: true,
    pattern: '<hp>(\\d+)<\\/hp>',
    flags: 'gi',
  });
  assert.equal(parseRegexInput('/abc/gz').code, 'INVALID_REGEX_FLAGS');
  assert.equal(parseRegexInput('/abc/gg').code, 'INVALID_REGEX_FLAGS');
  assert.equal(parseRegexInput('/[unclosed/g').code, 'INVALID_REGEX_SYNTAX');

  // 2. Normal match & replace inside simulated Worker
  const envOk = makeSimulatedBlobWorkerEnv();
  const res1 = await runRegexInSandboxWorker({
    find_regex: '/<stat name="([^"]+)">(\\d+)<\\/stat>/g',
    replace_string: '[$1=$2]',
    sample_text: 'A <stat name="HP">80</stat> and <stat name="MP">45</stat>',
  }, envOk);
  assert.equal(res1.ok, true);
  assert.equal(res1.match_count, 2);
  assert.equal(res1.changed, true);
  assert.equal(res1.replaced_text, 'A [HP=80] and [MP=45]');
  assert.deepEqual(res1.matches[0].groups, ['HP', '80']);
  assert.equal(envOk.stats.terminated, 1);
  assert.equal(envOk.stats.revoked, 1);

  // 3. Zero-width match (`/.*/g` and `/^/gm`) finishes cleanly without infinite loop
  const zwRes = await runRegexInSandboxWorker({
    find_regex: '/^/gm',
    replace_string: '> ',
    sample_text: 'line1\nline2',
  }, makeSimulatedBlobWorkerEnv());
  assert.equal(zwRes.ok, true);
  assert.equal(zwRes.match_count, 2);
  assert.equal(zwRes.replaced_text, '> line1\n> line2');

  // 4. Hard timeout terminates hanging Worker and revokes Blob URL
  const hangEnv = makeSimulatedBlobWorkerEnv({ hangForever: true });
  const timeoutRes = await runRegexInSandboxWorker({
    find_regex: '/(a+)+$/',
    sample_text: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaa!',
  }, { ...hangEnv, timeoutMs: 40 });
  assert.equal(timeoutRes.ok, false);
  assert.equal(timeoutRes.code, 'REGEX_TIMEOUT');
  assert.equal(hangEnv.stats.terminated, 1);
  assert.equal(hangEnv.stats.revoked, 1);

  // 5. External AbortSignal immediately kills Worker and throws AbortError
  const abortEnv = makeSimulatedBlobWorkerEnv({ hangForever: true });
  const ctrl = new AbortController();
  const abortPromise = runRegexInSandboxWorker({
    find_regex: '/abc/g',
    sample_text: 'abc',
  }, { ...abortEnv, timeoutMs: 5000, signal: ctrl.signal });
  setTimeout(() => ctrl.abort('USER_STOP'), 15);
  await assert.rejects(() => abortPromise, (err) => err.name === 'AbortError');
  assert.equal(abortEnv.stats.terminated, 1);
  assert.equal(abortEnv.stats.revoked, 1);

  // 6. CSP blocks Worker creation -> MUST return WORKER_UNAVAILABLE (NEVER run regex on main thread!)
  const cspRes = await runRegexInSandboxWorker({
    find_regex: '/hello/g',
    replace_string: 'world',
    sample_text: 'hello',
  }, {
    WorkerCtor: class BlockedWorker {
      constructor() {
        throw new Error('Blocked by Content-Security-Policy worker-src');
      }
    },
    BlobCtor: makeSimulatedBlobWorkerEnv().BlobCtor,
    URLCtor: makeSimulatedBlobWorkerEnv().URLCtor,
  });
  assert.equal(cspRes.ok, false);
  assert.equal(cspRes.code, 'WORKER_UNAVAILABLE');

  // 7. Sample > 100KB rejected before spawning Worker
  const bigRes = await runRegexInSandboxWorker({
    find_regex: '/a/g',
    sample_text: 'a'.repeat(DEFAULT_LIMITS.REGEX_TEST_MAX_SAMPLE_BYTES + 10),
  }, makeSimulatedBlobWorkerEnv());
  assert.equal(bigRes.ok, false);
  assert.equal(bigRes.code, 'SAMPLE_TOO_LARGE');

  // 8. End-to-end inside AgentRunner in read_only mode
  let turn = 0;
  let capturedToolResult = '';
  const runner = createAgentRunner({
    apiClient: { persistSessionStep: async () => ({ ok: true }) },
    llmDispatcher: {
      async runCompletion({ messages }) {
        turn += 1;
        if (turn === 1) {
          return {
            text: [
              PROTOCOL_MARKERS.TOOL_CALL_BEGIN,
              'name: test_regex',
              'find_regex: /foo/g',
              '<<<LCA_ARG:replace_string>>>',
              'bar',
              '<<<LCA_END_ARG:replace_string>>>',
              '<<<LCA_ARG:sample_text>>>',
              'foo baz foo',
              '<<<LCA_END_ARG:sample_text>>>',
              PROTOCOL_MARKERS.TOOL_CALL_END,
              PROTOCOL_MARKERS.WAIT_TOOL_SENTINEL,
            ].join('\n'),
            abortedBySentinel: true,
          };
        }
        capturedToolResult = messages[messages.length - 1].content;
        return { text: '正则替换验证通过。', abortedBySentinel: false };
      },
    },
    runRegexTestFn: (args, opts) => runRegexInSandboxWorker(args, { ...opts, ...makeSimulatedBlobWorkerEnv() }),
    getSettings: () => ({
      channel: CHANNEL_MODES.ST,
      permissionMode: PERMISSION_MODES.READ_ONLY,
      maxSteps: 5,
      webSearch: { enabled: false, endpointUrl: '' },
      selectedPresetPromptIds: [],
    }),
    getActiveCustomProfile: () => null,
    getHealthSnapshot: () => ({ twWorkspace: { installed: false } }),
    listPresetEntriesFn: () => [],
  });
  const sess = { id: 's_rx_ro', workspaceId: '_sandbox', messages: [], steps: [], touchedFiles: [] };
  await runner.sendUserMessage(sess, { text: '测一下正则' });
  assert.ok(capturedToolResult.includes('bar baz bar'));
  assert.ok(buildRegexWorkerSource().includes('self.onmessage'));
});

test('#5 Layer-1 zero-token folding, Layer-2 archival route + cleanup, and overflow deterministic fallback', async (t) => {
  // 1. Layer 1 non-destructive folding
  const hugeReadOutput = JSON.stringify({
    scope: 'card',
    path: 'src/description.md',
    start_line: 1,
    end_line: 200,
    content: '长角色设定内容。'.repeat(200),
  });
  const smallWriteOutput = JSON.stringify({ ok: true, path: 'src/description.md', touched_file: 'src/description.md' });
  const originalMsgs = [
    { role: 'user', content: '先读描述文件', meta: { kind: 'user_input' } },
    { role: 'assistant', content: '好的', meta: { kind: 'tool_turn' } },
    {
      role: 'user',
      content: formatToolResultsMessage([
        { id: 'c1', name: TOOL_NAMES.READ_FILE, ok: true, output: hugeReadOutput },
        { id: 'c2', name: TOOL_NAMES.WRITE_FILE, ok: true, output: smallWriteOutput },
      ]),
      meta: { kind: 'tool_result' },
    },
    // Recent 6 messages (must NOT be folded)
    { role: 'assistant', content: '已读完', meta: { kind: 'final' } },
    { role: 'user', content: '继续1', meta: { kind: 'user_input' } },
    { role: 'assistant', content: '好的1', meta: { kind: 'final' } },
    { role: 'user', content: '继续2', meta: { kind: 'user_input' } },
    { role: 'assistant', content: '好的2', meta: { kind: 'final' } },
    {
      role: 'user',
      content: formatToolResultsMessage([{ id: 'c9', name: TOOL_NAMES.READ_FILE, ok: true, output: hugeReadOutput }]),
      meta: { kind: 'tool_result' },
    },
  ];

  const snapBefore = originalMsgs[2].content;
  const folded = foldToolResultsView(originalMsgs, { keepRecent: 6, minBlockChars: 600 });
  assert.equal(folded.foldedCount, 1);
  assert.ok(folded.savedChars > 1000);
  assert.ok(folded.messages[2].content.includes('已自动折叠早期只读输出'));
  assert.ok(folded.messages[2].content.includes('src/description.md'));
  // Original message array MUST remain untouched (non-destructive)
  assert.equal(originalMsgs[2].content, snapBefore);
  // Recent message inside keepRecent MUST remain untouched
  assert.equal(folded.messages[8].content, originalMsgs[8].content);

  // 2. Backend POST /sessions/:sessionId/archive isolates archives from session listing & cleans up on delete
  const mock = createMockRouter();
  await serverPlugin.init(mock.router);
  t.after(() => serverPlugin.exit());
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'lca-archive-'));
  t.after(() => fs.rm(tmpBase, { recursive: true, force: true }));
  const userA = { profile: { handle: 'alice' }, directories: { root: path.join(tmpBase, 'alice') } };
  await fs.mkdir(userA.directories.root, { recursive: true });

  const created = await mock.dispatch({ method: 'POST', url: '/sessions', user: userA, body: { title: '长会话压缩' } });
  const sid = created.jsonBody.session.id;

  const archRes = await mock.dispatch({
    method: 'POST',
    url: `/sessions/${sid}/archive`,
    user: userA,
    body: {
      archivedMessages: [
        { role: 'user', content: '早期问题 1' },
        { role: 'assistant', content: '早期回答 1' },
      ],
      keptMessages: [
        { role: 'user', content: '【摘要】已完成前期设定', meta: { kind: 'compaction_summary', archivedCount: 2, compactionMode: 'llm' } },
        { role: 'user', content: '最新问题', meta: { kind: 'user_input' } },
      ],
      reason: 'threshold_85',
      savedTokens: 1200,
    },
  });
  assert.equal(archRes.statusCode, 200);
  assert.equal(archRes.jsonBody.archivedCount, 2);
  assert.ok(archRes.jsonBody.archiveFile.startsWith(`${sid}.archive.`));
  assert.equal(archRes.jsonBody.session.compactionHistory.length, 1);
  assert.equal(archRes.jsonBody.session.messages[0].meta.archiveFile, archRes.jsonBody.archiveFile);

  // Session listing MUST NOT treat `.archive.` files as standalone sessions
  const listRes = await mock.dispatch({ method: 'GET', url: '/sessions', user: userA });
  assert.equal(listRes.jsonBody.sessions.length, 1);

  // Delete session MUST also delete `.archive.` files
  const delRes = await mock.dispatch({ method: 'DELETE', url: `/sessions/${sid}`, user: userA });
  assert.equal(delRes.statusCode, 200);
  const sessFilesLeft = await fs.readdir(path.join(tmpBase, 'alice', 'local-card-agent', 'cards', '_sandbox', '.sessions'));
  assert.equal(sessFilesLeft.filter((f) => f.includes(sid)).length, 0);

  // 3. AgentRunner Layer-2 compaction triggered on upstream context_length_exceeded -> deterministic fallback -> succeeds!
  assert.equal(isContextLengthExceededError(new Error('maximum context length exceeded')), true);
  assert.equal(isContextLengthExceededError(new Error('network timeout')), false);

  const historyMsgs = [];
  for (let i = 1; i <= 10; i += 1) {
    historyMsgs.push({ role: 'user', content: `轮次 ${i} 需求：修改角色设定段落 ${i}`, meta: { kind: 'user_input' } });
    historyMsgs.push({ role: 'assistant', content: `轮次 ${i} 已完成修改。`, meta: { kind: 'final' } });
  }
  const split = selectCompactionSplit(historyMsgs, { keepRecent: 6 });
  assert.equal(split.canCompact, true);
  const detSummary = buildDeterministicCompactionSummary({
    archivedMessages: split.toArchive,
    touchedFiles: ['src/description.md'],
  });
  assert.ok(detSummary.includes('src/description.md'));

  let archiveCalled = 0;
  let llmCalls = 0;
  const compactEvents = [];
  const runner = createAgentRunner({
    apiClient: {
      persistSessionStep: async () => ({ ok: true }),
      archiveSessionMessages: async (_ws, _sid, payload) => {
        archiveCalled += 1;
        return {
          ok: true,
          archiveFile: 's_long.archive.123.json',
          archivedCount: payload.archivedMessages.length,
          session: {
            messages: payload.keptMessages,
            lastUsage: null,
          },
        };
      },
    },
    llmDispatcher: {
      async runCompletion({ messages }) {
        llmCalls += 1;
        if (llmCalls === 1) {
          throw new Error('This model maximum context length is 32768 tokens (context_length_exceeded)');
        }
        // Second call must have the compacted summary message and far fewer history messages
        assert.ok(messages.some((m) => typeof m.content === 'string' && m.content.includes('早期会话自动归档摘要')));
        return { text: '上下文自动压缩后已顺利完成本轮任务。', abortedBySentinel: false };
      },
    },
    getSettings: () => ({
      channel: CHANNEL_MODES.ST,
      contextWindowAuto: false,
      contextWindowTokens: 200_000, // Keep below 85% so we specifically test the upstream overflow recovery path!
      permissionMode: PERMISSION_MODES.WORKSPACE_AUTO,
      maxSteps: 5,
      webSearch: { enabled: false, endpointUrl: '' },
      selectedPresetPromptIds: [],
    }),
    getActiveCustomProfile: () => null,
    getHealthSnapshot: () => ({ twWorkspace: { installed: false } }),
    listPresetEntriesFn: () => [],
  });

  const longSession = {
    id: 's_long',
    workspaceId: '_sandbox',
    messages: historyMsgs,
    steps: [],
    touchedFiles: ['src/description.md'],
  };
  await runner.sendUserMessage(longSession, { text: '继续完善开场白' }, {
    onContextCompacted: (ev) => compactEvents.push(ev),
  });

  assert.equal(archiveCalled, 1);
  assert.equal(llmCalls, 2);
  assert.equal(compactEvents.length, 1);
  assert.equal(compactEvents[0].layer, 2);
  assert.equal(compactEvents[0].mode, 'deterministic');
  assert.equal(longSession.messages[longSession.messages.length - 1].content, '上下文自动压缩后已顺利完成本轮任务。');

  // 4. Layer-2 proactive LLM summary at >=85% threshold (single compaction per run)
  const historyMsgs2 = [];
  for (let i = 1; i <= 10; i += 1) {
    historyMsgs2.push({ role: 'user', content: `需求 ${i}: ${'详细背景设定'.repeat(40)}`, meta: { kind: 'user_input' } });
    historyMsgs2.push({ role: 'assistant', content: `回复 ${i}: ${'已完成更新'.repeat(40)}`, meta: { kind: 'final' } });
  }
  const events85 = [];
  let summaryCalls = 0;
  const runner85 = createAgentRunner({
    apiClient: {
      persistSessionStep: async () => ({ ok: true }),
      archiveSessionMessages: async (_ws, _sid, payload) => ({
        ok: true,
        archiveFile: 's_85.archive.999.json',
        archivedCount: payload.archivedMessages.length,
        session: { messages: payload.keptMessages, lastUsage: null },
      }),
    },
    llmDispatcher: {
      async runCompletion({ messages }) {
        if (messages[0]?.content?.includes('上下文压缩助手')) {
          summaryCalls += 1;
          return { text: '1. 核心目标：完善角色设定\n2. 已改文件：src/description.md\n3. 关键设定：保持冷静人设\n4. 待办：补全备用开场白', abortedBySentinel: false };
        }
        return { text: '已基于智能摘要继续完成任务。', abortedBySentinel: false };
      },
    },
    getSettings: () => ({
      channel: CHANNEL_MODES.ST,
      contextWindowAuto: false,
      contextWindowTokens: 4096, // Trigger >=85% threshold with persisted lastUsage
      permissionMode: PERMISSION_MODES.WORKSPACE_AUTO,
      maxSteps: 5,
      webSearch: { enabled: false, endpointUrl: '' },
      selectedPresetPromptIds: [],
    }),
    getActiveCustomProfile: () => null,
    getHealthSnapshot: () => ({ twWorkspace: { installed: false } }),
    listPresetEntriesFn: () => [],
  });

  const sess85 = {
    id: 's_85',
    workspaceId: '_sandbox',
    messages: historyMsgs2,
    steps: [],
    touchedFiles: ['src/description.md'],
    lastUsage: { promptTokens: 3200, completionTokens: 500, totalTokens: 3700, source: 'openai', messageCount: 20 },
  };
  await runner85.sendUserMessage(sess85, { text: '继续写备用开场白' }, {
    onContextCompacted: (ev) => events85.push(ev),
  });
  assert.equal(summaryCalls, 1);
  assert.ok(events85.some((e) => e.layer === 2 && e.mode === 'llm'));
  assert.equal(sess85.messages[0].meta.kind, 'compaction_summary');
  assert.equal(sess85.messages[sess85.messages.length - 1].content, '已基于智能摘要继续完成任务。');
});
