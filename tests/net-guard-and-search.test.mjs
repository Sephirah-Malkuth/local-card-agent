import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

import {
  SSRF_POLICIES,
  assertSafeOutboundUrl,
  classifyIpAddress,
  getSsrfPolicySummary,
  safeFetch,
} from '../server/net-guard.mjs';
import { executeWebSearchProxy } from '../server/web-search.mjs';
import * as serverPlugin from '../server/index.mjs';
import {
  CHANNEL_MODES,
  PERMISSION_MODES,
  WEB_SEARCH_AUTH_MODES,
} from '../shared/constants.js';
import { PROTOCOL_MARKERS } from '../shared/tool-protocol.js';
import { getSettings, updateSettings } from '../client/storage.js';
import { createAgentRunner } from '../client/agent-runner.js';

function createMockRouter() {
  const stack = [];
  const register = (method, routePath, handler) => {
    stack.push({ method, routePath, handler });
  };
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
    const donePromise = new Promise((resolve) => { resolveDone = resolve; });
    const res = {
      statusCode: 200,
      headers: {},
      headersSent: false,
      writableEnded: false,
      destroyed: false,
      chunks: [],
      jsonBody: null,
      status(code) { this.statusCode = code; return this; },
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
      flushHeaders() { this.headersSent = true; },
      write(chunk) { this.headersSent = true; this.chunks.push(String(chunk)); return true; },
      json(obj) { this.headersSent = true; this.jsonBody = obj; this.writableEnded = true; resolveDone(this); return this; },
      end(chunk) { if (chunk !== undefined) this.write(chunk); this.headersSent = true; this.writableEnded = true; resolveDone(this); return this; },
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
          let calledNext = false;
          let nextErr;
          await layer.handler(req, res, (e) => { calledNext = true; nextErr = e; });
          if (!calledNext) return;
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

test('net-guard unconditionally blocks cloud metadata, link-local, IPv4-mapped IPv6, and numeric IPv4 tricks across all policies', async () => {
  assert.equal(classifyIpAddress('169.254.169.254'), 'forbidden_always');
  assert.equal(classifyIpAddress('::ffff:169.254.169.254'), 'forbidden_always');
  assert.equal(classifyIpAddress('::ffff:a9fe:a9fe'), 'forbidden_always');
  assert.equal(classifyIpAddress('100.100.100.200'), 'forbidden_always');
  assert.equal(classifyIpAddress('fd00:ec2::254'), 'forbidden_always');
  assert.equal(classifyIpAddress('fe80::1%eth0'), 'forbidden_always');
  assert.equal(classifyIpAddress('0.0.0.0'), 'forbidden_always');
  assert.equal(classifyIpAddress('::'), 'forbidden_always');
  assert.equal(classifyIpAddress('127.0.0.1'), 'loopback');
  assert.equal(classifyIpAddress('::ffff:127.0.0.1'), 'loopback');
  assert.equal(classifyIpAddress('::1'), 'loopback');
  assert.equal(classifyIpAddress('192.168.1.10'), 'private');
  assert.equal(classifyIpAddress('10.0.0.5'), 'private');
  assert.equal(classifyIpAddress('::ffff:10.0.0.5'), 'private');
  assert.equal(classifyIpAddress('100.64.0.2'), 'private');
  assert.equal(classifyIpAddress('fc00::1'), 'private');
  assert.equal(classifyIpAddress('8.8.8.8'), 'public');

  const alwaysBlockedUrls = [
    'http://169.254.169.254/latest/meta-data/',
    'http://2852039166/latest/meta-data/', // integer IPv4 -> 169.254.169.254
    'http://0xa9fea9fe/latest/meta-data/', // hex IPv4 -> 169.254.169.254
    'http://[::ffff:169.254.169.254]/latest/meta-data/',
    'http://[::ffff:a9fe:a9fe]/latest/meta-data/',
    'http://100.100.100.200/latest/meta-data/',
    'http://[fd00:ec2::254]/latest/meta-data/',
    'http://[fe80::1]/',
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://metadata.google.internal./computeMetadata/v1/',
    'http://0.0.0.0:8000/',
    'file:///etc/passwd',
  ];

  for (const url of alwaysBlockedUrls) {
    await assert.rejects(
      () => assertSafeOutboundUrl(url, {
        policy: SSRF_POLICIES.ALLOW_PRIVATE,
        allowlist: '169.254.169.254,metadata.google.internal,100.100.100.200',
      }),
      (err) => err.code === 'SSRF_BLOCKED' || err.code === 'INVALID_URL',
      `Expected ${url} to be unconditionally blocked`,
    );
  }
});

test('net-guard enforces allow_private / allow_loopback / strict policies, allowlist exceptions, and async DNS rebinding check', async () => {
  // allow_private permits loopback & RFC1918
  await assertSafeOutboundUrl('http://127.0.0.1:11434/v1', { policy: SSRF_POLICIES.ALLOW_PRIVATE });
  await assertSafeOutboundUrl('http://192.168.1.50:8080/v1', { policy: SSRF_POLICIES.ALLOW_PRIVATE });

  // allow_loopback permits 127.0.0.1 / ::1, blocks private LAN unless allowlisted
  await assertSafeOutboundUrl('http://127.0.0.1:11434/v1', { policy: SSRF_POLICIES.ALLOW_LOOPBACK });
  await assertSafeOutboundUrl('http://[::1]:11434/v1', { policy: SSRF_POLICIES.ALLOW_LOOPBACK });
  await assert.rejects(
    () => assertSafeOutboundUrl('http://192.168.1.50:8080/v1', { policy: SSRF_POLICIES.ALLOW_LOOPBACK }),
    (err) => err.statusCode === 403 && err.code === 'SSRF_BLOCKED',
  );
  await assertSafeOutboundUrl('http://192.168.1.50:8080/v1', {
    policy: SSRF_POLICIES.ALLOW_LOOPBACK,
    allowlist: '192.168.1.0/24',
  });

  // strict blocks both loopback and private, unless explicitly allowlisted
  await assert.rejects(
    () => assertSafeOutboundUrl('http://127.0.0.1:8000/v1', { policy: SSRF_POLICIES.STRICT }),
    (err) => err.statusCode === 403 && err.code === 'SSRF_BLOCKED',
  );
  await assert.rejects(
    () => assertSafeOutboundUrl('http://localhost:8000/v1', { policy: SSRF_POLICIES.STRICT }),
    (err) => err.statusCode === 403 && err.code === 'SSRF_BLOCKED',
  );
  await assertSafeOutboundUrl('http://ollama.lan:11434/v1', {
    policy: SSRF_POLICIES.STRICT,
    allowlist: '*.lan',
    lookupImpl: async () => [{ address: '10.0.0.25', family: 4 }],
  });

  // DNS rebinding: hostname resolves to cloud metadata or mixed public+private in strict mode
  await assert.rejects(
    () => assertSafeOutboundUrl('https://rebind.evil.test/v1', {
      policy: SSRF_POLICIES.ALLOW_PRIVATE,
      lookupImpl: async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '169.254.169.254', family: 4 },
      ],
    }),
    (err) => err.statusCode === 403 && err.code === 'SSRF_BLOCKED',
  );

  await assert.rejects(
    () => assertSafeOutboundUrl('https://internal.evil.test/v1', {
      policy: SSRF_POLICIES.STRICT,
      lookupImpl: async () => [{ address: '10.0.0.12', family: 4 }],
    }),
    (err) => err.statusCode === 403 && err.code === 'SSRF_BLOCKED',
  );
});

test('safeFetch validates every redirect hop, caps at 3 hops, and strips auth headers on cross-origin redirects', async () => {
  const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];

  // 1. 302 redirect from public domain -> cloud metadata MUST be blocked
  await assert.rejects(
    () => safeFetch('https://api.example.com/start', {
      method: 'POST',
      headers: { Authorization: 'Bearer sk-secret' },
    }, {
      lookupImpl: publicLookup,
      fetchImpl: async () => new Response('', {
        status: 302,
        headers: { location: 'http://169.254.169.254/latest/meta-data/' },
      }),
    }),
    (err) => err.statusCode === 403 && err.code === 'SSRF_BLOCKED',
  );

  // 2. Cross-origin redirect strips Authorization & X-API-Key; same-origin preserves them
  const seenRequests = [];
  const resp = await safeFetch('https://origin-a.example.com/v1/search', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer sk-top-secret',
      'X-API-Key': 'key-top-secret',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ q: 'hi' }),
  }, {
    lookupImpl: publicLookup,
    fetchImpl: async (url, init) => {
      seenRequests.push({ url, method: init.method, headers: { ...init.headers }, hasBody: init.body !== undefined });
      if (seenRequests.length === 1) {
        return new Response('', { status: 307, headers: { location: '/v2/search' } }); // same-origin
      }
      if (seenRequests.length === 2) {
        return new Response('', { status: 302, headers: { location: 'https://origin-b.example.com/final' } }); // cross-origin
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });

  assert.equal(resp.status, 200);
  assert.equal(seenRequests.length, 3);
  // Hop 2 (same-origin 307): preserves method, body & auth
  assert.equal(seenRequests[1].method, 'POST');
  assert.equal(seenRequests[1].headers.Authorization, 'Bearer sk-top-secret');
  assert.equal(seenRequests[1].hasBody, true);
  // Hop 3 (cross-origin 302): stripped Authorization & X-API-Key, switched POST->GET, dropped body
  assert.equal(seenRequests[2].method, 'GET');
  assert.equal(seenRequests[2].headers.Authorization, undefined);
  assert.equal(seenRequests[2].headers['X-API-Key'], undefined);
  assert.equal(seenRequests[2].hasBody, false);

  // 3. Exceeding 3 redirect hops MUST fail with SSRF_REDIRECT_LIMIT
  await assert.rejects(
    () => safeFetch('https://loop.example.com/0', {}, {
      lookupImpl: publicLookup,
      fetchImpl: async (url) => {
        const next = Number(url.split('/').pop()) + 1;
        return new Response('', { status: 302, headers: { location: `https://loop.example.com/${next}` } });
      },
    }),
    (err) => err.statusCode === 403 && err.code === 'SSRF_REDIRECT_LIMIT',
  );
});

test('LLM proxy routes & /health enforce SSRF protection and expose read-only ssrfPolicy summary', async (t) => {
  const mock = createMockRouter();
  await serverPlugin.init(mock.router);
  t.after(() => serverPlugin.exit());

  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'lca-ssrf-route-'));
  t.after(() => fs.rm(tmpBase, { recursive: true, force: true }));
  const userA = { profile: { handle: 'alice' }, directories: { root: path.join(tmpBase, 'alice') } };
  await fs.mkdir(userA.directories.root, { recursive: true });

  const healthRes = await mock.dispatch({ method: 'GET', url: '/health', user: userA });
  assert.equal(healthRes.statusCode, 200);
  assert.equal(healthRes.jsonBody.ssrfPolicy.policy, getSsrfPolicySummary().policy);

  const modelsBlocked = await mock.dispatch({
    method: 'POST',
    url: '/llm/models',
    user: userA,
    body: { baseUrl: 'http://169.254.169.254/latest/meta-data' },
  });
  assert.equal(modelsBlocked.statusCode, 403);
  assert.equal(modelsBlocked.jsonBody.code, 'SSRF_BLOCKED');

  const streamBlocked = await mock.dispatch({
    method: 'POST',
    url: '/llm/stream',
    user: userA,
    body: {
      baseUrl: 'http://[::ffff:169.254.169.254]/v1',
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'hi' }],
    },
  });
  assert.equal(streamBlocked.statusCode, 403);
  assert.equal(streamBlocked.jsonBody.code, 'SSRF_BLOCKED');
});

test('web_search authMode sends API key through ONE explicit channel only and propagates through storage & agent-runner', async (t) => {
  const captured = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      captured.push({
        method: req.method,
        authorization: req.headers.authorization || '',
        xApiKey: req.headers['x-api-key'] || '',
        body: rawBody ? JSON.parse(rawBody) : null,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ results: [{ title: 'OK', url: 'https://example.com', snippet: 'good' }] }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const endpointUrl = `http://127.0.0.1:${server.address().port}/search`;
  const KEY = 'tvly-single-channel-secret-42';

  // 1. Default / bearer: ONLY Authorization header
  await executeWebSearchProxy({ endpointUrl, apiKey: KEY, query: 'q1' });
  assert.equal(captured[0].authorization, `Bearer ${KEY}`);
  assert.equal(captured[0].xApiKey, '');
  assert.equal(captured[0].body.api_key, undefined);

  // 2. x-api-key: ONLY X-API-Key header
  await executeWebSearchProxy({ endpointUrl, apiKey: KEY, query: 'q2', authMode: WEB_SEARCH_AUTH_MODES.X_API_KEY });
  assert.equal(captured[1].authorization, '');
  assert.equal(captured[1].xApiKey, KEY);
  assert.equal(captured[1].body.api_key, undefined);

  // 3. body: ONLY POST JSON body api_key
  await executeWebSearchProxy({ endpointUrl, apiKey: KEY, query: 'q3', authMode: WEB_SEARCH_AUTH_MODES.BODY });
  assert.equal(captured[2].authorization, '');
  assert.equal(captured[2].xApiKey, '');
  assert.equal(captured[2].body.api_key, KEY);

  // 4. GET + body + apiKey -> HTTP 400 INVALID_SEARCH_AUTH_MODE
  await assert.rejects(
    () => executeWebSearchProxy({
      endpointUrl,
      apiKey: KEY,
      query: 'q4',
      method: 'GET',
      authMode: WEB_SEARCH_AUTH_MODES.BODY,
    }),
    (err) => err.statusCode === 400 && err.code === 'INVALID_SEARCH_AUTH_MODE',
  );

  // 5. Storage normalization & AgentRunner passthrough of authMode
  const prevST = globalThis.SillyTavern;
  const fakeExtSettings = {};
  globalThis.SillyTavern = {
    getContext: () => ({ extensionSettings: fakeExtSettings, saveSettingsDebounced: () => {} }),
  };
  t.after(() => { globalThis.SillyTavern = prevST; });

  assert.equal(getSettings().webSearch.authMode, WEB_SEARCH_AUTH_MODES.BEARER);
  updateSettings({
    webSearch: { enabled: true, endpointUrl, method: 'POST', authMode: WEB_SEARCH_AUTH_MODES.X_API_KEY },
  });
  assert.equal(getSettings().webSearch.authMode, WEB_SEARCH_AUTH_MODES.X_API_KEY);

  let runnerPayload = null;
  let turn = 0;
  const runner = createAgentRunner({
    apiClient: {
      persistSessionStep: async () => ({ ok: true }),
      executeTool: async () => ({ ok: true, output: {} }),
      executeWebSearch: async (payload) => {
        runnerPayload = payload;
        return { ok: true, text: 'ok', durationMs: 5 };
      },
    },
    llmDispatcher: {
      async runCompletion() {
        turn += 1;
        if (turn === 1) {
          return {
            text: [
              PROTOCOL_MARKERS.TOOL_CALL_BEGIN,
              'name: web_search',
              'query: test auth mode',
              PROTOCOL_MARKERS.TOOL_CALL_END,
              PROTOCOL_MARKERS.WAIT_TOOL_SENTINEL,
            ].join('\n'),
            abortedBySentinel: true,
          };
        }
        return { text: 'done', abortedBySentinel: false };
      },
    },
    getSettings: () => ({
      channel: CHANNEL_MODES.ST,
      customProfiles: [],
      subagent: { mode: 'follow_main', fixedProfileId: 'st', pool: [] },
      webSearch: getSettings().webSearch,
      permissionMode: PERMISSION_MODES.WORKSPACE_AUTO,
      maxSteps: 5,
      selectedPresetPromptIds: [],
    }),
    getActiveCustomProfile: () => null,
    getWebSearchApiKey: () => KEY,
    getHealthSnapshot: () => ({ twWorkspace: { installed: false } }),
    listPresetEntriesFn: () => [],
  });

  await runner.sendUserMessage({ id: 's_ws_auth', workspaceId: '_sandbox', messages: [], steps: [], touchedFiles: [] }, { text: '搜一下' });
  assert.equal(runnerPayload?.authMode, WEB_SEARCH_AUTH_MODES.X_API_KEY);
});
