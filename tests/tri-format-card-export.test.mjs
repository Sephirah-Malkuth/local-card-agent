import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { EventEmitter } from 'node:events';

import * as serverEntry from '../server/index.mjs';
import { resolveUserContext } from '../server/user-workspace.mjs';
import {
  crc32,
  createMinimalPngBuffer,
  parsePngChunks,
  readCardFromPngBuffer,
  writeCardToPngBuffer,
} from '../server/png-card.mjs';
import {
  createBlankCardWorkspace,
  exportCardWorkspace,
  exportWorkspaceCardJson,
  exportWorkspaceCardPng,
  exportWorkspaceSrcZip,
  importCardFromSt,
  unpackCardToSrc,
  uploadCardWorkspaceAsset,
} from '../server/card-library.mjs';
import { createSession } from '../server/session-store.mjs';
import { downloadCardExport, downloadCardSrcZip } from '../client/api-client.js';
import {
  EXPORT_MENU_OPTIONS,
  createExportMenuController,
  formatExportSuccessMessage,
} from '../client/export-menu.js';
import { createCardLibraryView } from '../client/card-library-view.js';
import { createDiffAndCheckpointsView } from '../client/diff-view.js';

function makeUserCtx(tmpRoot, handle = 'export_tester') {
  const userRoot = path.join(tmpRoot, 'data', handle);
  return resolveUserContext({
    user: {
      profile: { handle },
      directories: {
        root: userRoot,
        characters: path.join(userRoot, 'characters'),
        worlds: path.join(userRoot, 'worlds'),
      },
    },
  });
}

function getPngDimensions(pngBuf) {
  const chunks = parsePngChunks(pngBuf, { verifyCrc: true });
  const ihdr = chunks.find((c) => c.type === 'IHDR');
  assert.ok(ihdr, 'PNG must contain IHDR chunk');
  return {
    width: ihdr.data.readUInt32BE(0),
    height: ihdr.data.readUInt32BE(4),
  };
}

/** Snapshot every file path and SHA-256 hash under a directory to prove strictly read-only behavior */
async function snapshotTree(rootDir) {
  const out = {};
  async function walk(cur) {
    const entries = await fs.readdir(cur, { withFileTypes: true }).catch((err) => {
      if (err?.code === 'ENOENT') return [];
      throw err;
    });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      const abs = path.join(cur, e.name);
      const rel = path.relative(rootDir, abs).replace(/\\/g, '/');
      if (e.isDirectory()) {
        out[`${rel}/`] = 'DIR';
        await walk(abs);
      } else if (e.isFile()) {
        const buf = await fs.readFile(abs);
        out[rel] = crypto.createHash('sha256').update(buf).digest('hex');
      }
    }
  }
  await walk(rootDir);
  return out;
}

/** Independent PKZIP parser for verifying async ZIP exports byte-for-byte */
function parseAndVerifyZip(zipBuf) {
  let eocdOffset = -1;
  for (let i = zipBuf.length - 22; i >= Math.max(0, zipBuf.length - 65557); i -= 1) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  assert.ok(eocdOffset >= 0, 'ZIP must contain EOCD signature');
  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);

  const files = new Map();
  let cursor = cdOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    assert.equal(zipBuf.readUInt32LE(cursor), 0x02014b50);
    const flags = zipBuf.readUInt16LE(cursor + 8);
    assert.equal(flags & 0x0800, 0x0800, 'UTF-8 filename flag bit 11 must be set');
    const method = zipBuf.readUInt16LE(cursor + 10);
    const storedCrc = zipBuf.readUInt32LE(cursor + 16);
    const compSize = zipBuf.readUInt32LE(cursor + 20);
    const uncompSize = zipBuf.readUInt32LE(cursor + 24);
    const nameLen = zipBuf.readUInt16LE(cursor + 28);
    const extraLen = zipBuf.readUInt16LE(cursor + 30);
    const commentLen = zipBuf.readUInt16LE(cursor + 32);
    const localOffset = zipBuf.readUInt32LE(cursor + 42);
    const name = zipBuf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    cursor += 46 + nameLen + extraLen + commentLen;

    assert.equal(zipBuf.readUInt32LE(localOffset), 0x04034b50);
    const lNameLen = zipBuf.readUInt16LE(localOffset + 26);
    const lExtraLen = zipBuf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const payload = zipBuf.subarray(dataStart, dataStart + compSize);
    const raw = method === 8 ? zlib.inflateRawSync(payload) : payload;
    assert.equal(raw.length, uncompSize);
    assert.equal(crc32(raw) >>> 0, storedCrc >>> 0);
    files.set(name, raw);
  }
  return files;
}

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
    routes.push({ method, pattern, regex: new RegExp(`^${regexStr}$`), paramNames, handler });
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
      const resState = { statusCode: 200, headers: {}, body: null, rawBody: null };
      const res = {
        status(code) { resState.statusCode = code; return this; },
        setHeader(k, v) { resState.headers[k.toLowerCase()] = v; },
        json(obj) { resState.body = obj; return this; },
        send(buf) { resState.rawBody = buf; return this; },
        end(buf) { if (buf !== undefined) resState.rawBody = buf; return this; },
      };
      const runErr = (err) => { for (const eh of errorHandlers) eh(err, req, res, () => {}); };
      try {
        for (const mw of middlewares) {
          let nextErr = null;
          let calledNext = false;
          await mw(req, res, (err) => { calledNext = true; nextErr = err || null; });
          if (nextErr) { runErr(nextErr); return resState; }
          if (!calledNext) return resState;
        }
        const matched = routes.find((r) => r.method === method && r.regex.test(pathname));
        if (!matched) { res.status(404).json({ ok: false, error: 'Not found' }); return resState; }
        const m = matched.regex.exec(pathname);
        matched.paramNames.forEach((name, idx) => { req.params[name] = decodeURIComponent(m[idx + 1]); });
        await matched.handler(req, res, (err) => { if (err) runErr(err); });
      } catch (err) {
        runErr(err);
      }
      return resState;
    },
  };
}

/** Lightweight fake DOM matching browser APIs needed by export-menu / card-library-view / diff-view */
function installMinimalMockDom() {
  const docListeners = new Map();

  class FakeClassList {
    constructor(el) {
      this._el = el;
      this._set = new Set();
    }
    _syncFromString(str) {
      this._set = new Set(String(str || '').split(/\s+/).filter(Boolean));
    }
    add(...names) {
      names.forEach((n) => { if (n) this._set.add(n); });
    }
    remove(...names) {
      names.forEach((n) => this._set.delete(n));
    }
    toggle(name, force) {
      if (force === undefined) {
        if (this._set.has(name)) { this._set.delete(name); return false; }
        this._set.add(name);
        return true;
      }
      if (force) this._set.add(name);
      else this._set.delete(name);
      return Boolean(force);
    }
    contains(name) {
      return this._set.has(name);
    }
    toString() {
      return [...this._set].join(' ');
    }
  }

  class FakeElement {
    constructor(tagName) {
      this.tagName = String(tagName || 'div').toUpperCase();
      this.children = [];
      this.parentNode = null;
      this.style = {};
      this.dataset = {};
      this.attributes = {};
      this.listeners = new Map();
      this.classList = new FakeClassList(this);
      this.textContent = '';
      this.value = '';
      this.disabled = false;
      this.scrollTop = 0;
      this._innerHTML = '';
    }
    get className() { return this.classList.toString(); }
    set className(val) { this.classList._syncFromString(val); }
    get innerHTML() { return this._innerHTML; }
    set innerHTML(val) {
      this._innerHTML = String(val ?? '');
      this.children = [];
    }
    setAttribute(k, v) { this.attributes[k] = String(v); }
    getAttribute(k) { return this.attributes[k] ?? null; }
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
        if (n == null) continue;
        this.appendChild(typeof n === 'string' ? { tagName: '#TEXT', textContent: n, children: [] } : n);
      }
    }
    replaceChildren(...nodes) {
      this.children = [];
      this.append(...nodes);
    }
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
    }
    contains(node) {
      if (!node) return false;
      if (node === this) return true;
      for (const c of this.children) {
        if (c === node) return true;
        if (typeof c.contains === 'function' && c.contains(node)) return true;
      }
      return false;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }
    dispatchClick(target = this) {
      let stopped = false;
      const ev = {
        target,
        preventDefault() {},
        stopPropagation() { stopped = true; },
      };
      let cursor = target;
      while (cursor) {
        const set = cursor.listeners?.get('click');
        if (set) {
          for (const fn of [...set]) fn(ev);
        }
        if (stopped) return;
        cursor = cursor.parentNode;
      }
      if (!stopped) {
        const docSet = docListeners.get('click');
        if (docSet) {
          for (const fn of [...docSet]) fn(ev);
        }
      }
    }
    click() {
      this.dispatchClick(this);
    }
    getBoundingClientRect() {
      return { top: 0, left: 0, bottom: 0, right: 0, width: 0, height: 0 };
    }
    querySelectorAll(predicateFn) {
      const results = [];
      const walk = (node) => {
        for (const c of node.children || []) {
          if (predicateFn(c)) results.push(c);
          walk(c);
        }
      };
      walk(this);
      return results;
    }
  }

  const body = new FakeElement('body');
  const fakeDocument = {
    body,
    documentElement: new FakeElement('html'),
    createElement: (tag) => new FakeElement(tag),
    createTextNode: (text) => ({ tagName: '#TEXT', textContent: String(text), children: [] }),
    createDocumentFragment: () => new FakeElement('#FRAGMENT'),
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
    dispatchDocEvent(type, ev) {
      const set = docListeners.get(type);
      if (!set) return;
      for (const fn of [...set]) fn(ev);
    },
    getDocListenerCount(type) {
      return docListeners.get(type)?.size || 0;
    },
  };

  const prevDoc = globalThis.document;
  const prevCreateObjUrl = URL.createObjectURL;
  const prevRevokeObjUrl = URL.revokeObjectURL;
  const downloads = [];

  globalThis.document = fakeDocument;
  URL.createObjectURL = (blob) => {
    const id = `blob:mock-${downloads.length + 1}`;
    downloads.push({ id, blob });
    return id;
  };
  URL.revokeObjectURL = () => {};

  return {
    document: fakeDocument,
    downloads,
    restore() {
      globalThis.document = prevDoc;
      URL.createObjectURL = prevCreateObjUrl;
      URL.revokeObjectURL = prevRevokeObjUrl;
    },
  };
}

test('format=png: lossless round-trip (chara+ccv3, worldbook 0..7, regex, tavern_helper, residual), cover priority, lint blocking & warning header, and strictly read-only', async (t) => {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'lca-tri-png-'));
  t.after(() => fs.rm(tmpBase, { recursive: true, force: true }));

  const userCtx = makeUserCtx(tmpBase, 'png_user');
  await fs.mkdir(userCtx.charactersDir, { recursive: true });
  await fs.mkdir(userCtx.worldsDir, { recursive: true });

  // Original ST card with 10x10 cover + worldbook (positions 0..7), regex_scripts, tavern_helper, residual
  const origCover10 = await createMinimalPngBuffer({ width: 10, height: 10 });
  const richCard = {
    spec: 'chara_card_v3',
    spec_version: '3.0',
    custom_top_residual: 'keep-me-top',
    data: {
      name: '星轨观测者',
      description: '完整设定文本，包含多段细节。',
      personality: '冷静敏锐',
      scenario: '星港观测台',
      first_mes: '欢迎登上星港观测台。',
      alternate_greetings: ['备用开场白 A'],
      creator: 'Tester',
      character_version: '2.1',
      tags: ['sci-fi', 'v3'],
      custom_data_residual: { level: 7 },
      extensions: {
        world: 'StarWorld',
        regex_scripts: [
          {
            id: 'rx_1',
            scriptName: 'FormatStatus',
            findRegex: '/\\[HP:(\\d+)\\]/g',
            replaceString: '<b>$1</b>',
            placement: [2],
            disabled: false,
          },
        ],
        tavern_helper: {
          scripts: [{ name: 'status-bar', enabled: true }],
          variables: { hp: 100 },
        },
      },
      character_book: {
        name: 'StarWorld',
        description: 'Star lore',
        extensions: { scan_depth: 6 },
        entries: [
          {
            id: 0,
            comment: 'BeforeAN',
            keys: ['星港'],
            content: '星港背景',
            enabled: true,
            constant: false,
            position: 'before_char',
            extensions: { position: 2, depth: 4 },
          },
          {
            id: 1,
            comment: 'AtDepth',
            keys: ['观测台'],
            content: '深度注入规则',
            enabled: true,
            constant: true,
            extensions: { position: 4, depth: 3, role: 0 },
          },
          {
            id: 2,
            comment: 'OutletEntry',
            keys: ['出口'],
            content: 'Outlet 内容',
            enabled: true,
            constant: false,
            extensions: { position: 7, outletName: 'main_outlet' },
          },
        ],
      },
    },
  };

  const stCardPath = path.join(userCtx.charactersDir, 'StarObserver.png');
  await fs.writeFile(stCardPath, writeCardToPngBuffer(origCover10, richCard));
  await importCardFromSt(userCtx, { avatar: 'StarObserver.png', workspaceId: 'star_ws' });
  await createSession(userCtx, 'star_ws', { title: '私密对话历史' });

  // Edit src/description.md (unapplied local edit) and verify export reflects latest src/ WITHOUT mutating ST!
  const cardDir = path.join(userCtx.cardsRoot, 'star_ws');
  await fs.writeFile(path.join(cardDir, 'src', 'description.md'), '最新未回写设定正文', 'utf8');

  // Snapshot full userRoot BEFORE export to verify 100% strictly read-only
  const snapBefore = await snapshotTree(userCtx.userRoot);

  // Case A: ST latest cover updated to 20x20 -> priority #2 (ST latest) beats #3 (.backups/original.png 10x10)
  const stLatestCover20 = await createMinimalPngBuffer({ width: 20, height: 20 });
  await fs.writeFile(stCardPath, writeCardToPngBuffer(stLatestCover20, richCard));
  const snapWithSt20 = await snapshotTree(userCtx.userRoot);

  const expStCover = await exportWorkspaceCardPng(userCtx, 'star_ws');
  assert.equal(expStCover.format, 'png');
  assert.equal(expStCover.contentType, 'image/png');
  assert.equal(expStCover.warningCount, 0);
  assert.equal(expStCover.filename, '星轨观测者.png');
  assert.equal(expStCover.asciiFallback, 'star_ws.png');
  assert.deepEqual(getPngDimensions(expStCover.buffer), { width: 20, height: 20 });

  // Read back PNG losslessly & verify dual chara + ccv3 chunks + all fields
  const decoded = await readCardFromPngBuffer(expStCover.buffer);
  assert.equal(decoded.primarySpec, 'ccv3');
  assert.ok(decoded.payloads.chara, 'Must write V2 chara chunk');
  assert.ok(decoded.payloads.ccv3, 'Must write V3 ccv3 chunk');
  assert.equal(decoded.payloads.chara.spec, 'chara_card_v2');
  assert.equal(decoded.payloads.ccv3.spec, 'chara_card_v3');
  assert.equal(decoded.card.data.name, '星轨观测者');
  assert.equal(decoded.card.data.description, '最新未回写设定正文');
  assert.equal(decoded.card.custom_top_residual, 'keep-me-top');
  assert.deepEqual(decoded.card.data.custom_data_residual, { level: 7 });
  assert.equal(decoded.card.data.extensions.regex_scripts.length, 1);
  assert.equal(decoded.card.data.extensions.regex_scripts[0].scriptName, 'FormatStatus');
  assert.deepEqual(decoded.card.data.extensions.tavern_helper, {
    scripts: [{ name: 'status-bar', enabled: true }],
    variables: { hp: 100 },
  });
  const wbPositions = decoded.card.data.character_book.entries.map((e) => e.extensions.position);
  assert.deepEqual(wbPositions, [2, 4, 7]);

  // Verify ZERO side effects anywhere under userRoot (ST characters/, worlds/, src/, .baseline/, .meta.json, .checkpoints/)
  const snapAfterSt20 = await snapshotTree(userCtx.userRoot);
  assert.deepEqual(snapAfterSt20, snapWithSt20, 'Export PNG MUST NOT modify any file on disk');
  // And ST card still has old description (NOT overwritten by export!)
  const stCardStillUntouched = await readCardFromPngBuffer(await fs.readFile(stCardPath));
  assert.equal(stCardStillUntouched.card.data.description, '完整设定文本，包含多段细节。');

  // Case B: Priority #1 — custom-cover.png (28x28) overrides ST latest cover (20x20), and remains untouched after export
  const customCover28 = await createMinimalPngBuffer({ width: 28, height: 28 });
  await uploadCardWorkspaceAsset(userCtx, 'star_ws', {
    mode: 'cover',
    dataBase64: customCover28.toString('base64'),
  });
  const snapWithCustom = await snapshotTree(userCtx.userRoot);
  const expCustom = await exportWorkspaceCardPng(userCtx, 'star_ws');
  assert.deepEqual(getPngDimensions(expCustom.buffer), { width: 28, height: 28 });
  assert.deepEqual(await snapshotTree(userCtx.userRoot), snapWithCustom);

  // Case C: Remove custom-cover.png AND remove ST card -> Priority #3 (.backups/original.png 10x10)
  await fs.unlink(path.join(cardDir, '.backups', 'custom-cover.png'));
  await fs.unlink(stCardPath);
  const expOrig = await exportWorkspaceCardPng(userCtx, 'star_ws');
  assert.deepEqual(getPngDimensions(expOrig.buffer), { width: 10, height: 10 });

  // Case D: Blank workspace with cover.png (14x14) -> Priority #4; remove cover.png -> Priority #5 (64x64 minimal)
  await createBlankCardWorkspace(userCtx, { workspaceId: 'blank_cov', name: 'CoverFallback', firstMes: 'Hi' });
  const cover14 = await createMinimalPngBuffer({ width: 14, height: 14 });
  const blankCoverPath = path.join(userCtx.cardsRoot, 'blank_cov', '.backups', 'cover.png');
  await fs.writeFile(blankCoverPath, cover14);
  const expCov14 = await exportWorkspaceCardPng(userCtx, 'blank_cov');
  assert.deepEqual(getPngDimensions(expCov14.buffer), { width: 14, height: 14 });
  await fs.unlink(blankCoverPath);
  const expMinimal = await exportWorkspaceCardPng(userCtx, 'blank_cov');
  assert.deepEqual(getPngDimensions(expMinimal.buffer), { width: 64, height: 64 });

  // Unused snapBefore check just confirms baseline existed
  assert.ok(Object.keys(snapBefore).length > 0);
});

test('format=png & format=json: block errors with 400 CARD_VALIDATION_FAILED, allow warnings with X-LCA-Lint-Warnings count; format=zip exports broken half-finished cards cleanly without leaks', async (t) => {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'lca-tri-lint-'));
  t.after(() => fs.rm(tmpBase, { recursive: true, force: true }));

  const userCtx = makeUserCtx(tmpBase, 'lint_exp_user');
  await createBlankCardWorkspace(userCtx, {
    workspaceId: 'warn_ws',
    name: 'WarningCard',
    description: 'Clean body with <think>unclosed block warning',
    firstMes: 'temp',
  });
  const warnSrc = path.join(userCtx.cardsRoot, 'warn_ws', 'src');
  // Empty first_mes triggers a 2nd warning (alongside unclosed <think>) while keeping valid=true
  await fs.writeFile(path.join(warnSrc, 'greetings', '000-first_mes.md'), '', 'utf8');

  // 1. Warning-only card MUST succeed for both PNG and JSON and report exact warningCount
  const pngWarn = await exportWorkspaceCardPng(userCtx, 'warn_ws');
  assert.equal(pngWarn.warningCount, 2, `Expected 2 warnings (empty first_mes + unclosed <think>), got ${pngWarn.warningCount}`);
  const jsonWarn = await exportWorkspaceCardJson(userCtx, 'warn_ws');
  assert.equal(jsonWarn.warningCount, pngWarn.warningCount);
  const parsedJson = JSON.parse(jsonWarn.buffer.toString('utf8'));
  assert.equal(parsedJson.spec, 'chara_card_v3');
  assert.equal(parsedJson.data.name, 'WarningCard');
  assert.ok(parsedJson.data.character_book && Array.isArray(parsedJson.data.character_book.entries));

  // 2. Manifest broken link -> blocks PNG and JSON with 400 CARD_VALIDATION_FAILED, but ZIP still succeeds!
  await fs.unlink(path.join(warnSrc, 'greetings', '000-first_mes.md'));
  await createSession(userCtx, 'warn_ws', { title: '绝不可出现在ZIP的私密聊天' });

  await assert.rejects(
    () => exportWorkspaceCardPng(userCtx, 'warn_ws'),
    (err) => err?.statusCode === 400 && err?.code === 'CARD_VALIDATION_FAILED',
  );
  await assert.rejects(
    () => exportWorkspaceCardJson(userCtx, 'warn_ws'),
    (err) => err?.statusCode === 400 && err?.code === 'CARD_VALIDATION_FAILED',
  );

  // Even deleting card.json entirely still allows ZIP escape hatch (and blocks PNG/JSON)!
  await fs.unlink(path.join(warnSrc, 'card.json'));
  await assert.rejects(
    () => exportWorkspaceCardPng(userCtx, 'warn_ws'),
    (err) => err?.statusCode === 400 && err?.code === 'CARD_VALIDATION_FAILED',
  );
  await assert.rejects(
    () => exportWorkspaceCardJson(userCtx, 'warn_ws'),
    (err) => err?.statusCode === 400 && err?.code === 'CARD_VALIDATION_FAILED',
  );

  const zipHalfDone = await exportCardWorkspace(userCtx, 'warn_ws', { format: 'zip' });
  assert.equal(zipHalfDone.format, 'zip');
  assert.equal(zipHalfDone.contentType, 'application/zip');
  const zipFiles = parseAndVerifyZip(zipHalfDone.buffer);
  const zipNames = [...zipFiles.keys()];
  assert.ok(zipNames.some((n) => n.endsWith('/src/description.md')));
  assert.ok(
    !zipNames.some((n) => n.includes('.sessions') || n.includes('.backups') || n.includes('.checkpoints') || n.includes('.baseline') || n.includes('.meta.json')),
    'ZIP MUST NEVER leak internal directories or metadata',
  );

  // 3. Nonexistent workspace export MUST NOT create directories on disk
  await assert.rejects(
    () => exportWorkspaceSrcZip(userCtx, 'ghost_ws'),
    (err) => err?.statusCode === 404 && err?.code === 'EMPTY_SRC',
  );
  await assert.rejects(() => fs.access(path.join(userCtx.cardsRoot, 'ghost_ws')));
});

test('HTTP routes integration: GET /cards/:ws/export?format=png|json|zip, invalid format 400, legacy /export-zip, and warning header privacy', async (t) => {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'lca-tri-http-'));
  t.after(() => fs.rm(tmpBase, { recursive: true, force: true }));

  const aliceRoot = path.join(tmpBase, 'data', 'alice');
  await fs.mkdir(path.join(aliceRoot, 'characters'), { recursive: true });
  await fs.mkdir(path.join(aliceRoot, 'worlds'), { recursive: true });
  const aliceUser = {
    profile: { handle: 'alice' },
    directories: {
      root: aliceRoot,
      characters: path.join(aliceRoot, 'characters'),
      worlds: path.join(aliceRoot, 'worlds'),
    },
  };

  const router = createMockRouter();
  await serverEntry.init(router);
  t.after(() => serverEntry.exit());

  const secretProse = 'SECRET_CARD_PROSE_MUST_NOT_APPEAR_IN_HEADERS';
  await router.dispatch({
    method: 'POST',
    url: '/cards/create-blank',
    user: aliceUser,
    body: {
      workspaceId: 'route_ws',
      name: '幻梦旅人',
      description: `${secretProse} <think>unclosed warning`,
      firstMes: '你好，旅人。',
    },
  });

  // 1. format=png
  const pngRes = await router.dispatch({
    method: 'GET',
    url: '/cards/route_ws/export?format=png',
    user: aliceUser,
  });
  assert.equal(pngRes.statusCode, 200);
  assert.equal(pngRes.headers['content-type'], 'image/png');
  assert.equal(pngRes.headers['x-lca-export-format'], 'png');
  assert.equal(pngRes.headers['x-lca-lint-warnings'], '1');
  assert.ok(pngRes.headers['content-disposition'].includes('filename="route_ws.png"'));
  assert.ok(pngRes.headers['content-disposition'].includes(`filename*=UTF-8''${encodeURIComponent('幻梦旅人.png')}`));
  assert.ok(!JSON.stringify(pngRes.headers).includes(secretProse), 'Headers MUST NEVER leak card prose');
  const decodedPng = await readCardFromPngBuffer(pngRes.rawBody);
  assert.equal(decodedPng.card.data.name, '幻梦旅人');

  // 2. format=json
  const jsonRes = await router.dispatch({
    method: 'GET',
    url: '/cards/route_ws/export?format=json',
    user: aliceUser,
  });
  assert.equal(jsonRes.statusCode, 200);
  assert.equal(jsonRes.headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(jsonRes.headers['x-lca-export-format'], 'json');
  assert.equal(jsonRes.headers['x-lca-lint-warnings'], '1');
  assert.ok(jsonRes.headers['content-disposition'].includes('filename="route_ws.json"'));
  assert.ok(jsonRes.headers['content-disposition'].includes(`filename*=UTF-8''${encodeURIComponent('幻梦旅人.json')}`));
  const parsedJson = JSON.parse(jsonRes.rawBody.toString('utf8'));
  assert.equal(parsedJson.data.name, '幻梦旅人');
  assert.ok(parsedJson.data.description.includes(secretProse));

  // 3. format=zip
  const zipRes = await router.dispatch({
    method: 'GET',
    url: '/cards/route_ws/export?format=zip',
    user: aliceUser,
  });
  assert.equal(zipRes.statusCode, 200);
  assert.equal(zipRes.headers['content-type'], 'application/zip');
  assert.equal(zipRes.headers['x-lca-export-format'], 'zip');
  assert.ok(zipRes.headers['content-disposition'].includes('filename="route_ws-src.zip"'));
  const zipFiles = parseAndVerifyZip(zipRes.rawBody);
  assert.ok([...zipFiles.keys()].some((k) => k.endsWith('/src/card.json')));

  // 4. Invalid / missing format -> 400 INVALID_EXPORT_FORMAT
  for (const badUrl of [
    '/cards/route_ws/export',
    '/cards/route_ws/export?format=',
    '/cards/route_ws/export?format=tar',
    '/cards/route_ws/export?format=yaml',
  ]) {
    const badRes = await router.dispatch({ method: 'GET', url: badUrl, user: aliceUser });
    assert.equal(badRes.statusCode, 400, `Expected 400 for ${badUrl}`);
    assert.equal(badRes.body?.code, 'INVALID_EXPORT_FORMAT');
  }

  // 5. Legacy /export-zip route remains 100% compatible
  const legacyRes = await router.dispatch({
    method: 'GET',
    url: '/cards/route_ws/export-zip',
    user: aliceUser,
  });
  assert.equal(legacyRes.statusCode, 200);
  assert.equal(legacyRes.headers['content-type'], 'application/zip');
  assert.ok(Number(legacyRes.headers['x-lca-file-count']) >= 5);
  const legacyZipFiles = parseAndVerifyZip(legacyRes.rawBody);
  assert.ok([...legacyZipFiles.keys()].some((k) => k.endsWith('/src/card.json')));

  // 6. Blocking error returns 400 CARD_VALIDATION_FAILED on png/json, while zip still works
  const wsDir = path.join(aliceRoot, 'local-card-agent', 'cards', 'route_ws', 'src');
  await fs.writeFile(path.join(wsDir, 'description.md'), '<script>unclosed()', 'utf8');
  const blockedPng = await router.dispatch({ method: 'GET', url: '/cards/route_ws/export?format=png', user: aliceUser });
  assert.equal(blockedPng.statusCode, 400);
  assert.equal(blockedPng.body?.code, 'CARD_VALIDATION_FAILED');

  const blockedJson = await router.dispatch({ method: 'GET', url: '/cards/route_ws/export?format=json', user: aliceUser });
  assert.equal(blockedJson.statusCode, 400);
  assert.equal(blockedJson.body?.code, 'CARD_VALIDATION_FAILED');

  const okZip = await router.dispatch({ method: 'GET', url: '/cards/route_ws/export?format=zip', user: aliceUser });
  assert.equal(okZip.statusCode, 200);
});

test('Client API (downloadCardExport / downloadCardSrcZip) & UI Export Dropdown (3 items, mutual exclusion, outside click, Escape, busy lock, scroll preservation, warning banner)', async (t) => {
  // 1. Test client/api-client.js downloadCardExport & downloadCardSrcZip
  const prevFetch = globalThis.fetch;
  const prevST = globalThis.SillyTavern;
  const fetchCalls = [];
  t.after(() => {
    globalThis.fetch = prevFetch;
    globalThis.SillyTavern = prevST;
  });

  globalThis.SillyTavern = {
    getContext: () => ({
      getRequestHeaders: () => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'tok-123' }),
    }),
  };

  globalThis.fetch = async (url, opts) => {
    fetchCalls.push({ url, opts });
    if (url.includes('format=png')) {
      return {
        ok: true,
        status: 200,
        headers: new Map([
          ['content-disposition', `attachment; filename="ws1.png"; filename*=UTF-8''${encodeURIComponent('林雾.png')}`],
          ['x-lca-lint-warnings', '3'],
        ]),
        async blob() { return new Blob(['png-bytes'], { type: 'image/png' }); },
      };
    }
    if (url.includes('format=json')) {
      return {
        ok: false,
        status: 400,
        async text() {
          return JSON.stringify({ ok: false, code: 'CARD_VALIDATION_FAILED', error: '缺少必填字段' });
        },
      };
    }
    return {
      ok: true,
      status: 200,
      headers: new Map([
        ['content-disposition', `attachment; filename="ws1-src.zip"; filename*=UTF-8''${encodeURIComponent('林雾-src.zip')}`],
      ]),
      async blob() { return new Blob(['zip-bytes'], { type: 'application/zip' }); },
    };
  };

  const rPng = await downloadCardExport('ws1', 'png');
  assert.equal(rPng.filename, '林雾.png');
  assert.equal(rPng.format, 'png');
  assert.equal(rPng.warningCount, 3);
  assert.equal(fetchCalls[0].opts.headers['Content-Type'], undefined, 'GET export MUST remove Content-Type header');
  assert.equal(fetchCalls[0].opts.headers['X-CSRF-Token'], 'tok-123');

  await assert.rejects(
    () => downloadCardExport('ws1', 'json'),
    (err) => err?.status === 400 && err?.code === 'CARD_VALIDATION_FAILED',
  );

  const rZipLegacy = await downloadCardSrcZip('ws1');
  assert.equal(rZipLegacy.filename, '林雾-src.zip');
  assert.equal(rZipLegacy.format, 'zip');
  assert.ok(fetchCalls[2].url.endsWith('/cards/ws1/export?format=zip'));

  // 2. Test UI export menu controller & view integration (Card Library & Diff View)
  const dom = installMinimalMockDom();
  t.after(() => dom.restore());

  assert.equal(EXPORT_MENU_OPTIONS.length, 3);
  assert.equal(EXPORT_MENU_OPTIONS[0].title, '导出为 PNG（成品卡）');
  assert.equal(EXPORT_MENU_OPTIONS[1].title, '导出为 JSON（成品卡）');
  assert.equal(EXPORT_MENU_OPTIONS[2].title, '导出为源码 ZIP（开发源码）');
  assert.ok(
    formatExportSuccessMessage({ format: 'png', filename: 'a.png', warningCount: 2 })
      .includes('含 2 条静态预检提示，可在预检查看'),
  );

  // Test Card Library View: 2 workspaces -> mutual exclusion, Escape, outside click, busy lock, copy path preserved, scrollTop preserved
  let resolvePendingExport = null;
  const exportRequests = [];
  let globalPopoversClosed = 0;

  const libContainer = dom.document.createElement('div');
  dom.document.body.appendChild(libContainer);
  const libView = createCardLibraryView(libContainer, {
    apiClient: {
      listWorkspaces: async () => ({
        workspaces: [
          { id: 'ws_a', cardName: '角色A', origin: 'blank', sessionCount: 1, lastUpdatedAt: Date.now() },
          { id: 'ws_b', cardName: '角色B', origin: 'st_import', sessionCount: 2, lastUpdatedAt: Date.now() },
        ],
      }),
      downloadCardExport: (wsId, format) => {
        exportRequests.push({ wsId, format });
        return new Promise((resolve) => {
          resolvePendingExport = () => resolve({
            blob: new Blob(['data']),
            filename: `${wsId}.${format}`,
            format,
            warningCount: format === 'png' ? 2 : 0,
          });
        });
      },
    },
    getHealth: () => ({ ok: true, workspacePathDisplay: '<酒馆数据>/local-card-agent' }),
    onCloseGlobalPopovers: () => { globalPopoversClosed += 1; },
  });

  await libView.activate();
  const scrollEl = libContainer.children[0];
  scrollEl.scrollTop = 240;

  const triggers = libContainer.querySelectorAll((n) => n.classList?.contains('lca-export-trigger'));
  const menus = libContainer.querySelectorAll((n) => n.classList?.contains('lca-export-menu'));
  const copyBtns = libContainer.querySelectorAll((n) => n.textContent === '复制路径');
  assert.equal(triggers.length, 2, 'Each workspace row renders a compact export trigger');
  assert.equal(copyBtns.length, 2, 'Copy sanitized path buttons must be preserved');

  // Mutual exclusion: open ws_a -> open ws_b closes ws_a
  triggers[0].click();
  assert.equal(menus[0].classList.contains('is-open'), true);
  assert.equal(menus[1].classList.contains('is-open'), false);
  assert.equal(globalPopoversClosed, 1);

  triggers[1].click();
  assert.equal(menus[0].classList.contains('is-open'), false, 'Opening ws_b MUST close ws_a menu');
  assert.equal(menus[1].classList.contains('is-open'), true);

  // Escape via handleEscape AND via document keydown both close open menu
  assert.equal(libView.handleEscape(), true);
  assert.equal(menus[1].classList.contains('is-open'), false);
  assert.equal(libView.handleEscape(), false);

  triggers[1].click();
  assert.equal(menus[1].classList.contains('is-open'), true);
  dom.document.dispatchDocEvent('keydown', { key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.equal(menus[1].classList.contains('is-open'), false);

  // Click outside closes open menu
  triggers[0].click();
  assert.equal(menus[0].classList.contains('is-open'), true);
  dom.document.dispatchDocEvent('click', { target: libContainer });
  assert.equal(menus[0].classList.contains('is-open'), false);

  // Start PNG export -> busy disables buttons (prevents double-click) -> finish -> warning banner + scrollTop preserved
  triggers[0].click();
  const pngItem = menus[0].querySelectorAll((n) => n.dataset?.exportFormat === 'png')[0];
  pngItem.click();
  pngItem.click(); // duplicate tap while busy MUST be ignored
  assert.equal(exportRequests.length, 1);
  assert.equal(triggers[0].disabled, true);
  assert.equal(triggers[1].disabled, true);

  resolvePendingExport();
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(scrollEl.scrollTop, 240, '.lca-scroll scrollTop MUST be preserved after export');
  const callouts = libContainer.querySelectorAll((n) => n.classList?.contains('lca-callout'));
  assert.ok(
    callouts.some((c) => c.textContent.includes('含 2 条静态预检提示，可在预检查看')),
    'Warning count banner must guide user to static pre-check',
  );

  libView.destroy();
  assert.equal(dom.document.getDocListenerCount('click'), 0, 'destroy() must clean up document click listener');
  assert.equal(dom.document.getDocListenerCount('keydown'), 0, 'destroy() must clean up document keydown listener');

  // Test Diff View also exposes compact Export dropdown + closePopovers/handleEscape cleanly
  const diffContainer = dom.document.createElement('div');
  dom.document.body.appendChild(diffContainer);
  const diffView = createDiffAndCheckpointsView(diffContainer, {
    apiClient: {
      getCardDiffSummary: async () => ({ hasChanges: false, fileCount: 0, files: [], meta: { cardName: 'TestCard' } }),
      listCardCheckpoints: async () => ({ checkpoints: [], maxCheckpoints: 10 }),
      downloadCardExport: async (wsId, format) => ({
        blob: new Blob(['{}']),
        filename: `${wsId}.${format}`,
        format,
        warningCount: 0,
      }),
    },
    workspaceId: 'diff_ws',
  });
  await diffView.activate();
  const diffTrigger = diffContainer.querySelectorAll((n) => n.classList?.contains('lca-export-trigger'))[0];
  const diffMenu = diffContainer.querySelectorAll((n) => n.classList?.contains('lca-export-menu'))[0];
  assert.ok(diffTrigger && diffMenu, 'Diff view must render unified export dropdown');
  diffTrigger.click();
  assert.equal(diffMenu.classList.contains('is-open'), true);
  diffView.closePopovers();
  assert.equal(diffMenu.classList.contains('is-open'), false);
  diffView.destroy();
  assert.equal(dom.document.getDocListenerCount('click'), 0);
});
