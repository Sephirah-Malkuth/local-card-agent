import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import {
  CHANNEL_MODES,
  DEFAULT_LIMITS,
  PERMISSION_MODES,
  STORAGE_KEYS,
  SUBAGENT_MODES,
  TOOL_NAMES,
} from '../shared/constants.js';
import { PROTOCOL_MARKERS } from '../shared/tool-protocol.js';
import { createFrontendInspector } from '../client/frontend-inspector.js';
import { createAgentRunner, resolveSubagentTarget } from '../client/agent-runner.js';
import { createLlmDispatcher } from '../client/llm-dispatcher.js';
import { readMvuVariablesSnapshot, refreshStCachesAfterApply } from '../client/st-bridge.js';
import {
  getSettings,
  getWebSearchApiKey,
  setWebSearchApiKey,
  updateSettings,
} from '../client/storage.js';
import { executeWebSearchProxy } from '../server/web-search.mjs';

function makeFakeLocalStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    _raw: map,
  };
}

test('frontend-inspector captures errors in 30-entry ring buffer without idle DOM access and runs read-only on-demand viewport snapshot', () => {
  const inspector = createFrontendInspector({ maxErrors: 30 });

  // Push 35 errors -> ring buffer must cap at 30 and redact API keys
  for (let i = 1; i <= 35; i += 1) {
    inspector.pushError({
      source: 'window.error',
      message: `Err #${i} Bearer sk-secret-token-1234567890 https://api.example.com/v1?api_key=LEAK`,
    });
  }
  const buffered = inspector.getBufferedErrors();
  assert.equal(buffered.length, 30);
  assert.ok(buffered[0].message.includes('Err #6'));
  assert.ok(!buffered[0].message.includes('sk-secret-token-1234567890'));
  assert.ok(!buffered[0].message.includes('api_key=LEAK'));

  // Mock minimal read-only DOM with 4 floors (inspector must scan at most 3!)
  const makeFloor = (mesid, { overflow = false, brokenImg = false, zeroIframe = false } = {}) => ({
    getAttribute: (k) => (k === 'mesid' ? String(mesid) : null),
    getBoundingClientRect: () => ({ top: 100, bottom: 260, width: 360, height: 160 }),
    querySelector: (sel) => (sel === '.mes_text' ? {
      clientWidth: 340,
      scrollWidth: overflow ? 480 : 340,
      querySelectorAll: (q) => {
        if (q === 'img') {
          return brokenImg ? [{ complete: true, naturalWidth: 0, getAttribute: (a) => (a === 'src' ? '/broken.png' : 'alt') }] : [];
        }
        if (q === 'iframe') {
          return zeroIframe ? [{
            clientWidth: 340,
            clientHeight: 0,
            getBoundingClientRect: () => ({ width: 340, height: 0 }),
            contentDocument: { body: { textContent: '', children: [], clientWidth: 340, scrollWidth: 340 } },
          }] : [];
        }
        return [];
      },
    } : null),
  });

  const fakeDoc = {
    getElementById: (id) => (id === 'chat' ? {
      querySelectorAll: () => [
        makeFloor(0),
        makeFloor(1, { overflow: true }),
        makeFloor(2, { brokenImg: true }),
        makeFloor(3, { zeroIframe: true }),
      ],
    } : null),
  };

  const snap = inspector.inspectViewportOnDemand({
    doc: fakeDoc,
    win: { innerWidth: 360, innerHeight: 650 },
    maxFloors: 3,
  });

  assert.equal(snap.ok, true);
  assert.deepEqual(snap.scannedFloors, ['1', '2', '3']);
  assert.equal(snap.layoutIssues.length, 1);
  assert.equal(snap.brokenImages.length, 1);
  assert.equal(snap.iframes.length, 1);
  assert.ok(snap.iframes[0].issues.includes('iframe_zero_size'));
  assert.ok(snap.iframes[0].issues.includes('iframe_empty_body'));
  assert.ok(snap.summaryMarkdown.includes('布局溢出'));
});

test('sub-agent 3-mode routing resolves follow_main / fixed_profile / model_pool and enforces HARD depth=1 cap & AbortController propagation', async () => {
  const profilesById = {
    prof_fast: { id: 'prof_fast', name: 'FastModel', baseUrl: 'https://fast.example/v1', model: 'fast-mini', apiKey: 'sk-fast-1234', params: {} },
    prof_prose: { id: 'prof_prose', name: 'ProseModel', baseUrl: 'https://prose.example/v1', model: 'prose-max', apiKey: 'sk-prose-5678', params: {} },
  };

  // Unit check for 3 modes
  const follow = resolveSubagentTarget({
    settings: { subagent: { mode: SUBAGENT_MODES.FOLLOW_MAIN } },
    mainChannel: CHANNEL_MODES.ST,
    mainCustomProfile: null,
    getCustomProfileFn: (id) => profilesById[id],
  });
  assert.equal(follow.channel, CHANNEL_MODES.ST);

  const fixed = resolveSubagentTarget({
    settings: { subagent: { mode: SUBAGENT_MODES.FIXED_PROFILE, fixedProfileId: 'prof_fast' } },
    mainChannel: CHANNEL_MODES.ST,
    mainCustomProfile: null,
    getCustomProfileFn: (id) => profilesById[id],
  });
  assert.equal(fixed.channel, CHANNEL_MODES.CUSTOM);
  assert.equal(fixed.profile.model, 'fast-mini');

  const pooled = resolveSubagentTarget({
    settings: {
      subagent: {
        mode: SUBAGENT_MODES.MODEL_POOL,
        pool: [
          { profileId: 'prof_fast', specialty: '检索校验' },
          { profileId: 'prof_prose', specialty: '开场白文笔' },
        ],
      },
    },
    mainChannel: CHANNEL_MODES.ST,
    mainCustomProfile: null,
    requestedModelId: 'prof_prose',
    getCustomProfileFn: (id) => profilesById[id],
  });
  assert.equal(pooled.profile.model, 'prose-max');

  // End-to-end runner test: main calls spawn_subagent(model_id: prof_prose),
  // child tries to recursively call spawn_subagent -> MUST be blocked by depth=1 limit!
  const callsSeen = [];
  const fakeLlmDispatcher = {
    async runCompletion({ channel, profile, messages }) {
      callsSeen.push({ channel, model: profile?.model || 'ST', sysPrompt: messages[0]?.content || '' });

      // Turn 1 (Main agent): delegate to prof_prose
      if (callsSeen.length === 1) {
        assert.ok(messages[0].content.includes('spawn_subagent'));
        assert.ok(messages[0].content.includes('prof_prose'));
        assert.ok(!messages[0].content.includes('web_search'), 'web_search MUST NOT be exposed when disabled by default');
        return {
          text: [
            PROTOCOL_MARKERS.TOOL_CALL_BEGIN,
            'name: spawn_subagent',
            'model_id: prof_prose',
            '<<<LCA_ARG:task>>>',
            '帮我写一段赛博朋克开场白',
            '<<<LCA_END_ARG:task>>>',
            PROTOCOL_MARKERS.TOOL_CALL_END,
            PROTOCOL_MARKERS.WAIT_TOOL_SENTINEL,
          ].join('\n'),
          abortedBySentinel: true,
        };
      }

      // Turn 2 (Subagent depth=1): MUST NOT see spawn_subagent in prompt; tries recursive call anyway
      if (callsSeen.length === 2) {
        assert.equal(profile?.model, 'prose-max');
        assert.ok(!messages[0].content.includes('- **spawn_subagent**'), 'Depth-1 subagent prompt MUST NOT expose spawn_subagent');
        return {
          text: [
            PROTOCOL_MARKERS.TOOL_CALL_BEGIN,
            'name: spawn_subagent',
            '<<<LCA_ARG:task>>>',
            '递归子任务',
            '<<<LCA_END_ARG:task>>>',
            PROTOCOL_MARKERS.TOOL_CALL_END,
            PROTOCOL_MARKERS.WAIT_TOOL_SENTINEL,
          ].join('\n'),
          abortedBySentinel: true,
        };
      }

      // Turn 3 (Subagent after format rejection): finishes directly
      if (callsSeen.length === 3) {
        return { text: '子代理完成：雨夜霓虹照亮了观测站的玻璃窗。', abortedBySentinel: false };
      }

      // Turn 4 (Main agent): summarizes child result
      return { text: '已采用子代理生成的开场白。', abortedBySentinel: false };
    },
  };

  const settings = {
    channel: CHANNEL_MODES.ST,
    customProfiles: Object.values(profilesById),
    subagent: {
      mode: SUBAGENT_MODES.MODEL_POOL,
      fixedProfileId: 'st',
      pool: [
        { profileId: 'prof_fast', specialty: '检索校验' },
        { profileId: 'prof_prose', specialty: '开场白文笔' },
      ],
    },
    webSearch: { enabled: false, endpointUrl: '' },
    permissionMode: PERMISSION_MODES.WORKSPACE_AUTO,
    maxSteps: 10,
    selectedPresetPromptIds: [],
  };

  const runner = createAgentRunner({
    apiClient: {
      persistSessionStep: async () => ({ ok: true }),
      executeTool: async () => ({ ok: true, output: {} }),
    },
    llmDispatcher: fakeLlmDispatcher,
    getSettings: () => settings,
    getActiveCustomProfile: () => null,
    getCustomProfileById: (id) => profilesById[id] || null,
    getHealthSnapshot: () => ({ twWorkspace: { installed: false } }),
    listPresetEntriesFn: () => [],
  });

  const session = { id: 's_sub_1', workspaceId: '_sandbox', messages: [], steps: [], touchedFiles: [] };
  await runner.sendUserMessage(session, { text: '派子代理写开场白' });

  assert.equal(callsSeen.length, 4);
  assert.equal(session.messages[session.messages.length - 1].content, '已采用子代理生成的开场白。');
});

test('runner.stop() immediately propagates AbortController signal to running sub-agent', async () => {
  let subagentAborted = false;
  let turn = 0;

  let runnerRef;
  const fakeLlmDispatcher = {
    async runCompletion({ signal }) {
      turn += 1;
      if (turn === 1) {
        return {
          text: [
            PROTOCOL_MARKERS.TOOL_CALL_BEGIN,
            'name: spawn_subagent',
            '<<<LCA_ARG:task>>>',
            '长时间运行的子任务',
            '<<<LCA_END_ARG:task>>>',
            PROTOCOL_MARKERS.TOOL_CALL_END,
            PROTOCOL_MARKERS.WAIT_TOOL_SENTINEL,
          ].join('\n'),
          abortedBySentinel: true,
        };
      }
      // Sub-agent turn: hang until parent calls runner.stop()
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          subagentAborted = true;
          reject(new DOMException('aborted', 'AbortError'));
        }, { once: true });
        setTimeout(() => runnerRef.stop(), 10);
      });
    },
  };

  runnerRef = createAgentRunner({
    apiClient: {
      persistSessionStep: async () => ({ ok: true }),
      executeTool: async () => ({ ok: true, output: {} }),
    },
    llmDispatcher: fakeLlmDispatcher,
    getSettings: () => ({
      channel: CHANNEL_MODES.ST,
      customProfiles: [],
      subagent: { mode: SUBAGENT_MODES.FOLLOW_MAIN, fixedProfileId: 'st', pool: [] },
      webSearch: { enabled: false, endpointUrl: '' },
      permissionMode: PERMISSION_MODES.WORKSPACE_AUTO,
      maxSteps: 10,
      selectedPresetPromptIds: [],
    }),
    getActiveCustomProfile: () => null,
    getHealthSnapshot: () => ({ twWorkspace: { installed: false } }),
    listPresetEntriesFn: () => [],
  });

  const session = { id: 's_abort_sub', workspaceId: '_sandbox', messages: [], steps: [], touchedFiles: [] };
  let onAbortedCalled = false;
  await runnerRef.sendUserMessage(session, { text: '测试熔断子代理' }, {
    onAborted: () => { onAbortedCalled = true; },
  });

  assert.equal(subagentAborted, true, 'Sub-agent AbortSignal MUST fire when parent runner.stop() is called');
  assert.equal(onAbortedCalled, true);
});

test('webSearch config keeps apiKey strictly in localStorage (NEVER in extensionSettings) and executeWebSearchProxy redacts errors & truncates output', async (t) => {
  const prevST = globalThis.SillyTavern;
  const prevLS = globalThis.localStorage;
  const fakeLS = makeFakeLocalStorage();
  const fakeExtSettings = {};

  globalThis.localStorage = fakeLS;
  globalThis.SillyTavern = {
    getContext: () => ({
      extensionSettings: fakeExtSettings,
      saveSettingsDebounced: () => {},
    }),
  };
  t.after(() => {
    globalThis.SillyTavern = prevST;
    globalThis.localStorage = prevLS;
  });

  // Default must be disabled
  assert.equal(getSettings().webSearch.enabled, false);

  // Even if someone passes apiKey inside webSearch patch, extensionSettings MUST strip it!
  updateSettings({
    webSearch: {
      enabled: true,
      endpointUrl: 'https://search.example.com/api',
      apiKey: 'tvly-SHOULD_NOT_BE_IN_SETTINGS',
    },
  });
  setWebSearchApiKey('tvly-LOCAL_ONLY_KEY_9999');

  const persistedJson = JSON.stringify(fakeExtSettings[STORAGE_KEYS.EXTENSION_SETTINGS]);
  assert.ok(!persistedJson.includes('SHOULD_NOT_BE_IN_SETTINGS'));
  assert.ok(!persistedJson.includes('LOCAL_ONLY_KEY_9999'));
  assert.equal(getWebSearchApiKey(), 'tvly-LOCAL_ONLY_KEY_9999');

  // Spin up mock local search server to test POST JSON, truncation & error redaction
  let mode = 'ok';
  let seenAuth = '';
  const server = http.createServer((req, res) => {
    seenAuth = req.headers.authorization || '';
    if (mode === 'error') {
      res.writeHead(401, { 'Content-Type': 'text/plain' });
      res.end('Unauthorized for key tvly-SECRET_SEARCH_KEY_12345 at https://s.test/q?token=ABC');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      answer: 'Summary answer',
      results: Array.from({ length: 10 }, (_, idx) => ({
        title: `Result ${idx + 1}`,
        url: `https://example.com/${idx + 1}`,
        content: 'X'.repeat(1500),
      })),
    }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = server.address().port;

  const okRes = await executeWebSearchProxy({
    endpointUrl: `http://127.0.0.1:${port}/search`,
    apiKey: 'tvly-SECRET_SEARCH_KEY_12345',
    query: 'SillyTavern CCV3',
    maxResults: 10,
  });
  assert.equal(okRes.ok, true);
  assert.equal(seenAuth, 'Bearer tvly-SECRET_SEARCH_KEY_12345');
  assert.equal(okRes.truncated, true);
  assert.ok(okRes.text.length <= DEFAULT_LIMITS.WEB_SEARCH_MAX_CHARS + 120);

  mode = 'error';
  await assert.rejects(
    () => executeWebSearchProxy({
      endpointUrl: `http://127.0.0.1:${port}/search`,
      apiKey: 'tvly-SECRET_SEARCH_KEY_12345',
      query: 'test',
    }),
    (err) => {
      assert.equal(err.statusCode, 401);
      assert.ok(!err.message.includes('tvly-SECRET_SEARCH_KEY_12345'));
      assert.ok(!err.message.includes('token=ABC'));
      return true;
    },
  );
});

test('readMvuVariablesSnapshot and refreshStCachesAfterApply are strictly read-only / non-polluting', async (t) => {
  const prevST = globalThis.SillyTavern;
  let refreshedChars = 0;
  let refreshedWorlds = 0;
  let loadedWorld = '';
  const emitted = [];

  globalThis.SillyTavern = {
    getContext: () => ({
      characters: [{ name: 'Alice', avatar: 'Alice.png' }],
      chat: [
        { mes: 'hi', variables: [{ stat_data: { hp: 100, mood: 'calm' } }], swipe_id: 0 },
      ],
      chatMetadata: {},
      getCharacters: async () => { refreshedChars += 1; },
      updateWorldInfoList: async () => { refreshedWorlds += 1; },
      loadWorldInfo: async (name) => { loadedWorld = name; },
      event_types: { CHARACTER_EDITED: 'char_edited', WORLDINFO_UPDATED: 'wi_updated' },
      eventSource: { emit: async (evt) => emitted.push(evt) },
    }),
  };
  t.after(() => {
    globalThis.SillyTavern = prevST;
  });

  const mvu = readMvuVariablesSnapshot();
  assert.equal(mvu.available, true);
  assert.equal(mvu.latestFloorVariables.data.stat_data.hp, 100);

  const cacheRes = await refreshStCachesAfterApply({ avatar: 'Alice.png', worldName: 'Alice_World' });
  assert.equal(cacheRes.refreshedCharacters, true);
  assert.equal(cacheRes.refreshedWorldInfo, true);
  assert.equal(refreshedChars, 1);
  assert.equal(refreshedWorlds, 1);
  assert.equal(loadedWorld, 'Alice_World');
  assert.deepEqual(emitted, ['char_edited', 'wi_updated']);
});
