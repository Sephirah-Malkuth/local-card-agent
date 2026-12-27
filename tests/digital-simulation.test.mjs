import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { promisify } from 'node:util';

import * as serverEntry from '../server/index.mjs';
import {
  buildPngChunk,
  createMinimalPngBuffer,
  PNG_SIGNATURE,
  readCardFromPngBuffer,
  writeCardToPngBuffer,
} from '../server/png-card.mjs';
import {
  applyCardToSt,
  convertCharacterBookToStWorldInfo,
  convertStWorldInfoToCharacterBook,
  createBlankCardWorkspace,
  getSingleFileDiff,
  getWorkspaceDiffSummary,
  importCardFromSt,
  listStCharacters,
  readStWorldbookSummary,
  restoreCardCheckpoint,
  uploadCardWorkspaceAsset,
} from '../server/card-library.mjs';
import {
  createSession as createStoredSession,
  persistSessionStep as persistStoredSessionStep,
} from '../server/session-store.mjs';
import {
  applyStagedTwUpdate,
  pullOrDirectUpdateTw,
  rollbackTwFromBackup,
  stageTwSmartUpdate,
} from '../server/tw-updater.mjs';
import {
  executeSandboxTool,
  toolListFiles,
  toolSearchFiles,
} from '../server/sandbox-tools.mjs';
import { executeWebSearchProxy } from '../server/web-search.mjs';
import { createAgentRunner, resolveSubagentTarget } from '../client/agent-runner.js';
import { createConcurrencyLimiter, createLlmDispatcher } from '../client/llm-dispatcher.js';
import { createDiagnosticsCollector } from '../client/diagnostics.js';
import { createFrontendInspector } from '../client/frontend-inspector.js';
import { refreshStCachesAfterApply } from '../client/st-bridge.js';
import {
  getSettings,
  removeCustomProfile,
  setWebSearchApiKey,
  updateProfileFetchedModels,
  updateSettings,
  upsertCustomProfile,
} from '../client/storage.js';
import { createChatView } from '../client/chat-view.js';
import { createChatChangeSummaryCard } from '../client/diff-view.js';
import { createHomeView } from '../client/home-view.js';
import { createIdeView } from '../client/ide-view.js';
import { renderOnboardingView } from '../client/onboarding.js';
import { renderSettingsPanel } from '../client/settings-panel.js';
import * as apiClientModule from '../client/api-client.js';
import {
  CHANNEL_MODES,
  DEFAULT_LIMITS,
  PERMISSION_MODES,
  SUBAGENT_MODES,
  TOOL_NAMES,
} from '../shared/constants.js';
import { parseAssistantTurn, PROTOCOL_MARKERS } from '../shared/tool-protocol.js';

const gzipAsync = promisify(zlib.gzip);

// ── Real HTTP Express-like Server Harness (reproduces Node 18/20/25 req 'close' timing!) ──

async function createRealHttpPluginServer(userResolver) {
  const middlewares = [];
  const routes = [];
  const errorHandlers = [];

  const registerRoute = (method, pattern, handler) => {
    const paramNames = [];
    const regexStr = pattern.replace(/:([a-zA-Z0-9_]+)/g, (_m, name) => {
      paramNames.push(name);
      return '([^/]+)';
    });
    routes.push({ method, pattern, regex: new RegExp(`^${regexStr}$`), paramNames, handler });
  };

  const router = {
    use(fn) {
      if (fn.length === 4) errorHandlers.push(fn);
      else middlewares.push(fn);
    },
    get: (p, h) => registerRoute('GET', p, h),
    post: (p, h) => registerRoute('POST', p, h),
    patch: (p, h) => registerRoute('PATCH', p, h),
    delete: (p, h) => registerRoute('DELETE', p, h),
  };

  await serverEntry.init(router);

  const server = http.createServer((req, res) => {
    const parsedUrl = new URL(req.url, 'http://127.0.0.1');
    req.path = parsedUrl.pathname;
    req.query = Object.fromEntries(parsedUrl.searchParams.entries());
    req.params = {};
    req.user = userResolver(req);

    // Express-compatible res helpers
    res.status = (code) => {
      res.statusCode = code;
      return res;
    };
    res.json = (obj) => {
      if (!res.headersSent) {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
      }
      res.end(JSON.stringify(obj));
      return res;
    };

    const runPipeline = async () => {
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
            return;
          }
          if (!calledNext) return;
        }

        const matched = routes.find((r) => r.method === req.method && r.regex.test(req.path));
        if (!matched) {
          res.status(404).json({ ok: false, error: 'Not found' });
          return;
        }
        const m = matched.regex.exec(req.path);
        matched.paramNames.forEach((name, idx) => {
          req.params[name] = decodeURIComponent(m[idx + 1]);
        });
        await matched.handler(req, res, (err) => {
          if (err) runErr(err);
        });
      } catch (err) {
        runErr(err);
      }
    };

    // Simulate Express `express.json()` parsing body inside req.on('end') BEFORE req emits 'close'!
    const method = String(req.method || 'GET').toUpperCase();
    const ct = String(req.headers['content-type'] || '').toLowerCase();
    const skipPreParse = req.headers['x-test-raw-body'] === '1';
    if (!skipPreParse && method !== 'GET' && method !== 'HEAD' && ct.includes('application/json')) {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        try {
          req.body = raw ? JSON.parse(raw) : {};
        } catch {
          res.status(400).json({ ok: false, code: 'INVALID_JSON', error: 'Invalid JSON' });
          return;
        }
        runPipeline();
      });
    } else {
      runPipeline();
    }
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    baseUrl,
    close: async () => {
      await serverEntry.exit();
      await new Promise((r) => server.close(r));
    },
  };
}

// ── Pure JS Tar.gz Builder (with PAX UTF-8 long paths + GNU LongLink) ──

function makeTarHeader(name, size, typeFlag = '0') {
  const header = Buffer.alloc(512, 0);
  Buffer.from(name, 'utf8').copy(header, 0, 0, Math.min(100, Buffer.byteLength(name)));
  Buffer.from('0000644\0', 'ascii').copy(header, 100);
  Buffer.from('0000000\0', 'ascii').copy(header, 108);
  Buffer.from('0000000\0', 'ascii').copy(header, 116);
  Buffer.from(`${size.toString(8).padStart(11, '0')}\0`, 'ascii').copy(header, 124);
  Buffer.from('00000000000\0', 'ascii').copy(header, 136);
  header.fill(0x20, 148, 156);
  header[156] = typeFlag.charCodeAt(0);
  Buffer.from('ustar\0', 'ascii').copy(header, 257);
  Buffer.from('00', 'ascii').copy(header, 263);
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += header[i];
  Buffer.from(`${sum.toString(8).padStart(6, '0')}\0 `, 'ascii').copy(header, 148);
  return header;
}

function makePaxRecord(key, value) {
  const payload = ` ${key}=${value}\n`;
  let len = Buffer.byteLength(payload) + 1;
  while (true) {
    const candidate = `${len}${payload}`;
    const byteLen = Buffer.byteLength(candidate);
    if (byteLen === len) return Buffer.from(candidate, 'utf8');
    len = byteLen;
  }
}

async function buildTarGz(entries) {
  const blocks = [];
  const pushData = (buf) => {
    blocks.push(buf);
    const pad = (512 - (buf.length % 512)) % 512;
    if (pad > 0) blocks.push(Buffer.alloc(pad, 0));
  };

  for (const item of entries) {
    const contentBuf = Buffer.isBuffer(item.content) ? item.content : Buffer.from(String(item.content || ''), 'utf8');
    const typeFlag = item.typeFlag || '0';
    if (item.pax || Buffer.byteLength(item.path, 'utf8') > 95) {
      const paxBuf = Buffer.concat([
        makePaxRecord('path', item.path),
        ...(item.paxSize ? [makePaxRecord('size', String(contentBuf.length))] : []),
      ]);
      blocks.push(makeTarHeader('PaxHeaders.0/meta', paxBuf.length, 'x'));
      pushData(paxBuf);
      blocks.push(makeTarHeader(item.path.slice(0, 90), item.paxSize ? 0 : contentBuf.length, typeFlag));
      pushData(contentBuf);
    } else {
      blocks.push(makeTarHeader(item.path, contentBuf.length, typeFlag));
      pushData(contentBuf);
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return gzipAsync(Buffer.concat(blocks));
}

// ── Lightweight Zero-Dependency DOM Simulator (Mobile 360×650 & Wide 1280×800) ──

function createFakeDom({ innerWidth = 360, innerHeight = 650 } = {}) {
  const docListeners = new Map();

  class FakeClassList {
    constructor(el) {
      this._el = el;
      this._set = new Set();
    }
    _syncFromString(str) {
      this._set = new Set(String(str || '').split(/\s+/).filter(Boolean));
    }
    add(...cls) { cls.forEach((c) => c && this._set.add(c)); }
    remove(...cls) { cls.forEach((c) => this._set.delete(c)); }
    toggle(c, force) {
      const next = force !== undefined ? Boolean(force) : !this._set.has(c);
      if (next) this._set.add(c);
      else this._set.delete(c);
      return next;
    }
    contains(c) { return this._set.has(c); }
    toString() { return [...this._set].join(' '); }
  }

  class FakeNode {
    constructor(tagName) {
      this.tagName = tagName ? tagName.toUpperCase() : '#FRAGMENT';
      this.nodeType = tagName === '#TEXT' ? 3 : (tagName ? 1 : 11);
      this.children = [];
      this.parentNode = null;
      this.attributes = new Map();
      this.style = {
        _vars: {},
        setProperty(k, v) { this._vars[k] = v; },
      };
      this.dataset = {};
      this.classList = new FakeClassList(this);
      this._listeners = new Map();
      this._textContent = '';
      this._innerHTML = '';
      this.value = '';
      this.checked = false;
      this.disabled = false;
      this.readOnly = false;
      this.open = false;
      this.scrollTop = 0;
      this.scrollHeight = 400;
      this.clientHeight = 200;
      this.clientWidth = innerWidth;
      this.scrollWidth = innerWidth;
      this.id = '';
    }
    get className() { return this.classList.toString(); }
    set className(v) { this.classList._syncFromString(v); }
    get textContent() {
      if (this.nodeType === 3) return this._textContent;
      if (this.children.length === 0) return this._textContent;
      return this.children.map((c) => c.textContent).join('');
    }
    set textContent(v) {
      this.children = [];
      this._textContent = String(v ?? '');
      this._innerHTML = this._textContent
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
    }
    get innerHTML() { return this._innerHTML; }
    set innerHTML(v) {
      this.children = [];
      this._textContent = '';
      this._innerHTML = String(v ?? '');
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
      if (k === 'id') this.id = String(v);
      if (k === 'class') this.className = String(v);
    }
    getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; }
    appendChild(child) {
      if (!child) return child;
      if (child.nodeType === 11) {
        const items = child.children.slice();
        child.children = [];
        for (const it of items) this.appendChild(it);
        return child;
      }
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    append(...nodes) {
      for (const n of nodes) {
        if (typeof n === 'string') {
          const tn = new FakeNode('#TEXT');
          tn._textContent = n;
          this.appendChild(tn);
        } else if (n) {
          this.appendChild(n);
        }
      }
    }
    replaceChildren(...nodes) {
      this.children = [];
      this._textContent = '';
      this.append(...nodes);
    }
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
    }
    replaceWith(next) {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) {
        next.parentNode = this.parentNode;
        this.parentNode.children[idx] = next;
        this.parentNode = null;
      }
    }
    contains(target) {
      if (this === target) return true;
      for (const c of this.children) {
        if (c.contains(target)) return true;
      }
      return false;
    }
    addEventListener(type, fn) {
      const list = this._listeners.get(type) || [];
      list.push(fn);
      this._listeners.set(type, list);
    }
    removeEventListener(type, fn) {
      const list = this._listeners.get(type) || [];
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    }
    async dispatchEvent(type, eventObj = {}) {
      const list = (this._listeners.get(type) || []).slice();
      const ev = { target: this, preventDefault() {}, stopPropagation() {}, ...eventObj };
      for (const fn of list) {
        await fn(ev);
      }
    }
    async click() {
      if (this.disabled) return;
      await this.dispatchEvent('click');
    }
    focus() {}
    getBoundingClientRect() { return { left: 0, top: 0, width: this.clientWidth, height: this.clientHeight, bottom: this.clientHeight }; }
    _matches(sel) {
      if (sel.startsWith('#')) return this.id === sel.slice(1);
      if (sel.includes('.')) {
        const parts = sel.split('.').filter(Boolean);
        if (!sel.startsWith('.')) {
          const tag = parts.shift();
          if (this.tagName !== tag.toUpperCase()) return false;
        }
        return parts.every((cls) => this.classList.contains(cls));
      }
      return this.tagName === sel.toUpperCase();
    }
    querySelectorAll(selector) {
      const selectors = selector.split(',').map((s) => s.trim()).filter(Boolean);
      const out = [];
      const walk = (node) => {
        for (const c of node.children) {
          if (c.nodeType === 1) {
            if (selectors.some((s) => c._matches(s))) out.push(c);
            walk(c);
          }
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  }

  const body = new FakeNode('body');
  const doc = {
    readyState: 'complete',
    body,
    createElement: (tag) => new FakeNode(tag),
    createTextNode: (t) => { const n = new FakeNode('#TEXT'); n._textContent = String(t ?? ''); return n; },
    createDocumentFragment: () => new FakeNode(null),
    getElementById: (id) => body.querySelector(`#${id}`),
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    querySelector: (sel) => body.querySelector(sel),
    addEventListener(type, fn) {
      const list = docListeners.get(type) || [];
      list.push(fn);
      docListeners.set(type, list);
    },
    removeEventListener(type, fn) {
      const list = docListeners.get(type) || [];
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    getListenerCount(type) {
      return (docListeners.get(type) || []).length;
    },
  };

  return { doc, body, FakeNode, innerWidth, innerHeight };
}

// ── Scenario 1: Full End-to-End Card Workflow + Real HTTP Express Server Simulation ──

test('SIMULATION 1: End-to-end workflow (TW dual-layout pull -> iTXt + null-field WB import -> multi-turn Agent + subagent on ST lock + 5000-line Myers Diff -> 409 save_as_new sync -> hot apply -> checkpoint rollback)', async (t) => {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'lca-sim1-'));
  t.after(() => fs.rm(tmpBase, { recursive: true, force: true }));

  const aliceRoot = path.join(tmpBase, 'data', 'alice');
  const charsDir = path.join(aliceRoot, 'characters');
  const worldsDir = path.join(aliceRoot, 'worlds');
  await fs.mkdir(charsDir, { recursive: true });
  await fs.mkdir(worldsDir, { recursive: true });

  const aliceUser = {
    profile: { handle: 'alice' },
    directories: { root: aliceRoot, characters: charsDir, worlds: worldsDir },
  };
  const aliceCtx = {
    handle: 'alice',
    userRoot: aliceRoot,
    pluginRoot: path.join(aliceRoot, 'local-card-agent'),
    twWorkspaceDir: path.join(aliceRoot, 'local-card-agent', 'tw-workspace'),
    cardsRoot: path.join(aliceRoot, 'local-card-agent', 'cards'),
    charactersDir: charsDir,
    worldsDir,
  };

  // Step 1: Pull official TW in Layout B (top-level `skills/` + `host-adapters/tavernweave-front-door.md` + PAX Chinese long path + GNU LongLink)
  const longChinesePath = `TavernWeave-main/skills/tavern-card-builder/references/${'中文规则目录_'.repeat(12)}说明文档.md`;
  const layoutBTarGz = await buildTarGz([
    {
      path: 'TavernWeave-main/host-adapters/tavernweave-front-door.md',
      content: '<!-- tavernweave-host-front-door:begin version=3.4.0 -->\n# Official TW\n<!-- tavernweave-host-front-door:end -->\n',
    },
    {
      path: 'TavernWeave-main/.tavernweave-language.json',
      content: JSON.stringify({ schemaVersion: 1, language: 'zh-CN', version: '3.4.0' }),
    },
    { path: 'TavernWeave-main/skills/tavern-card-builder/SKILL.md', content: '# Card Builder' },
    { path: longChinesePath, content: '# 多字节 UTF-8 长路径内容', pax: true, paxSize: true },
    { path: 'TavernWeave-main/ignored-longlink', content: '/etc/passwd', typeFlag: 'K' },
    { path: 'TavernWeave-main/bad-symlink', content: '', typeFlag: '2' },
    { path: 'TavernWeave-main/cards/evil.txt', content: 'SHOULD NOT EXTRACT' },
  ]);

  const twPull = await pullOrDirectUpdateTw(aliceCtx, { tarballBuffer: layoutBTarGz });
  assert.equal(twPull.ok, true);
  assert.equal(twPull.version, '3.4.0');
  assert.equal(twPull.status.installed, true);
  assert.equal(twPull.status.skillCount, 1);
  // Verify `.tavernweave-language.json` mirrored into `.agents/` and UTF-8 PAX long path extracted
  const mirroredLang = JSON.parse(
    await fs.readFile(path.join(aliceCtx.twWorkspaceDir, '.agents', '.tavernweave-language.json'), 'utf8'),
  );
  assert.equal(mirroredLang.version, '3.4.0');
  const chineseRel = longChinesePath.replace(/^TavernWeave-main\//, '.agents/');
  assert.equal(
    await fs.readFile(path.join(aliceCtx.twWorkspaceDir, chineseRel), 'utf8'),
    '# 多字节 UTF-8 长路径内容',
  );

  // Step 2: Import ST card containing an uncompressed `iTXt` chunk + object-keyed character_book.entries + tricky external worldbook
  const cover = await createMinimalPngBuffer({ width: 12, height: 12 });
  const itxtCardObj = {
    spec: 'chara_card_v2',
    spec_version: '2.0',
    data: {
      name: 'Linwu_Sim',
      description: 'Original Bio',
      first_mes: 'Initial Greeting',
      extensions: { world: 'Sim_World' },
      character_book: {
        name: 'Sim_World',
        extensions: {},
        entries: {
          '99': { id: 99, keys: ['embedded'], comment: 'EmbeddedOnly', content: 'Keep me!', enabled: true },
        },
      },
    },
  };
  const itxtPayload = Buffer.concat([
    Buffer.from('chara\0', 'ascii'),
    Buffer.from([0, 0]), // uncompressed iTXt
    Buffer.from('\0\0', 'ascii'), // empty lang & translated keyword
    Buffer.from(Buffer.from(JSON.stringify(itxtCardObj), 'utf8').toString('base64'), 'ascii'),
  ]);
  // Inject iTXt right before IEND
  const itxtPng = Buffer.concat([
    cover.subarray(0, cover.length - 12),
    buildPngChunk('iTXt', itxtPayload),
    cover.subarray(cover.length - 12),
  ]);
  await fs.writeFile(path.join(charsDir, 'Linwu_Sim.png'), itxtPng);

  // External worldbook with null fields, numeric delayUntilRecursion=2, extra ST fields, and duplicate uids!
  const trickyExternalWb = {
    entries: {
      '0': {
        uid: 0,
        key: ['hero'],
        comment: 'EntryZero',
        content: 'Alpha lore',
        probability: null,
        depth: null,
        order: null,
        position: null,
        delayUntilRecursion: 2,
        outletName: 'custom_outlet',
        ignoreBudget: true,
      },
      '1': {
        uid: null, // previously turned into 0 and overwrote EntryZero!
        key: ['villain'],
        comment: 'EntryOne',
        content: 'Beta lore',
        probability: 75,
        depth: 3,
        position: 4,
        role: 1,
      },
    },
  };
  await fs.writeFile(path.join(worldsDir, 'Sim_World.json'), JSON.stringify(trickyExternalWb, null, 2));

  const imported = await importCardFromSt(aliceCtx, { avatar: 'Linwu_Sim.png', workspaceId: 'sim_card' });
  assert.equal(imported.ok, true);
  assert.equal(imported.worldMergeInfo.externalEntryCount, 2);
  assert.equal(imported.worldMergeInfo.preservedEmbeddedCount, 1);
  assert.equal(imported.worldMergeInfo.totalEntryCount, 3);

  // Verify lossless ST worldbook conversion preserved defaults, numeric delayUntilRecursion, extra fields, and ALL 3 entries!
  const wbMeta = JSON.parse(
    await fs.readFile(path.join(aliceCtx.cardsRoot, 'sim_card', 'src', 'worldbook', 'meta.json'), 'utf8'),
  );
  assert.equal(wbMeta.entries.length, 3);
  const e0 = wbMeta.entries.find((r) => r.entry.comment === 'EntryZero').entry;
  assert.equal(e0.extensions.probability, 100, 'null probability must default to 100, NOT 0');
  assert.equal(e0.extensions.depth, 4, 'null depth must default to 4, NOT 0');
  assert.equal(e0.insertion_order, 100, 'null order must default to 100, NOT 0');
  assert.equal(e0.extensions.position, 1, 'null position must default to 1, NOT 0');
  assert.equal(e0.extensions.delay_until_recursion, 2, 'numeric delayUntilRecursion must be preserved');
  assert.equal(e0.extensions._st_extra.outletName, 'custom_outlet');

  // Step 3: Start REAL HTTP Server Plugin + Upstream Mock OpenAI Proxy
  const pluginServer = await createRealHttpPluginServer(() => aliceUser);
  t.after(() => pluginServer.close());

  const upstreamSseSrv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      const bodyStr = 'Subagent custom SSE reply OK';
      // Stream 1 char at a time + no trailing newline on final data frame
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'thinking...' } }] })}\n\n`);
      for (const ch of bodyStr) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: ch } }] })}\n\n`);
      }
      res.write('data: [DONE]'); // deliberately no trailing newline!
      res.end();
    });
  });
  await new Promise((r) => upstreamSseSrv.listen(0, '127.0.0.1', r));
  t.after(() => upstreamSseSrv.close());

  // Verify real Express-style HTTP POST /llm/stream works end-to-end (previously returned "" due to req.on('close')!)
  const customStreamResp = await fetch(`${pluginServer.baseUrl}/llm/stream`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      baseUrl: `http://127.0.0.1:${upstreamSseSrv.address().port}/v1`,
      apiKey: 'sk-sim-live-key-1234',
      model: 'sub-model-fast',
      messages: [{ role: 'user', content: 'hello' }],
    }),
  });
  assert.equal(customStreamResp.status, 200);
  const sseBody = await customStreamResp.text();
  const sseEvents = sseBody
    .split(/\r?\n/)
    .filter((l) => l.startsWith('data:'))
    .map((l) => JSON.parse(l.slice(5).trim()));
  const joinedText = sseEvents.filter((e) => e.type === 'delta').map((e) => e.delta).join('');
  assert.equal(joinedText, 'Subagent custom SSE reply OK', `Real Express SSE stream must not abort early: ${sseBody}`);
  assert.ok(sseEvents.some((e) => e.type === 'reasoning' && e.delta === 'thinking...'));
  assert.ok(sseEvents.some((e) => e.type === 'done'));

  // Step 4: Multi-turn Agent run with ST channel concurrency=1 + Sub-agent (ZERO deadlock!) + format self-heal + sentinel split
  let stTurn = 0;
  const mockStFetch = async (url, init) => {
    // Route plugin calls to real HTTP server, and ST generate calls to mock SSE
    if (String(url).startsWith('/api/plugins/local-card-agent')) {
      const target = `${pluginServer.baseUrl}${String(url).replace('/api/plugins/local-card-agent', '')}`;
      return fetch(target, init);
    }
    stTurn += 1;
    let content;
    if (stTurn === 1) {
      // Turn 1: empty required path -> triggers parser error & auto-heal!
      content = `${PROTOCOL_MARKERS.TOOL_CALL_BEGIN}\nname: read_file\npath:   \n${PROTOCOL_MARKERS.TOOL_CALL_END}\n${PROTOCOL_MARKERS.WAIT_TOOL_SENTINEL}`;
    } else if (stTurn === 2) {
      // Turn 2: write_file + spawn_subagent on SAME ST channel (concurrency=1!) + hallucination tail after sentinel
      content = [
        '开始改写角色描述并委派子代理核查。',
        PROTOCOL_MARKERS.TOOL_CALL_BEGIN,
        'name: write_file',
        'path: src/description.md',
        '<<<LCA_ARG:content>>>',
        'Agent Updated Description V2',
        '<<<LCA_END_ARG:content>>>',
        PROTOCOL_MARKERS.TOOL_CALL_END,
        PROTOCOL_MARKERS.TOOL_CALL_BEGIN,
        'name: spawn_subagent',
        'model_id: nonexistent_id',
        '<<<LCA_ARG:task>>>',
        '帮我核查一下 src/description.md 并简短汇报。',
        '<<<LCA_END_ARG:task>>>',
        PROTOCOL_MARKERS.TOOL_CALL_END,
        PROTOCOL_MARKERS.WAIT_TOOL_SENTINEL,
        'HALLUCINATED_TAIL_MUST_BE_STRIPPED',
      ].join('\n');
    } else if (stTurn === 3) {
      // Turn 3: Sub-agent running on ST channel (proving main channel lock was already released -> ZERO deadlock!)
      content = '子代理核查完毕：src/description.md 结构完整无误。';
    } else {
      // Turn 4: Main agent final response
      content = '已完成角色描述更新与子代理核查！';
    }

    // Stream 1 char at a time so sentinel splits across chunks!
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        for (const ch of content) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: ch } }] })}\n\n`));
        }
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };

  // Mock minimal ST host context for buildStGeneratePayload & refreshStCachesAfterApply
  const prevST = globalThis.SillyTavern;
  const emittedEvents = [];
  let refreshedChars = false;
  globalThis.SillyTavern = {
    getContext: () => ({
      mainApi: 'openai',
      chatCompletionSettings: { chat_completion_source: 'openai', openai_model: 'gpt-4o' },
      characters: [{ avatar: 'Linwu_Sim.png', name: 'Linwu_Sim' }],
      getCharacters: async () => { refreshedChars = true; },
      updateWorldInfoList: async () => {},
      loadWorldInfo: async (name) => ({ name, entries: { '0': { content: 'loaded' } } }),
      eventSource: { emit: async (ev, ...args) => emittedEvents.push({ ev, args }) },
      event_types: { CHARACTER_EDITED: 'character_edited', WORLDINFO_UPDATED: 'worldinfo_updated' },
      getRequestHeaders: () => ({}),
    }),
  };
  t.after(() => { globalThis.SillyTavern = prevST; });

  const httpApiClient = {
    persistSessionStep: async (ws, sid, patch) => {
      const r = await fetch(`${pluginServer.baseUrl}/sessions/${sid}/step`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspaceId: ws, ...patch }),
      });
      return r.json();
    },
    executeTool: async (ws, name, args, signal) => {
      const r = await fetch(`${pluginServer.baseUrl}/tools/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspaceId: ws, name, args }),
        signal,
      });
      const j = await r.json();
      if (!r.ok) throw Object.assign(new Error(j.error), { status: r.status, code: j.code });
      return j;
    },
  };

  const sessCreateResp = await fetch(`${pluginServer.baseUrl}/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workspaceId: 'sim_card', title: '模拟写卡' }),
  });
  const { session } = await sessCreateResp.json();

  const dispatcher = createLlmDispatcher({ fetchImpl: mockStFetch });
  const runner = createAgentRunner({
    apiClient: httpApiClient,
    llmDispatcher: dispatcher,
    getSettings: () => ({
      channel: CHANNEL_MODES.ST,
      activeWorkspaceId: 'sim_card',
      maxSteps: 10,
      permissionMode: 'workspace_auto',
      selectedPresetPromptIds: [],
      stParams: {},
      subagent: {
        mode: SUBAGENT_MODES.MODEL_POOL,
        fixedProfileId: 'st',
        // Pool entry 0 is a deleted profile; entry 1 is valid 'st' -> must auto-skip deleted entry and succeed!
        pool: [{ profileId: 'deleted_profile_id', specialty: 'broken' }, { profileId: 'st', specialty: 'fallback' }],
      },
      webSearch: { enabled: false },
    }),
    getActiveCustomProfile: () => null,
    getCustomProfileById: () => null,
    getHealthSnapshot: () => ({ ok: true, twWorkspace: { installed: true } }),
    listPresetEntriesFn: () => [],
    inspectStContextFn: () => ({ available: true }),
  });

  const finishedSession = await runner.sendUserMessage(session, { text: '请修改角色描述并用子代理检查' });
  assert.equal(finishedSession.status, 'completed');
  assert.equal(stTurn, 4, 'Turn1(auto-heal) -> Turn2(write+subagent) -> Turn3(subagent on ST serial=1!) -> Turn4(final)');
  assert.equal(
    await fs.readFile(path.join(aliceCtx.cardsRoot, 'sim_card', 'src', 'description.md'), 'utf8'),
    'Agent Updated Description V2',
  );

  // Step 5: 5000-line Myers Diff performance & accuracy benchmark (scattered edits + CRLF normalization)
  const bigOrig = Array.from({ length: 5000 }, (_, i) => (i % 5 === 0 ? '' : `Stable line ${i + 1}`));
  await fs.writeFile(path.join(aliceCtx.cardsRoot, 'sim_card', '.baseline', 'large_lore.md'), bigOrig.join('\r\n'));
  const bigNew = [
    ...bigOrig.slice(0, 10),
    ...Array.from({ length: 50 }, (_, k) => `NEW INSERTED ${k + 1}`),
    ...bigOrig.slice(10, 4980),
    'EDITED TAIL LINE 4981',
    ...bigOrig.slice(4981),
  ];
  await fs.writeFile(path.join(aliceCtx.cardsRoot, 'sim_card', 'src', 'large_lore.md'), bigNew.join('\n'));

  const diffStart = performance.now();
  const bigDiff = await getSingleFileDiff(aliceCtx, 'sim_card', 'src/large_lore.md');
  const diffElapsedMs = performance.now() - diffStart;
  assert.equal(bigDiff.largeFile, true);
  assert.equal(bigDiff.folded, true);
  assert.equal(bigDiff.addedLines, 51);
  assert.equal(bigDiff.removedLines, 1);
  assert.equal(bigDiff.hunks.length, 2, 'Myers diff must isolate 2 scattered hunks instead of collapsing into 10000-line hunk');
  assert.ok(diffElapsedMs < 200, `5000-line diff should complete fast (<200ms), took ${diffElapsedMs.toFixed(1)}ms`);

  // Clean up test large file so card remains clean for apply
  await fs.rm(path.join(aliceCtx.cardsRoot, 'sim_card', '.baseline', 'large_lore.md'));
  await fs.rm(path.join(aliceCtx.cardsRoot, 'sim_card', 'src', 'large_lore.md'));

  // Step 6: External ST edit -> HTTP 409 conflict -> Choice 3 (save_as_new) -> second in-place apply keeps new name!
  await fs.writeFile(
    path.join(charsDir, 'Linwu_Sim.png'),
    writeCardToPngBuffer(cover, { spec: 'chara_card_v3', data: { name: 'Linwu_Sim', description: 'External ST hand-edit', first_mes: 'Hi' } }),
  );
  await assert.rejects(
    () => applyCardToSt(aliceCtx, 'sim_card'),
    (err) => err.statusCode === 409 && err.code === 'ST_CONFLICT' && err.details.conflict.choices.length === 3,
  );

  const savedNew = await applyCardToSt(aliceCtx, 'sim_card', {
    resolution: 'save_as_new',
    newCardName: 'Linwu_Branch',
  });
  assert.equal(savedNew.action, 'saved_as_new');
  assert.equal(savedNew.stAvatar, 'Linwu_Branch.png');
  assert.notEqual(savedNew.boundWorldName, 'Sim_World', 'save_as_new must not overwrite original external worldbook');

  // Verify second in-place apply on the branched card preserves `Linwu_Branch` & its new worldbook!
  await fs.writeFile(path.join(aliceCtx.cardsRoot, 'sim_card', 'src', 'description.md'), 'Branch Edit Round 2');
  const apply2 = await applyCardToSt(aliceCtx, 'sim_card');
  assert.equal(apply2.action, 'in_place_update');
  assert.equal(apply2.cardName, 'Linwu_Branch');
  assert.equal(apply2.stAvatar, 'Linwu_Branch.png');
  assert.equal(apply2.boundWorldName, savedNew.boundWorldName);

  // Verify ST PNG output stripped stale iTXt and wrote dual tEXt chara+ccv3 cleanly, and external worldbook preserved ALL 3 entries + outletName
  const writtenPng = await readCardFromPngBuffer(await fs.readFile(path.join(charsDir, 'Linwu_Branch.png')));
  assert.equal(writtenPng.card.data.name, 'Linwu_Branch');
  assert.equal(writtenPng.card.data.description, 'Branch Edit Round 2');
  const writtenWb = JSON.parse(await fs.readFile(path.join(worldsDir, `${savedNew.boundWorldName}.json`), 'utf8'));
  assert.equal(Object.keys(writtenWb.entries).length, 3);
  assert.equal(writtenWb.entries['0'].delayUntilRecursion, 2);
  assert.equal(writtenWb.entries['0'].outletName, 'custom_outlet');

  // Verify refreshStCachesAfterApply passes loaded worldData as 2nd argument to WORLDINFO_UPDATED
  const cacheRef = await refreshStCachesAfterApply({ avatar: 'Linwu_Sim.png', worldName: savedNew.boundWorldName });
  assert.equal(refreshedChars, true);
  assert.equal(cacheRef.refreshedWorldInfo, true);
  const wiEv = emittedEvents.find((e) => e.ev === 'worldinfo_updated');
  assert.ok(wiEv && wiEv.args.length === 2 && wiEv.args[1].entries, 'WORLDINFO_UPDATED must receive worldData object');

  // Step 7: Time-machine rollback to checkpoint AND restore to permanent original backup
  const restoredOrig = await restoreCardCheckpoint(aliceCtx, 'sim_card', 'original');
  assert.equal(restoredOrig.ok, true);
  assert.equal(
    await fs.readFile(path.join(aliceCtx.cardsRoot, 'sim_card', 'src', 'description.md'), 'utf8'),
    'Original Bio',
  );
});

// ── Scenario 2: Fault Injection, Concurrency Races & Security Penetration ──

test('SIMULATION 2: Fault injection (413 body, SSE error/plain-JSON/secret redaction, abort+resume, concurrent apply/TW lock, path-bypass & symlinked root)', async (t) => {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'lca-sim2-'));
  t.after(() => fs.rm(tmpBase, { recursive: true, force: true }));

  // Create symlinked user root simulating Termux / Docker symlinked volume!
  const realRoot = path.join(tmpBase, 'real-vol', 'bob');
  const linkRoot = path.join(tmpBase, 'link-vol', 'bob');
  await fs.mkdir(path.join(realRoot, 'characters'), { recursive: true });
  await fs.mkdir(path.join(realRoot, 'worlds'), { recursive: true });
  await fs.mkdir(path.dirname(linkRoot), { recursive: true });
  await fs.symlink(realRoot, linkRoot);

  const bobUser = {
    profile: { handle: 'bob' },
    directories: {
      root: linkRoot,
      characters: path.join(linkRoot, 'characters'),
      worlds: path.join(linkRoot, 'worlds'),
    },
  };
  const bobCtx = {
    handle: 'bob',
    userRoot: linkRoot,
    pluginRoot: path.join(linkRoot, 'local-card-agent'),
    twWorkspaceDir: path.join(linkRoot, 'local-card-agent', 'tw-workspace'),
    cardsRoot: path.join(linkRoot, 'local-card-agent', 'cards'),
    charactersDir: path.join(linkRoot, 'characters'),
    worldsDir: path.join(linkRoot, 'worlds'),
  };

  await createBlankCardWorkspace(bobCtx, { workspaceId: 'sec_ws', name: 'SecCard' });

  // 1. Symlinked userRoot list_files & search_files must return clean relative paths (NOT ../../../../)
  const listed = await toolListFiles(bobCtx, 'sec_ws', { scope: 'card' });
  assert.ok(listed.entries.some((e) => e.path === 'src/card.json'), `Expected clean relative path, got: ${JSON.stringify(listed.entries)}`);
  assert.ok(!listed.entries.some((e) => e.path.startsWith('..')));

  const searched = await toolSearchFiles(bobCtx, 'sec_ws', { scope: 'card', query: 'SecCard' });
  assert.ok(searched.matches.some((m) => m.path === 'src/card.json'));

  // 2. Security penetration: `./.meta.json`, `./.backups/original.png`, `./.baseline/...`, `./.sessions/...`, `bash` ALL BLOCKED!
  for (const evilPath of [
    './.meta.json',
    '././.meta.json',
    './.backups/original.png',
    './.baseline/card.json',
    './.sessions/s_1.json',
    './.checkpoints/cp_1/meta.json',
  ]) {
    await assert.rejects(
      () => executeSandboxTool(bobCtx, 'sec_ws', TOOL_NAMES.WRITE_FILE, { path: evilPath, content: 'pwned' }),
      (err) => err.statusCode === 403 && err.code === 'PROTECTED_DIR',
      `Must block protected path bypass: ${evilPath}`,
    );
  }
  await assert.rejects(
    () => executeSandboxTool(bobCtx, 'sec_ws', 'bash', { cmd: 'rm -rf /' }),
    (err) => err.statusCode === 403 && err.code === 'DISALLOWED_TOOL',
  );

  // Malicious worldbook/meta.json path traversal caught during pure-Node `run_tw_card check` fallback!
  await fs.writeFile(
    path.join(bobCtx.cardsRoot, 'sec_ws', 'src', 'worldbook', 'meta.json'),
    JSON.stringify({ name: 'evil', entries: [{ file: '../../../../etc/passwd', entry: { id: 1 } }] }),
  );
  const checkEvil = await executeSandboxTool(bobCtx, 'sec_ws', TOOL_NAMES.RUN_TW_CARD, { subcommand: 'check' });
  assert.equal(checkEvil.exit_code, 1);
  assert.ok(checkEvil.stderr.includes('穿越') || checkEvil.stderr.includes('PATH_TRAVERSAL'));

  // Restore valid meta.json for subsequent tests
  await fs.writeFile(
    path.join(bobCtx.cardsRoot, 'sec_ws', 'src', 'worldbook', 'meta.json'),
    JSON.stringify({ name: 'SecCard World', description: '', extensions: {}, entries: [] }),
  );

  // Malicious bound world name `../../secret` blocked in readStWorldbookSummary & applyCardToSt & ignored safely in listStCharacters
  await assert.rejects(
    () => readStWorldbookSummary(bobCtx, '../../etc/passwd'),
    (err) => err.statusCode === 403 && err.code === 'PATH_TRAVERSAL',
  );
  const cover = await createMinimalPngBuffer({ width: 8, height: 8 });
  await fs.writeFile(
    path.join(bobCtx.charactersDir, 'EvilWorld.png'),
    writeCardToPngBuffer(cover, { spec: 'chara_card_v3', data: { name: 'Evil', extensions: { world: '../../secret' }, first_mes: 'hi' } }),
  );
  const stChars = await listStCharacters(bobCtx);
  assert.equal(stChars.length, 1);
  assert.equal(stChars[0].hasExternalWorld, false);

  // 3. Real HTTP server fault injection: >4MB body cleanly returns HTTP 413 JSON (not socket hangup!)
  const pluginSrv = await createRealHttpPluginServer(() => bobUser);
  t.after(() => pluginSrv.close());

  const oversizedBody = JSON.stringify({ pad: 'A'.repeat(DEFAULT_LIMITS.MAX_JSON_BODY_BYTES + 2048) });
  const r413 = await fetch(`${pluginSrv.baseUrl}/tools/execute`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-test-raw-body': '1' },
    body: oversizedBody,
  });
  assert.equal(r413.status, 413);
  const j413 = await r413.json();
  assert.equal(j413.code, 'PAYLOAD_TOO_LARGE');

  // 4. Upstream SSE fault injection: HTTP 200 SSE with embedded {"error"} containing secret key + text/plain JSON fallback
  let faultMode = 'sse-error';
  const faultyUpstream = http.createServer((req, res) => {
    req.resume();
    if (faultMode === 'sse-error') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"error":{"message":"Rate limit for sk-topsecret-99999 at https://api.test/v1?key=abc123"}}\n\n');
      res.end();
    } else if (faultMode === 'plain-json') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'PLAIN_JSON_RECOVERED' } }] }));
    }
  });
  await new Promise((r) => faultyUpstream.listen(0, '127.0.0.1', r));
  t.after(() => faultyUpstream.close());

  const errStreamRes = await fetch(`${pluginSrv.baseUrl}/llm/stream`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      baseUrl: `http://127.0.0.1:${faultyUpstream.address().port}/v1`,
      apiKey: 'sk-topsecret-99999',
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'hi' }],
    }),
  });
  const errSseText = await errStreamRes.text();
  assert.ok(errSseText.includes('"type":"error"'));
  assert.ok(!errSseText.includes('sk-topsecret-99999'), 'API key MUST be redacted from SSE error frame');
  assert.ok(!errSseText.includes('key=abc123'), 'Query string MUST be redacted from SSE error frame');

  faultMode = 'plain-json';
  const plainRes = await fetch(`${pluginSrv.baseUrl}/llm/stream`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      baseUrl: `http://127.0.0.1:${faultyUpstream.address().port}/v1`,
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'hi' }],
    }),
  });
  const plainSseText = await plainRes.text();
  const plainJoined = plainSseText
    .split(/\r?\n/)
    .filter((l) => l.startsWith('data:'))
    .map((l) => JSON.parse(l.slice(5).trim()))
    .filter((e) => e.type === 'delta')
    .map((e) => e.delta)
    .join('');
  assert.equal(plainJoined, 'PLAIN_JSON_RECOVERED');

  // 5. Web search path-template `{query}` (percent-encoded by URL), >512KB cap, and echoed secret redaction
  let capturedSearchUrl = '';
  const searchRes = await executeWebSearchProxy({
    endpointUrl: 'https://search.example.com/api/{query}/json',
    apiKey: 'tvly-my-super-secret-888',
    method: 'GET',
    query: 'sillytavern card',
  }, {
    fetchImpl: async (url) => {
      capturedSearchUrl = url;
      return new Response(JSON.stringify({
        answer: 'Echoed key tvly-my-super-secret-888 and https://a.b/c?token=zzz',
        results: [{ title: 'Result', url: 'https://docs.st/a?key=tvly-my-super-secret-888', snippet: 'X'.repeat(2000) }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  });
  assert.equal(capturedSearchUrl, 'https://search.example.com/api/sillytavern%20card/json');
  assert.ok(!searchRes.text.includes('tvly-my-super-secret-888'));
  assert.ok(!searchRes.text.includes('token=zzz'));

  // 6. ConcurrencyLimiter immediate abort of queued waiter + Runner abort mid-tool & clean resume
  const limiter = createConcurrencyLimiter(1);
  let releaseFirst;
  const firstDone = limiter.run(() => new Promise((r) => { releaseFirst = r; }));
  const waitCtrl = new AbortController();
  const secondPromise = limiter.run(async () => 'should-not-run', waitCtrl.signal);
  waitCtrl.abort('USER_CANCEL');
  await assert.rejects(() => secondPromise, (err) => err.name === 'AbortError');
  releaseFirst('ok');
  assert.equal(await firstDone, 'ok');

  // 7. Concurrent double hot-apply on same card serializes cleanly with zero corruption & zero duplicates
  const [a1, a2] = await Promise.all([
    applyCardToSt(bobCtx, 'sec_ws'),
    applyCardToSt(bobCtx, 'sec_ws'),
  ]);
  assert.equal(a1.ok, true);
  assert.equal(a2.ok, true);
  assert.equal(a1.stAvatar, a2.stAvatar);
  const charFiles = (await fs.readdir(bobCtx.charactersDir)).filter((f) => f.startsWith('SecCard'));
  assert.equal(charFiles.length, 1, 'Concurrent apply must produce ZERO duplicate PNGs');

  // 8. Concurrent TW Track 1 updates serialize cleanly & preserve user custom AGENTS.md even with corrupted orphan marker
  const twTarV1 = await buildTarGz([
    { path: 'TW-main/AGENTS.md', content: '<!-- tavernweave-host-front-door:begin version=3.1.0 -->\nV1\n<!-- tavernweave-host-front-door:end -->\n' },
    { path: 'TW-main/.agents/skills/demo/SKILL.md', content: '# v1' },
  ]);
  const twTarV2 = await buildTarGz([
    { path: 'TW-main/AGENTS.md', content: '<!-- tavernweave-host-front-door:begin version=3.2.0 -->\nV2\n<!-- tavernweave-host-front-door:end -->\n' },
    { path: 'TW-main/.agents/skills/demo/SKILL.md', content: '# v2' },
  ]);
  await pullOrDirectUpdateTw(bobCtx, { tarballBuffer: twTarV1 });
  // Inject user custom notes + orphan broken begin marker
  await fs.writeFile(
    path.join(bobCtx.twWorkspaceDir, 'AGENTS.md'),
    '<!-- tavernweave-host-front-door:begin version=broken -->\nUser Custom Rule Keep Me!\n',
  );
  const [tw1, tw2] = await Promise.all([
    pullOrDirectUpdateTw(bobCtx, { tarballBuffer: twTarV2 }),
    pullOrDirectUpdateTw(bobCtx, { tarballBuffer: twTarV2 }),
  ]);
  assert.equal(tw1.ok, true);
  assert.equal(tw2.ok, true);
  const mergedAgents = await fs.readFile(path.join(bobCtx.twWorkspaceDir, 'AGENTS.md'), 'utf8');
  assert.ok(mergedAgents.includes('User Custom Rule Keep Me!'));
  assert.equal((mergedAgents.match(/tavernweave-host-front-door:begin/g) || []).length, 1, 'Must strip orphan marker to prevent duplicate begin tags');

  // Track 2 stage + rollback check
  const staged = await stageTwSmartUpdate(bobCtx, { tarballBuffer: twTarV2 });
  assert.equal(staged.ok, true);
  const appliedStage = await applyStagedTwUpdate(bobCtx);
  assert.equal(appliedStage.ok, true);
  const rolled = await rollbackTwFromBackup(bobCtx);
  assert.equal(rolled.ok, true);
});

// ── Scenario 3: Mobile 360×650 & Wide-Screen DOM State Machine, Anti-Scroll-Top, XSS & Zero-Leak Simulation ──

test('SIMULATION 3: UI state machine (onboarding async destroy guard & XSS, Home scroll/Track2 persistence, Settings folds/zero-secret leak, Chat XSS/circular MVU/listener cleanup, IDE truncation read-only lock)', async (t) => {
  const { doc, body } = createFakeDom({ innerWidth: 360, innerHeight: 650 });
  const fakeLs = new Map();

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevLs = globalThis.localStorage;
  const prevST = globalThis.SillyTavern;
  const prevHelper = globalThis.TavernHelper;
  const prevRAF = globalThis.requestAnimationFrame;
  const prevCAF = globalThis.cancelAnimationFrame;

  const stExtSettings = {};
  globalThis.document = doc;
  globalThis.window = { innerWidth: 360, innerHeight: 650 };
  globalThis.localStorage = {
    getItem: (k) => (fakeLs.has(k) ? fakeLs.get(k) : null),
    setItem: (k, v) => fakeLs.set(k, String(v)),
    removeItem: (k) => fakeLs.delete(k),
  };
  globalThis.SillyTavern = {
    getContext: () => ({
      extensionSettings: stExtSettings,
      saveSettingsDebounced: () => {},
      chatCompletionSettings: { chat_completion_source: 'openai', prompts: [] },
      chat: [],
      characters: [],
    }),
    libs: {}, // Deliberately NO DOMPurify to test XSS fallback!
  };
  globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
  globalThis.cancelAnimationFrame = (id) => clearTimeout(id);

  t.after(() => {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.localStorage = prevLs;
    globalThis.SillyTavern = prevST;
    globalThis.TavernHelper = prevHelper;
    globalThis.requestAnimationFrame = prevRAF;
    globalThis.cancelAnimationFrame = prevCAF;
  });

  // 1. Onboarding Step 2 XSS immunity + destroyed view NEVER hijacks mainPane!
  const pane = doc.createElement('div');
  body.appendChild(pane);
  let resolvePull;
  const onboard = renderOnboardingView(pane, {
    apiClient: { pullTw: () => new Promise((r) => { resolvePull = r; }) },
    health: { ok: true, userHandle: 'u', nodeVersion: 'v20', twWorkspace: { installed: true, frontDoorVersion: '1.0"><img src=x onerror=alert(1)>' } },
    healthError: '',
    onRecheckHealth: async () => {},
    onCopyDiagnostics: async () => true,
    onOpenSettings: () => {},
    onFinishOnboarding: () => {},
  });
  // Go to step 2
  const nextBtn1 = pane.querySelectorAll('button').find((b) => b.textContent.includes('下一步'));
  await nextBtn1.click();
  // Verify malicious frontDoorVersion did NOT inject raw <img> tag into DOM
  assert.equal(pane.querySelectorAll('img').length, 0, 'frontDoorVersion must use textContent, never innerHTML');
  // Start pullTw, then immediately destroy onboarding and replace pane content
  const pullBtn = pane.querySelectorAll('button').find((b) => b.textContent.includes('拉取官方 TW'));
  const pullClickPromise = pullBtn.click();
  onboard.destroy();
  pane.textContent = 'SETTINGS_VIEW_ACTIVE';
  resolvePull({ extractedCount: 5, version: '3.4.0', status: { skillCount: 2 } });
  await pullClickPromise;
  assert.equal(pane.textContent, 'SETTINGS_VIEW_ACTIVE', 'Destroyed onboarding MUST NOT overwrite mainPane');

  // 2. Settings Panel: persistent `.lca-scroll` anti-scroll-to-top, `<details>` open memory, profile removal cleans subagent pool, zero secret in extensionSettings/diagnostics
  const prof = upsertCustomProfile({
    name: 'FastSub',
    baseUrl: 'https://api.example.com/v1',
    model: 'gpt-4o-mini',
    apiKey: 'sk-browser-only-secret-777',
  });
  updateSettings({
    subagent: { mode: SUBAGENT_MODES.MODEL_POOL, fixedProfileId: prof.id, pool: [{ profileId: prof.id, specialty: 'fast' }] },
    webSearch: { enabled: true, endpointUrl: 'https://search.example.com/q' },
  });
  setWebSearchApiKey('tvly-browser-only-secret-888');

  const diag = createDiagnosticsCollector();
  const reportMd = diag.formatMarkdown(diag.buildReport({ health: { ok: true } }));
  assert.ok(!JSON.stringify(stExtSettings).includes('sk-browser-only-secret-777'));
  assert.ok(!JSON.stringify(stExtSettings).includes('tvly-browser-only-secret-888'));
  assert.ok(!reportMd.includes('sk-browser-only-secret-777'));
  assert.ok(!reportMd.includes('tvly-browser-only-secret-888'));

  const settingsView = renderSettingsPanel(pane, {
    apiClient: {},
    health: { ok: true, userHandle: 'u', twWorkspace: { installed: true, stagingAvailable: true } },
    diagnostics: diag,
    buildDiagnosticBundle: () => ({ report: diag.buildReport(), markdown: reportMd }),
    onSettingsChanged: () => {},
  });
  const scrollEl = pane.querySelector('.lca-scroll');
  assert.ok(scrollEl, 'Settings panel must keep persistent .lca-scroll container');
  // Navigate to API subpage & verify scrollTop preserved during in-place refresh
  const apiMenuBtn = pane.querySelectorAll('button').find((b) => b.textContent.includes('API 与模型方案'));
  await apiMenuBtn.click();
  scrollEl.scrollTop = 240;
  settingsView.refresh();
  assert.equal(scrollEl.scrollTop, 240, 'In-place refresh MUST NOT jump scrollTop back to 0');
  // Navigate back to root -> TW subpage: verify Track 2 `stagingAvailable` apply button renders inside Settings
  const backBtn = pane.querySelector('.lca-subpage-bar').querySelector('button');
  await backBtn.click();
  const twMenuBtn = pane.querySelectorAll('button').find((b) => b.textContent.includes('TavernWeave 写卡规则库'));
  assert.ok(twMenuBtn, 'TW official update entry must live in Settings');
  await twMenuBtn.click();
  assert.ok(
    pane.querySelectorAll('button').some((b) => b.textContent.includes('直接应用暂存新版')),
    'Settings TW subpage must show apply-staged button when health.twWorkspace.stagingAvailable is true',
  );
  settingsView.destroy();

  // Removing custom profile must clean dangling subagent fixedProfileId & pool entries
  removeCustomProfile(prof.id);
  const afterRemove = getSettings();
  assert.equal(afterRemove.subagent.fixedProfileId, 'st');
  assert.equal(afterRemove.subagent.pool.length, 0);

  // 3. Home View: preserves scrollTop on project-list toggle, excludes TW update card, cleans listeners on destroy
  const beforeHomeClicks = doc.getListenerCount('click');
  const homeView = createHomeView(pane, {
    apiClient: {
      listWorkspaces: async () => ({ workspaces: [{ id: '_sandbox' }] }),
      listAllSessions: async () => ({ sessions: [] }),
    },
    getHealth: () => ({ ok: true, userHandle: 'u', twWorkspace: { installed: true, stagingAvailable: true } }),
    onRecheckHealth: async () => {},
  });
  await homeView.activate();
  const homeScroll = pane.querySelector('.lca-scroll');
  homeScroll.scrollTop = 180;
  assert.ok(
    !pane.querySelectorAll('button').some((b) => b.textContent.includes('TW 官方更新')),
    'TW official update must NOT appear on Home view (moved to Settings)',
  );
  const projectsToggleBtn = pane.querySelector('.lca-projects-toggle');
  await projectsToggleBtn.click();
  assert.equal(homeScroll.scrollTop, 180, 'Home view project toggle must preserve scrollTop');
  homeView.destroy();
  assert.equal(doc.getListenerCount('click'), beforeHomeClicks, 'HomeView.destroy() must leave ZERO leaked document listeners');

  // 4. Chat View: XSS fallback safety, circular + BigInt MVU snapshot immunity, zero leaked document listeners on destroy
  const circularMvu = { hp: 100, big: 9007199254740993n, huge: 'Z'.repeat(20000) };
  circularMvu.self = circularMvu;
  globalThis.TavernHelper = { getVariables: () => circularMvu };

  const beforeDocClicks = doc.getListenerCount('click');
  const chatView = createChatView(pane, {
    apiClient: {
      getSession: async () => ({
        session: {
          id: 's_xss',
          workspaceId: '_sandbox',
          title: 'XSS测试',
          messages: [
            { role: 'assistant', content: '安全文本\n<script>alert(1)</script><img src=x onerror=1>', ts: Date.now() },
          ],
        },
      }),
      getCardDiffSummary: async () => ({ hasChanges: false }),
    },
    agentRunner: { isRunning: () => false, stop: () => {} },
    getSettings,
    getHealth: () => ({ ok: true }),
    frontendInspector: createFrontendInspector(),
  });
  await chatView.activate({ workspaceId: '_sandbox', sessionId: 's_xss' });
  const assistantBubble = pane.querySelector('.lca-bubble');
  assert.ok(assistantBubble.innerHTML.includes('&lt;script&gt;'), 'No-DOMPurify fallback must HTML-escape <script>');
  assert.ok(!assistantBubble.innerHTML.includes('<script>'));
  assert.ok(assistantBubble.innerHTML.includes('<br>'), 'No-DOMPurify fallback preserves line breaks');

  // Trigger @ -> @MVU状态 with circular + BigInt object: must NOT throw!
  const atBtn = pane.querySelector('.lca-at-btn');
  await atBtn.click();
  const mvuBtn = pane.querySelectorAll('button').find((b) => b.textContent.includes('@MVU状态'));
  await mvuBtn.click();
  const chipsText = pane.querySelector('.lca-attach-chips').textContent;
  assert.ok(chipsText.includes('@MVU状态'), 'Circular + BigInt MVU state must attach cleanly');

  chatView.destroy();
  assert.equal(doc.getListenerCount('click'), beforeDocClicks, 'ChatView.destroy() must leave ZERO leaked document listeners');

  // 5. IDE View: >12-page truncated file is locked READ-ONLY (Save button removed, cannot silently truncate file!)
  let writeCalled = false;
  const ideView = createIdeView(pane, {
    apiClient: {
      getSession: async () => ({ session: { id: 's_ide', workspaceId: '_sandbox', title: 'IDE', messages: [] } }),
      getCardDiffSummary: async () => ({ hasChanges: false }),
      executeTool: async (_ws, name, args) => {
        if (name === TOOL_NAMES.LIST_FILES) {
          return { output: { entries: [{ path: 'src/huge.md', type: 'file', size: 500000 }] } };
        }
        if (name === TOOL_NAMES.READ_FILE) {
          return {
            output: {
              path: args.path,
              start_line: args.start_line,
              end_line: args.start_line + 399,
              total_lines: 10000,
              has_more: true, // Still more after 12 pages!
              content: `Page starting at ${args.start_line}`,
            },
          };
        }
        if (name === TOOL_NAMES.WRITE_FILE) {
          writeCalled = true;
          return { output: { path: args.path } };
        }
        return { output: {} };
      },
    },
    agentRunner: { isRunning: () => false, stop: () => {} },
    getSettings,
    getHealth: () => ({ ok: true }),
    frontendInspector: createFrontendInspector(),
  });
  await ideView.activate({ workspaceId: '_sandbox', sessionId: 's_ide' });
  const editorTextarea = pane.querySelector('.lca-code-editor');
  assert.equal(editorTextarea.readOnly, true, 'Truncated large file MUST be locked read-only in IDE editor');
  assert.ok(!pane.querySelectorAll('button').some((b) => b.textContent === '保存文件'), 'Truncated file must NOT render Save button');
  assert.equal(writeCalled, false);
  ideView.destroy();
  assert.equal(doc.getListenerCount('click'), beforeDocClicks, 'IdeView.destroy() must cleanly tear down embedded ChatView listeners');
});

// ── Scenario 4: Mid-Tool Abort + Resume, Mixed Valid/Invalid Tools, Subagent Model-Name Match & Cross-Origin Iframe Safety ──

test('SIMULATION 4: Mid-tool AbortError + resumeSession, mixed valid/invalid tool turns, subagent model-name routing, and cross-origin iframe frontend-inspector safety', async () => {
  // 1. Mid-tool abort propagates cleanly (does NOT append bogus tool_result!) & resumes seamlessly
  let turnCount = 0;
  let persistSnapshots = [];
  let runnerRef;

  const runner = createAgentRunner({
    apiClient: {
      persistSessionStep: async (_ws, _sid, patch) => {
        persistSnapshots.push(JSON.parse(JSON.stringify(patch)));
        return { session: patch };
      },
      executeTool: async (_ws, name, _args, signal) => {
        if (name === TOOL_NAMES.SEARCH_FILES) {
          return new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
            setTimeout(() => runnerRef.stop(), 10);
          });
        }
        return { output: { path: 'src/ok.md', bytes_written: 2 }, durationMs: 2 };
      },
    },
    llmDispatcher: {
      runCompletion: async () => {
        turnCount += 1;
        if (turnCount === 1) {
          return {
            text: [
              PROTOCOL_MARKERS.TOOL_CALL_BEGIN,
              'name: search_files',
              'query: slow',
              PROTOCOL_MARKERS.TOOL_CALL_END,
              PROTOCOL_MARKERS.WAIT_TOOL_SENTINEL,
            ].join('\n'),
            abortedBySentinel: true,
          };
        }
        if (turnCount === 2) {
          // Mixed valid + malformed tool block in same turn -> must execute valid AND report malformed error!
          return {
            text: [
              PROTOCOL_MARKERS.TOOL_CALL_BEGIN,
              'name: write_file',
              'path: src/ok.md',
              '<<<LCA_ARG:content>>>',
              'ok',
              '<<<LCA_END_ARG:content>>>',
              PROTOCOL_MARKERS.TOOL_CALL_END,
              PROTOCOL_MARKERS.TOOL_CALL_BEGIN,
              'name: read_file',
              'path:   ',
              PROTOCOL_MARKERS.TOOL_CALL_END,
              PROTOCOL_MARKERS.WAIT_TOOL_SENTINEL,
            ].join('\n'),
            abortedBySentinel: true,
          };
        }
        return { text: '续接并修复完成！', abortedBySentinel: false };
      },
    },
    getSettings: () => ({
      channel: CHANNEL_MODES.ST,
      activeWorkspaceId: '_sandbox',
      maxSteps: 10,
      permissionMode: 'workspace_auto',
      selectedPresetPromptIds: [],
      stParams: {},
      subagent: { mode: SUBAGENT_MODES.FOLLOW_MAIN, fixedProfileId: 'st', pool: [] },
      webSearch: { enabled: false },
    }),
    getActiveCustomProfile: () => null,
    getHealthSnapshot: () => ({ ok: true, twWorkspace: { installed: true } }),
    listPresetEntriesFn: () => [],
    inspectStContextFn: () => ({ available: true }),
  });
  runnerRef = runner;

  const session = { id: 's_resume', workspaceId: '_sandbox', title: '中断测试', messages: [], stepCount: 0, touchedFiles: [] };
  let abortedFired = false;
  await runner.sendUserMessage(session, { text: '搜索然后写文件' }, {
    onAborted: () => { abortedFired = true; },
  });
  assert.equal(abortedFired, true);
  assert.equal(session.status, 'paused');
  assert.equal(session.resumeState.canResume, true);
  assert.ok(!session.messages.some((m) => m.meta?.kind === 'tool_result'), 'Aborted executeTool must NOT fabricate a tool_result message');

  // Resume session ("继续执行")
  await runner.resumeSession(session);
  assert.equal(session.status, 'completed');
  const toolResMsg = session.messages.find((m) => m.meta?.kind === 'tool_result');
  assert.ok(toolResMsg, 'Resumed session should execute turn 2 tools');
  assert.ok(
    toolResMsg.content.includes('protocol_parser') && toolResMsg.content.includes('不能为空'),
    'Mixed valid + invalid turn must report malformed block error back to model',
  );

  // 2. Subagent model_pool matching by model name (`gpt-4o-mini`) even when model omits profileId
  const customMap = {
    p_fast: { id: 'p_fast', name: 'FastProxy', baseUrl: 'https://a.test/v1', model: 'gpt-4o-mini', apiKey: 'k' },
  };
  const resolved = resolveSubagentTarget({
    settings: {
      subagent: {
        mode: SUBAGENT_MODES.MODEL_POOL,
        pool: [{ profileId: 'p_fast', specialty: 'fast' }],
      },
    },
    mainChannel: CHANNEL_MODES.ST,
    mainCustomProfile: null,
    requestedModelId: 'gpt-4o-mini',
    getCustomProfileFn: (id) => customMap[id] || null,
  });
  assert.equal(resolved.channel, CHANNEL_MODES.CUSTOM);
  assert.equal(resolved.profile.id, 'p_fast');

  // 3. Frontend inspector safety with cross-origin iframe throwing SecurityError + broken img + overflow
  const inspector = createFrontendInspector();
  const mockDoc = {
    getElementById: (id) => (id === 'chat' ? {
      querySelectorAll: (sel) => (sel === '.mes' ? [{
        getAttribute: () => '42',
        getBoundingClientRect: () => ({ top: 10, bottom: 200 }),
        querySelector: () => ({
          clientWidth: 320,
          scrollWidth: 400,
          querySelectorAll: (subSel) => {
            if (subSel === 'img') return [{ complete: true, naturalWidth: 0, getAttribute: (k) => (k === 'src' ? 'https://x.test/a.png?token=secret123' : 'pic') }];
            if (subSel === 'iframe') return [{
              getBoundingClientRect: () => ({ width: 300, height: 150 }),
              get contentDocument() { throw new DOMException('Blocked cross-origin frame', 'SecurityError'); },
            }];
            return [];
          },
        }),
      }] : []),
    } : null),
  };
  const snap = inspector.inspectViewportOnDemand({ doc: mockDoc, win: { innerWidth: 360, innerHeight: 650 } });
  assert.equal(snap.ok, true);
  assert.equal(snap.iframes.length, 1);
  assert.equal(snap.iframes[0].sameOrigin, false);
  assert.equal(snap.brokenImages.length, 1);
  assert.ok(!snap.brokenImages[0].src.includes('secret123'), 'Broken image URL query must be redacted');
  assert.equal(snap.layoutIssues.length, 1);
});

// ── Scenario 5: IDE Unsaved-Edit Guard, Live Dirty Pill, Settings <details> Open Memory & Chat↔IDE Draft Preservation ──

test('SIMULATION 5: IDE unsaved-edit guard & live dirty badge, Chat<->IDE draft/session preservation, and Settings <details> fold memory', async (t) => {
  const { doc, body } = createFakeDom({ innerWidth: 1280, innerHeight: 800 });
  const fakeLs = new Map();
  const stExtSettings = {};

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevLs = globalThis.localStorage;
  const prevST = globalThis.SillyTavern;

  globalThis.document = doc;
  globalThis.window = { innerWidth: 1280, innerHeight: 800 };
  globalThis.localStorage = {
    getItem: (k) => (fakeLs.has(k) ? fakeLs.get(k) : null),
    setItem: (k, v) => fakeLs.set(k, String(v)),
    removeItem: (k) => fakeLs.delete(k),
  };
  globalThis.SillyTavern = {
    getContext: () => ({
      extensionSettings: stExtSettings,
      saveSettingsDebounced: () => {},
      chatCompletionSettings: { chat_completion_source: 'openai', prompts: [] },
      chat: [],
      characters: [],
    }),
    libs: {},
  };
  t.after(() => {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.localStorage = prevLs;
    globalThis.SillyTavern = prevST;
  });

  const pane = doc.createElement('div');
  body.appendChild(pane);

  // 1. Settings <details> open memory survives in-place re-render
  const settingsView = renderSettingsPanel(pane, {
    apiClient: {},
    health: { ok: true },
    onSettingsChanged: () => {},
  });
  await pane.querySelectorAll('button').find((b) => b.textContent.includes('API 与模型方案')).click();
  const detailsEl = pane.querySelector('details.lca-fold');
  assert.ok(detailsEl);
  detailsEl.open = true;
  await detailsEl.dispatchEvent('toggle');
  settingsView.refresh();
  const detailsAfter = pane.querySelector('details.lca-fold');
  assert.equal(detailsAfter.open, true, '<details> open state must persist across re-renders');
  settingsView.destroy();

  // 2. IDE live dirty badge + unsaved-edit guard + Chat<->IDE draft preservation
  let switchedBackPayload = null;
  const ideView = createIdeView(pane, {
    apiClient: {
      getSession: async () => ({ session: { id: 's_keep', workspaceId: '_sandbox', title: 'Keep', messages: [] } }),
      getCardDiffSummary: async () => ({ hasChanges: false }),
      executeTool: async (_ws, name, args) => {
        if (name === TOOL_NAMES.LIST_FILES) {
          return { output: { entries: [{ path: 'src/description.md', type: 'file', size: 20 }] } };
        }
        if (name === TOOL_NAMES.READ_FILE) {
          return { output: { path: args.path, start_line: 1, end_line: 1, total_lines: 1, has_more: false, content: 'Initial' } };
        }
        return { output: { path: args.path } };
      },
    },
    agentRunner: { isRunning: () => false, stop: () => {} },
    getSettings,
    getHealth: () => ({ ok: true }),
    onSwitchToPureChat: (payload) => { switchedBackPayload = payload; },
  });

  await ideView.activate({ workspaceId: '_sandbox', sessionId: 's_keep', draftText: '未发送的草稿消息' });
  assert.equal(ideView.getActiveSessionId(), 's_keep');
  assert.equal(ideView.getDraftText(), '未发送的草稿消息');

  // Type into code editor -> status pill must flip live to '未保存' without replacing textarea!
  const codeArea = pane.querySelector('.lca-code-editor');
  codeArea.value = 'Edited unsaved text';
  await codeArea.dispatchEvent('input');
  assert.equal(ideView.hasUnsavedEdits(), true);
  assert.ok(pane.querySelector('.lca-ide-editor-head').textContent.includes('未保存'));

  // Clicking '切回纯对话' while dirty must trigger unsaved guard (NOT lose edits silently!)
  const backChatBtn = pane.querySelectorAll('button').find((b) => b.textContent === '切回纯对话');
  await backChatBtn.click();
  assert.equal(switchedBackPayload, null, 'Unsaved edits must block silent switch');
  const discardBtn = pane.querySelectorAll('button').find((b) => b.textContent.includes('放弃修改'));
  assert.ok(discardBtn, 'Unsaved guard must present explicit discard option');
  await discardBtn.click();
  assert.deepEqual(switchedBackPayload, {
    workspaceId: '_sandbox',
    sessionId: 's_keep',
    draftText: '未发送的草稿消息',
  });
  ideView.destroy();
});

// ── Scenario 6: P0 Wiring (chatView.refresh / ideView.refresh / onSettingsChanged / onOpenSettings('api') / Attachment-only send) + P1-6 Live Usage Sync ──

test('SIMULATION 6: P0 Chat/IDE refresh & bidirectional settings sync, onOpenSettings("api"), attachment-only send, and P1-6 live real usage updates', async (t) => {
  const { doc, body } = createFakeDom({ innerWidth: 1280, innerHeight: 800 });
  const fakeLs = new Map();
  const stExtSettings = {};

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevLs = globalThis.localStorage;
  const prevST = globalThis.SillyTavern;

  globalThis.document = doc;
  globalThis.window = { innerWidth: 1280, innerHeight: 800 };
  globalThis.localStorage = {
    getItem: (k) => (fakeLs.has(k) ? fakeLs.get(k) : null),
    setItem: (k, v) => fakeLs.set(k, String(v)),
    removeItem: (k) => fakeLs.delete(k),
  };
  globalThis.SillyTavern = {
    getContext: () => ({
      mainApi: 'openai',
      extensionSettings: stExtSettings,
      saveSettingsDebounced: () => {},
      chatCompletionSettings: { chat_completion_source: 'openai', openai_model: 'gpt-4o', prompts: [] },
      chat: [],
      characters: [],
    }),
    libs: {},
  };
  t.after(() => {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.localStorage = prevLs;
    globalThis.SillyTavern = prevST;
  });

  const prof = upsertCustomProfile({
    name: 'ClaudeCustom',
    baseUrl: 'https://api.example.com/v1',
    model: 'claude-sonnet-4-5',
    apiKey: 'sk-sim6-only',
  });
  updateSettings({ channel: CHANNEL_MODES.ST, stModelOverride: '' });

  const pane = doc.createElement('div');
  body.appendChild(pane);

  let settingsChangedCount = 0;
  let openedSettingsSubpage = null;
  let sentPayloads = [];

  const ideView = createIdeView(pane, {
    apiClient: {
      getSession: async () => ({
        session: {
          id: 's_p0',
          workspaceId: '_sandbox',
          title: 'P0联调',
          messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'ok' }],
          lastUsage: { promptTokens: 4800, completionTokens: 200, totalTokens: 5000, source: 'openai', messageCount: 2 },
        },
      }),
      getCardDiffSummary: async () => ({ hasChanges: false }),
      executeTool: async (_ws, name) => (name === TOOL_NAMES.LIST_FILES ? { output: { entries: [] } } : { output: {} }),
    },
    agentRunner: {
      isRunning: () => false,
      stop: () => {},
      sendUserMessage: async (_sess, payload) => { sentPayloads.push(payload); },
    },
    getSettings,
    getHealth: () => ({ ok: true }),
    onOpenSettings: (sub) => { openedSettingsSubpage = sub; },
    onSettingsChanged: () => { settingsChangedCount += 1; },
  });

  await ideView.activate({
    workspaceId: '_sandbox',
    sessionId: 's_p0',
    initialAttachments: [{ kind: 'uploaded_file', path: 'lore.md', chipLabel: '附件:lore.md', content: 'hello', tokens: 2 }],
  });

  // 1. Real usage is displayed in ring title & external scheme change + ideView.refresh() syncs bottom model label immediately!
  const ctxRingBtn = pane.querySelector('.lca-ctx-ring-btn');
  assert.ok(ctxRingBtn.title.includes('真实 usage') && ctxRingBtn.title.includes('5,002'));
  assert.ok(pane.querySelector('.lca-compact-trigger-label').textContent.includes('gpt-4o'));

  updateSettings({ channel: CHANNEL_MODES.CUSTOM, activeCustomProfileId: prof.id });
  ideView.refresh();
  assert.equal(pane.querySelector('.lca-compact-trigger-label').textContent, 'claude-sonnet-4-5');

  // 2. Switching thinking effort & 3rd-tier READ_ONLY permission inside IDE's embedded ChatView notifies parent via onSettingsChanged!
  const thinkingTrigger = pane.querySelector('.lca-thinking-trigger');
  await thinkingTrigger.click();
  const highOpt = pane.querySelectorAll('.lca-popover-item').find((b) => b.textContent.includes('high（高）'));
  assert.ok(highOpt);
  await highOpt.click();
  assert.equal(settingsChangedCount, 1, 'IDE embedded ChatView must propagate onSettingsChanged to workbench');

  const permTrigger = pane.querySelectorAll('.lca-mini-icon-btn').find((b) => String(b.title || b.getAttribute('title') || '').includes('读写权限'));
  assert.ok(permTrigger);
  await permTrigger.click();
  const roOpt = pane.querySelectorAll('.lca-popover-item').find((b) => b.textContent.includes('纯只读问答（完全禁写）'));
  assert.ok(roOpt, 'Permission popover must expose 3rd tier read_only mode');
  await roOpt.click();
  assert.equal(getSettings().permissionMode, 'read_only');
  assert.ok(permTrigger.title.includes('纯只读问答'));
  assert.equal(settingsChangedCount, 2);

  // 3. Switch back to ST channel -> open model picker -> click '前往 API 方案管理...' -> passes 'api' subpage!
  updateSettings({ channel: CHANNEL_MODES.ST });
  ideView.refresh();
  const modelTrigger = pane.querySelector('.lca-compact-trigger');
  await modelTrigger.click();
  const goApiBtn = pane.querySelectorAll('.lca-popover-item').find((b) => b.textContent.includes('前往 API 方案管理'));
  assert.ok(goApiBtn);
  await goApiBtn.click();
  assert.equal(openedSettingsSubpage, 'api', 'onOpenSettings must pass "api" subpage');

  // 4. Attachment-only send (empty textarea + attached chip) MUST send cleanly!
  const sendBtn = pane.querySelector('.lca-send-btn');
  await sendBtn.click();
  assert.equal(sentPayloads.length, 1, 'Attachment-only message must send even when textarea is empty');
  assert.equal(sentPayloads[0].attachments.length, 1);
  assert.equal(sentPayloads[0].attachments[0].path, 'lore.md');
  assert.ok(sentPayloads[0].text.length > 0);

  ideView.destroy();
});

// ── Scenario 7: Zero-Teardown Focus/IME Preservation, Popover Mutual Exclusion, IDE Save/Race & Settings Form Stability ──

test('SIMULATION 7: Zero-teardown focus/IME preservation across Home/Chat/IDE/Settings, popover mutual exclusion, and async sequence guards', async (t) => {
  const { doc, body } = createFakeDom({ innerWidth: 360, innerHeight: 650 });
  const fakeLs = new Map();
  const stExtSettings = {};

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevLs = globalThis.localStorage;
  const prevST = globalThis.SillyTavern;

  globalThis.document = doc;
  globalThis.window = { innerWidth: 360, innerHeight: 650 };
  globalThis.localStorage = {
    getItem: (k) => (fakeLs.has(k) ? fakeLs.get(k) : null),
    setItem: (k, v) => fakeLs.set(k, String(v)),
    removeItem: (k) => fakeLs.delete(k),
  };
  globalThis.SillyTavern = {
    getContext: () => ({
      mainApi: 'openai',
      extensionSettings: stExtSettings,
      saveSettingsDebounced: () => {},
      chatCompletionSettings: { chat_completion_source: 'openai', openai_model: 'gpt-4o', prompts: [] },
      chat: [],
      characters: [],
    }),
    libs: {},
  };
  t.after(() => {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.localStorage = prevLs;
    globalThis.SillyTavern = prevST;
  });

  const prof = upsertCustomProfile({
    name: 'DeepProxy',
    baseUrl: 'https://proxy.example.com/v1',
    model: 'deepseek-chat',
    apiKey: 'sk-sim7-key',
  });
  updateSettings({ channel: CHANNEL_MODES.CUSTOM, activeCustomProfileId: prof.id });

  const pane = doc.createElement('div');
  body.appendChild(pane);

  // 1. HomeView: textarea DOM identity survives loadData, popover switches, /models fetch, and refresh({ schemeOnly: true })!
  let resolveModels;
  let wsListCalls = 0;
  let globalCloseCalls = 0;
  let quickStartCalls = 0;

  const homeView = createHomeView(pane, {
    apiClient: {
      listWorkspaces: async () => { wsListCalls += 1; return { workspaces: [{ id: '_sandbox', cardName: '默认写卡区' }] }; },
      listAllSessions: async () => ({ sessions: [{ id: 's1', workspaceId: '_sandbox', title: '测试会话', updatedAt: Date.now() }] }),
      fetchCustomModels: () => new Promise((r) => { resolveModels = r; }),
    },
    getHealth: () => ({ ok: true, userHandle: 'u', twWorkspace: { installed: true } }),
    onQuickStartPrompt: () => { quickStartCalls += 1; },
    onCloseGlobalPopovers: () => { globalCloseCalls += 1; },
    onSettingsChanged: () => {},
  });

  await homeView.activate();
  const initialHomeTextarea = pane.querySelector('.lca-composer-input');
  assert.ok(initialHomeTextarea);

  // Empty Send on Home must NOT navigate away
  await pane.querySelector('.lca-send-btn').click();
  assert.equal(quickStartCalls, 0, 'Empty Home send must be a no-op');

  // Type Chinese draft into Home textarea -> context ring updates live without recreating textarea
  const ctxTitleBefore = pane.querySelector('.lca-ctx-ring-btn').title;
  initialHomeTextarea.value = '帮我编写一张赛博侦探角色卡的完整设定与世界书'.repeat(10);
  await initialHomeTextarea.dispatchEvent('input');
  assert.notEqual(pane.querySelector('.lca-ctx-ring-btn').title, ctxTitleBefore, 'Home context ring must update live on typing');

  // Open model picker (auto-triggers /models fetch) -> capture searchBox DOM node -> resolve fetch -> BOTH textarea AND searchBox kept!
  await pane.querySelector('.lca-compact-trigger').click();
  assert.equal(globalCloseCalls, 1, 'Opening composer popover must ask workbench to close topbar envPopover');
  const homeModelSearch = pane.querySelector('.lca-at-popover').querySelector('input');
  assert.ok(homeModelSearch, 'Model picker search box must exist');
  resolveModels({ models: [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }] });
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(pane.querySelector('.lca-composer-input'), initialHomeTextarea, 'Home textarea MUST NOT be recreated during /models fetch');
  assert.equal(pane.querySelector('.lca-at-popover').querySelector('input'), homeModelSearch, 'Model search input MUST NOT be recreated when /models resolves');
  assert.equal(initialHomeTextarea.value, '帮我编写一张赛博侦探角色卡的完整设定与世界书'.repeat(10));

  // Switching topbar scheme calls refresh({ schemeOnly: true }) -> zero redundant workspace reload AND textarea intact!
  const wsCallsBeforeScheme = wsListCalls;
  homeView.refresh({ schemeOnly: true });
  assert.equal(wsListCalls, wsCallsBeforeScheme, 'schemeOnly refresh must NOT re-fetch workspaces/sessions');
  assert.equal(pane.querySelector('.lca-composer-input'), initialHomeTextarea, 'schemeOnly refresh must keep textarea identity');

  // Escape closes open composer popover cleanly via handleEscape()
  assert.equal(homeView.handleEscape(), true, 'handleEscape must close open Home popover and return true');
  assert.equal(homeView.handleEscape(), false, 'Second handleEscape with nothing open returns false');

  // Focusing textarea closes any open popover
  await pane.querySelector('.lca-thinking-trigger').click();
  assert.equal(pane.querySelector('.lca-at-popover').style.display, 'block');
  await initialHomeTextarea.dispatchEvent('focus');
  assert.equal(pane.querySelector('.lca-at-popover').style.display, 'none', 'Focusing textarea must dismiss open composer popover');
  homeView.destroy();

  // 2. ChatView: mutually exclusive popover button states, persistent model searchInp during fetch, smart '@' trigger, & keyboard scroll guard
  let resolveChatModels;
  let chatGlobalClose = 0;
  const chatView = createChatView(pane, {
    apiClient: {
      getSession: async () => ({ session: { id: 's_chat7', workspaceId: '_sandbox', title: 'Chat7', messages: [] } }),
      getCardDiffSummary: async () => ({ hasChanges: false }),
      fetchCustomModels: () => new Promise((r) => { resolveChatModels = r; }),
    },
    agentRunner: { isRunning: () => false, stop: () => {} },
    getSettings,
    getHealth: () => ({ ok: true }),
    onCloseGlobalPopovers: () => { chatGlobalClose += 1; },
  });
  await chatView.activate({ workspaceId: '_sandbox', sessionId: 's_chat7' });

  // Clear cached models so opening model picker triggers async fetch
  updateProfileFetchedModels(prof.id, []);
  const ctxBtn = pane.querySelector('.lca-ctx-ring-btn');
  const thinkingBtn = pane.querySelector('.lca-thinking-trigger');
  const modelBtn = pane.querySelector('.lca-compact-trigger');
  const chatTextarea = pane.querySelector('.lca-composer-input');

  await ctxBtn.click();
  assert.equal(ctxBtn.classList.contains('is-active'), true);
  await thinkingBtn.click();
  assert.equal(ctxBtn.classList.contains('is-active'), false, 'Switching from context to thinking must clear ctxBtn active state');
  assert.equal(thinkingBtn.classList.contains('is-open'), true);

  await modelBtn.click();
  assert.equal(thinkingBtn.classList.contains('is-open'), false, 'Switching from thinking to model must clear thinkingBtn open state');
  const chatSearchInp = pane.querySelector('.lca-at-popover').querySelector('input');
  assert.ok(chatSearchInp);
  resolveChatModels({ models: [{ id: 'deepseek-chat' }, { id: 'claude-sonnet-4-5' }] });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(pane.querySelector('.lca-at-popover').querySelector('input'), chatSearchInp, 'Chat model picker searchInp MUST NOT be destroyed on fetch resolve');
  assert.ok(chatGlobalClose >= 3);

  // Focusing textarea closes popover; typing email '@' does NOT trigger @ menu, while standalone ' @' DOES
  await chatTextarea.dispatchEvent('focus');
  assert.equal(pane.querySelector('.lca-at-popover').style.display, 'none');

  chatTextarea.value = 'contact@';
  await chatTextarea.dispatchEvent('input');
  assert.equal(pane.querySelector('.lca-at-popover').style.display, 'none', 'Email prefix "contact@" must NOT falsely open @ menu');

  chatTextarea.value = '请检查 @';
  await chatTextarea.dispatchEvent('input');
  assert.equal(pane.querySelector('.lca-at-popover').style.display, 'block', 'Whitespace-preceded "@" must open @ menu');
  chatView.closePopovers();

  // Keyboard resize/scroll while user is scrolled UP must NOT yank scrollTop to bottom!
  const messagesEl = pane.querySelector('.lca-messages');
  messagesEl.scrollHeight = 1200;
  messagesEl.clientHeight = 240;
  messagesEl.scrollTop = 100; // user manually scrolled up (far from bottom!)
  chatView.onKeyboardStateChange({ keyboardLikelyOpen: true });
  chatView.onKeyboardStateChange({ keyboardLikelyOpen: true });
  assert.equal(messagesEl.scrollTop, 100, 'Repeated keyboard events must NOT yank up-scrolled user back to bottom');
  chatView.destroy();

  // 3. IDE View: Save keeps exact textarea DOM node (zero cursor/scroll loss), out-of-order list_files race ignored, schemeOnly skips diff reload!
  let resolveTwList;
  let diffSummaryCalls = 0;
  const ideView = createIdeView(pane, {
    apiClient: {
      getSession: async () => ({ session: { id: 's_ide7', workspaceId: '_sandbox', title: 'IDE7', messages: [] } }),
      getCardDiffSummary: async () => { diffSummaryCalls += 1; return { hasChanges: false, files: [] }; },
      listCardCheckpoints: async () => ({ checkpoints: [], maxCheckpoints: 10 }),
      executeTool: async (_ws, name, args) => {
        if (name === TOOL_NAMES.LIST_FILES) {
          if (args.scope === 'tw') {
            return new Promise((r) => { resolveTwList = r; });
          }
          return { output: { entries: [{ path: 'src/description.md', type: 'file', size: 120 }] } };
        }
        if (name === TOOL_NAMES.READ_FILE) {
          return { output: { path: args.path, start_line: 1, end_line: 1, total_lines: 1, has_more: false, content: 'OldBio' } };
        }
        if (name === TOOL_NAMES.WRITE_FILE) {
          return { output: { path: args.path } };
        }
        return { output: {} };
      },
    },
    agentRunner: { isRunning: () => false, stop: () => {} },
    getSettings,
    getHealth: () => ({ ok: true }),
  });

  await ideView.activate({ workspaceId: '_sandbox', sessionId: 's_ide7' });
  const origCodeArea = pane.querySelector('.lca-code-editor');
  assert.ok(origCodeArea);
  origCodeArea.value = 'NewEditedBio';
  origCodeArea.scrollTop = 75;
  await origCodeArea.dispatchEvent('input');
  const saveBtn = pane.querySelectorAll('button').find((b) => b.textContent === '保存文件');
  await saveBtn.click();
  assert.equal(pane.querySelector('.lca-code-editor'), origCodeArea, 'Saving in IDE must keep the EXACT same textarea DOM node');
  assert.equal(origCodeArea.scrollTop, 75, 'Saving in IDE must preserve editor scrollTop');
  assert.ok(pane.querySelector('.lca-ide-editor-head').textContent.includes('已同步'));

  // Race: click 'TW 只读' (slow), then immediately click '卡源码' (fast), then slow TW resolves -> MUST NOT overwrite card tree!
  const twScopeBtn = pane.querySelectorAll('button').find((b) => b.textContent === 'TW 只读');
  const cardScopeBtn = pane.querySelectorAll('button').find((b) => b.textContent === '卡源码');
  const twClick = twScopeBtn.click();
  await cardScopeBtn.click();
  resolveTwList({ output: { entries: [{ path: 'AGENTS.md', type: 'file', size: 100 }] } });
  await twClick;
  assert.ok(pane.querySelector('.lca-ide-tree-list').textContent.includes('src/description.md'));
  assert.ok(!pane.querySelector('.lca-ide-tree-list').textContent.includes('AGENTS.md'), 'Stale TW list response must NOT overwrite card file tree');

  // schemeOnly refresh in IDE must NOT reload Diff panel
  const diffTabBtn = pane.querySelector('.lca-ide-center-tabs').querySelectorAll('button').find((b) => b.textContent.includes('Diff'));
  await diffTabBtn.click();
  const diffCallsBefore = diffSummaryCalls;
  ideView.refresh({ schemeOnly: true });
  assert.equal(diffSummaryCalls, diffCallsBefore, 'IDE schemeOnly refresh must NOT reload Diff panel');
  ideView.destroy();

  // 4. Settings Panel: API editor show/hide key, /models fetch, and topbar theme switch keep input DOM nodes intact!
  const settingsView = renderSettingsPanel(pane, {
    apiClient: {
      fetchCustomModels: async () => ({ models: [{ id: 'deepseek-chat', label: 'deepseek-chat' }] }),
    },
    health: { ok: true },
    onSettingsChanged: () => {},
  });
  await pane.querySelectorAll('button').find((b) => b.textContent.includes('API 与模型方案')).click();
  await pane.querySelectorAll('button').find((b) => b.textContent === '编辑').click();

  const keyInputBefore = pane.querySelectorAll('input').find((inp) => inp.getAttribute('type') === 'password');
  assert.ok(keyInputBefore);
  const toggleBtn = pane.querySelectorAll('button').find((b) => b.textContent === '显示');
  await toggleBtn.click();
  assert.equal(keyInputBefore.type, 'text', 'Show/hide key must toggle type in-place');

  const pullBtn = pane.querySelectorAll('button').find((b) => b.textContent === '一键拉取模型列表');
  await pullBtn.click();
  assert.ok(pane.querySelectorAll('input').includes(keyInputBefore), 'Fetching models in API editor MUST NOT destroy form inputs');

  settingsView.refresh({ reason: 'theme' });
  assert.ok(pane.querySelectorAll('input').includes(keyInputBefore), 'Theme toggle MUST NOT destroy active API editor form');
  settingsView.destroy();
});

// ── Scenario 8: Streaming Stale-rAF Guard, Scroll/Pill Preservation, Double-Tap Send Lock, Strict-Confirm Abort & Live Read-Only Switch ──

test('SIMULATION 8: Streaming stale-rAF cancel, scroll/pill preservation on complete, double-tap send dedup, strict-confirm stop abort, and mid-run read_only switch', async (t) => {
  const { doc, body } = createFakeDom({ innerWidth: 360, innerHeight: 650 });
  const fakeLs = new Map();
  const stExtSettings = {};

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevLs = globalThis.localStorage;
  const prevST = globalThis.SillyTavern;
  const prevRAF = globalThis.requestAnimationFrame;
  const prevCAF = globalThis.cancelAnimationFrame;

  // Deterministic controllable rAF queue to test stale-rAF cancellation explicitly!
  let rafSeq = 0;
  const pendingRafs = new Map();
  globalThis.requestAnimationFrame = (fn) => {
    const id = ++rafSeq;
    pendingRafs.set(id, fn);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => {
    pendingRafs.delete(id);
  };

  globalThis.document = doc;
  globalThis.window = { innerWidth: 360, innerHeight: 650 };
  globalThis.localStorage = {
    getItem: (k) => (fakeLs.has(k) ? fakeLs.get(k) : null),
    setItem: (k, v) => fakeLs.set(k, String(v)),
    removeItem: (k) => fakeLs.delete(k),
  };
  globalThis.SillyTavern = {
    getContext: () => ({
      mainApi: 'openai',
      extensionSettings: stExtSettings,
      saveSettingsDebounced: () => {},
      chatCompletionSettings: { chat_completion_source: 'openai', openai_model: 'gpt-4o', prompts: [] },
      chat: [],
      characters: [],
    }),
    libs: {},
  };
  t.after(() => {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.localStorage = prevLs;
    globalThis.SillyTavern = prevST;
    globalThis.requestAnimationFrame = prevRAF;
    globalThis.cancelAnimationFrame = prevCAF;
  });

  const pane = doc.createElement('div');
  body.appendChild(pane);

  // 1. Strict confirm modal + clicking Stop immediately dismisses modal and aborts runner (ZERO deadlock!)
  updateSettings({ channel: CHANNEL_MODES.ST, permissionMode: PERMISSION_MODES.STRICT });
  const strictSession = { id: 's_strict', workspaceId: '_sandbox', title: '严格测试', messages: [], stepCount: 0, touchedFiles: [] };
  const runner = createAgentRunner({
    apiClient: {
      persistSessionStep: async (_ws, _sid, patch) => ({ session: { ...strictSession, ...patch } }),
      executeTool: async () => ({ output: { ok: true }, durationMs: 1 }),
    },
    llmDispatcher: {
      runCompletion: async () => ({
        text: [
          '准备写入文件',
          PROTOCOL_MARKERS.TOOL_CALL_BEGIN,
          'name: write_file',
          'path: src/test.md',
          '<<<LCA_ARG:content>>>',
          'hi',
          '<<<LCA_END_ARG:content>>>',
          PROTOCOL_MARKERS.TOOL_CALL_END,
          PROTOCOL_MARKERS.WAIT_TOOL_SENTINEL,
        ].join('\n'),
        abortedBySentinel: true,
      }),
    },
    getSettings,
    getActiveCustomProfile: () => null,
    getHealthSnapshot: () => ({ ok: true, twWorkspace: { installed: true } }),
    listPresetEntriesFn: () => [],
    inspectStContextFn: () => ({ available: true }),
  });

  const chatView = createChatView(pane, {
    apiClient: {
      getSession: async () => ({ session: strictSession }),
      getCardDiffSummary: async () => ({ hasChanges: false }),
    },
    agentRunner: runner,
    getSettings,
    getHealth: () => ({ ok: true }),
  });
  await chatView.activate({ workspaceId: '_sandbox', sessionId: 's_strict' });

  const ta = pane.querySelector('.lca-composer-input');
  const sendBtn = pane.querySelector('.lca-send-btn');
  ta.value = '帮我写 src/test.md';
  const runPromise = sendBtn.click();

  // Wait briefly until strict confirm modal appears
  for (let i = 0; i < 20 && !pane.querySelector('.lca-confirm-modal'); i += 1) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.ok(pane.querySelector('.lca-confirm-modal'), 'Strict confirm modal must be visible');
  assert.equal(runner.isRunning(), true);

  // Click Stop button while modal is waiting -> modal MUST dismiss & runner MUST abort cleanly!
  await sendBtn.click();
  await runPromise;
  assert.equal(pane.querySelector('.lca-confirm-modal'), null, 'Stop must dismiss open strict confirm modal');
  assert.equal(runner.isRunning(), false, 'AgentRunner must NOT deadlock when stopped during strict confirm modal');
  assert.equal(strictSession.status, 'paused');
  chatView.destroy();

  // 2. Double-tap Send dedup during slow ensureActiveSession + Scroll & open <details> preservation + stale rAF cancel
  let resolveSlowGet;
  let sendCount = 0;
  let capturedCallbacks = null;
  const activeSess = {
    id: 's_stream8',
    workspaceId: '_sandbox',
    title: '流式测试',
    messages: [],
    stepCount: 0,
    touchedFiles: [],
  };

  const chatView2 = createChatView(pane, {
    apiClient: {
      getSession: () => new Promise((r) => { resolveSlowGet = r; }),
      getCardDiffSummary: async () => ({ hasChanges: false }),
    },
    agentRunner: {
      isRunning: () => false,
      stop: () => {},
      sendUserMessage: async (sess, _payload, cbs) => {
        sendCount += 1;
        capturedCallbacks = cbs;
        sess.messages.push({ role: 'user', content: '测试双点' });
        cbs.onTurnStart?.({ stepIndex: 1 });
        cbs.onStreamDelta?.({ cleanSoFar: 'STALE_STREAM_CHUNK' });
        // Wait for 100ms throttle to enqueue rAF, then fire onTurnParsed BEFORE rAF runs!
        await new Promise((r) => setTimeout(r, 120));
        assert.ok(pendingRafs.size >= 1, 'Throttle must have scheduled rAF');
        cbs.onTurnParsed?.({ parsed: { prose: 'FINAL_CLEAN_PROSE', toolCalls: [{ id: 'call_1', name: 'read_file', args: { path: 'src/a.md' } }] } });
        assert.equal(pendingRafs.size, 0, 'onTurnParsed MUST cancel pending stale rAF');

        cbs.onToolStart?.({ call: { id: 'call_1', name: 'read_file', args: { path: 'src/a.md' } } });
        cbs.onToolFinish?.({ call: { id: 'call_1', name: 'read_file', args: { path: 'src/a.md' } }, result: { ok: true, output: { path: 'src/a.md' }, durationMs: 5 } });

        // User expands the live tool pill AND scrolls up to read earlier messages before completion
        const livePill = pane.querySelector('.lca-step-pill');
        assert.ok(livePill);
        livePill.open = true;
        const msgList = pane.querySelector('.lca-messages');
        msgList.scrollHeight = 1000;
        msgList.clientHeight = 200;
        msgList.scrollTop = 60;

        sess.messages.push(
          { role: 'assistant', content: 'FINAL_CLEAN_PROSE', meta: { kind: 'tool_turn', toolCalls: [{ id: 'call_1', name: 'read_file', args: { path: 'src/a.md' } }] } },
          { role: 'user', content: 'tool result', meta: { kind: 'tool_result', toolResults: [{ id: 'call_1', name: 'read_file', ok: true, summary: 'src/a.md', durationMs: 5 }] } },
        );
        cbs.onComplete?.(sess);
      },
    },
    getSettings,
    getHealth: () => ({ ok: true }),
  });

  // Trigger activate (still waiting on getSession) then rapidly double-tap Send!
  const ta2 = pane.querySelector('.lca-composer-input');
  const sendBtn2 = pane.querySelector('.lca-send-btn');
  ta2.value = '双击发送防重';
  const tap1 = sendBtn2.click();
  const tap2 = sendBtn2.click();
  resolveSlowGet({ session: activeSess });
  await Promise.all([tap1, tap2]);

  assert.equal(sendCount, 1, 'Double-tap Send during async session fetch MUST send strictly once');
  assert.ok(capturedCallbacks);
  assert.equal(pane.querySelector('.lca-messages').scrollTop, 60, 'onComplete MUST preserve up-scrolled scrollTop');
  const finalPill = pane.querySelector('.lca-step-pill');
  assert.equal(finalPill.open, true, 'onComplete MUST preserve user-expanded tool step pill open state');
  chatView2.destroy();

  // 3. Live mid-run permission switch to read_only blocks step 2 mutating tool immediately
  let livePermMode = PERMISSION_MODES.WORKSPACE_AUTO;
  let stepNum = 0;
  let writeAttemptedOnServer = false;
  const liveRunner = createAgentRunner({
    apiClient: {
      persistSessionStep: async (_ws, _sid, patch) => ({ session: patch }),
      executeTool: async (_ws, name) => {
        if (name === TOOL_NAMES.LIST_FILES) {
          // User flips permission shield to read_only right while step 1 tool finishes!
          livePermMode = PERMISSION_MODES.READ_ONLY;
          return { output: { entries: [] }, durationMs: 2 };
        }
        if (name === TOOL_NAMES.WRITE_FILE) {
          writeAttemptedOnServer = true;
        }
        return { output: {}, durationMs: 2 };
      },
    },
    llmDispatcher: {
      runCompletion: async () => {
        stepNum += 1;
        if (stepNum === 1) {
          return {
            text: `${PROTOCOL_MARKERS.TOOL_CALL_BEGIN}\nname: list_files\n${PROTOCOL_MARKERS.TOOL_CALL_END}\n${PROTOCOL_MARKERS.WAIT_TOOL_SENTINEL}`,
            abortedBySentinel: true,
          };
        }
        if (stepNum === 2) {
          return {
            text: `${PROTOCOL_MARKERS.TOOL_CALL_BEGIN}\nname: write_file\npath: src/hack.md\n<<<LCA_ARG:content>>>\nx\n<<<LCA_END_ARG:content>>>\n${PROTOCOL_MARKERS.TOOL_CALL_END}\n${PROTOCOL_MARKERS.WAIT_TOOL_SENTINEL}`,
            abortedBySentinel: true,
          };
        }
        return { text: '检测到已切换为只读模式，停止写入。', abortedBySentinel: false };
      },
    },
    getSettings: () => ({
      channel: CHANNEL_MODES.ST,
      activeWorkspaceId: '_sandbox',
      maxSteps: 6,
      permissionMode: livePermMode,
      selectedPresetPromptIds: [],
      stParams: {},
      subagent: { mode: SUBAGENT_MODES.FOLLOW_MAIN, fixedProfileId: 'st', pool: [] },
      webSearch: { enabled: false },
    }),
    getActiveCustomProfile: () => null,
    getHealthSnapshot: () => ({ ok: true, twWorkspace: { installed: true } }),
    listPresetEntriesFn: () => [],
    inspectStContextFn: () => ({ available: true }),
  });

  const liveSess = { id: 's_live_ro', workspaceId: '_sandbox', title: '动态只读', messages: [], stepCount: 0, touchedFiles: [] };
  await liveRunner.sendUserMessage(liveSess, { text: '列出并修改文件' });
  assert.equal(writeAttemptedOnServer, false, 'Mid-run switch to read_only MUST block step 2 write_file immediately');
  assert.equal(liveSess.status, 'completed');
});

// ── Scenario 9: Contract & Edge-Case Matrix (Binary Asset Diff, Cover-Only Diff, lca-media Metadata, Anthropic SSE Error, Single-File Search, Non-JSON 2xx, Profile Removal) ──

test('SIMULATION 9: Binary asset diff safety, cover-only diff sync, lca-media dimension persistence, Anthropic error object SSE, single-file search, non-JSON 2xx error, and profile removal fallback', async (t) => {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'lca-sim9-'));
  t.after(() => fs.rm(tmpBase, { recursive: true, force: true }));

  const aliceRoot = path.join(tmpBase, 'alice');
  await fs.mkdir(path.join(aliceRoot, 'characters'), { recursive: true });
  await fs.mkdir(path.join(aliceRoot, 'worlds'), { recursive: true });
  const aliceCtx = {
    handle: 'alice',
    userRoot: aliceRoot,
    pluginRoot: path.join(aliceRoot, 'local-card-agent'),
    twWorkspaceDir: path.join(aliceRoot, 'local-card-agent', 'tw-workspace'),
    cardsRoot: path.join(aliceRoot, 'local-card-agent', 'cards'),
    charactersDir: path.join(aliceRoot, 'characters'),
    worldsDir: path.join(aliceRoot, 'worlds'),
  };

  await createBlankCardWorkspace(aliceCtx, { workspaceId: 'contract_ws', name: 'ContractCard' });

  // 1. Cover-only upload (no src/ edits) MUST report hasChanges=true + hasCustomCover=true so Chat & Diff expose hot-apply!
  const pngBuf = await createMinimalPngBuffer({ width: 12, height: 12 });
  await uploadCardWorkspaceAsset(aliceCtx, 'contract_ws', {
    mode: 'cover',
    filename: 'custom.png',
    dataBase64: pngBuf.toString('base64'),
  });
  const coverOnlyDiff = await getWorkspaceDiffSummary(aliceCtx, 'contract_ws');
  assert.equal(coverOnlyDiff.hasChanges, true, 'Pending custom cover PNG MUST mark workspace hasChanges=true');
  assert.equal(coverOnlyDiff.hasCustomCover, true);
  assert.equal(coverOnlyDiff.meta.hasCustomCover, true);

  // Verify createChatChangeSummaryCard renders a valid card for cover-only pending change!
  const { doc, body } = createFakeDom({ innerWidth: 360, innerHeight: 650 });
  const prevDoc = globalThis.document;
  globalThis.document = doc;
  t.after(() => { globalThis.document = prevDoc; });
  const cardEl = await createChatChangeSummaryCard({
    apiClient: { getCardDiffSummary: async () => coverOnlyDiff },
    workspaceId: 'contract_ws',
    modalParent: body,
  });
  assert.ok(cardEl, 'Chat change summary card MUST appear when only custom cover PNG changed');
  assert.ok(cardEl.textContent.includes('自定义封面 PNG'));

  // 2. Binary asset upload (src/assets/bg.png) MUST NOT be UTF-8 decoded or Myers line-diffed!
  await uploadCardWorkspaceAsset(aliceCtx, 'contract_ws', {
    mode: 'asset',
    filename: 'bg.png',
    dataBase64: pngBuf.toString('base64'),
  });
  const assetSummary = await getWorkspaceDiffSummary(aliceCtx, 'contract_ws');
  const bgItem = assetSummary.files.find((f) => f.path === 'src/assets/bg.png');
  assert.ok(bgItem, 'Uploaded asset must appear in diff summary');
  assert.equal(bgItem.binary, true, 'PNG asset must be flagged binary=true');
  assert.equal(bgItem.addedLines, 0);
  assert.equal(bgItem.removedLines, 0);

  const bgFileDiff = await getSingleFileDiff(aliceCtx, 'contract_ws', 'src/assets/bg.png');
  assert.equal(bgFileDiff.binary, true);
  assert.deepEqual(bgFileDiff.hunks, []);
  assert.ok(bgFileDiff.binaryNotice.includes('二进制资产'));

  // 3. Session lca-media:// persistence keeps width & height intact across subsequent persistSessionStep turns!
  const sess = await createStoredSession(aliceCtx, 'contract_ws', { title: '多模态尺寸测试' });
  const dataUrl = `data:image/png;base64,${pngBuf.toString('base64')}`;
  const step1 = await persistStoredSessionStep(aliceCtx, 'contract_ws', sess.id, {
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: '图1' },
        { type: 'image_url', image_url: { url: dataUrl }, name: 'p.png', mimeType: 'image/png', width: 640, height: 480 },
      ],
    }],
  });
  const partAfter1 = step1.messages[0].content[1];
  assert.equal(partAfter1.width, 640);
  assert.equal(partAfter1.height, 480);

  const step2 = await persistStoredSessionStep(aliceCtx, 'contract_ws', sess.id, {
    messages: [...step1.messages, { role: 'assistant', content: '已收到' }],
  });
  const partAfter2 = step2.messages[0].content[1];
  assert.equal(partAfter2.width, 640, 'Subsequent persistSessionStep MUST preserve image width');
  assert.equal(partAfter2.height, 480, 'Subsequent persistSessionStep MUST preserve image height');

  // 4. Anthropic SSE object error frame extracts real message instead of "[object Object]"
  const prevST = globalThis.SillyTavern;
  globalThis.SillyTavern = {
    getContext: () => ({
      mainApi: 'openai',
      getRequestHeaders: () => ({}),
      chatCompletionSettings: { chat_completion_source: 'claude', claude_model: 'claude-sonnet-4-5' },
    }),
  };
  t.after(() => { globalThis.SillyTavern = prevST; });

  const anthDispatcher = createLlmDispatcher({
    fetchImpl: async () => new Response(
      'data: {"type":"error","error":{"type":"overloaded_error","message":"Anthropic backend overloaded"}}\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    ),
  });
  await assert.rejects(
    () => anthDispatcher.runCompletion({ channel: CHANNEL_MODES.ST, messages: [{ role: 'user', content: 'hi' }] }),
    (err) => err.message.includes('Anthropic backend overloaded') && !err.message.includes('[object Object]'),
  );

  // 5. search_files on a single file path returns matches cleanly (NOT ENOTDIR 500) & edit_file on a directory returns 400 NOT_A_FILE
  const singleSearch = await toolSearchFiles(aliceCtx, 'contract_ws', {
    scope: 'card',
    path: 'src/description.md',
    query: 'ContractCard',
  });
  assert.ok(singleSearch.matches.length >= 1 && singleSearch.matches[0].path === 'src/description.md');

  await assert.rejects(
    () => executeSandboxTool(aliceCtx, 'contract_ws', TOOL_NAMES.EDIT_FILE, {
      path: 'src',
      old_text: 'a',
      new_text: 'b',
    }),
    (err) => err.statusCode === 400 && err.code === 'NOT_A_FILE',
  );

  // 6. apiClient.requestJson rejects HTML 200 login-page responses cleanly with INVALID_JSON_RESPONSE
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('<html><body>Login Required</body></html>', {
    status: 200,
    headers: { 'content-type': 'text/html' },
  });
  t.after(() => { globalThis.fetch = prevFetch; });
  await assert.rejects(
    () => apiClientModule.getHealth(),
    (err) => err.code === 'INVALID_JSON_RESPONSE',
  );

  // 7. Removing last custom profile falls back channel to ST cleanly
  const prevLs = globalThis.localStorage;
  const lsMap = new Map();
  globalThis.localStorage = {
    getItem: (k) => (lsMap.has(k) ? lsMap.get(k) : null),
    setItem: (k, v) => lsMap.set(k, String(v)),
    removeItem: (k) => lsMap.delete(k),
  };
  const extObj = {};
  globalThis.SillyTavern = {
    getContext: () => ({ extensionSettings: extObj, saveSettingsDebounced: () => {} }),
  };
  t.after(() => { globalThis.localStorage = prevLs; });

  const onlyProf = upsertCustomProfile({ name: 'Solo', baseUrl: 'https://a.test/v1', model: 'm1', apiKey: 'k' });
  updateSettings({ channel: CHANNEL_MODES.CUSTOM, activeCustomProfileId: onlyProf.id });
  removeCustomProfile(onlyProf.id);
  assert.equal(getSettings().channel, CHANNEL_MODES.ST, 'Removing last custom profile MUST fall back channel to ST');
});
