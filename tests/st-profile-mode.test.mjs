import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';

import { CHANNEL_MODES, SUBAGENT_MODES } from '../shared/constants.js';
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
  getStConnectionProfileById,
  listStConnectionProfiles,
} from '../client/st-bridge.js';
import {
  exportLocalConfigBundle,
  getActiveApiSchemeSummary,
  getActiveReasoningEffort,
  getActiveStProfile,
  getSettings,
  getSubagentPoolDescriptors,
  importLocalConfigBundle,
  saveSettings,
  setActiveReasoningEffort,
  setStProfileModelOverride,
  setStProfileParams,
  updateSettings,
  updateStProfileFetchedModels,
  upsertCustomProfile,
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

function makeSampleStConnectionProfiles() {
  return [
    // 1. Classic ST Claude profile with named proxy preset & dedicated secret-id
    {
      id: 'cm_claude_1',
      mode: 'cc',
      name: '插头保存-Claude反代',
      api: 'claude',
      model: 'claude-sonnet-4-5',
      proxy: 'MyClaudeProxy',
      'secret-id': 'sec-claude-uuid-111',
      'prompt-post-processing': 'merge',
    },
    // 2. Classic ST Google (alias -> makersuite) profile with its own secret-id
    {
      id: 'cm_gemini_2',
      mode: 'cc',
      name: '插头保存-Gemini',
      api: 'google',
      model: 'gemini-2.5-pro',
      'secret-id': 'sec-gemini-uuid-222',
    },
    // 3. Classic ST Custom (OpenAI-compatible) profile with its own api-url & secret-id
    {
      id: 'cm_custom_classic_3',
      mode: 'cc',
      name: '插头保存-中转站A',
      api: 'custom',
      model: 'deepseek-r1',
      'api-url': 'https://relay-a.example.com/v1',
      'secret-id': 'sec-custom-a-333',
      'additional-parameters': '{"reasoning_split":true}',
    },
    // 4. ST v1.20+ atomic custom-connection snapshot profile
    {
      id: 'cm_custom_atomic_4',
      mode: 'cc',
      name: '插头保存-原子中转B',
      api: 'custom',
      'custom-connection': {
        version: 1,
        settings: {
          custom_url: 'https://relay-b.example.com/v1',
          custom_model: 'gpt-5-mini',
          custom_include_headers: 'X-Relay-Tag: B',
          custom_include_body: 'extra_flag: true',
          custom_exclude_body: '- top_k',
          custom_prompt_post_processing: 'semi',
        },
        auth: { mode: 'bearer', required: true },
        credential: { mode: 'reference', id: 'cred-b-444', endpoint: 'https://relay-b.example.com/v1' },
      },
    },
    // 5. Unsupported Text Completion profile (must be filtered out & counted in unsupportedCount)
    {
      id: 'cm_tc_skip',
      mode: 'tc',
      name: '本地 KoboldCpp',
      api: 'koboldcpp',
      model: 'llama-3',
    },
    // 6. Excluded custom-connection profile (must be filtered out & counted in unsupportedCount)
    {
      id: 'cm_excluded_skip',
      mode: 'cc',
      name: '排除连接的模板',
      api: 'custom',
      'custom-connection': { version: 1, excluded: true },
    },
  ];
}

function setupMockEnv(t, {
  oaiSettings = null,
  mainApi = 'openai',
  cmProfiles = null,
  disabledExtensions = [],
} = {}) {
  const doc = createMockDoc();
  const fakeLs = new Map();
  const stExtSettings = {
    disabledExtensions: [...disabledExtensions],
    connectionManager: {
      profiles: cmProfiles !== null ? cmProfiles : makeSampleStConnectionProfiles(),
      selectedProfile: 'cm_claude_1',
    },
  };
  const chatCompletionSettings = oaiSettings || {
    chat_completion_source: 'openai',
    openai_model: 'gpt-4o',
    claude_model: 'claude-3-5-sonnet-20241022',
    custom_model: 'my-custom-default',
    custom_url: 'https://st-global-custom.example.com/v1',
    custom_include_headers: '{"X-ST-Custom":"1"}',
    reverse_proxy: 'https://openai-proxy.example.com/v1',
    proxy_password: 'st-proxy-secret-password',
    proxies: [
      { name: 'None', url: '', password: '' },
      { name: 'MyClaudeProxy', url: 'https://claude-proxy.example.com/v1', password: 'claude-proxy-secret' },
    ],
    prompts: [],
  };
  const CONNECT_API_MAP = {
    openai: { selected: 'openai', source: 'openai' },
    oai: { selected: 'openai', source: 'openai' },
    claude: { selected: 'openai', source: 'claude' },
    google: { selected: 'openai', source: 'makersuite' },
    makersuite: { selected: 'openai', source: 'makersuite' },
    custom: { selected: 'openai', source: 'custom' },
    openrouter: { selected: 'openai', source: 'openrouter' },
    koboldcpp: { selected: 'textgenerationwebui', type: 'koboldcpp' },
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
      CONNECT_API_MAP,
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

test('listStConnectionProfiles reads native ST plug profiles strictly read-only, filters TC/excluded, and buildStGeneratePayload honors secret_id, proxy preset, classic api-url, and atomic custom-connection', (t) => {
  const { chatCompletionSettings, stExtSettings } = setupMockEnv(t);
  const oaiSnap = JSON.stringify(chatCompletionSettings);
  const cmSnap = JSON.stringify(stExtSettings.connectionManager);

  const info = listStConnectionProfiles();
  assert.equal(info.available, true);
  assert.equal(info.disabled, false);
  assert.equal(info.profiles.length, 4, 'Must expose only the 4 supported Chat Completion profiles');
  assert.equal(info.unsupportedCount, 2, 'Must count skipped TC and excluded-custom profiles');

  // 1. Classic Claude profile with proxy preset & secret_id
  const claudeProf = getStConnectionProfileById('cm_claude_1');
  assert.equal(claudeProf.source, 'claude');
  assert.equal(claudeProf.secretId, 'sec-claude-uuid-111');
  const claudePayload = buildStGeneratePayload(
    [{ role: 'user', content: '你好' }],
    { connectionProfile: claudeProf, reasoningEffort: 'high' },
  );
  assert.equal(claudePayload.chat_completion_source, 'claude');
  assert.equal(claudePayload.model, 'claude-sonnet-4-5');
  assert.equal(claudePayload.secret_id, 'sec-claude-uuid-111');
  assert.equal(claudePayload.reverse_proxy, 'https://claude-proxy.example.com/v1');
  assert.equal(claudePayload.proxy_password, 'claude-proxy-secret');
  assert.equal(claudePayload.custom_prompt_post_processing, 'merge');
  assert.equal(claudePayload.include_reasoning, true);
  assert.equal(claudePayload.dryRun, undefined);
  assert.equal(claudePayload.type, undefined);
  assert.equal(claudePayload.tools, undefined);
  assert.equal(claudePayload.response_format, undefined);

  // 2. Classic Google alias -> makersuite profile (does NOT inherit unrelated global openai reverse_proxy)
  const geminiProf = getStConnectionProfileById('cm_gemini_2');
  assert.equal(geminiProf.source, 'makersuite');
  const geminiPayload = buildStGeneratePayload(
    [{ role: 'user', content: '写卡' }],
    { connectionProfile: geminiProf, reasoningEffort: 'medium' },
  );
  assert.equal(geminiPayload.chat_completion_source, 'makersuite');
  assert.equal(geminiPayload.model, 'gemini-2.5-pro');
  assert.equal(geminiPayload.secret_id, 'sec-gemini-uuid-222');
  assert.equal(geminiPayload.reverse_proxy, undefined, 'Profile without proxy MUST NOT leak ST global openai reverse_proxy');
  assert.ok(geminiPayload.thinkingConfig);

  // 3. Classic Custom profile with own api-url, secret_id, additional_parameters (does NOT leak ST global custom headers)
  const customA = getStConnectionProfileById('cm_custom_classic_3');
  const payloadA = buildStGeneratePayload(
    [{ role: 'user', content: 'hi' }],
    { connectionProfile: customA },
  );
  assert.equal(payloadA.chat_completion_source, 'custom');
  assert.equal(payloadA.model, 'deepseek-r1');
  assert.equal(payloadA.custom_url, 'https://relay-a.example.com/v1');
  assert.equal(payloadA.secret_id, 'sec-custom-a-333');
  assert.equal(payloadA.custom_include_headers, undefined, 'Different api-url must not leak ST global custom_include_headers');
  assert.deepEqual(payloadA.additional_parameters, { reasoning_split: true });

  // 4. ST v1.20+ atomic custom-connection snapshot profile (carries custom_auth + include/exclude headers/body)
  const customB = getStConnectionProfileById('cm_custom_atomic_4');
  const payloadB = buildStGeneratePayload(
    [{ role: 'user', content: 'hi' }],
    { connectionProfile: customB, stModelOverride: 'gpt-5' },
  );
  assert.equal(payloadB.chat_completion_source, 'custom');
  assert.equal(payloadB.model, 'gpt-5', 'Plugin-local model override overrides profile default without mutating ST profile');
  assert.equal(payloadB.custom_url, 'https://relay-b.example.com/v1');
  assert.equal(payloadB.custom_include_headers, 'X-Relay-Tag: B');
  assert.equal(payloadB.custom_include_body, 'extra_flag: true');
  assert.equal(payloadB.custom_exclude_body, '- top_k');
  assert.equal(payloadB.custom_prompt_post_processing, 'semi');
  assert.deepEqual(payloadB.custom_auth, {
    version: 1,
    auth: { mode: 'bearer', required: true },
    credential: { mode: 'reference', id: 'cred-b-444', endpoint: 'https://relay-b.example.com/v1' },
  });

  // Hard invariant: ST chatCompletionSettings & connectionManager.profiles remain 100% untouched
  assert.equal(JSON.stringify(chatCompletionSettings), oaiSnap);
  assert.equal(JSON.stringify(stExtSettings.connectionManager), cmSnap);
});

test('ST Connection Profile works even when ST active mainApi is non-openai, and disabled connection-manager reports cleanly', (t) => {
  setupMockEnv(t, { mainApi: 'kobold' });
  const claudeProf = getStConnectionProfileById('cm_claude_1');
  const payload = buildStGeneratePayload(
    [{ role: 'user', content: 'hi' }],
    { connectionProfile: claudeProf },
  );
  assert.equal(payload.chat_completion_source, 'claude');
  assert.equal(payload.model, 'claude-sonnet-4-5');

  // Disabled Connection Manager reports disabled: true & profiles: []
  setupMockEnv(t, { disabledExtensions: ['connection-manager'] });
  const disabledInfo = listStConnectionProfiles();
  assert.equal(disabledInfo.disabled, true);
  assert.deepEqual(disabledInfo.profiles, []);
});

test('fetchStChannelModels authenticates with ST Connection Profile own secret_id, custom_url, custom_auth, and proxy preset', async (t) => {
  setupMockEnv(t);

  // 1. Classic Custom profile with own api-url & secret_id
  const customA = getStConnectionProfileById('cm_custom_classic_3');
  let capturedA = null;
  const resA = await fetchStChannelModels({
    connectionProfile: customA,
    fetchImpl: async (url, init) => {
      assert.equal(url, '/api/backends/chat-completions/status');
      capturedA = JSON.parse(init.body);
      return { ok: true, status: 200, json: async () => ({ data: [{ id: 'deepseek-r1' }, { id: 'deepseek-v3' }] }) };
    },
  });
  assert.equal(capturedA.chat_completion_source, 'custom');
  assert.equal(capturedA.custom_url, 'https://relay-a.example.com/v1');
  assert.equal(capturedA.secret_id, 'sec-custom-a-333');
  assert.equal(capturedA.custom_include_headers, undefined);
  assert.ok(resA.models.some((m) => m.id === 'deepseek-v3'));

  // 2. Atomic custom-connection profile with custom_auth
  const customB = getStConnectionProfileById('cm_custom_atomic_4');
  let capturedB = null;
  await fetchStChannelModels({
    connectionProfile: customB,
    fetchImpl: async (_url, init) => {
      capturedB = JSON.parse(init.body);
      return { ok: true, status: 200, json: async () => ({ data: [{ id: 'gpt-5-mini' }] }) };
    },
  });
  assert.equal(capturedB.custom_url, 'https://relay-b.example.com/v1');
  assert.equal(capturedB.custom_include_headers, 'X-Relay-Tag: B');
  assert.equal(capturedB.custom_auth.credential.id, 'cred-b-444');
});

test('storage.js resolves live ST Connection Profiles with plugin-local overrides, zero apiKey, reasoning effort, and backup round-trip', (t) => {
  const { stExtSettings } = setupMockEnv(t);

  updateSettings({ channel: CHANNEL_MODES.ST_PROFILE, activeStProfileId: 'cm_claude_1' });
  const summary = getActiveApiSchemeSummary();
  assert.equal(summary.channel, CHANNEL_MODES.ST_PROFILE);
  assert.equal(summary.isStProfile, true);
  assert.equal(summary.passesThroughStHooks, true);
  assert.equal(summary.name, '插头保存-Claude反代');
  assert.equal(summary.model, 'claude-sonnet-4-5');
  assert.equal(summary.isModelOverridden, false);

  // Plugin-local model override & reasoning effort NEVER touch ST connectionManager.profiles
  setStProfileModelOverride('cm_claude_1', 'claude-opus-4-1');
  setActiveReasoningEffort('high');
  setStProfileParams('cm_claude_1', { temperature: 0.7, reasoningEffort: 'high' });
  updateStProfileFetchedModels('cm_claude_1', ['claude-opus-4-1', 'claude-sonnet-4-5']);

  assert.equal(getActiveReasoningEffort(), 'high');
  assert.equal(getActiveApiSchemeSummary().model, 'claude-opus-4-1');
  assert.equal(getActiveApiSchemeSummary().isModelOverridden, true);
  assert.equal(stExtSettings.connectionManager.profiles[0].model, 'claude-sonnet-4-5', 'ST native profile MUST remain untouched');

  // Inject accidental apiKey inside stProfileOverrides -> saveSettings strips it
  getSettings().stProfileOverrides.cm_claude_1.apiKey = 'sk-should-be-stripped';
  saveSettings();
  assert.equal(getSettings().stProfileOverrides.cm_claude_1.apiKey, undefined);

  // Subagent pool descriptors read live ST Connection Profiles
  updateSettings({
    subagent: {
      enabled: true,
      mode: SUBAGENT_MODES.MODEL_POOL,
      fixedProfileId: 'cm_gemini_2',
      pool: [
        { profileId: 'st', specialty: '默认' },
        { profileId: 'cm_gemini_2', specialty: '长上下文穿透' },
      ],
    },
  });
  const poolDesc = getSubagentPoolDescriptors();
  assert.equal(poolDesc.length, 2);
  assert.ok(poolDesc[1].name.includes('酒馆连接:makersuite'));

  // Config export/import round-trip preserves activeStProfileId & stProfileOverrides
  const exported = exportLocalConfigBundle({ includeSecrets: false });
  updateSettings({ channel: CHANNEL_MODES.ST, activeStProfileId: '', stProfileOverrides: {} });
  importLocalConfigBundle(exported);
  assert.equal(getSettings().channel, CHANNEL_MODES.ST_PROFILE);
  assert.equal(getSettings().activeStProfileId, 'cm_claude_1');
  assert.equal(getActiveStProfile().modelOverride, 'claude-opus-4-1');
  assert.equal(getActiveStProfile().params.temperature, 0.7);

  // If user deletes ALL profiles in ST plug -> gracefully falls back to Follow-ST
  stExtSettings.connectionManager.profiles = [];
  assert.equal(getActiveStProfile(), null);
  assert.equal(getActiveApiSchemeSummary().channel, CHANNEL_MODES.ST);
});

test('End-to-End 3-Mode Pipeline Simulation: Follow-ST, Native ST Connection Profiles (双马尾 window.fetch hook + multi-secret + hybrid subagent), and Custom Independent API (real HTTP server/llm-proxy)', async (t) => {
  const { chatCompletionSettings, stExtSettings } = setupMockEnv(t);
  chatCompletionSettings.prompts = [
    { identifier: 'jb_static', name: '静态破限', role: 'system', content: 'STATIC_JB_MARKER', enabled: true, injection_position: 0, injection_depth: 0, injection_order: 100 },
    { identifier: 'rp_skip', name: '文风RP', role: 'system', content: 'RP_SHOULD_NOT_APPEAR', enabled: true, injection_position: 0, injection_depth: 0, injection_order: 200 },
  ];
  const oaiSnap = JSON.stringify(chatCompletionSettings);
  const cmSnap = JSON.stringify(stExtSettings.connectionManager);

  // Real local HTTP server emulating an upstream Custom Independent API
  const upstreamCustomHits = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    upstreamCustomHits.push({ url: req.url, auth: req.headers.authorization || '', body });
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
        { profileId: 'cm_custom_classic_3', specialty: '酒馆中转站A穿透子代理' },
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
      assert.equal(parsed.dryRun, undefined);
      assert.equal(parsed.type, undefined);
      assert.equal(parsed.tools, undefined);
      assert.equal(parsed.response_format, undefined);
      assert.equal(parsed.stream, true);

      const hookedPayload = {
        ...parsed,
        messages: [{ role: 'system', content: 'TWINTAIL_INTERCEPTED_OK' }, ...parsed.messages],
      };
      interceptorEvents.push({ url: urlStr, source: parsed.chat_completion_source, model: parsed.model, secret_id: parsed.secret_id || '', hooked: true });
      stBackendHits.push(hookedPayload);
      stTurnCounter += 1;

      const encoder = new TextEncoder();
      let sseText = '';
      // Turn 2 (ST_PROFILE main on cm_claude_1): spawn two subagents — one on cm_custom_classic_3 (different secret_id!) and one on customProf
      if (stTurnCounter === 2) {
        const toolBlock = [
          PROTOCOL_MARKERS.TOOL_CALL_BEGIN,
          'name: spawn_subagent',
          'model_id: cm_custom_classic_3',
          '<<<LCA_ARG:task>>>',
          '用中转站A穿透生成设定',
          '<<<LCA_END_ARG:task>>>',
          PROTOCOL_MARKERS.TOOL_CALL_END,
          PROTOCOL_MARKERS.TOOL_CALL_BEGIN,
          'name: spawn_subagent',
          `model_id: ${customProf.id}`,
          '<<<LCA_ARG:task>>>',
          '用独立通道生成简介',
          '<<<LCA_END_ARG:task>>>',
          PROTOCOL_MARKERS.TOOL_CALL_END,
          PROTOCOL_MARKERS.WAIT_TOOL_SENTINEL,
          'HALLUCINATION_AFTER_SENTINEL',
        ].join('\n');
        sseText = [
          `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: '酒馆连接配置思考流' } }] })}`,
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

    // 2. Custom independent API route bypasses 双马尾 and invokes real server/llm-proxy.mjs
    if (urlStr === '/api/plugins/local-card-agent/llm/stream') {
      interceptorEvents.push({ url: urlStr, hooked: false });
      const reqBody = JSON.parse(init.body);
      const req = Object.assign(new EventEmitter(), { body: reqBody, headers: init.headers || {}, destroyed: false });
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
      globalThis.fetch = realNodeFetch;
      try {
        await streamCustomLlmProxy(req, res, reqBody);
      } finally {
        globalThis.fetch = browserWindowFetchWithTwintailHook;
      }
      const encoder = new TextEncoder();
      return {
        ok: statusCode >= 200 && statusCode < 300,
        status: statusCode,
        headers: { get: (k) => headers[k.toLowerCase()] || 'text/event-stream' },
        body: new ReadableStream({
          start(ctrl) {
            ctrl.enqueue(encoder.encode(chunks.join('')));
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
    apiClient: { persistSessionStep: async (_ws, _sid, patch) => ({ session: { ...patch } }) },
    llmDispatcher: dispatcher,
    getSettings,
    getActiveCustomProfile: () => ({ ...customProf, apiKey: 'sk-e2e-browser-only-secret-9999' }),
    getActiveStProfile,
    getHealthSnapshot: () => ({ ok: true, twWorkspace: { installed: true } }),
    diagnostics,
  });

  // ── Mode 1: Follow ST Current API (`st`) ──
  updateSettings({ channel: CHANNEL_MODES.ST });
  const s1 = { id: 's_mode1', workspaceId: '_sandbox', title: 'M1', messages: [], stepCount: 0, touchedFiles: [] };
  await makeRunner().sendUserMessage(s1, { text: '测试模式1' });
  assert.equal(stBackendHits.length, 1);
  assert.equal(stBackendHits[0].chat_completion_source, 'openai');
  assert.equal(stBackendHits[0].model, 'gpt-4o');
  assert.equal(stBackendHits[0].reverse_proxy, 'https://openai-proxy.example.com/v1');
  assert.ok(stBackendHits[0].messages.some((m) => m.content === 'TWINTAIL_INTERCEPTED_OK'));

  // ── Mode 2: Native ST Connection Profile (`cm_claude_1`) + Multi-Secret ST Subagent (`cm_custom_classic_3`) + Custom Subagent ──
  updateSettings({ channel: CHANNEL_MODES.ST_PROFILE, activeStProfileId: 'cm_claude_1' });
  setStProfileParams('cm_claude_1', { reasoningEffort: 'high' });
  const s2 = { id: 's_mode2', workspaceId: '_sandbox', title: 'M2', messages: [], stepCount: 0, touchedFiles: [] };
  await makeRunner().sendUserMessage(s2, { text: '测试模式2酒馆插头方案与混搭子代理' });

  // Hits: [0]=Mode1, [1]=Mode2 main turn1 (cm_claude_1), [2]=Subagent on cm_custom_classic_3, [3]=Mode2 main turn2 (cm_claude_1)
  assert.equal(stBackendHits.length, 4);
  assert.equal(stBackendHits[1].chat_completion_source, 'claude');
  assert.equal(stBackendHits[1].secret_id, 'sec-claude-uuid-111');
  assert.equal(stBackendHits[1].reverse_proxy, 'https://claude-proxy.example.com/v1');
  assert.equal(stBackendHits[1].include_reasoning, true);
  assert.ok(stBackendHits[1].messages.some((m) => m.content === 'TWINTAIL_INTERCEPTED_OK'));

  // Child subagent on cm_custom_classic_3 used ITS OWN secret_id & api-url AND ALSO passed through 双马尾!
  assert.equal(stBackendHits[2].chat_completion_source, 'custom');
  assert.equal(stBackendHits[2].custom_url, 'https://relay-a.example.com/v1');
  assert.equal(stBackendHits[2].secret_id, 'sec-custom-a-333');
  assert.ok(stBackendHits[2].messages.some((m) => m.content === 'TWINTAIL_INTERCEPTED_OK'));

  // Child subagent on customProf routed through real server/llm-proxy.mjs!
  assert.equal(upstreamCustomHits.length, 1);
  assert.equal(upstreamCustomHits[0].auth, 'Bearer sk-e2e-browser-only-secret-9999');

  // ── Mode 3: Custom Independent API (`custom`) ──
  updateSettings({ channel: CHANNEL_MODES.CUSTOM, activeCustomProfileId: customProf.id });
  const s3 = { id: 's_mode3', workspaceId: '_sandbox', title: 'M3', messages: [], stepCount: 0, touchedFiles: [] };
  await makeRunner().sendUserMessage(s3, { text: '测试模式3独立' });
  assert.equal(upstreamCustomHits.length, 2);
  assert.ok(!upstreamCustomHits[1].body.messages.some((m) => m.content === 'TWINTAIL_INTERCEPTED_OK'));
  assert.ok(upstreamCustomHits[1].body.messages.some((m) => String(m.content).includes('STATIC_JB_MARKER')));
  assert.equal(s3.messages.at(-1).content, '来自自定义独立 API 的真实 SSE 回复');

  // Check diagnostics redaction: zero secret_id, zero proxy_password, zero API keys, zero preset prose
  updateSettings({ channel: CHANNEL_MODES.ST_PROFILE, activeStProfileId: 'cm_claude_1' });
  const diagReport = diagnostics.buildReport();
  const diagJson = JSON.stringify(diagReport);
  assert.equal(diagReport.pipeline.stConnectionProfileCount, 4);
  assert.equal(diagReport.pipeline.stProfileSummary.source, 'claude');
  assert.equal(diagReport.pipeline.stProfileSummary.hasSecretRef, true);
  assert.ok(!diagJson.includes('sec-claude-uuid-111'), 'Diagnostics MUST NEVER leak ST secret_id');
  assert.ok(!diagJson.includes('claude-proxy-secret'), 'Diagnostics MUST NEVER leak ST proxy_password');
  assert.ok(!diagJson.includes('sk-e2e-browser-only-secret-9999'));
  assert.ok(!diagJson.includes('STATIC_JB_MARKER'));

  // Hard invariant: ST global settings & connection profiles remain completely untouched
  assert.equal(JSON.stringify(chatCompletionSettings), oaiSnap);
  assert.equal(JSON.stringify(stExtSettings.connectionManager), cmSnap);

  // Verify resolveSubagentTarget matches native ST Connection Profiles by ID and model name
  const subByModel = resolveSubagentTarget({
    settings: getSettings(),
    mainChannel: CHANNEL_MODES.ST,
    mainCustomProfile: null,
    requestedModelId: 'deepseek-r1',
  });
  assert.equal(subByModel.channel, CHANNEL_MODES.ST_PROFILE);
  assert.equal(subByModel.stProfile.id, 'cm_custom_classic_3');
});

test('UI verification: Settings API page pulls native ST Connection Profiles (NO manual ST-profile form), Composer picker does local override, Subagent & Onboarding show all 3 modes clearly', async (t) => {
  const { doc, stExtSettings } = setupMockEnv(t);
  const cmSnap = JSON.stringify(stExtSettings.connectionManager);

  // 1. Settings API page renders a SINGLE <select> dropdown for native ST plug profiles + 刷新酒馆配置 + NO manual '+ 新建酒馆方案'
  const settingsHost = doc.createElement('div');
  const panel = renderSettingsPanel(settingsHost, {
    initialSubpage: 'api',
    health: { ok: true },
    onSettingsChanged: () => {},
  });

  const apiText = settingsHost.textContent;
  assert.ok(apiText.includes('跟随酒馆当前 API'));
  assert.ok(apiText.includes('酒馆穿透方案（读取酒馆插头已保存方案'));
  assert.ok(apiText.includes('选择酒馆已保存的 API 方案（共 4 个）'));
  assert.ok(apiText.includes('自定义独立 API 方案'));
  assert.ok(apiText.includes('穿透双马尾等拦截插件'));
  assert.ok(apiText.includes('不穿透双马尾等拦截插件'));
  assert.ok(apiText.includes('插头保存-Claude反代'));
  assert.ok(apiText.includes('插头保存-原子中转B'));
  assert.ok(apiText.includes('已自动跳过酒馆中 2 个非 Chat Completion'));
  assert.equal(
    settingsHost.querySelectorAll('button').some((b) => b.textContent.includes('新建酒馆方案')),
    false,
    'Settings API page MUST NOT ask users to manually create ST passthrough profiles — they come from ST plug!',
  );

  // Verify there is a single <select> dropdown containing all 4 supported ST Connection Profiles
  const stSelects = settingsHost.querySelectorAll('select').filter((s) => (s.getAttribute('aria-label') || '').includes('选择酒馆已保存的连接配置'));
  assert.equal(stSelects.length, 1, 'ST passthrough mode MUST render a single dropdown selector');
  assert.equal(stSelects[0].querySelectorAll('option').length, 4);

  // Click '刷新酒馆配置' button
  const refreshStBtn = settingsHost.querySelectorAll('button').find((b) => b.textContent === '刷新酒馆配置');
  assert.ok(refreshStBtn);
  await refreshStBtn.click();
  assert.ok(settingsHost.textContent.includes('刷新读取到 4 个可用'));

  // Select cm_claude_1 directly from the dropdown -> activates ST_PROFILE mode immediately
  const stSelectAfterRefresh = settingsHost.querySelectorAll('select').find((s) => (s.getAttribute('aria-label') || '').includes('选择酒馆已保存的连接配置'));
  assert.ok(stSelectAfterRefresh);
  stSelectAfterRefresh.value = 'cm_claude_1';
  await stSelectAfterRefresh.dispatchEvent('change');
  assert.equal(getSettings().channel, CHANNEL_MODES.ST_PROFILE);
  assert.equal(getSettings().activeStProfileId, 'cm_claude_1');
  panel.destroy();

  // 2. Empty state in ST Connection Profiles shows friendly plug ("插头") guidance
  const savedProfiles = stExtSettings.connectionManager.profiles;
  stExtSettings.connectionManager.profiles = [];
  const emptyHost = doc.createElement('div');
  const emptyPanel = renderSettingsPanel(emptyHost, { initialSubpage: 'api', health: { ok: true }, onSettingsChanged: () => {} });
  assert.ok(emptyHost.textContent.includes('插头（API 连接）→ 连接配置'));
  emptyPanel.destroy();
  stExtSettings.connectionManager.profiles = savedProfiles;

  // 3. Composer model picker in ST_PROFILE mode applies local modelOverride without modifying ST native profile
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
  assert.ok(popEl.textContent.includes('跟随该连接配置模型 (claude-sonnet-4-5)'));
  assert.ok(popEl.textContent.includes('插头 → 连接配置'));
  const searchInp = popEl.querySelector('input');
  searchInp.value = 'claude-opus-4-1';
  await searchInp.dispatchEvent('input');
  const manualPickBtn = popEl.querySelectorAll('button').find((b) => b.textContent.includes('使用局部覆写：claude-opus-4-1'));
  assert.ok(manualPickBtn);
  await manualPickBtn.click();
  assert.equal(getActiveStProfile().modelOverride, 'claude-opus-4-1');
  assert.equal(JSON.stringify(stExtSettings.connectionManager), cmSnap, 'Local model override MUST NEVER mutate ST connectionManager.profiles');
  popovers.destroy();

  // 4. Subagent page lists live ST Connection Profiles + Follow-ST + Custom Independent API
  upsertCustomProfile({ name: '独立 DeepSeek', baseUrl: 'https://ds.test/v1', model: 'deepseek-chat' });
  updateSettings({ subagent: { enabled: true, mode: SUBAGENT_MODES.MODEL_POOL, fixedProfileId: 'st', pool: [] } });
  const subHost = doc.createElement('div');
  const subPanel = renderSettingsPanel(subHost, { initialSubpage: 'subagent-search', health: { ok: true }, onSettingsChanged: () => {} });
  assert.ok(subHost.textContent.includes('跟随酒馆当前 API（穿透拦截插件）'));
  assert.ok(subHost.textContent.includes('酒馆连接配置 · 插头保存-Claude反代'));
  assert.ok(subHost.textContent.includes('自定义独立 · 独立 DeepSeek'));
  subPanel.destroy();

  // 5. Onboarding Step 3 shows all 3 modes with plug explanation
  const obHost = doc.createElement('div');
  const ob = renderOnboardingView(obHost, {
    health: { ok: true, userHandle: 'tester', nodeVersion: 'v22', python3: { available: false }, twWorkspace: { installed: true } },
    onRecheckHealth: async () => {},
    onOpenSettings: () => {},
    onFinishOnboarding: () => {},
  });
  await obHost.querySelectorAll('button').find((b) => b.textContent.includes('下一步')).click();
  await obHost.querySelectorAll('button').find((b) => b.textContent.includes('下一步')).click();
  assert.ok(obHost.textContent.includes('跟随酒馆当前 API'));
  assert.ok(obHost.textContent.includes('读取酒馆「插头」已保存连接配置'));
  assert.ok(obHost.textContent.includes('自定义独立 API'));
  assert.equal(obHost.querySelectorAll('input').filter((i) => i.getAttribute('type') === 'radio').length, 3);
  ob.destroy();
});
