import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';

import * as serverEntry from '../server/index.mjs';
import { resolveUserContext } from '../server/user-workspace.mjs';
import {
  buildPngChunk,
  crc32,
  createMinimalPngBuffer,
  parsePngChunks,
  PNG_SIGNATURE,
  readCardMetadataFromPngFile,
  writeCardToPngBuffer,
} from '../server/png-card.mjs';
import {
  applyCardToSt,
  checkCardWorkspace,
  clearStCharactersCache,
  createBlankCardWorkspace,
  exportWorkspaceSrcZip,
  getWorkspaceDiffSummary,
  lintCompiledCard,
  listCardQuickTargets,
  listStCharacters,
  revertSingleFileToBaseline,
  simulateWorldbookTriggers,
  uploadCardWorkspaceAsset,
} from '../server/card-library.mjs';
import {
  archiveSessionMessages,
  createSession,
  listSessions,
  updateSessionMeta,
} from '../server/session-store.mjs';
import { listUserWorkspaces } from '../server/routes/workspaces.mjs';
import {
  buildDeterministicCompactionSummary,
  selectCompactionSplit,
} from '../client/context-compactor.js';
import { createAgentRunner } from '../client/agent-runner.js';
import { buildStGeneratePayload } from '../client/st-bridge.js';
import { formatUserMessageWithAttachments } from '../client/prompt-assembler.js';
import { parseAssistantTurn } from '../shared/tool-protocol.js';
import { CHANNEL_MODES, DEFAULT_LIMITS, PERMISSION_MODES, TOOL_NAMES } from '../shared/constants.js';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

function makeUserCtx(tmpRoot, handle = 'tester') {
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

/** Pure PKZIP reader to independently verify our async ZIP exporter byte-for-byte */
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
    assert.equal(zipBuf.readUInt32LE(cursor), 0x02014b50, 'Central Directory signature mismatch');
    const flags = zipBuf.readUInt16LE(cursor + 8);
    assert.equal(flags & 0x0800, 0x0800, 'UTF-8 bit 11 must be set');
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

    assert.equal(zipBuf.readUInt32LE(localOffset), 0x04034b50, 'Local header signature mismatch');
    const lNameLen = zipBuf.readUInt16LE(localOffset + 26);
    const lExtraLen = zipBuf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const payload = zipBuf.subarray(dataStart, dataStart + compSize);
    const raw = method === 8 ? zlib.inflateRawSync(payload) : payload;
    assert.equal(raw.length, uncompSize, `Uncompressed length mismatch for ${name}`);
    assert.equal(crc32(raw) >>> 0, storedCrc >>> 0, `CRC-32 mismatch for ${name}`);
    files.set(name, raw);
  }
  return files;
}

test('P0-1: lightweight PNG reader skips IDAT & listStCharacters uses (mtimeMs, size) cache with live invalidation', async (t) => {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'lca-b6-cache-'));
  t.after(() => {
    clearStCharactersCache();
    return fs.rm(tmpBase, { recursive: true, force: true });
  });

  const userCtx = makeUserCtx(tmpBase, 'mobile_user');
  await fs.mkdir(userCtx.charactersDir, { recursive: true });
  await fs.mkdir(userCtx.worldsDir, { recursive: true });

  // Build a PNG with an oversized 256KB dummy IDAT chunk before ccv3 chunk to prove chunk-seeking works
  const baseCover = await createMinimalPngBuffer({ width: 8, height: 8 });
  const baseChunks = parsePngChunks(baseCover);
  const inflatedCover = Buffer.concat([
    PNG_SIGNATURE,
    ...baseChunks.filter((c) => c.type !== 'IEND').map((c) => buildPngChunk(c.type, c.data)),
    buildPngChunk('IDAT', Buffer.alloc(256 * 1024, 0x42)),
    buildPngChunk('IEND', Buffer.alloc(0)),
  ]);

  const cardA = writeCardToPngBuffer(inflatedCover, {
    spec: 'chara_card_v3',
    data: {
      name: 'Alpha',
      creator: 'Dev',
      character_version: '1.0',
      first_mes: 'Hi',
      extensions: { world: 'AlphaWorld' },
      character_book: { name: 'AlphaWorld', extensions: {}, entries: [{ id: 0, keys: ['alpha'], content: 'lore' }] },
    },
  });
  const cardB = writeCardToPngBuffer(baseCover, {
    spec: 'chara_card_v3',
    data: { name: 'Beta', first_mes: 'Hello' },
  });

  const pathA = path.join(userCtx.charactersDir, 'Alpha.png');
  const pathB = path.join(userCtx.charactersDir, 'Beta.png');
  const pathNonCard = path.join(userCtx.charactersDir, 'NotACard.png');
  await fs.writeFile(pathA, cardA);
  await fs.writeFile(pathB, cardB);
  await fs.writeFile(pathNonCard, baseCover);
  await fs.writeFile(path.join(userCtx.worldsDir, 'AlphaWorld.json'), JSON.stringify({ entries: {} }));

  // Lightweight direct PNG file reader
  const directMeta = await readCardMetadataFromPngFile(pathA);
  assert.equal(directMeta.name, 'Alpha');
  assert.equal(directMeta.boundWorld, 'AlphaWorld');
  assert.equal(directMeta.embeddedWorldEntries, 1);

  // 1st scan parses all 3 PNG files (2 valid + 1 cached-invalid)
  const parsed1 = [];
  const list1 = await listStCharacters(userCtx, { _onParseFile: (f) => parsed1.push(f) });
  assert.equal(list1.length, 2);
  assert.equal(parsed1.length, 3);
  assert.equal(list1.find((c) => c.avatar === 'Alpha.png')?.hasExternalWorld, true);

  // 2nd scan hits cache completely (ZERO files re-parsed!)
  const parsed2 = [];
  const list2 = await listStCharacters(userCtx, { _onParseFile: (f) => parsed2.push(f) });
  assert.equal(list2.length, 2);
  assert.equal(parsed2.length, 0);

  // Update Beta.png -> only Beta.png is re-parsed on 3rd scan
  const updatedB = writeCardToPngBuffer(baseCover, {
    spec: 'chara_card_v3',
    data: { name: 'Beta Revised', first_mes: 'Hello updated world' },
  });
  await fs.writeFile(pathB, updatedB);
  const parsed3 = [];
  const list3 = await listStCharacters(userCtx, { _onParseFile: (f) => parsed3.push(f) });
  assert.deepEqual(parsed3, ['Beta.png']);
  assert.equal(list3.find((c) => c.avatar === 'Beta.png')?.name, 'Beta Revised');

  // Delete Alpha.png -> removed cleanly
  await fs.unlink(pathA);
  const list4 = await listStCharacters(userCtx);
  assert.equal(list4.length, 1);
});

test('P0-1b: workspaces.mjs excludes .archive. files from sessionCount & session summary cache invalidates on update', async (t) => {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'lca-b6-ws-'));
  t.after(() => fs.rm(tmpBase, { recursive: true, force: true }));

  const userCtx = makeUserCtx(tmpBase, 'alice');
  const sess = await createSession(userCtx, 'ws_arch', { title: 'Initial Title' });
  await archiveSessionMessages(userCtx, 'ws_arch', sess.id, {
    archivedMessages: [{ role: 'user', content: 'old message 1' }],
    keptMessages: [{ role: 'user', content: 'summary', meta: { kind: 'compaction_summary' } }],
    reason: 'threshold_85',
  });

  const workspaces = await listUserWorkspaces(userCtx);
  const ws = workspaces.find((w) => w.id === 'ws_arch');
  assert.ok(ws);
  assert.equal(ws.sessionCount, 1, '.archive. files MUST NOT inflate activeSessionCount');
  assert.equal(ws.archivedSessionCount, 0);

  // Verify summary cache returns updated title after updateSessionMeta
  const beforeList = await listSessions(userCtx, 'ws_arch');
  assert.equal(beforeList[0].title, 'Initial Title');
  await updateSessionMeta(userCtx, 'ws_arch', sess.id, { title: 'Renamed Session' });
  const afterList = await listSessions(userCtx, 'ws_arch');
  assert.equal(afterList[0].title, 'Renamed Session');
});

test('P0-2: selectCompactionSplit handles single-turn long tool chains & agent-runner compacts repeatedly across turns', async () => {
  // Single user_input followed by 8 tool_turn + tool_result pairs (17 messages total)
  const longSingleTurn = [
    { role: 'user', content: '请帮我把角色卡的所有 15 条世界书和正则全部逐个检查并优化！', meta: { kind: 'user_input' } },
  ];
  for (let i = 1; i <= 8; i += 1) {
    longSingleTurn.push({
      role: 'assistant',
      content: `step ${i} tool call`,
      meta: { kind: 'tool_turn', stepIndex: i, toolCalls: [{ name: 'read_file', args: { path: `src/wb_${i}.md` } }] },
    });
    longSingleTurn.push({
      role: 'user',
      content: `step ${i} result payload`,
      meta: { kind: 'tool_result', stepIndex: i },
    });
  }

  const split = selectCompactionSplit(longSingleTurn, { keepRecent: 6 });
  assert.equal(split.canCompact, true, 'Single-turn long tool chain MUST be compactable');
  assert.ok(split.toArchive.length >= 2);
  assert.notEqual(split.toKeep[0]?.meta?.kind, 'tool_result', 'toKeep must never start with orphaned tool_result');

  const detSummary = buildDeterministicCompactionSummary({ archivedMessages: split.toArchive });
  assert.ok(detSummary.includes('15 条世界书和正则'), 'Active user prompt goal must be preserved in summary');

  // Verify agent-runner compacts MORE THAN ONCE within a single multi-step runLoop
  let compactionCount = 0;
  let llmCalls = 0;
  const bigOutput = 'X'.repeat(8000);
  const session = {
    id: 's_multi_compact',
    workspaceId: 'card_big',
    title: 'Long Loop',
    status: 'idle',
    stepCount: 0,
    messages: [],
    touchedFiles: [],
    lastUsage: null,
  };

  const runner = createAgentRunner({
    apiClient: {
      persistSessionStep: async (_ws, _sid, patch) => {
        Object.assign(session, patch);
        return { session };
      },
      archiveSessionMessages: async (_ws, _sid, { keptMessages }) => {
        compactionCount += 1;
        session.messages = keptMessages;
        session.lastUsage = null;
        return { archiveFile: `s_multi_compact.archive.${compactionCount}.json`, session };
      },
      executeTool: async () => ({ ok: true, output: { path: 'src/big.md', content: bigOutput }, durationMs: 1 }),
    },
    llmDispatcher: {
      runCompletion: async () => {
        llmCalls += 1;
        // Simulate 10 consecutive tool calls, triggering upstream context overflow on turn 5 and turn 9
        if (llmCalls === 5 || llmCalls === 10) {
          const err = new Error('maximum context length exceeded');
          err.code = 'context_length_exceeded';
          throw err;
        }
        if (llmCalls <= 11) {
          return {
            text: `<<<LCA_TOOL_CALL>>>\nname: read_file\npath: src/f_${llmCalls}.md\n<<<LCA_END_TOOL_CALL>>>\n<<<LCA_WAIT_TOOL>>>`,
            abortedBySentinel: true,
            usage: { promptTokens: 29_000, completionTokens: 100, totalTokens: 29_100 },
          };
        }
        return { text: '全部 10 个步骤已完成！', abortedBySentinel: false };
      },
    },
    getSettings: () => ({
      channel: CHANNEL_MODES.CUSTOM,
      activeWorkspaceId: 'card_big',
      permissionMode: PERMISSION_MODES.WORKSPACE_AUTO,
      maxSteps: 20,
      contextWindowAuto: false,
      contextWindowLimit: 32_000, // 29100 / 32000 = 90.9% >= 85% threshold
      selectedPresetPromptIds: [],
      webSearch: { enabled: false },
    }),
    getActiveCustomProfile: () => ({ id: 'p1', name: 'Test', baseUrl: 'https://api.example.com', model: 'gpt-4o' }),
    getHealthSnapshot: () => ({ ok: true, twWorkspace: { installed: false } }),
    listPresetEntriesFn: () => [],
  });

  await runner.sendUserMessage(session, { text: '连续处理 10 个大文件' });
  assert.ok(compactionCount >= 2, `Expected repeated compaction (>=2) during long runLoop, got ${compactionCount}`);
  assert.equal(session.status, 'completed');
});

test('P1-2: buildStGeneratePayload tags ST_MAIN_API_UNSUPPORTED error for non-openai main_api', () => {
  const prevST = globalThis.SillyTavern;
  try {
    globalThis.SillyTavern = {
      getContext: () => ({
        mainApi: 'kobold',
        chatCompletionSettings: { chat_completion_source: 'openai', openai_model: 'gpt-4o' },
      }),
    };
    assert.throws(
      () => buildStGeneratePayload([{ role: 'user', content: 'hi' }]),
      (err) => err?.code === 'ST_MAIN_API_UNSUPPORTED' && err?.mainApi === 'kobold',
    );
  } finally {
    globalThis.SillyTavern = prevST;
  }
});

test('Zero-Token static linter detects errors/warnings, blocks broken manifest links on apply, and simulates worldbook triggers', async (t) => {
  const lint = lintCompiledCard({
    spec: 'chara_card_v3',
    data: {
      name: 'LintedHero',
      description: 'Hello {{chra}} and broken {{user} <script>alert(1)',
      first_mes: '<think>unclosed thought',
      extensions: {
        regex_scripts: [
          { scriptName: 'BadRegex', findRegex: '/[unclosed(/g', placement: [2], disabled: false },
          { scriptName: 'NoPlacement', findRegex: '/foo/g', placement: [], disabled: false },
        ],
      },
      character_book: {
        name: 'Book',
        extensions: {},
        entries: [
          { id: 1, comment: 'BadKeys', keys: ['我', '武器，装备，背包', ''], constant: false, enabled: true, content: 'text' },
        ],
      },
    },
  });

  assert.equal(lint.valid, false);
  assert.ok(lint.issues.some((i) => i.code === 'REGEX_SYNTAX_ERROR' && i.severity === 'error'));
  assert.ok(lint.issues.some((i) => i.code === 'UNCLOSED_CRITICAL_TAG' && i.severity === 'error'));
  assert.ok(lint.issues.some((i) => i.code === 'UNCLOSED_BLOCK_TAG' && i.severity === 'warning'));
  assert.ok(lint.issues.some((i) => i.code === 'WORLDBOOK_SHORT_KEY' && i.severity === 'warning'));
  assert.ok(lint.issues.some((i) => i.code === 'WORLDBOOK_UNSPLIT_KEYS' && i.severity === 'warning'));
  assert.ok(lint.issues.some((i) => i.code === 'MACRO_TYPO' && i.severity === 'warning'));
  assert.ok(lint.issues.some((i) => i.code === 'UNCLOSED_MACRO' && i.severity === 'warning'));
  assert.ok(lint.issues.some((i) => i.code === 'REGEX_EMPTY_PLACEMENT' && i.severity === 'warning'));

  // Zero-token worldbook trigger simulator
  const sim = simulateWorldbookTriggers({
    spec: 'chara_card_v3',
    data: {
      name: 'SimCard',
      character_book: {
        name: 'SimBook',
        extensions: {},
        entries: [
          { id: 0, comment: 'WorldRules', constant: true, enabled: true, keys: [], content: '规则'.repeat(30), insertion_order: 10 },
          { id: 1, comment: 'BlackBlade', constant: false, enabled: true, keys: ['黑刀'], secondary_keys: ['旧城区'], selective: true, extensions: { selectiveLogic: 0 }, content: '黑刀设定', insertion_order: 20 },
          { id: 2, comment: 'MagicRegex', constant: false, enabled: true, keys: ['/法术\\d+/'], use_regex: true, content: '法术设定', insertion_order: 30 },
          { id: 3, comment: 'DisabledEntry', constant: true, enabled: false, keys: [], content: '禁用' },
        ],
      },
    },
  }, '我在旧城区拔出黑刀，施展法术42！');
  assert.equal(sim.enabledEntries, 3);
  assert.equal(sim.triggeredCount, 3);
  assert.equal(sim.constantCount, 1);
  assert.equal(sim.keywordCount, 2);
  assert.ok(sim.estimatedTokens > 0);

  // Manifest broken-link hard block prevents silent empty wipe on applyCardToSt
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'lca-b6-lint-'));
  t.after(() => fs.rm(tmpBase, { recursive: true, force: true }));
  const userCtx = makeUserCtx(tmpBase, 'lint_user');
  await fs.mkdir(userCtx.charactersDir, { recursive: true });
  await fs.mkdir(userCtx.worldsDir, { recursive: true });

  await createBlankCardWorkspace(userCtx, { workspaceId: 'broken_ws', name: 'BrokenCard', firstMes: 'Hello' });
  // Delete the greeting file referenced by greetings/manifest.json
  await fs.unlink(path.join(userCtx.cardsRoot, 'broken_ws', 'src', 'greetings', '000-first_mes.md'));

  const chk = await checkCardWorkspace(userCtx, 'broken_ws');
  assert.equal(chk.valid, false);
  assert.ok(chk.issues.some((i) => i.code === 'MANIFEST_MISSING_FILE'));

  await assert.rejects(
    () => applyCardToSt(userCtx, 'broken_ws'),
    (err) => err?.code === 'CARD_VALIDATION_FAILED' && err.message.includes('不存在'),
  );
});

test('Diff single-file revert restores modified/deleted files, removes added files, clears custom cover, and blocks traversal', async (t) => {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'lca-b6-rev-'));
  t.after(() => fs.rm(tmpBase, { recursive: true, force: true }));
  const userCtx = makeUserCtx(tmpBase, 'rev_user');

  await createBlankCardWorkspace(userCtx, {
    workspaceId: 'rev_ws',
    name: 'RevertTest',
    description: 'Original Description',
    firstMes: 'Original Greeting',
  });
  const srcDir = path.join(userCtx.cardsRoot, 'rev_ws', 'src');
  const coverPng = await createMinimalPngBuffer({ width: 12, height: 12 });

  // 1. Modify description, add nested new file, delete scenario, upload custom cover
  await fs.writeFile(path.join(srcDir, 'description.md'), 'Modified Description', 'utf8');
  await fs.mkdir(path.join(srcDir, 'extra'), { recursive: true });
  await fs.writeFile(path.join(srcDir, 'extra', 'temp.md'), 'Temporary Draft', 'utf8');
  await fs.unlink(path.join(srcDir, 'scenario.md'));
  await uploadCardWorkspaceAsset(userCtx, 'rev_ws', {
    mode: 'cover',
    dataBase64: coverPng.toString('base64'),
  });

  const diffBefore = await getWorkspaceDiffSummary(userCtx, 'rev_ws');
  assert.equal(diffBefore.fileCount, 3);
  assert.equal(diffBefore.hasCustomCover, true);

  // Revert modified description.md only
  const r1 = await revertSingleFileToBaseline(userCtx, 'rev_ws', 'src/description.md');
  assert.equal(r1.action, 'reverted_modified');
  assert.equal(await fs.readFile(path.join(srcDir, 'description.md'), 'utf8'), 'Original Description');

  // Revert newly added nested file -> file & empty dir removed
  const r2 = await revertSingleFileToBaseline(userCtx, 'rev_ws', 'src/extra/temp.md');
  assert.equal(r2.action, 'removed_added');
  await assert.rejects(() => fs.access(path.join(srcDir, 'extra', 'temp.md')));

  // Revert deleted scenario.md -> restored from baseline
  const r3 = await revertSingleFileToBaseline(userCtx, 'rev_ws', 'src/scenario.md');
  assert.equal(r3.action, 'restored_deleted');
  assert.equal(await fs.readFile(path.join(srcDir, 'scenario.md'), 'utf8'), '');

  // Revert custom cover
  const r4 = await revertSingleFileToBaseline(userCtx, 'rev_ws', '.backups/custom-cover.png');
  assert.equal(r4.action, 'reverted_custom_cover');

  const diffAfter = await getWorkspaceDiffSummary(userCtx, 'rev_ws');
  assert.equal(diffAfter.hasChanges, false);

  // Path traversal MUST be blocked
  await assert.rejects(
    () => revertSingleFileToBaseline(userCtx, 'rev_ws', 'src/../.meta.json'),
    (err) => err?.code === 'PATH_TRAVERSAL',
  );
});

test('Heavy-Card Escape Hatch: pure async ZIP exporter round-trips UTF-8 src/ cleanly and NEVER leaks .sessions/.backups/.checkpoints', async (t) => {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'lca-b6-zip-'));
  t.after(() => fs.rm(tmpBase, { recursive: true, force: true }));
  const userCtx = makeUserCtx(tmpBase, 'zip_user');

  await createBlankCardWorkspace(userCtx, {
    workspaceId: 'escape_ws',
    name: '赛博侦探林雾',
    description: '一段较长的中文设定正文，用于触发 DEFLATE 压缩与 CRC32 校验。'.repeat(12),
    firstMes: '雨夜霓虹闪烁。',
  });
  await createSession(userCtx, 'escape_ws', { title: '私密对话绝不可导出' });

  const exported = await exportWorkspaceSrcZip(userCtx, 'escape_ws', { includePng: true });
  assert.ok(Buffer.isBuffer(exported.zipBuffer));
  assert.ok(exported.fileCount >= 6);

  const files = parseAndVerifyZip(exported.zipBuffer);
  const names = [...files.keys()];
  assert.ok(names.some((n) => n.endsWith('/src/card.json')));
  assert.ok(names.some((n) => n.endsWith('/src/description.md')));
  assert.ok(names.some((n) => n.endsWith('.png')), 'includePng=true should embed compiled PNG');
  assert.ok(!names.some((n) => n.includes('.sessions') || n.includes('.backups') || n.includes('.checkpoints') || n.includes('.meta.json')));

  const descKey = names.find((n) => n.endsWith('/src/description.md'));
  assert.ok(files.get(descKey).toString('utf8').includes('赛博侦探') || files.get(descKey).toString('utf8').includes('DEFLATE'));
});

test('Tool protocol forgiving parser handles Markdown fences, full-width colons, custom EOF tags, and still rejects truncated writes', () => {
  // 1. Markdown fence + full-width colon tolerance
  const fencedTurn = [
    '好的，我来读取该文件：',
    '```text',
    '<<<LCA_TOOL_CALL>>>',
    'name：read_file',
    'path：src/description.md',
    '<<<LCA_END_TOOL_CALL>>>',
    '```',
    '<<<LCA_WAIT_TOOL>>>',
  ].join('\n');
  const p1 = parseAssistantTurn(fencedTurn, { allowedTools: [TOOL_NAMES.READ_FILE] });
  assert.equal(p1.errors.length, 0);
  assert.equal(p1.toolCalls.length, 1);
  assert.equal(p1.toolCalls[0].name, 'read_file');
  assert.equal(p1.toolCalls[0].args.path, 'src/description.md');
  assert.equal(p1.prose, '好的，我来读取该文件：');

  // 2. Custom EOF delimiter prevents premature truncation when body literally contains <<<LCA_END_ARG:content>>>
  const customEofTurn = [
    '<<<LCA_TOOL_CALL>>>',
    'name: write_file',
    'path: src/doc.md',
    '<<<LCA_ARG:content:EOF_99>>>',
    '文档示例标记：',
    '<<<LCA_END_ARG:content>>>',
    '上面这行不该提前闭合！',
    '<<<LCA_END_ARG:content:EOF_99>>>',
    '<<<LCA_END_TOOL_CALL>>>',
    '<<<LCA_WAIT_TOOL>>>',
  ].join('\n');
  const p2 = parseAssistantTurn(customEofTurn, { allowedTools: [TOOL_NAMES.WRITE_FILE] });
  assert.equal(p2.errors.length, 0);
  assert.equal(p2.toolCalls.length, 1);
  assert.ok(p2.toolCalls[0].args.content.includes('<<<LCA_END_ARG:content>>>'));
  assert.ok(p2.toolCalls[0].args.content.includes('上面这行不该提前闭合！'));

  // 3. Truncated unclosed write_file MUST still be rejected so half-written files are NEVER saved
  const truncatedTurn = [
    '<<<LCA_TOOL_CALL>>>',
    'name: write_file',
    'path: src/broken.md',
    '<<<LCA_ARG:content>>>',
    '写到一半断流了...',
  ].join('\n');
  const p3 = parseAssistantTurn(truncatedTurn, { allowedTools: [TOOL_NAMES.WRITE_FILE] });
  assert.equal(p3.toolCalls.length, 0);
  assert.ok(p3.errors.length > 0);
});

test('Semantic Quick-Edit targets, HTTP routes (quick-targets/simulate-worldbook/revert-file/export-zip), CI workflow, and chat-view await fix', async (t) => {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'lca-b6-http-'));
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

  await router.dispatch({
    method: 'POST',
    url: '/cards/create-blank',
    user: aliceUser,
    body: { workspaceId: 'quick_ws', name: 'QuickCard', firstMes: 'Opening line' },
  });

  // Quick targets HTTP route
  const qtRes = await router.dispatch({ method: 'GET', url: '/cards/quick_ws/quick-targets', user: aliceUser });
  assert.equal(qtRes.statusCode, 200);
  assert.equal(qtRes.body.ok, true);
  assert.ok(qtRes.body.groups.some((g) => g.id === 'core'));
  assert.ok(qtRes.body.groups.some((g) => g.id === 'greetings'));

  // Quick-edit prompt formatter emits 1-turn skip-scan directive
  const promptText = formatUserMessageWithAttachments('把开场白改得更有悬疑感', [{
    kind: 'quick_edit_target',
    path: 'src/greetings/000-first_mes.md',
    range: 'L1-1/1',
    content: 'Opening line',
  }]);
  assert.ok(promptText.includes('定向单点快修目标: src/greetings/000-first_mes.md'));
  assert.ok(promptText.includes('避免多余的 list_files / read_file 往返'));

  // Worldbook simulator HTTP route
  const simRes = await router.dispatch({
    method: 'POST',
    url: '/cards/quick_ws/simulate-worldbook',
    user: aliceUser,
    body: { sampleText: '测试台词' },
  });
  assert.equal(simRes.statusCode, 200);
  assert.equal(simRes.body.ok, true);

  // Export ZIP HTTP route
  const zipRes = await router.dispatch({
    method: 'GET',
    url: '/cards/quick_ws/export-zip',
    user: aliceUser,
  });
  assert.equal(zipRes.statusCode, 200);
  assert.equal(zipRes.headers['content-type'], 'application/zip');
  assert.ok(Buffer.isBuffer(zipRes.rawBody));
  const parsedZip = parseAndVerifyZip(zipRes.rawBody);
  assert.ok([...parsedZip.keys()].some((k) => k.endsWith('/src/card.json')));

  // Verify GitHub Actions CI workflow exists & runs node:test
  const ciYaml = await fs.readFile(path.join(REPO_ROOT, '.github', 'workflows', 'test.yml'), 'utf8');
  assert.ok(ciYaml.includes('node --test tests/*.test.mjs'));

  // Regression guard: chat-view.js MUST await createChatChangeSummaryCard
  const chatSrc = await fs.readFile(path.join(REPO_ROOT, 'client', 'chat-view.js'), 'utf8');
  assert.ok(chatSrc.includes('await createChatChangeSummaryCard('), 'chat-view.js must await async createChatChangeSummaryCard');
});
