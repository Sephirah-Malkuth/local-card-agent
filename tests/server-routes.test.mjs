import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { PROTOCOL_MARKERS } from '../shared/tool-protocol.js';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverPlugin = require(path.resolve(__dirname, '../server/index.js'));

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

test('Server Plugin CJS contract, multi-user isolation, sessions, tools, and zero-key-persistence SSE proxy', async (t) => {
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
