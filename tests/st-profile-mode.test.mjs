import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';

import { CHANNEL_MODES, ST_COMPLETION_SOURCES, SUBAGENT_MODES } from '../shared/constants.js';
import { PROTOCOL_MARKERS } from '../shared/tool-protocol.js';
import { streamCustomLlmProxy } from '../server/llm-proxy.mjs';
import { createAgentRunner, resolveSubagentTarget } from '../client/agent-runner.js';
import { createSharedComposerPopovers } from '../client/composer-popovers.js';
import { createDiagnosticsCollector } from '../client/diagnostics.js';
import { createLlmDispatcher } from '../client/llm-dispatcher.js';
import { renderOnboardingView } from '../client/onboarding.js';
import { renderSettingsPanel } from '../client/settings-panel.js';
import {
  buildStGeneratePayload,
  fetchStChannelModels,
  listStChannelModels,
} from '../client/st-bridge.js';
import {
  duplicateStProfile,
  exportLocalConfigBundle,
  getActiveApiSchemeSummary,
  getActiveReasoningEffort,
  getActiveStProfile,
  getSettings,
  getSubagentPoolDescriptors,
  importLocalConfigBundle,
  removeStProfile,
  saveSettings,
  setActiveReasoningEffort,
  setActiveStProfileModel,
  updateSettings,
  updateStProfileFetchedModels,
  upsertCustomProfile,
  upsertStProfile,
} from '../client/storage.js';

function createMockDoc() {
  class FakeClassList {
    constructor(el) { this.el = el; this.set = new Set(); }
    sync() { this.el._className = [...this.set].join(' '); }
    add(...cls) { cls.filter(Boolean).forEach((c) => this.set.add(c)); this.sync(); }
    remove(...cls) { cls.forEach((c) => this.set.delete(c)); this.sync(); }
    toggle(c, force) {
      const next = force === undefined ? !this.set.has(c) : Boolean(force);
      if (next) this.set.add(c); else this.set.delete(c);
      this.sync();
      return next;
    }
    contains(c) { return this.set.has(c); }
    setFromString(str) {
      this.set = new Set(String(str || '').split(/\s+/).filter(Boolean));
      this.sync();
    }
  }

  class FakeNode {
    constructor(tag = '#text', text = '') {
      this.tagName = String(tag).toUpperCase();
      this.nodeType = tag === '#text' ? 3 : 1;
      this.children = [];
      this.parentNode = null;
      this.style = {};
      this.attrs = {};
      this.listeners = new Map();
      this.value = '';
      this.checked = false;
      this.disabled = false;
      this.open = false;
      this._text = text;
      this._html = '';
      this._className = '';
      this.classList = new FakeClassList(this);
    }
    get className() { return this._className; }
    set className(v) { this.classList.setFromString(v); }
    get textContent() {
      if (this.nodeType === 3) return this._text;
      const htmlTxt = this._html ? this._html.replace(/<[^>]+>/g, '') : '';
      const childTxt = this.children.length > 0 ? this.children.map((c) => c.textContent).join('') : '';
      return htmlTxt + childTxt + (this.children.length === 0 && !this._html ? this._text : '');
    }
    set textContent(v) {
      this._text = String(v ?? '');
      this._html = '';
      this.children = [];
    }
    get innerHTML() { return this._html; }
    set innerHTML(v) {
      this._html = String(v ?? '');
      this._text = '';
      this.children = [];
      // Lightweight parse for radio inputs inside onboarding labels
      const inputMatches = [...this._html.matchAll(/<input\s+([^>]+?)\/?>/gi)];
      for (const m of inputMatches) {
        const inp = new FakeNode('input');
        const attrsStr = m[1];
        const typeM = attrsStr.match(/type="([^"]+)"/i);
        const nameM = attrsStr.match(/name="([^"]+)"/i);
        const valM = attrsStr.match(/value="([^"]+)"/i);
        if (typeM) inp.setAttribute('type', typeM[1]);
        if (nameM) inp.setAttribute('name', nameM[1]);
        if (valM) { inp.setAttribute('value', valM[1]); inp.value = valM[1]; }
        if (/\bchecked\b/i.test(attrsStr)) inp.checked = true;
        this.appendChild(inp);
      }
    }
    setAttribute(k, v) {
      this.attrs[k] = String(v);
      if (k === 'type') this.type = String(v);
      if (k === 'value') this.value = String(v);
    }
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; }
    appendChild(child) {
      if (!child) return child;
      if (child.tagName === '#FRAGMENT') {
        for (const c of [...child.children]) this.appendChild(c);
        child.children = [];
        return child;
      }
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    append(...nodes) {
      for (const n of nodes) {
        if (n === null || n === undefined) continue;
        if (typeof n === 'string') this.appendChild(new FakeNode('#text', n));
        else this.appendChild(n);
      }
    }
    replaceChildren(...nodes) {
      this.children = [];
      this._text = '';
      this._html = '';
      this.append(...nodes);
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    async dispatchEvent(type, extra = {}) {
      const list = this.listeners.get(type) || [];
      const evt = {
        type,
        target: this,
        currentTarget: this,
        preventDefault() {},
        stopPropagation() {},
        ...extra,
      };
      for (const fn of [...list]) {
        await fn(evt);
      }
    }
    click() { return this.dispatchEvent('click'); }
    matches(sel) {
      if (sel.startsWith('.')) return this.classList.contains(sel.slice(1));
      return this.tagName === sel.toUpperCase();
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => {
        for (const c of n.children) {
          if (c.nodeType === 1 && c.matches(sel)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  }

  const body = new FakeNode('body');
  return {
    body,
    createElement: (tag) => new FakeNode(tag),
    createTextNode: (txt) => new FakeNode('#text', txt),
    createDocumentFragment: () => new FakeNode('#fragment'),
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    querySelector: (sel) => body.querySelector(sel),
  };
}

function setupMockEnv(t, { oaiSettings = null, mainApi = 'openai' } = {}) {
  const doc = createMockDoc();
  const fakeLs = new Map();
  const stExtSettings = {};
  const chatCompletionSettings = oaiSettings || {
    chat_completion_source: 'openai',
    openai_model: 'gpt-4o',
    claude_model: 'claude-3-5-sonnet-20241022',
    custom_model: 'my-custom-default',
    custom_url: 'https://st-global-custom.example.com/v1',
    custom_include_headers: '{"X-ST-Custom":"1"}',
    reverse_proxy: 'https://openai-proxy.example.com/v1',
    proxy_password: 'st-proxy-secret-password',
    prompts: [],
  };

  const prevDoc = globalThis.document;
  const prevLs = globalThis.localStorage;
  const prevST = globalThis.SillyTavern;

  globalThis.document = doc;
  globalThis.localStorage = {
    getItem: (k) => (fakeLs.has(k) ? fakeLs.get(k) : null),
    setItem: (k, v) => fakeLs.set(k, String(v)),
    removeItem: (k) => fakeLs.delete(k),
  };
  globalThis.SillyTavern = {
    getContext: () => ({
      mainApi,
      extensionSettings: stExtSettings,
      saveSettingsDebounced: () => {},
      chatCompletionSettings,
      getRequestHeaders: () => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'csrf-test' }),
      chat: [],
      characters: [],
    }),
    libs: {},
  };

  t.after(() => {
    globalThis.document = prevDoc;
    globalThis.localStorage = prevLs;
    globalThis.SillyTavern = prevST;
  });

  return { doc, fakeLs, stExtSettings, chatCompletionSettings };
}

test('ST_COMPLETION_SOURCES and buildStGeneratePayload support cross-source ST passthrough overrides without mutating ST global settings', (t) => {
  const { chatCompletionSettings } = setupMockEnv(t);
  const snapshotBefore = JSON.stringify(chatCompletionSettings);

  assert.equal(CHANNEL_MODES.ST_PROFILE, 'st_profile');
  assert.ok(ST_COMPLETION_SOURCES.some((s) => s.value === 'custom'));
  assert.ok(ST_COMPLETION_SOURCES.some((s) => s.value === 'claude'));
  assert.ok(ST_COMPLETION_SOURCES.some((s) => s.value === 'makersuite'));

  // 1. Cross-source override (ST active is openai -> profile overrides to claude)
  const claudePayload = buildStGeneratePayload(
    [{ role: 'user', content: '你好' }],
    { stSourceOverride: 'claude', stModelOverride: 'claude-sonnet-4-5', reasoningEffort: 'high' },
  );
  assert.equal(claudePayload.chat_completion_source, 'claude');
  assert.equal(claudePayload.model, 'claude-sonnet-4-5');
  assert.equal(claudePayload.stream, true);
  assert.equal(claudePayload.reasoning_effort, 'high');
  assert.equal(claudePayload.include_reasoning, true);
  assert.equal(claudePayload.reverse_proxy, undefined, 'Cross-source override MUST NOT leak unrelated openai reverse_proxy');
  assert.equal(claudePayload.proxy_password, undefined);
  assert.equal(claudePayload.dryRun, undefined);
  assert.equal(claudePayload.type, undefined);
  assert.equal(claudePayload.tools, undefined);
  assert.equal(claudePayload.response_format, undefined);

  // 2. Cross-source override to makersuite (Gemini thinkingConfig)
  const geminiPayload = buildStGeneratePayload(
    [{ role: 'user', content: '写张卡' }],
    { stSourceOverride: 'makersuite', stModelOverride: 'gemini-2.5-pro', reasoningEffort: 'medium' },
  );
  assert.equal(geminiPayload.chat_completion_source, 'makersuite');
  assert.equal(geminiPayload.model, 'gemini-2.5-pro');
  assert.equal(geminiPayload.include_reasoning, true);
  assert.ok(geminiPayload.thinkingConfig, 'Gemini override must carry thinkingConfig when reasoningEffort is set');

  // 3. Custom source override with explicit customUrlOverride isolates ST custom_include_headers
  const customOverridePayload = buildStGeneratePayload(
    [{ role: 'user', content: 'hi' }],
    {
      stSourceOverride: 'custom',
      stModelOverride: 'deepseek-r1',
      stCustomUrlOverride: 'https://alt-relay.example.com/v1',
    },
  );
  assert.equal(customOverridePayload.chat_completion_source, 'custom');
  assert.equal(customOverridePayload.model, 'deepseek-r1');
  assert.equal(customOverridePayload.custom_url, 'https://alt-relay.example.com/v1');
  assert.equal(customOverridePayload.custom_include_headers, undefined, 'Different customUrlOverride must not leak ST global custom headers');

  // 4. Custom source override with empty customUrlOverride reuses ST custom_url + custom headers
  const customReusePayload = buildStGeneratePayload(
    [{ role: 'user', content: 'hi' }],
    { stSourceOverride: 'custom', stModelOverride: 'deepseek-chat' },
  );
  assert.equal(customReusePayload.custom_url, 'https://st-global-custom.example.com/v1');
  assert.equal(customReusePayload.custom_include_headers, '{"X-ST-Custom":"1"}');

  // Hard invariant: ST global chatCompletionSettings MUST remain byte-for-byte untouched
  assert.equal(JSON.stringify(chatCompletionSettings), snapshotBefore);
});

test('fetchStChannelModels and listStChannelModels support sourceOverride & customUrlOverride cleanly', async (t) => {
  const { chatCompletionSettings } = setupMockEnv(t);
  const snapshotBefore = JSON.stringify(chatCompletionSettings);

  const localClaude = listStChannelModels({ sourceOverride: 'claude' });
  assert.equal(localClaude.source, 'claude');
  assert.equal(localClaude.activeModel, 'claude-3-5-sonnet-20241022');

  let capturedStatusBody = null;
  const fetched = await fetchStChannelModels({
    sourceOverride: 'custom',
    customUrlOverride: 'https://relay-models.example.com/v1',
    fetchImpl: async (url, init) => {
      assert.equal(url, '/api/backends/chat-completions/status');
      capturedStatusBody = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [{ id: 'relay-model-a' }, { id: 'relay-model-b' }],
        }),
      };
    },
  });

  assert.equal(capturedStatusBody.chat_completion_source, 'custom');
  assert.equal(capturedStatusBody.custom_url, 'https://relay-models.example.com/v1');
  assert.equal(capturedStatusBody.custom_include_headers, undefined, 'Different customUrlOverride must not leak ST global custom_include_headers');
  assert.equal(capturedStatusBody.reverse_proxy, undefined, 'Cross-source model fetch must not leak global openai reverse_proxy');
  assert.equal(fetched.source, 'custom');
  assert.ok(fetched.models.some((m) => m.id === 'relay-model-a'));
  assert.ok(fetched.models.some((m) => m.id === 'relay-model-b'));

  // Same-source override ('openai' === active ST source) preserves ST reverse_proxy
  let sameSourceBody = null;
  await fetchStChannelModels({
    sourceOverride: 'openai',
    fetchImpl: async (_url, init) => {
      sameSourceBody = JSON.parse(init.body);
      return { ok: true, status: 200, json: async () => ({ data: [{ id: 'gpt-4o' }] }) };
    },
  });
  assert.equal(sameSourceBody.reverse_proxy, 'https://openai-proxy.example.com/v1');
  assert.equal(JSON.stringify(chatCompletionSettings), snapshotBefore);
});

test('storage.js ST profile CRUD, zero-apiKey enforcement, reasoning effort, subagent cleanup, and backup round-trip', (t) => {
  setupMockEnv(t);

  // Create & activate ST passthrough profile
  const created = upsertStProfile({
    name: '酒馆反代 Claude',
    source: 'claude',
    model: 'claude-sonnet-4-5',
    params: { temperature: 0.7 },
    apiKey: 'sk-should-be-stripped',
  });
  assert.equal(created.apiKey, undefined, 'ST profiles MUST NEVER store apiKey');

  // Inject accidental apiKey and verify saveSettings strips it
  getSettings().stProfiles[0].apiKey = 'sk-accidental-leak';
  saveSettings();
  assert.equal(getSettings().stProfiles[0].apiKey, undefined);

  updateSettings({ channel: CHANNEL_MODES.ST_PROFILE, activeStProfileId: created.id });
  const summaryStProf = getActiveApiSchemeSummary();
  assert.equal(summaryStProf.channel, CHANNEL_MODES.ST_PROFILE);
  assert.equal(summaryStProf.isStProfile, true);
  assert.equal(summaryStProf.isCustom, false);
  assert.equal(summaryStProf.passesThroughStHooks, true);
  assert.equal(summaryStProf.model, 'claude-sonnet-4-5');
  assert.equal(summaryStProf.explicitParamCount, 1);

  // Reasoning effort & model update on active ST profile
  assert.equal(getActiveReasoningEffort(), '');
  setActiveReasoningEffort('high');
  assert.equal(getActiveReasoningEffort(), 'high');
  assert.equal(getActiveStProfile().params.reasoningEffort, 'high');
  assert.equal(setActiveStProfileModel('claude-opus-4-1'), true);
  assert.equal(getActiveStProfile().model, 'claude-opus-4-1');

  // Fetched models cache & duplicate
  updateStProfileFetchedModels(created.id, ['claude-opus-4-1', 'claude-sonnet-4-5']);
  const dup = duplicateStProfile(created.id);
  assert.ok(dup && dup.id !== created.id);
  assert.equal(dup.source, 'claude');
  assert.equal(dup.model, 'claude-opus-4-1');
  assert.deepEqual(dup.fetchedModelsCache, ['claude-opus-4-1', 'claude-sonnet-4-5']);

  // Subagent pool descriptor includes ST passthrough profiles
  updateSettings({
    subagent: {
      enabled: true,
      mode: SUBAGENT_MODES.MODEL_POOL,
      fixedProfileId: created.id,
      pool: [
        { profileId: 'st', specialty: '默认' },
        { profileId: created.id, specialty: '强文笔穿透' },
      ],
    },
  });
  const poolDesc = getSubagentPoolDescriptors();
  assert.equal(poolDesc.length, 2);
  assert.ok(poolDesc[1].name.includes('酒馆穿透:claude'));

  // Config export / import round-trip preserves stProfiles and ST_PROFILE channel
  const exportedJson = exportLocalConfigBundle({ includeSecrets: false });
  removeStProfile(created.id);
  removeStProfile(dup.id);
  assert.equal(getSettings().stProfiles.length, 0);
  assert.equal(getSettings().channel, CHANNEL_MODES.ST, 'Removing last ST profile must fall back channel to ST');
  assert.equal(getSettings().subagent.fixedProfileId, 'st', 'Removing ST profile must clear dangling subagent fixedProfileId');
  assert.equal(getSettings().subagent.pool.some((x) => x.profileId === created.id), false);

  importLocalConfigBundle(exportedJson);
  assert.equal(getSettings().channel, CHANNEL_MODES.ST_PROFILE);
  assert.equal(getSettings().stProfiles.length, 2);
  assert.equal(getActiveStProfile().id, created.id);

  // Legacy backup without stProfiles imports cleanly
  const legacyBackup = JSON.stringify({
    schema: 'local-card-agent-config',
    version: 1,
    settings: { channel: CHANNEL_MODES.ST, customProfiles: [] },
  });
  importLocalConfigBundle(legacyBackup);
  assert.equal(getSettings().channel, CHANNEL_MODES.ST);
  assert.deepEqual(getSettings().stProfiles, []);
});

test('createLlmDispatcher routes ST_PROFILE through window.fetch ST endpoint (passes through 双马尾 interceptors) with serial concurrency=1', async (t) => {
  setupMockEnv(t);
  const diagnostics = createDiagnosticsCollector();

  const interceptedCalls = [];
  let inFlightSt = 0;
  let maxInFlightSt = 0;

  // Simulated browser window.fetch wrapper (e.g. 双马尾 / jailbreak interceptor)
  const wrappedWindowFetch = async (url, init) => {
    const parsedBody = JSON.parse(init.body);
    const hitByInterceptor = url === '/api/backends/chat-completions/generate';
    interceptedCalls.push({ url, hitByInterceptor, body: parsedBody });

    if (hitByInterceptor) {
      inFlightSt += 1;
      maxInFlightSt = Math.max(maxInFlightSt, inFlightSt);
      await new Promise((r) => setTimeout(r, 25));
      inFlightSt -= 1;
    }

    const encoder = new TextEncoder();
    const sse = `data: ${JSON.stringify({ choices: [{ delta: { content: '穿透回复OK' } }] })}\n\ndata: [DONE]\n\n`;
    return {
      ok: true,
      status: 200,
      headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'text/event-stream' : null) },
      body: new ReadableStream({
        start(ctrl) {
          ctrl.enqueue(encoder.encode(sse));
          ctrl.close();
        },
      }),
    };
  };

  const dispatcher = createLlmDispatcher({ fetchImpl: wrappedWindowFetch, diagnostics });
  const stProf = {
    id: 'stprof_claude',
    name: '酒馆 Claude 穿透',
    source: 'claude',
    model: 'claude-sonnet-4-5',
    customUrl: '',
    params: { reasoningEffort: 'medium' },
  };

  // Run ST_PROFILE and ST concurrently -> MUST serialize via stLimiter (maxInFlightSt === 1)
  const [res1, res2] = await Promise.all([
    dispatcher.runCompletion({
      channel: CHANNEL_MODES.ST_PROFILE,
      stProfile: stProf,
      messages: [{ role: 'user', content: 'A' }],
    }),
    dispatcher.runCompletion({
      channel: CHANNEL_MODES.ST,
      messages: [{ role: 'user', content: 'B' }],
    }),
  ]);

  assert.equal(res1.text, '穿透回复OK');
  assert.equal(res2.text, '穿透回复OK');
  assert.equal(maxInFlightSt, 1, 'ST_PROFILE and ST MUST share serial concurrency=1 limiter');
  assert.equal(interceptedCalls[0].hitByInterceptor, true, 'ST_PROFILE MUST hit /api/backends/chat-completions/generate and pass through window.fetch interceptors');
  assert.equal(interceptedCalls[0].body.chat_completion_source, 'claude');
  assert.equal(interceptedCalls[0].body.model, 'claude-sonnet-4-5');
  assert.equal(interceptedCalls[0].body.include_reasoning, true);

  // Missing stProfile throws clear user-facing error
  await assert.rejects(
    () => dispatcher.runCompletion({ channel: CHANNEL_MODES.ST_PROFILE, stProfile: null, messages: [{ role: 'user', content: 'hi' }] }),
    /酒馆穿透方案/,
  );

  // Diagnostics records stProfileSummary with sanitized origin and zero secrets
  upsertStProfile({
    id: 'stprof_relay',
    name: '中转穿透',
    source: 'custom',
    model: 'deepseek-r1',
    customUrl: 'https://user:pass@relay.secret.test/v1?api_key=sk-leak123456',
    params: { temperature: 0.6 },
  });
  updateSettings({ channel: CHANNEL_MODES.ST_PROFILE, activeStProfileId: 'stprof_relay' });
  const report = diagnostics.buildReport();
  assert.equal(report.pipeline.channel, CHANNEL_MODES.ST_PROFILE);
  assert.equal(report.pipeline.stProfileSummary.source, 'custom');
  assert.equal(report.pipeline.stProfileSummary.model, 'deepseek-r1');
  assert.equal(report.pipeline.stProfileSummary.customUrlOrigin, 'https://relay.secret.test');
  assert.deepEqual(report.pipeline.stProfileSummary.explicitParamKeys, ['temperature']);
  assert.ok(!JSON.stringify(report).includes('sk-leak123456'));
  assert.ok(!JSON.stringify(report).includes('user:pass'));
});

test('createAgentRunner and resolveSubagentTarget support ST_PROFILE in main loop and sub-agent modes', async (t) => {
  setupMockEnv(t);

  const stProf = upsertStProfile({
    id: 'stprof_writer',
    name: '文笔穿透 Claude',
    source: 'claude',
    model: 'claude-sonnet-4-5',
  });
  const customProf = upsertCustomProfile({
    id: 'prof_fast',
    name: '独立快模',
    baseUrl: 'https://fast.example.com/v1',
    model: 'deepseek-chat',
    apiKey: 'sk-custom-key-12345',
  });
  updateSettings({
    channel: CHANNEL_MODES.ST_PROFILE,
    activeStProfileId: stProf.id,
  });

  // 1. resolveSubagentTarget: FOLLOW_MAIN follows active ST_PROFILE
  const follow = resolveSubagentTarget({
    settings: { subagent: { enabled: true, mode: SUBAGENT_MODES.FOLLOW_MAIN, fixedProfileId: 'st', pool: [] } },
    mainChannel: CHANNEL_MODES.ST_PROFILE,
    mainCustomProfile: null,
    mainStProfile: stProf,
  });
  assert.equal(follow.channel, CHANNEL_MODES.ST_PROFILE);
  assert.equal(follow.stProfile.id, stProf.id);

  // 2. resolveSubagentTarget: FIXED_PROFILE resolves ST_PROFILE by ID
  const fixed = resolveSubagentTarget({
    settings: { subagent: { enabled: true, mode: SUBAGENT_MODES.FIXED_PROFILE, fixedProfileId: stProf.id, pool: [] } },
    mainChannel: CHANNEL_MODES.ST,
    mainCustomProfile: null,
    mainStProfile: null,
  });
  assert.equal(fixed.channel, CHANNEL_MODES.ST_PROFILE);
  assert.equal(fixed.stProfile.source, 'claude');

  // 3. resolveSubagentTarget: MODEL_POOL matches ST_PROFILE by model name AND custom profile by ID
  const poolSettings = {
    subagent: {
      enabled: true,
      mode: SUBAGENT_MODES.MODEL_POOL,
      fixedProfileId: 'st',
      pool: [
        { profileId: stProf.id, specialty: '文笔穿透' },
        { profileId: customProf.id, specialty: '高速校验' },
      ],
    },
  };
  const byModel = resolveSubagentTarget({
    settings: poolSettings,
    mainChannel: CHANNEL_MODES.ST,
    mainCustomProfile: null,
    requestedModelId: 'claude-sonnet-4-5',
  });
  assert.equal(byModel.channel, CHANNEL_MODES.ST_PROFILE);
  assert.equal(byModel.stProfile.id, stProf.id);

  const byCustomId = resolveSubagentTarget({
    settings: poolSettings,
    mainChannel: CHANNEL_MODES.ST_PROFILE,
    mainCustomProfile: null,
    mainStProfile: stProf,
    requestedModelId: customProf.id,
  });
  assert.equal(byCustomId.channel, CHANNEL_MODES.CUSTOM);
  assert.equal(byCustomId.profile.id, customProf.id);

  // 4. Main agent runner dispatches ST_PROFILE to llmDispatcher and records usage channel
  const dispatched = [];
  const session = { id: 's_stprof_run', workspaceId: '_sandbox', title: '写卡对话', messages: [], stepCount: 0, touchedFiles: [] };
  const runner = createAgentRunner({
    apiClient: {
      persistSessionStep: async (_ws, _sid, patch) => ({ session: { ...session, ...patch } }),
    },
    llmDispatcher: {
      runCompletion: async (args) => {
        dispatched.push(args);
        return {
          text: '已使用酒馆穿透方案完成回复。',
          abortedBySentinel: false,
          usage: { promptTokens: 120, completionTokens: 30, totalTokens: 150, source: 'openai' },
        };
      },
    },
    getSettings,
    getActiveCustomProfile: () => null,
    getActiveStProfile,
    getHealthSnapshot: () => ({ ok: true, twWorkspace: { installed: true } }),
    listPresetEntriesFn: () => [],
    inspectStContextFn: () => ({ available: true }),
  });

  await runner.sendUserMessage(session, { text: '你好' });
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].channel, CHANNEL_MODES.ST_PROFILE);
  assert.equal(dispatched[0].stProfile.id, stProf.id);
  assert.equal(session.lastUsage.channel, CHANNEL_MODES.ST_PROFILE);
  assert.equal(session.lastUsage.model, 'claude-sonnet-4-5');
});

test('Settings 3-mode API UI, ST Profile Editor, Subagent page, Composer model picker, and Onboarding Step 3 clearly distinguish all 3 modes', async (t) => {
  const { doc, chatCompletionSettings } = setupMockEnv(t);
  const snapshotBefore = JSON.stringify(chatCompletionSettings);

  // 1. Settings API page shows all 3 mode cards + clear parenthetical passthrough explanations
  const settingsHost = doc.createElement('div');
  const panel = renderSettingsPanel(settingsHost, {
    initialSubpage: 'api',
    health: { ok: true },
    onSettingsChanged: () => {},
  });

  const apiPageText = settingsHost.textContent;
  assert.ok(apiPageText.includes('跟随酒馆当前 API'));
  assert.ok(apiPageText.includes('酒馆穿透方案'));
  assert.ok(apiPageText.includes('自定义独立 API 方案'));
  assert.ok(apiPageText.includes('穿透双马尾等拦截插件'));
  assert.ok(apiPageText.includes('不穿透双马尾等拦截插件'));
  assert.ok(apiPageText.includes('不改酒馆全局设置'));
  assert.ok(apiPageText.includes('静态预设破限'));

  // 2. Open '+ 新建酒馆方案' -> fill form -> toggle source -> save & activate
  const newStBtn = settingsHost.querySelectorAll('button').find((b) => b.textContent === '+ 新建酒馆方案');
  assert.ok(newStBtn, 'API page must render + 新建酒馆方案 button');
  await newStBtn.click();

  assert.ok(settingsHost.textContent.includes('新建酒馆穿透方案'));
  const inputs = settingsHost.querySelectorAll('input');
  const selectEl = settingsHost.querySelector('select');
  assert.ok(selectEl && inputs.length >= 3);

  // Fill name, change source to claude, fill model, click 保存并启用
  inputs[0].value = '我的酒馆 Claude';
  await inputs[0].dispatchEvent('input');
  selectEl.value = 'claude';
  await selectEl.dispatchEvent('change');
  const modelInp = inputs.find((i) => (i.getAttribute('placeholder') || '').includes('手填模型名'));
  assert.ok(modelInp);
  modelInp.value = 'claude-sonnet-4-5';
  await modelInp.dispatchEvent('input');

  const saveActivateBtn = settingsHost.querySelectorAll('button').find((b) => b.textContent === '保存并启用');
  assert.ok(saveActivateBtn);
  await saveActivateBtn.click();

  assert.equal(getSettings().channel, CHANNEL_MODES.ST_PROFILE);
  assert.equal(getActiveStProfile().name, '我的酒馆 Claude');
  assert.equal(getActiveStProfile().source, 'claude');
  assert.equal(getActiveStProfile().model, 'claude-sonnet-4-5');
  panel.destroy();

  // 3. Composer model picker in ST_PROFILE mode updates active ST profile model without mutating ST global settings
  const popEl = doc.createElement('div');
  let activeMode = 'model';
  const popovers = createSharedComposerPopovers({
    popoverEl: popEl,
    apiClient: {},
    getSettings,
    isDestroyed: () => false,
    isActiveMode: (m) => activeMode === m,
    close: () => { activeMode = null; },
    syncControls: () => {},
    syncContextRing: () => ({}),
  });
  popovers.renderModelPicker({ autoFetchIfEmpty: false });
  assert.ok(popEl.textContent.includes('酒馆穿透:claude'));
  assert.ok(popEl.textContent.includes('穿透双马尾等拦截插件'));
  const searchInp = popEl.querySelector('input');
  searchInp.value = 'claude-opus-4-1';
  await searchInp.dispatchEvent('input');
  const manualPickBtn = popEl.querySelectorAll('button').find((b) => b.textContent.includes('切换该方案模型为：claude-opus-4-1'));
  assert.ok(manualPickBtn);
  await manualPickBtn.click();
  assert.equal(getActiveStProfile().model, 'claude-opus-4-1');
  assert.equal(JSON.stringify(chatCompletionSettings), snapshotBefore, 'Composer ST profile model pick MUST NEVER mutate ST global settings');
  popovers.destroy();

  // 4. Subagent page lists all 3 scheme types with clear passthrough labels
  upsertCustomProfile({ name: '独立 DeepSeek', baseUrl: 'https://ds.test/v1', model: 'deepseek-chat' });
  updateSettings({
    subagent: {
      enabled: true,
      mode: SUBAGENT_MODES.MODEL_POOL,
      fixedProfileId: 'st',
      pool: [],
    },
  });
  const subHost = doc.createElement('div');
  const subPanel = renderSettingsPanel(subHost, {
    initialSubpage: 'subagent-search',
    health: { ok: true },
    onSettingsChanged: () => {},
  });
  assert.ok(subHost.textContent.includes('跟随酒馆当前 API（穿透拦截插件）'));
  assert.ok(subHost.textContent.includes('酒馆穿透 · 我的酒馆 Claude'));
  assert.ok(subHost.textContent.includes('自定义独立 · 独立 DeepSeek'));
  subPanel.destroy();

  // 5. Onboarding Step 3 displays all 3 modes with clear passthrough notes
  const obHost = doc.createElement('div');
  const ob = renderOnboardingView(obHost, {
    health: { ok: true, userHandle: 'tester', nodeVersion: 'v22', python3: { available: false }, twWorkspace: { installed: true } },
    onRecheckHealth: async () => {},
    onOpenSettings: () => {},
    onFinishOnboarding: () => {},
  });
  // Step 1 -> Step 2 -> Step 3
  await obHost.querySelectorAll('button').find((b) => b.textContent.includes('下一步')).click();
  await obHost.querySelectorAll('button').find((b) => b.textContent.includes('下一步')).click();
  assert.ok(obHost.textContent.includes('跟随酒馆当前 API'));
  assert.ok(obHost.textContent.includes('酒馆穿透方案'));
  assert.ok(obHost.textContent.includes('自定义独立 API'));
  assert.ok(obHost.textContent.includes('穿透拦截插件'));
  assert.ok(obHost.textContent.includes('不穿透拦截插件'));
  const radios = obHost.querySelectorAll('input').filter((i) => i.getAttribute('type') === 'radio');
  assert.equal(radios.length, 3, 'Onboarding Step 3 MUST provide all 3 API mode radio options');
  // Switching radio to ST_PROFILE updates settings.channel
  radios[1].checked = true;
  await radios[1].dispatchEvent('change');
  assert.equal(getSettings().channel, CHANNEL_MODES.ST_PROFILE);
  ob.destroy();
});

test('End-to-End 3-Mode Pipeline Simulation: Follow-ST, ST-Passthrough-Profile (with 双马尾 window.fetch interceptor + hybrid subagent), and Custom Independent API (real HTTP server/llm-proxy)', async (t) => {
  const { chatCompletionSettings, stExtSettings } = setupMockEnv(t);
  // Seed a static preset jailbreak entry and an unselected RP entry
  chatCompletionSettings.prompts = [
    { identifier: 'jb_static', name: '静态破限', role: 'system', content: 'STATIC_JB_MARKER', enabled: true, injection_position: 0, injection_depth: 0, injection_order: 100 },
    { identifier: 'rp_skip', name: '文风RP', role: 'system', content: 'RP_SHOULD_NOT_APPEAR', enabled: true, injection_position: 0, injection_depth: 0, injection_order: 200 },
  ];
  const oaiSnapshotBefore = JSON.stringify(chatCompletionSettings);

  // Spin up a real local HTTP server emulating an upstream OpenAI-compatible Custom API
  const upstreamCustomHits = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    upstreamCustomHits.push({
      url: req.url,
      auth: req.headers.authorization || '',
      body,
    });
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: '独立通道思考' } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '来自自定义独立 API 的真实 SSE 回复' } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ usage: { prompt_tokens: 90, completion_tokens: 20, total_tokens: 110 } })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();
  const customUpstreamUrl = `http://127.0.0.1:${port}/v1`;

  // Configure static preset selection + all 3 API modes
  const stProfClaude = upsertStProfile({
    id: 'stprof_e2e_claude',
    name: '酒馆穿透 Claude',
    source: 'claude',
    model: 'claude-sonnet-4-5',
    params: { reasoningEffort: 'high' },
  });
  const stProfCustomRelay = upsertStProfile({
    id: 'stprof_e2e_relay',
    name: '酒馆穿透反代',
    source: 'custom',
    model: 'deepseek-r1',
    customUrl: 'https://relay-only.example.com/v1',
  });
  const customProf = upsertCustomProfile({
    id: 'prof_e2e_custom',
    name: '独立本地服务',
    baseUrl: customUpstreamUrl,
    model: 'custom-real-model',
    apiKey: 'sk-e2e-browser-only-secret-9999',
  });
  updateSettings({
    selectedPresetPromptIds: ['jb_static'],
    subagent: {
      enabled: true,
      mode: SUBAGENT_MODES.MODEL_POOL,
      fixedProfileId: 'st',
      pool: [
        { profileId: stProfCustomRelay.id, specialty: '酒馆穿透子代理' },
        { profileId: customProf.id, specialty: '独立子代理' },
      ],
    },
  });

  // Simulated browser window.fetch with 双马尾 interceptor hook + real server/llm-proxy bridge
  const stBackendHits = [];
  const interceptorEvents = [];
  let stTurnCounter = 0;

  const prevFetch = globalThis.fetch;
  const realNodeFetch = globalThis.fetch;

  const browserWindowFetchWithTwintailHook = async (url, init = {}) => {
    const urlStr = String(url);

    // 1. 双马尾-style window.fetch interceptor hooks ONLY `/api/backends/chat-completions/generate`
    if (urlStr === '/api/backends/chat-completions/generate') {
      const parsed = JSON.parse(init.body);
      // Assert ST compatibility redlines before forwarding to mock ST backend
      assert.equal(parsed.dryRun, undefined);
      assert.equal(parsed.type, undefined);
      assert.equal(parsed.tools, undefined);
      assert.equal(parsed.response_format, undefined);
      assert.equal(parsed.stream, true);

      // Simulate 双马尾 injecting a jailbreak prompt into messages on the fly
      const hookedPayload = {
        ...parsed,
        messages: [{ role: 'system', content: 'TWINTAIL_INTERCEPTED_OK' }, ...parsed.messages],
      };
      interceptorEvents.push({ url: urlStr, source: parsed.chat_completion_source, model: parsed.model, hooked: true });
      stBackendHits.push(hookedPayload);
      stTurnCounter += 1;

      const encoder = new TextEncoder();
      let sseText = '';
      // On Turn 2 (ST_PROFILE main turn), trigger a spawn_subagent call to customProf to verify hybrid routing!
      if (stTurnCounter === 2) {
        const toolBlock = [
          PROTOCOL_MARKERS.TOOL_CALL_BEGIN,
          'name: spawn_subagent',
          `model_id: ${customProf.id}`,
          '<<<LCA_ARG:task>>>',
          '帮我生成一句角色简介',
          '<<<LCA_END_ARG:task>>>',
          PROTOCOL_MARKERS.TOOL_CALL_END,
          PROTOCOL_MARKERS.WAIT_TOOL_SENTINEL,
          'HALLUCINATION_AFTER_SENTINEL_MUST_BE_ABORTED',
        ].join('\n');
        sseText = [
          `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: '酒馆穿透思考流' } }] })}`,
          `data: ${JSON.stringify({ choices: [{ delta: { content: toolBlock } }] })}`,
          'data: [DONE]',
        ].join('\n\n') + '\n\n';
      } else {
        sseText = [
          `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: `思考(${parsed.chat_completion_source})` } }] })}`,
          `data: ${JSON.stringify({ choices: [{ delta: { content: `完成(${parsed.chat_completion_source}:${parsed.model})` } }] })}`,
          `data: ${JSON.stringify({ usage: { prompt_tokens: 100, completion_tokens: 25, total_tokens: 125 } })}`,
          'data: [DONE]',
        ].join('\n\n') + '\n\n';
      }

      return {
        ok: true,
        status: 200,
        headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'text/event-stream' : null) },
        body: new ReadableStream({
          start(ctrl) {
            ctrl.enqueue(encoder.encode(sseText));
            ctrl.close();
          },
        }),
      };
    }

    // 2. Custom independent API route `/api/plugins/local-card-agent/llm/stream` bypasses 双马尾 and invokes real server/llm-proxy.mjs!
    if (urlStr === '/api/plugins/local-card-agent/llm/stream') {
      interceptorEvents.push({ url: urlStr, hooked: false });
      const reqBody = JSON.parse(init.body);
      const req = Object.assign(new EventEmitter(), {
        body: reqBody,
        headers: init.headers || {},
        destroyed: false,
      });
      const chunks = [];
      let statusCode = 200;
      const headers = {};
      const res = Object.assign(new EventEmitter(), {
        headersSent: false,
        writableEnded: false,
        status(c) { statusCode = c; return this; },
        setHeader(k, v) { headers[k.toLowerCase()] = v; },
        flushHeaders() { this.headersSent = true; },
        write(data) { chunks.push(typeof data === 'string' ? data : Buffer.from(data).toString('utf8')); return true; },
        json(obj) { chunks.push(JSON.stringify(obj)); this.writableEnded = true; return this; },
        end(data) { if (data) this.write(data); this.writableEnded = true; return this; },
      });
      // Temporarily restore real Node fetch for server/llm-proxy.mjs outbound HTTP request
      globalThis.fetch = realNodeFetch;
      try {
        await streamCustomLlmProxy(req, res, reqBody);
      } finally {
        globalThis.fetch = browserWindowFetchWithTwintailHook;
      }
      const rawBody = chunks.join('');
      const encoder = new TextEncoder();
      return {
        ok: statusCode >= 200 && statusCode < 300,
        status: statusCode,
        headers: { get: (k) => headers[k.toLowerCase()] || 'text/event-stream' },
        body: new ReadableStream({
          start(ctrl) {
            ctrl.enqueue(encoder.encode(rawBody));
            ctrl.close();
          },
        }),
      };
    }

    return realNodeFetch(url, init);
  };

  globalThis.fetch = browserWindowFetchWithTwintailHook;
  t.after(() => { globalThis.fetch = prevFetch; });

  const diagnostics = createDiagnosticsCollector();
  const dispatcher = createLlmDispatcher({ diagnostics });
  const makeRunner = () => createAgentRunner({
    apiClient: {
      persistSessionStep: async (_ws, _sid, patch) => ({ session: { ...patch } }),
    },
    llmDispatcher: dispatcher,
    getSettings,
    getActiveCustomProfile: () => ({ ...customProf, apiKey: 'sk-e2e-browser-only-secret-9999' }),
    getActiveStProfile,
    getHealthSnapshot: () => ({ ok: true, twWorkspace: { installed: true } }),
    diagnostics,
  });

  // ── Run Mode 1: Follow ST Current API (`st`) ──
  updateSettings({ channel: CHANNEL_MODES.ST });
  const s1 = { id: 's_mode1', workspaceId: '_sandbox', title: 'Mode1', messages: [], stepCount: 0, touchedFiles: [] };
  await makeRunner().sendUserMessage(s1, { text: '测试模式1' });
  assert.equal(stBackendHits.length, 1);
  assert.equal(stBackendHits[0].chat_completion_source, 'openai');
  assert.equal(stBackendHits[0].model, 'gpt-4o');
  assert.equal(stBackendHits[0].reverse_proxy, 'https://openai-proxy.example.com/v1');
  assert.ok(stBackendHits[0].messages.some((m) => m.content === 'TWINTAIL_INTERCEPTED_OK'));
  assert.ok(stBackendHits[0].messages.some((m) => String(m.content).includes('STATIC_JB_MARKER')));
  assert.ok(!stBackendHits[0].messages.some((m) => String(m.content).includes('RP_SHOULD_NOT_APPEAR')));

  // ── Run Mode 2: ST Passthrough Profile (`st_profile`) + Hybrid Subagent (CUSTOM) ──
  updateSettings({ channel: CHANNEL_MODES.ST_PROFILE, activeStProfileId: stProfClaude.id });
  const s2 = { id: 's_mode2', workspaceId: '_sandbox', title: 'Mode2', messages: [], stepCount: 0, touchedFiles: [] };
  await makeRunner().sendUserMessage(s2, { text: '测试模式2与子代理' });
  // Turn 2 (tool call) + Turn 3 (final answer) both hit ST backend via 双马尾 interceptor
  assert.equal(stBackendHits.length, 3);
  assert.equal(stBackendHits[1].chat_completion_source, 'claude');
  assert.equal(stBackendHits[1].model, 'claude-sonnet-4-5');
  assert.equal(stBackendHits[1].include_reasoning, true);
  assert.equal(stBackendHits[1].reverse_proxy, undefined, 'ST passthrough cross-source MUST NOT leak openai reverse_proxy');
  assert.ok(stBackendHits[1].messages.some((m) => m.content === 'TWINTAIL_INTERCEPTED_OK'));
  // Hybrid subagent routed to custom independent API via real HTTP server/llm-proxy!
  assert.equal(upstreamCustomHits.length, 1);
  assert.equal(upstreamCustomHits[0].auth, 'Bearer sk-e2e-browser-only-secret-9999');
  assert.equal(upstreamCustomHits[0].body.model, 'custom-real-model');
  assert.ok(upstreamCustomHits[0].body.messages.some((m) => String(m.content).includes('STATIC_JB_MARKER')));

  // ── Run Mode 2b: ST Passthrough Profile with custom source + customUrlOverride ──
  updateSettings({ channel: CHANNEL_MODES.ST_PROFILE, activeStProfileId: stProfCustomRelay.id });
  const s2b = { id: 's_mode2b', workspaceId: '_sandbox', title: 'Mode2b', messages: [], stepCount: 0, touchedFiles: [] };
  await makeRunner().sendUserMessage(s2b, { text: '测试模式2反代' });
  assert.equal(stBackendHits.length, 4);
  assert.equal(stBackendHits[3].chat_completion_source, 'custom');
  assert.equal(stBackendHits[3].model, 'deepseek-r1');
  assert.equal(stBackendHits[3].custom_url, 'https://relay-only.example.com/v1');
  assert.equal(stBackendHits[3].custom_include_headers, undefined);
  assert.ok(stBackendHits[3].messages.some((m) => m.content === 'TWINTAIL_INTERCEPTED_OK'));

  // ── Run Mode 3: Custom Independent API (`custom`) ──
  updateSettings({ channel: CHANNEL_MODES.CUSTOM, activeCustomProfileId: customProf.id });
  const s3 = { id: 's_mode3', workspaceId: '_sandbox', title: 'Mode3', messages: [], stepCount: 0, touchedFiles: [] };
  await makeRunner().sendUserMessage(s3, { text: '测试模式3独立' });
  assert.equal(upstreamCustomHits.length, 2);
  assert.equal(upstreamCustomHits[1].body.model, 'custom-real-model');
  assert.ok(!upstreamCustomHits[1].body.messages.some((m) => m.content === 'TWINTAIL_INTERCEPTED_OK'), 'Custom independent API does NOT pass through 双马尾 window.fetch hook');
  assert.ok(upstreamCustomHits[1].body.messages.some((m) => String(m.content).includes('STATIC_JB_MARKER')), 'Static preset jailbreak MUST still apply in custom independent API');
  assert.equal(s3.messages.at(-1).content, '来自自定义独立 API 的真实 SSE 回复');
  assert.equal(s3.messages.at(-1).meta.reasoning, '独立通道思考');

  // Verify hard invariants across the entire 3-mode lifecycle:
  // 1. ST global chatCompletionSettings NEVER mutated
  assert.equal(JSON.stringify(chatCompletionSettings), oaiSnapshotBefore);
  // 2. Zero API keys persisted in ST extensionSettings or leaked in diagnostics
  assert.ok(!JSON.stringify(stExtSettings).includes('sk-e2e-browser-only-secret-9999'));
  const diagReport = diagnostics.buildReport();
  assert.ok(!JSON.stringify(diagReport).includes('sk-e2e-browser-only-secret-9999'));
  assert.ok(!JSON.stringify(diagReport).includes('STATIC_JB_MARKER'));
  assert.equal(interceptorEvents.filter((e) => e.hooked).length, 4, 'All 4 Follow-ST & ST-Profile turns passed through 双马尾 interceptor');
  assert.equal(interceptorEvents.filter((e) => !e.hooked).length, 2, 'Both Custom API calls went cleanly to Server Plugin proxy');
});
