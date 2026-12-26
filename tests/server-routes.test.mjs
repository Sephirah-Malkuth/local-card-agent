import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

import { PROTOCOL_MARKERS } from '../shared/tool-protocol.js';
import * as serverPlugin from '../server/index.mjs';

function createMockRouter() {
  const stack = [];
  const register = (method, routePath, handler) => {
    stack.push({ method, routePath, handler });
  };
  const router = {
    use(fn) {
      stack.push({ method: 'USE', routePath: null, handler: fn });
    },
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
      if (pParts[i].startsWith(':')) {
        params[pParts[i].slice(1)] = decodeURIComponent(aParts[i]);
      } else if (pParts[i] !== aParts[i]) {
        return null;
      }
    }
    return params;
  }

  async function dispatch({ method = 'GET', url = '/', body = undefined, user = undefined, headers = {} }) {
    const parsedUrl = new URL(url, 'http://localhost');
    const req = new EventEmitter();
    req.method = method;
    req.url = url;
    req.headers = headers;
    req.query = Object.fromEntries(parsedUrl.searchParams.entries());
    req.params = {};
    req.body = body;
    req.user = user;

    let resolveDone;
    const donePromise = new Promise((resolve) => {
      resolveDone = resolve;
    });

    const res = {
      statusCode: 200,
      headers: {},
      headersSent: false,
      writableEnded: false,
      destroyed: false,
      chunks: [],
      jsonBody: null,
      status(code) {
        this.statusCode = code;
        return this;
      },
      setHeader(k, v) {
        this.headers[k.toLowerCase()] = v;
      },
      flushHeaders() {
        this.headersSent = true;
      },
      write(chunk) {
        this.headersSent = true;
        this.chunks.push(String(chunk));
        return true;
      },
      json(obj) {
        this.headersSent = true;
        this.jsonBody = obj;
        this.writableEnded = true;
        resolveDone(this);
        return this;
      },
      end(chunk) {
        if (chunk !== undefined) this.write(chunk);
        this.headersSent = true;
        this.writableEnded = true;
        resolveDone(this);
        return this;
      },
    };

    let idx = 0;
    const runNext = async (err) => {
      while (idx < stack.length) {
        const layer = stack[idx];
        idx += 1;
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
          await layer.handler(req, res, (e) => {
            calledNext = true;
            nextErr = e;
          });
          if (!calledNext) return;
          if (nextErr) {
            await runNext(nextErr);
            return;
          }
          continue;
        }
        if (layer.method === method) {
          const params = matchRoute(layer.routePath, parsedUrl.pathname);
          if (params) {
            req.params = params;
            let nextErr;
            await layer.handler(req, res, (e) => {
              nextErr = e;
            });
            if (nextErr) {
              await runNext(nextErr);
            }
            return;
          }
        }
      }
      if (!res.writableEnded) {
        res.status(404).json({ ok: false, error: 'Not found' });
      }
    };

    await runNext();
    return donePromise;
  }

  return { router, dispatch };
}

async function listAllFilesRecursive(dir) {
  const out = [];
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const item of entries) {
    const full = path.join(dir, item.name);
    if (item.isDirectory()) {
      out.push(...await listAllFilesRecursive(full));
    } else {
      out.push(full);
    }
  }
  return out;
}

test('Server Plugin ESM contract, multi-user isolation, sessions, tools, and zero-key-persistence SSE proxy', async (t) => {
  assert.equal(serverPlugin.info.id, 'local-card-agent');
  const mock = createMockRouter();
  await serverPlugin.init(mock.router);
  t.after(() => serverPlugin.exit());

  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'lca-routes-'));
  t.after(() => fs.rm(tmpBase, { recursive: true, force: true }));

  const userA = {
    profile: { handle: 'alice' },
    directories: { root: path.join(tmpBase, 'alice') },
  };
  const userB = {
    profile: { handle: 'bob' },
    directories: { root: path.join(tmpBase, 'bob') },
  };
  await fs.mkdir(userA.directories.root, { recursive: true });
  await fs.mkdir(userB.directories.root, { recursive: true });

  // 1. Missing req.user fails with 401
  const unauthRes = await mock.dispatch({ method: 'GET', url: '/health' });
  assert.equal(unauthRes.statusCode, 401);

  // 2. Health succeeds with user isolation & safe workspacePathDisplay
  const healthRes = await mock.dispatch({ method: 'GET', url: '/health', user: userA });
  assert.equal(healthRes.statusCode, 200);
  assert.equal(healthRes.jsonBody.ok, true);
  assert.equal(healthRes.jsonBody.userHandle, 'alice');
  assert.equal(healthRes.jsonBody.isolationActive, true);
  assert.equal(healthRes.jsonBody.workspacePathDisplay, '<dataRoot>/alice/local-card-agent');
  assert.equal(healthRes.jsonBody.python3.available, true);

  // 3. Session creation & step persistence isolated per user
  const created = await mock.dispatch({
    method: 'POST',
    url: '/sessions',
    user: userA,
    body: { title: 'Alice Session' },
  });
  assert.equal(created.statusCode, 201);
  const sid = created.jsonBody.session.id;

  const stepped = await mock.dispatch({
    method: 'POST',
    url: `/sessions/${sid}/step`,
    user: userA,
    body: {
      status: 'paused',
      stepCount: 1,
      messages: [{ role: 'user', content: '写一张卡' }],
      touchedFiles: ['src/card.md'],
      resumeState: { canResume: true, reason: 'backgrounded', stepIndex: 1 },
    },
  });
  assert.equal(stepped.statusCode, 200);
  assert.equal(stepped.jsonBody.session.resumeState.canResume, true);

  // User B cannot see Alice's session
  const bobList = await mock.dispatch({ method: 'GET', url: '/sessions', user: userB });
  assert.equal(bobList.jsonBody.sessions.length, 0);
  const bobGet = await mock.dispatch({ method: 'GET', url: `/sessions/${sid}`, user: userB });
  assert.equal(bobGet.statusCode, 404);

  // 4. Tool execution route
  const toolRes = await mock.dispatch({
    method: 'POST',
    url: '/tools/execute',
    user: userA,
    body: {
      name: 'write_file',
      args: { path: 'src/hello.txt', content: 'hello world' },
    },
  });
  assert.equal(toolRes.statusCode, 200);
  assert.equal(toolRes.jsonBody.ok, true);
  assert.equal(toolRes.jsonBody.output.path, 'src/hello.txt');

  // 5. Custom LLM proxy streams SSE, aborts on sentinel, and never persists API key
  const SECRET_KEY = 'sk-super-secret-never-write-to-disk-99999';
  let sawAuthHeader = '';
  let upstreamAborted = false;

  const upstream = http.createServer((req, res) => {
    sawAuthHeader = req.headers.authorization || '';
    req.on('close', () => {
      upstreamAborted = true;
    });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const chunks = [
      '我将查看文件\n<<<LCA_TOOL_CALL>>>\nname: list_files\n<<<LCA_END_TOOL_CALL>>>\n<<<LCA_WAI',
      `T_TOOL>>>\n幻觉后续输出不应出现`,
    ];
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: chunks[0] } }] })}\n\n`);
    setTimeout(() => {
      if (!res.writableEnded) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: chunks[1] } }] })}\n\n`);
      }
    }, 15);
    setTimeout(() => {
      if (!res.writableEnded) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '更多幻觉' } }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      }
    }, 200);
  });

  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => upstream.close());
  const port = upstream.address().port;

  const streamRes = await mock.dispatch({
    method: 'POST',
    url: '/llm/stream',
    user: userA,
    body: {
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: SECRET_KEY,
      model: 'test-model',
      messages: [{ role: 'user', content: 'hi' }],
    },
  });

  assert.equal(sawAuthHeader, `Bearer ${SECRET_KEY}`);
  const combinedSse = streamRes.chunks.join('');
  assert.ok(combinedSse.includes('"abortedBySentinel":true'));
  assert.ok(!combinedSse.includes('幻觉后续输出不应出现'));
  assert.ok(!combinedSse.includes(PROTOCOL_MARKERS.WAIT_TOOL_SENTINEL));
  assert.ok(!combinedSse.includes(SECRET_KEY));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(upstreamAborted, true);

  // Verify ZERO files on disk contain SECRET_KEY
  const diskFiles = await listAllFilesRecursive(tmpBase);
  for (const file of diskFiles) {
    const content = await fs.readFile(file, 'utf8');
    assert.ok(!content.includes(SECRET_KEY), `API key leaked to disk file: ${file}`);
  }
});

test('POST /llm/models normalizes URLs, parses OpenAI & proxy formats, redacts errors, and never persists API key', async (t) => {
  const mock = createMockRouter();
  await serverPlugin.init(mock.router);
  t.after(() => serverPlugin.exit());

  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'lca-models-'));
  t.after(() => fs.rm(tmpBase, { recursive: true, force: true }));
  const userA = {
    profile: { handle: 'alice' },
    directories: { root: path.join(tmpBase, 'alice') },
  };
  await fs.mkdir(userA.directories.root, { recursive: true });

  const SECRET_KEY = 'sk-models-transient-secret-77777';
  const requestedPaths = [];
  let sawAuth = '';

  const upstream = http.createServer((req, res) => {
    requestedPaths.push(req.url);
    sawAuth = req.headers.authorization || '';
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        object: 'list',
        data: [
          { id: 'gpt-4o', owned_by: 'openai' },
          { id: 'claude-sonnet-4-5', owned_by: 'anthropic', display_name: 'Claude Sonnet 4.5' },
          { id: 'gpt-4o', owned_by: 'openai' }, // duplicate
        ],
      }));
      return;
    }
    if (req.url === '/alt/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([
        'deepseek-reasoner',
        { id: 'deepseek-chat', display_name: 'DeepSeek Chat' },
      ]));
      return;
    }
    if (req.url === '/err/models') {
      res.writeHead(401, { 'Content-Type': 'text/plain' });
      res.end(`Invalid key ${SECRET_KEY} at https://upstream.test/v1/models?token=abc`);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  });

  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => upstream.close());
  const port = upstream.address().port;

  // 1. Standard /v1/chat/completions URL normalizes to /v1/models, deduplicates & sorts
  const res1 = await mock.dispatch({
    method: 'POST',
    url: '/llm/models',
    user: userA,
    body: { baseUrl: `http://127.0.0.1:${port}/v1/chat/completions`, apiKey: SECRET_KEY },
  });
  assert.equal(res1.statusCode, 200);
  assert.equal(sawAuth, `Bearer ${SECRET_KEY}`);
  assert.deepEqual(res1.jsonBody.models.map((m) => m.id), ['claude-sonnet-4-5', 'gpt-4o']);
  assert.equal(res1.jsonBody.models[0].label, 'claude-sonnet-4-5 (Claude Sonnet 4.5)');

  // 2. Root baseUrl without /v1 resolves to /v1/models
  const resRoot = await mock.dispatch({
    method: 'POST',
    url: '/llm/models',
    user: userA,
    body: { baseUrl: `http://127.0.0.1:${port}`, apiKey: SECRET_KEY },
  });
  assert.equal(resRoot.statusCode, 200);
  assert.equal(resRoot.jsonBody.count, 2);

  // 3. Alternative plain-array reverse proxy payload
  const resAlt = await mock.dispatch({
    method: 'POST',
    url: '/llm/models',
    user: userA,
    body: { baseUrl: `http://127.0.0.1:${port}/alt` },
  });
  assert.equal(resAlt.statusCode, 200);
  assert.deepEqual(resAlt.jsonBody.models.map((m) => m.id), ['deepseek-chat', 'deepseek-reasoner']);

  // 4. Error response strips apiKey & query string
  const resErr = await mock.dispatch({
    method: 'POST',
    url: '/llm/models',
    user: userA,
    body: { baseUrl: `http://127.0.0.1:${port}/err`, apiKey: SECRET_KEY },
  });
  assert.equal(resErr.statusCode, 401);
  assert.ok(!resErr.jsonBody.error.includes(SECRET_KEY));
  assert.ok(!resErr.jsonBody.error.includes('token=abc'));

  // 5. Rejects non-http protocol
  const resBadProto = await mock.dispatch({
    method: 'POST',
    url: '/llm/models',
    user: userA,
    body: { baseUrl: 'file:///etc/passwd' },
  });
  assert.equal(resBadProto.statusCode, 400);

  // 6. Zero disk persistence of API key
  const diskFiles = await listAllFilesRecursive(tmpBase);
  for (const file of diskFiles) {
    const content = await fs.readFile(file, 'utf8');
    assert.ok(!content.includes(SECRET_KEY), `API key leaked to disk file: ${file}`);
  }
});

test('POST /llm/stream omits empty optional inference params and forwards only explicit valid params', async (t) => {
  const mock = createMockRouter();
  await serverPlugin.init(mock.router);
  t.after(() => serverPlugin.exit());

  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'lca-params-'));
  t.after(() => fs.rm(tmpBase, { recursive: true, force: true }));
  const userA = {
    profile: { handle: 'alice' },
    directories: { root: path.join(tmpBase, 'alice') },
  };
  await fs.mkdir(userA.directories.root, { recursive: true });

  const capturedBodies = [];
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      capturedBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' } }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });

  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => upstream.close());
  const port = upstream.address().port;

  // Case 1: Empty / null / blank optional params MUST NOT appear in upstream payload
  await mock.dispatch({
    method: 'POST',
    url: '/llm/stream',
    user: userA,
    body: {
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: 'o3-mini',
      messages: [{ role: 'user', content: 'ping' }],
      temperature: null,
      topP: '',
      maxTokens: null,
      presencePenalty: undefined,
      frequencyPenalty: '',
      reasoningEffort: '   ',
    },
  });

  const emptyPayload = capturedBodies[0];
  for (const key of [
    'temperature',
    'top_p',
    'max_tokens',
    'presence_penalty',
    'frequency_penalty',
    'reasoning_effort',
    'tools',
    'response_format',
  ]) {
    assert.equal(Object.prototype.hasOwnProperty.call(emptyPayload, key), false, `Unexpected key in empty payload: ${key}`);
  }

  // Case 2: Explicit values (including 0) ARE forwarded accurately
  await mock.dispatch({
    method: 'POST',
    url: '/llm/stream',
    user: userA,
    body: {
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: 'deepseek-chat',
      messages: [{ role: 'user', content: 'ping' }],
      temperature: 0,
      topP: 0.9,
      maxTokens: 1024,
      presencePenalty: 0.2,
      frequencyPenalty: -0.1,
      reasoningEffort: 'medium',
    },
  });

  const fullPayload = capturedBodies[1];
  assert.equal(fullPayload.temperature, 0);
  assert.equal(fullPayload.top_p, 0.9);
  assert.equal(fullPayload.max_tokens, 1024);
  assert.equal(fullPayload.presence_penalty, 0.2);
  assert.equal(fullPayload.frequency_penalty, -0.1);
  assert.equal(fullPayload.reasoning_effort, 'medium');
});

test('Workspaces listing/creation, session rename/archive, cross-workspace scope=all, and multi-user isolation', async (t) => {
  const mock = createMockRouter();
  await serverPlugin.init(mock.router);
  t.after(() => serverPlugin.exit());

  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'lca-ws-'));
  t.after(() => fs.rm(tmpBase, { recursive: true, force: true }));
  const userA = {
    profile: { handle: 'alice' },
    directories: { root: path.join(tmpBase, 'alice') },
  };
  const userB = {
    profile: { handle: 'bob' },
    directories: { root: path.join(tmpBase, 'bob') },
  };
  await fs.mkdir(userA.directories.root, { recursive: true });
  await fs.mkdir(userB.directories.root, { recursive: true });

  // 1. Default workspace _sandbox exists
  const wsInit = await mock.dispatch({ method: 'GET', url: '/workspaces', user: userA });
  assert.equal(wsInit.statusCode, 200);
  assert.equal(wsInit.jsonBody.workspaces.length, 1);
  assert.equal(wsInit.jsonBody.workspaces[0].id, '_sandbox');

  // 2. Create blank workspace + reject invalid & duplicate
  const wsBad = await mock.dispatch({ method: 'POST', url: '/workspaces', user: userA, body: { workspaceId: '../escape' } });
  assert.equal(wsBad.statusCode, 400);

  const wsCreate = await mock.dispatch({ method: 'POST', url: '/workspaces', user: userA, body: { workspaceId: 'card_alpha' } });
  assert.equal(wsCreate.statusCode, 201);
  assert.equal(wsCreate.jsonBody.workspace.id, 'card_alpha');

  const wsDup = await mock.dispatch({ method: 'POST', url: '/workspaces', user: userA, body: { workspaceId: 'card_alpha' } });
  assert.equal(wsDup.statusCode, 409);

  // 3. Create sessions across workspaces, rename via PATCH, archive via POST /meta
  const s1 = (await mock.dispatch({
    method: 'POST',
    url: '/sessions',
    user: userA,
    body: { workspaceId: '_sandbox', title: '沙箱初稿' },
  })).jsonBody.session;
  await new Promise((r) => setTimeout(r, 10));
  const s2 = (await mock.dispatch({
    method: 'POST',
    url: '/sessions',
    user: userA,
    body: { workspaceId: 'card_alpha', title: '阿尔法角色卡' },
  })).jsonBody.session;

  const renamed = await mock.dispatch({
    method: 'PATCH',
    url: `/sessions/${s1.id}`,
    user: userA,
    body: { workspaceId: '_sandbox', title: '沙箱改名版' },
  });
  assert.equal(renamed.statusCode, 200);
  assert.equal(renamed.jsonBody.session.title, '沙箱改名版');

  // Archive s1 via POST /meta fallback route
  const archived = await mock.dispatch({
    method: 'POST',
    url: `/sessions/${s1.id}/meta`,
    user: userA,
    body: { workspaceId: '_sandbox', archived: true },
  });
  assert.equal(archived.statusCode, 200);
  assert.equal(archived.jsonBody.session.archived, true);

  // Default cross-workspace listing excludes archived s1
  const activeAll = await mock.dispatch({
    method: 'GET',
    url: '/sessions?scope=all',
    user: userA,
  });
  assert.equal(activeAll.statusCode, 200);
  assert.deepEqual(activeAll.jsonBody.sessions.map((s) => s.id), [s2.id]);

  // includeArchived=1 returns both across workspaces
  const withArchived = await mock.dispatch({
    method: 'GET',
    url: '/sessions?scope=all&includeArchived=1',
    user: userA,
  });
  assert.equal(withArchived.jsonBody.sessions.length, 2);
  assert.ok(withArchived.jsonBody.sessions.some((s) => s.id === s1.id && s.archived === true && s.title === '沙箱改名版'));

  // Unarchive restores s1
  await mock.dispatch({
    method: 'PATCH',
    url: `/sessions/${s1.id}`,
    user: userA,
    body: { workspaceId: '_sandbox', archived: false },
  });
  const activeAllAfter = await mock.dispatch({ method: 'GET', url: '/sessions?scope=all', user: userA });
  assert.equal(activeAllAfter.jsonBody.sessions.length, 2);

  // 4. Multi-user isolation: Bob sees only his own _sandbox and 0 sessions
  const bobWs = await mock.dispatch({ method: 'GET', url: '/workspaces', user: userB });
  assert.deepEqual(bobWs.jsonBody.workspaces.map((w) => w.id), ['_sandbox']);
  const bobAll = await mock.dispatch({ method: 'GET', url: '/sessions?scope=all&includeArchived=1', user: userB });
  assert.equal(bobAll.jsonBody.sessions.length, 0);
  const bobMutate = await mock.dispatch({
    method: 'PATCH',
    url: `/sessions/${s2.id}`,
    user: userB,
    body: { workspaceId: 'card_alpha', title: 'Hijack' },
  });
  assert.equal(bobMutate.statusCode, 404);
});
