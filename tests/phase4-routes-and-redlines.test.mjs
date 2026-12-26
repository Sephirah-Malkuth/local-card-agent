import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';

import * as serverEntry from '../server/index.mjs';
import { createMinimalPngBuffer, writeCardToPngBuffer } from '../server/png-card.mjs';
import { PLUGIN_VERSION } from '../shared/constants.js';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

/** Minimal Express-compatible Router mock matching ST plugin-loader */
function createMockRouter() {
  const middlewares = [];
  const routes = [];
  const errorHandlers = [];

  const registerRoute = (method, pattern, handler) => {
    const paramNames = [];
    const regexStr = pattern.replace(/:([a-zA-Z0-9_]+)/g, (_m, name) => {
      paramNames.push(name);
      return '([^/]+)';
    });
    routes.push({
      method,
      pattern,
      regex: new RegExp(`^${regexStr}$`),
      paramNames,
      handler,
    });
  };

  return {
    use(fn) {
      if (fn.length === 4) errorHandlers.push(fn);
      else middlewares.push(fn);
    },
    get: (p, h) => registerRoute('GET', p, h),
    post: (p, h) => registerRoute('POST', p, h),
    patch: (p, h) => registerRoute('PATCH', p, h),
    delete: (p, h) => registerRoute('DELETE', p, h),
    async dispatch({ method = 'GET', url = '/', body = undefined, user = null, headers = {} }) {
      const [pathname, queryStr] = url.split('?');
      const query = Object.fromEntries(new URLSearchParams(queryStr || ''));
      const req = Object.assign(new EventEmitter(), {
        method,
        url,
        path: pathname,
        query,
        params: {},
        body,
        user,
        headers: { 'content-type': 'application/json', ...headers },
      });

      const resState = { statusCode: 200, headers: {}, body: null, headersSent: false, writableEnded: false };
      const res = {
        get headersSent() { return resState.headersSent; },
        get writableEnded() { return resState.writableEnded; },
        status(code) { resState.statusCode = code; return this; },
        setHeader(k, v) { resState.headers[k.toLowerCase()] = v; },
        json(obj) { resState.headersSent = true; resState.writableEnded = true; resState.body = obj; return this; },
        end() { resState.headersSent = true; resState.writableEnded = true; return this; },
      };

      const runErr = (err) => {
        for (const eh of errorHandlers) {
          eh(err, req, res, () => {});
        }
      };

      try {
        for (const mw of middlewares) {
          let nextErr = null;
          let calledNext = false;
          await mw(req, res, (err) => {
            calledNext = true;
            nextErr = err || null;
          });
          if (nextErr) {
            runErr(nextErr);
            return resState;
          }
          if (!calledNext) return resState;
        }

        const matched = routes.find((r) => r.method === method && r.regex.test(pathname));
        if (!matched) {
          res.status(404).json({ ok: false, error: 'Not found' });
          return resState;
        }
        const m = matched.regex.exec(pathname);
        matched.paramNames.forEach((name, idx) => {
          req.params[name] = decodeURIComponent(m[idx + 1]);
        });

        await matched.handler(req, res, (err) => {
          if (err) runErr(err);
        });
      } catch (err) {
        runErr(err);
      }

      return resState;
    },
  };
}

test('Phase 2-4 HTTP routes end-to-end: card blank/import, lazy diff, checkpoints, 409 conflict details, TW status, and web-search proxy', async (t) => {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'lca-routes-p4-'));
  t.after(() => fs.rm(tmpBase, { recursive: true, force: true }));

  const aliceRoot = path.join(tmpBase, 'data', 'alice');
  const bobRoot = path.join(tmpBase, 'data', 'bob');
  await fs.mkdir(path.join(aliceRoot, 'characters'), { recursive: true });
  await fs.mkdir(path.join(aliceRoot, 'worlds'), { recursive: true });
  await fs.mkdir(path.join(bobRoot, 'characters'), { recursive: true });

  const aliceUser = {
    profile: { handle: 'alice' },
    directories: {
      root: aliceRoot,
      characters: path.join(aliceRoot, 'characters'),
      worlds: path.join(aliceRoot, 'worlds'),
    },
  };
  const bobUser = {
    profile: { handle: 'bob' },
    directories: {
      root: bobRoot,
      characters: path.join(bobRoot, 'characters'),
      worlds: path.join(bobRoot, 'worlds'),
    },
  };

  const router = createMockRouter();
  await serverEntry.init(router);
  t.after(() => serverEntry.exit());

  // 1. TW status works per-user
  const twStat = await router.dispatch({ method: 'GET', url: '/tw/status', user: aliceUser });
  assert.equal(twStat.statusCode, 200);
  assert.equal(twStat.body.ok, true);
  assert.equal(twStat.body.installed, false);

  // 2. Create blank card + edit + lazy diff + apply + checkpoint restore
  const createRes = await router.dispatch({
    method: 'POST',
    url: '/cards/create-blank',
    user: aliceUser,
    body: { workspaceId: 'hero_card', name: 'Heroine', firstMes: 'Hello Hero' },
  });
  assert.equal(createRes.statusCode, 201);
  assert.equal(createRes.body.workspaceId, 'hero_card');

  // Write modified description via tool route
  const writeRes = await router.dispatch({
    method: 'POST',
    url: '/tools/execute',
    user: aliceUser,
    body: { workspaceId: 'hero_card', name: 'write_file', args: { path: 'src/description.md', content: 'Updated Heroine Bio' } },
  });
  assert.equal(writeRes.statusCode, 200);

  // Diff summary & single-file lazy diff
  const diffSum = await router.dispatch({ method: 'GET', url: '/cards/hero_card/diff', user: aliceUser });
  assert.equal(diffSum.statusCode, 200);
  assert.equal(diffSum.body.hasChanges, true);
  assert.equal(diffSum.body.fileCount, 1);

  const fileDiff = await router.dispatch({
    method: 'GET',
    url: '/cards/hero_card/diff/file?path=src%2Fdescription.md',
    user: aliceUser,
  });
  assert.equal(fileDiff.statusCode, 200);
  assert.ok(fileDiff.body.hunks.length >= 1);

  // Structural check
  const checkRes = await router.dispatch({ method: 'POST', url: '/cards/hero_card/check', user: aliceUser, body: {} });
  assert.equal(checkRes.statusCode, 200);
  assert.equal(checkRes.body.valid, true);

  // Apply to ST -> creates Heroine.png inside alice's characters dir
  const apply1 = await router.dispatch({ method: 'POST', url: '/cards/hero_card/apply', user: aliceUser, body: {} });
  assert.equal(apply1.statusCode, 200);
  assert.equal(apply1.body.stAvatar, 'Heroine.png');

  // Bob's ST characters list is strictly isolated (cannot see Alice's Heroine.png!)
  const bobChars = await router.dispatch({ method: 'GET', url: '/cards/st-characters', user: bobUser });
  assert.equal(bobChars.statusCode, 200);
  assert.equal(bobChars.body.characters.length, 0);

  // Simulate external ST change on Alice's Heroine.png -> HTTP 409 with `conflict` details forwarded!
  const cover = await createMinimalPngBuffer({ width: 8, height: 8 });
  await fs.writeFile(
    path.join(aliceRoot, 'characters', 'Heroine.png'),
    writeCardToPngBuffer(cover, { spec: 'chara_card_v3', data: { name: 'Heroine', description: 'External ST Edit', first_mes: 'Hi' } }),
  );
  const conflictRes = await router.dispatch({ method: 'POST', url: '/cards/hero_card/apply', user: aliceUser, body: {} });
  assert.equal(conflictRes.statusCode, 409);
  assert.equal(conflictRes.body.code, 'ST_CONFLICT');
  assert.equal(conflictRes.body.conflict.cardChangedExternally, true);
  assert.equal(conflictRes.body.conflict.choices.length, 3);

  // Checkpoints list & restore route
  const cpList = await router.dispatch({ method: 'GET', url: '/cards/hero_card/checkpoints', user: aliceUser });
  assert.equal(cpList.statusCode, 200);
  assert.ok(cpList.body.checkpoints.length >= 2);

  const restoreRes = await router.dispatch({
    method: 'POST',
    url: `/cards/hero_card/checkpoints/${cpList.body.checkpoints[0].id}/restore`,
    user: aliceUser,
    body: {},
  });
  assert.equal(restoreRes.statusCode, 200);
  assert.equal(restoreRes.body.ok, true);

  // Web search route proxies cleanly
  const searchSrv = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ results: [{ title: 'ST Docs', url: 'https://docs.sillytavern.app', snippet: 'Guide' }] }));
  });
  await new Promise((r) => searchSrv.listen(0, '127.0.0.1', r));
  t.after(() => searchSrv.close());

  const wsRes = await router.dispatch({
    method: 'POST',
    url: '/tools/web-search',
    user: aliceUser,
    body: {
      endpointUrl: `http://127.0.0.1:${searchSrv.address().port}/search`,
      apiKey: 'sk-transient-only',
      query: 'sillytavern',
    },
  });
  assert.equal(wsRes.statusCode, 200);
  assert.equal(wsRes.body.resultCount, 1);
});

async function listFilesRecursive(dir, exts) {
  const out = [];
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const e of entries) {
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) {
      out.push(...await listFilesRecursive(abs, exts));
    } else if (e.isFile() && exts.some((ext) => e.name.endsWith(ext))) {
      out.push(abs);
    }
  }
  return out;
}

function stripJsComments(source) {
  return String(source)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

test('REDLINE AUDIT: zero sync blocking I/O in server/, zero ST Generate/saveChat/substituteParams in client/, zero idle MutationObserver, valid PolyForm NC 1.0.0 LICENSE', async () => {
  // 1. Server async non-blocking I/O redline
  const serverFiles = await listFilesRecursive(path.join(REPO_ROOT, 'server'), ['.mjs', '.js']);
  assert.ok(serverFiles.length >= 10);
  const forbiddenSyncApis = [
    'readFileSync',
    'writeFileSync',
    'readdirSync',
    'statSync',
    'lstatSync',
    'mkdirSync',
    'rmSync',
    'unlinkSync',
    'renameSync',
    'copyFileSync',
    'gunzipSync',
    'gzipSync',
    'deflateSync',
    'inflateSync',
    'execSync',
    'execFileSync',
    'spawnSync',
  ];
  for (const file of serverFiles) {
    const src = stripJsComments(await fs.readFile(file, 'utf8'));
    for (const api of forbiddenSyncApis) {
      assert.ok(
        !new RegExp(`\\b${api}\\b`).test(src),
        `REDLINE VIOLATION: Synchronous blocking API "${api}" found in ${path.relative(REPO_ROOT, file)}`,
      );
    }
  }

  // 2. Client ST main-chat zero-pollution & zero fragile import redline
  const clientFiles = [
    path.join(REPO_ROOT, 'index.js'),
    ...(await listFilesRecursive(path.join(REPO_ROOT, 'client'), ['.js', '.mjs'])),
  ];
  const forbiddenClientPatterns = [
    /\bGenerate\s*\(/,
    /\bgenerateQuietPrompt\s*\(/,
    /\bgenerateRaw\s*\(/,
    /\bsaveChat\s*\(/,
    /\bsubstituteParams\s*\(/,
    /\.\.\/\.\.\/\.\.\/\.\.\/script\.js/,
    /\.dsh-go/,
    /GIT_LOCAL\.md/,
  ];
  for (const file of clientFiles) {
    const src = stripJsComments(await fs.readFile(file, 'utf8'));
    for (const re of forbiddenClientPatterns) {
      assert.ok(
        !re.test(src),
        `REDLINE VIOLATION: Forbidden pattern ${re} found in ${path.relative(REPO_ROOT, file)}`,
      );
    }
  }

  // 3. Frontend inspector zero idle MutationObserver redline
  const inspectorSrc = stripJsComments(await fs.readFile(path.join(REPO_ROOT, 'client', 'frontend-inspector.js'), 'utf8'));
  assert.ok(!/\bMutationObserver\b/.test(inspectorSrc), 'frontend-inspector MUST NOT mount any MutationObserver');

  // 3b. CSS isolation & performance redline (zero :root leak, zero backdrop-filter blur, light/dark scoped to .lca-shell)
  const cssSrc = await fs.readFile(path.join(REPO_ROOT, 'style.css'), 'utf8');
  const cssNoComments = cssSrc.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.ok(!/:root\b/.test(cssNoComments), 'REDLINE VIOLATION: style.css MUST NOT leak variables into :root');
  assert.ok(!/backdrop-filter\s*:/i.test(cssNoComments), 'REDLINE VIOLATION: style.css MUST NOT use backdrop-filter blur');
  assert.ok(cssNoComments.includes('.lca-shell'), 'style.css must scope variables under .lca-shell');
  assert.ok(cssNoComments.includes('.lca-shell[data-theme="dark"]'), 'style.css must define dark theme under .lca-shell[data-theme="dark"]');

  // 4. LICENSE & manifest integrity check
  const licenseText = await fs.readFile(path.join(REPO_ROOT, 'LICENSE'), 'utf8');
  assert.ok(licenseText.includes('PolyForm Noncommercial License 1.0.0'));

  const manifest = JSON.parse(await fs.readFile(path.join(REPO_ROOT, 'manifest.json'), 'utf8'));
  assert.equal(manifest.version, PLUGIN_VERSION);
  assert.equal(manifest.hooks.activate, 'onActivate');
  assert.equal(manifest.hooks.clean, 'onClean');

  const indexSrc = await fs.readFile(path.join(REPO_ROOT, 'index.js'), 'utf8');
  for (const fnName of Object.values(manifest.hooks)) {
    assert.ok(indexSrc.includes(`export async function ${fnName}`), `index.js must export hook ${fnName}`);
  }
});
