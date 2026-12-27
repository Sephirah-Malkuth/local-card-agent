import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

import { PROTOCOL_MARKERS } from '../shared/tool-protocol.js';
import * as serverPlugin from '../server/index.mjs';
import { createMinimalPngBuffer, writeCardToPngBuffer } from '../server/png-card.mjs';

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

test('P1-3 backend: multimodal session media externalization + sandboxed card cover/asset upload route', async (t) => {
  const mock = createMockRouter();
  await serverPlugin.init(mock.router);
  t.after(() => serverPlugin.exit());

  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'lca-p1-3-'));
  t.after(() => fs.rm(tmpBase, { recursive: true, force: true }));

  const aliceRoot = path.join(tmpBase, 'alice');
  const bobRoot = path.join(tmpBase, 'bob');
  await fs.mkdir(path.join(aliceRoot, 'characters'), { recursive: true });
  await fs.mkdir(path.join(aliceRoot, 'worlds'), { recursive: true });
  await fs.mkdir(path.join(bobRoot, 'characters'), { recursive: true });

  const userA = {
    profile: { handle: 'alice' },
    directories: { root: aliceRoot, characters: path.join(aliceRoot, 'characters'), worlds: path.join(aliceRoot, 'worlds') },
  };
  const userB = {
    profile: { handle: 'bob' },
    directories: { root: bobRoot, characters: path.join(bobRoot, 'characters') },
  };

  // 1. Session multimodal image externalization (no inline base64 bloat in .sessions/*.json) + GET media route
  const created = await mock.dispatch({ method: 'POST', url: '/sessions', user: userA, body: { title: '多模态测试' } });
  const sid = created.jsonBody.session.id;
  const imgBuf = await createMinimalPngBuffer({ width: 6, height: 6 });
  const imgDataUrl = `data:image/png;base64,${imgBuf.toString('base64')}`;

  const stepped = await mock.dispatch({
    method: 'POST',
    url: `/sessions/${sid}/step`,
    user: userA,
    body: {
      messages: [
        { role: 'user', content: '纯文本保持 string' },
        {
          role: 'user',
          content: [
            { type: 'text', text: '看看这张参考图' },
            { type: 'image_url', image_url: { url: imgDataUrl }, name: 'ref.png', mimeType: 'image/png', byteLength: imgBuf.length },
          ],
        },
      ],
      lastUsage: { promptTokens: 1500, completionTokens: 250, totalTokens: 1750, source: 'openai', messageCount: 2 },
    },
  });
  assert.equal(stepped.statusCode, 200);
  const persistedMsgs = stepped.jsonBody.session.messages;
  assert.equal(persistedMsgs[0].content, '纯文本保持 string');
  assert.ok(Array.isArray(persistedMsgs[1].content));
  const mediaPart = persistedMsgs[1].content[1];
  assert.ok(mediaPart.image_url.url.startsWith('lca-media://m_'));
  assert.equal(stepped.jsonBody.session.lastUsage.totalTokens, 1750);

  // Verify session file on disk does NOT contain raw base64 dataUrl
  const diskSessionRaw = await fs.readFile(path.join(aliceRoot, 'local-card-agent', 'cards', '_sandbox', '.sessions', `${sid}.json`), 'utf8');
  assert.ok(!diskSessionRaw.includes('data:image/png;base64,'));

  // Hydrate via GET /sessions/:id/media/:mediaId (and enforce Bob isolation + path traversal block)
  const mediaRes = await mock.dispatch({
    method: 'GET',
    url: `/sessions/${sid}/media/${encodeURIComponent(mediaPart.mediaId)}?workspaceId=_sandbox`,
    user: userA,
  });
  assert.equal(mediaRes.statusCode, 200);
  assert.equal(mediaRes.jsonBody.dataUrl, imgDataUrl);

  const bobMedia = await mock.dispatch({
    method: 'GET',
    url: `/sessions/${sid}/media/${encodeURIComponent(mediaPart.mediaId)}?workspaceId=_sandbox`,
    user: userB,
  });
  assert.equal(bobMedia.statusCode, 404);

  const badMediaId = await mock.dispatch({
    method: 'GET',
    url: `/sessions/${sid}/media/..%2Fsecret.png?workspaceId=_sandbox`,
    user: userA,
  });
  assert.equal(badMediaId.statusCode, 400);

  // 2. Card workspace sandboxed upload route: cover PNG preserves permanent original.png & asset upload blocks traversal/reserved dirs
  const origCover = await createMinimalPngBuffer({ width: 4, height: 4 });
  const stPng = writeCardToPngBuffer(origCover, {
    spec: 'chara_card_v3',
    data: { name: 'CoverHero', description: 'Bio', first_mes: 'Hi' },
  });
  await fs.writeFile(path.join(aliceRoot, 'characters', 'CoverHero.png'), stPng);
  const imported = await mock.dispatch({
    method: 'POST',
    url: '/cards/import-from-st',
    user: userA,
    body: { avatar: 'CoverHero.png', workspaceId: 'cover_ws' },
  });
  assert.equal(imported.statusCode, 201);
  const origBackupBefore = await fs.readFile(path.join(aliceRoot, 'local-card-agent', 'cards', 'cover_ws', '.backups', 'original.png'));

  // Upload new cover PNG
  const newCover = await createMinimalPngBuffer({ width: 10, height: 10 });
  const coverUp = await mock.dispatch({
    method: 'POST',
    url: '/cards/cover_ws/upload',
    user: userA,
    body: { mode: 'cover', filename: 'new.png', dataBase64: newCover.toString('base64') },
  });
  assert.equal(coverUp.statusCode, 201);
  assert.equal(coverUp.jsonBody.coverUpdated, true);

  // Permanent original.png MUST remain byte-identical!
  const origBackupAfter = await fs.readFile(path.join(aliceRoot, 'local-card-agent', 'cards', 'cover_ws', '.backups', 'original.png'));
  assert.deepEqual(origBackupAfter, origBackupBefore);

  // Apply to ST -> writes new cover size (10x10 IHDR) into ST character PNG!
  const applied = await mock.dispatch({ method: 'POST', url: '/cards/cover_ws/apply', user: userA, body: {} });
  assert.equal(applied.statusCode, 200);
  const updatedStPng = await fs.readFile(path.join(aliceRoot, 'characters', 'CoverHero.png'));
  // PNG IHDR width is at bytes 16..19, height at 20..23
  assert.equal(updatedStPng.readUInt32BE(16), 10);
  assert.equal(updatedStPng.readUInt32BE(20), 10);

  // Reject non-PNG for mode: 'cover'
  const badCover = await mock.dispatch({
    method: 'POST',
    url: '/cards/cover_ws/upload',
    user: userA,
    body: { mode: 'cover', filename: 'bad.jpg', dataBase64: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]).toString('base64') },
  });
  assert.equal(badCover.statusCode, 400);

  // Upload sandboxed asset under src/assets/
  const assetUp = await mock.dispatch({
    method: 'POST',
    url: '/cards/cover_ws/upload',
    user: userA,
    body: { mode: 'asset', filename: 'bg_art.png', dataBase64: newCover.toString('base64') },
  });
  assert.equal(assetUp.statusCode, 201);
  assert.equal(assetUp.jsonBody.path, 'src/assets/bg_art.png');

  // Block path traversal & reserved directories & spoofed PNG bytes
  const escUp = await mock.dispatch({
    method: 'POST',
    url: '/cards/cover_ws/upload',
    user: userA,
    body: { mode: 'asset', targetPath: '../escape.png', dataBase64: newCover.toString('base64') },
  });
  assert.equal(escUp.statusCode, 403);

  const reservedUp = await mock.dispatch({
    method: 'POST',
    url: '/cards/cover_ws/upload',
    user: userA,
    body: { mode: 'asset', targetPath: '.backups/hijack.png', dataBase64: newCover.toString('base64') },
  });
  assert.equal(reservedUp.statusCode, 403);

  const spoofUp = await mock.dispatch({
    method: 'POST',
    url: '/cards/cover_ws/upload',
    user: userA,
    body: { mode: 'asset', filename: 'fake.png', dataBase64: Buffer.from('not a real png at all').toString('base64') },
  });
  assert.equal(spoofUp.statusCode, 400);
});

test('P1-5 & P1-6 backend proxy: Claude 4.7+ guard, Gemini thinkingConfig, stream_options 400 retry, xhigh 400 hint, multimodal pass-through, and real usage SSE emission', async (t) => {
  const mock = createMockRouter();
  await serverPlugin.init(mock.router);
  t.after(() => serverPlugin.exit());

  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'lca-p1-56-'));
  t.after(() => fs.rm(tmpBase, { recursive: true, force: true }));
  const userA = { profile: { handle: 'alice' }, directories: { root: path.join(tmpBase, 'alice') } };
  await fs.mkdir(userA.directories.root, { recursive: true });

  const captured = [];
  let streamOptAttempts = 0;

  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      captured.push({ url: req.url, body });

      if (req.url === '/reject-stream-opt/chat/completions') {
        streamOptAttempts += 1;
        if (body.stream_options) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Unknown parameter: stream_options' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'retried-ok' } }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      if (req.url === '/reject-xhigh/chat/completions') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Invalid reasoning_effort: xhigh (sk-secret-leak-9999)' } }));
        return;
      }

      if (req.url === '/reject-max/chat/completions') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Invalid reasoning_effort: max (sk-secret-max-8888)' } }));
        return;
      }

      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 900, completion_tokens: 120, total_tokens: 1020 } })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });

  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  t.after(() => upstream.close());
  const port = upstream.address().port;

  // 1. Claude 4.7+ strips temperature & top_p, adds thinking.budget_tokens, passes multimodal array, and emits real usage in done event
  const imgBuf = await createMinimalPngBuffer({ width: 4, height: 4 });
  const imgDataUrl = `data:image/png;base64,${imgBuf.toString('base64')}`;
  const claudeRes = await mock.dispatch({
    method: 'POST',
    url: '/llm/stream',
    user: userA,
    body: {
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: 'claude-opus-4-7',
      temperature: 0.8,
      topP: 0.9,
      maxTokens: 4096,
      reasoningEffort: 'high',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: '分析这张图' },
            { type: 'image_url', image_url: { url: imgDataUrl } },
          ],
        },
      ],
    },
  });
  const claudeReq = captured[0].body;
  assert.equal(Object.prototype.hasOwnProperty.call(claudeReq, 'temperature'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(claudeReq, 'top_p'), false);
  assert.equal(claudeReq.reasoning_effort, 'high');
  assert.deepEqual(claudeReq.thinking, { type: 'enabled', budget_tokens: 3072 });
  assert.deepEqual(claudeReq.stream_options, { include_usage: true });
  assert.ok(Array.isArray(claudeReq.messages[0].content));
  assert.equal(claudeReq.messages[0].content[1].image_url.url, imgDataUrl);

  const claudeEvents = claudeRes.chunks.join('').split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => JSON.parse(l.slice(5)));
  const doneEv = claudeEvents.find((e) => e.type === 'done');
  assert.deepEqual(doneEv.usage, { promptTokens: 900, completionTokens: 120, totalTokens: 1020, source: 'openai' });

  // 2. Gemini 3 maps xhigh -> thinkingConfig.thinkingLevel = HIGH
  await mock.dispatch({
    method: 'POST',
    url: '/llm/stream',
    user: userA,
    body: {
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: 'gemini-3-pro',
      reasoningEffort: 'xhigh',
      messages: [{ role: 'user', content: 'hi' }],
    },
  });
  assert.deepEqual(captured[1].body.thinkingConfig, { thinkingLevel: 'HIGH' });

  // 3. Old proxy rejecting stream_options transparently retries without stream_options and succeeds
  const retryRes = await mock.dispatch({
    method: 'POST',
    url: '/llm/stream',
    user: userA,
    body: {
      baseUrl: `http://127.0.0.1:${port}/reject-stream-opt`,
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'hi' }],
    },
  });
  assert.equal(streamOptAttempts, 2);
  assert.ok(retryRes.chunks.join('').includes('retried-ok'));

  // 4. Old proxy rejecting xhigh emits clear downgrade hint & structured code while redacting secrets
  const xhighErrRes = await mock.dispatch({
    method: 'POST',
    url: '/llm/stream',
    user: userA,
    body: {
      baseUrl: `http://127.0.0.1:${port}/reject-xhigh`,
      apiKey: 'sk-secret-leak-9999',
      model: 'o3',
      reasoningEffort: 'xhigh',
      messages: [{ role: 'user', content: 'hi' }],
    },
  });
  const errEvents = xhighErrRes.chunks.join('').split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => JSON.parse(l.slice(5)));
  const errEv = errEvents.find((e) => e.type === 'error');
  assert.equal(errEv.code, 'REASONING_XHIGH_UNSUPPORTED');
  assert.equal(errEv.suggestedReasoningEffort, 'high');
  assert.equal(errEv.alternateReasoningEffort, 'max');
  assert.equal(errEv.failedReasoningEffort, 'xhigh');
  assert.ok(errEv.error.includes('xhigh') && errEv.error.includes('high'));
  assert.ok(!errEv.error.includes('sk-secret-leak-9999'), 'API key MUST be redacted in xhigh 400 error');

  // 5. max reasoning effort mapping (Claude 65536 + Gemini 2.5 Pro 32768 / Flash 24576) & 400 rejection hint
  const beforeMaxCount = captured.length;
  await mock.dispatch({
    method: 'POST',
    url: '/llm/stream',
    user: userA,
    body: {
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: 'claude-opus-4-7',
      reasoningEffort: 'max',
      messages: [{ role: 'user', content: 'hi' }],
    },
  });
  assert.equal(captured[beforeMaxCount].body.reasoning_effort, 'max');
  assert.deepEqual(captured[beforeMaxCount].body.thinking, { type: 'enabled', budget_tokens: 65536 });

  await mock.dispatch({
    method: 'POST',
    url: '/llm/stream',
    user: userA,
    body: {
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: 'gemini-2.5-pro',
      reasoningEffort: 'max',
      messages: [{ role: 'user', content: 'hi' }],
    },
  });
  assert.equal(captured[beforeMaxCount + 1].body.reasoning_effort, 'max');
  assert.deepEqual(captured[beforeMaxCount + 1].body.thinkingConfig, { thinkingBudget: 32768 });

  await mock.dispatch({
    method: 'POST',
    url: '/llm/stream',
    user: userA,
    body: {
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: 'gemini-2.5-flash',
      reasoningEffort: 'max',
      messages: [{ role: 'user', content: 'hi' }],
    },
  });
  assert.deepEqual(captured[beforeMaxCount + 2].body.thinkingConfig, { thinkingBudget: 24576 });

  const maxErrRes = await mock.dispatch({
    method: 'POST',
    url: '/llm/stream',
    user: userA,
    body: {
      baseUrl: `http://127.0.0.1:${port}/reject-max`,
      apiKey: 'sk-secret-max-8888',
      model: 'gpt-5',
      reasoningEffort: 'max',
      messages: [{ role: 'user', content: 'hi' }],
    },
  });
  const maxErrEvents = maxErrRes.chunks.join('').split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => JSON.parse(l.slice(5)));
  const maxErrEv = maxErrEvents.find((e) => e.type === 'error');
  assert.equal(maxErrEv.code, 'REASONING_MAX_UNSUPPORTED');
  assert.equal(maxErrEv.suggestedReasoningEffort, 'high');
  assert.equal(maxErrEv.alternateReasoningEffort, 'xhigh');
  assert.equal(maxErrEv.failedReasoningEffort, 'max');
  assert.ok(maxErrEv.error.includes('max') && maxErrEv.error.includes('xhigh') && maxErrEv.error.includes('high'));
  assert.ok(!maxErrEv.error.includes('sk-secret-max-8888'), 'API key MUST be redacted in max 400 error');
});
