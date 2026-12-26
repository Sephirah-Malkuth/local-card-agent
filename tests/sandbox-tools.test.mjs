import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  assertSafePath,
  ensureWorkspaceDirs,
  resolveUserContext,
} from '../server/user-workspace.mjs';
import {
  executeSandboxTool,
  withCardLock,
} from '../server/sandbox-tools.mjs';
import { TOOL_NAMES } from '../shared/constants.js';

async function makeTempUser(handle = 'alice') {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'lca-sandbox-'));
  const userRoot = path.join(tmpBase, 'data', handle);
  await fs.mkdir(userRoot, { recursive: true });
  const userCtx = resolveUserContext({
    user: {
      profile: { handle },
      directories: {
        root: userRoot,
        characters: path.join(userRoot, 'characters'),
        worlds: path.join(userRoot, 'worlds'),
      },
    },
  });
  return { tmpBase, userCtx };
}

test('resolveUserContext rejects missing req.user.directories.root', () => {
  assert.throws(
    () => resolveUserContext({}),
    (err) => err.statusCode === 401 && err.code === 'MISSING_USER_CONTEXT',
  );
});

test('sandbox tools enforce path traversal, symlink escape, and protected dir blocks', async (t) => {
  const { tmpBase, userCtx } = await makeTempUser('alice');
  t.after(() => fs.rm(tmpBase, { recursive: true, force: true }));

  const dirs = await ensureWorkspaceDirs(userCtx, '_sandbox');
  const outsideFile = path.join(tmpBase, 'secret.txt');
  await fs.writeFile(outsideFile, 'TOP_SECRET', 'utf8');

  // Create symlink inside cardDir pointing outside
  const escapeLink = path.join(dirs.srcDir, 'escape.txt');
  await fs.symlink(outsideFile, escapeLink);

  await assert.rejects(
    () => executeSandboxTool(userCtx, '_sandbox', TOOL_NAMES.READ_FILE, { path: '../../../secret.txt' }),
    (err) => err.statusCode === 403 && err.code === 'PATH_TRAVERSAL',
  );

  await assert.rejects(
    () => executeSandboxTool(userCtx, '_sandbox', TOOL_NAMES.READ_FILE, { path: '/etc/passwd' }),
    (err) => err.statusCode === 403 && err.code === 'PATH_TRAVERSAL',
  );

  await assert.rejects(
    () => executeSandboxTool(userCtx, '_sandbox', TOOL_NAMES.READ_FILE, { path: 'src/escape.txt' }),
    (err) => err.statusCode === 403 && err.code === 'SYMLINK_ESCAPE',
  );

  await assert.rejects(
    () => executeSandboxTool(userCtx, '_sandbox', TOOL_NAMES.WRITE_FILE, {
      path: '.sessions/pwn.json',
      content: '{}',
    }),
    (err) => err.statusCode === 403 && err.code === 'PROTECTED_DIR',
  );

  await assert.rejects(
    () => assertSafePath(dirs.cardDir, 'src/escape.txt', { allowMissing: true }),
    (err) => err.statusCode === 403 && err.code === 'SYMLINK_ESCAPE',
  );

  // Disallowed general shell tool must fail
  await assert.rejects(
    () => executeSandboxTool(userCtx, '_sandbox', 'bash', { cmd: 'ls' }),
    (err) => err.statusCode === 403 && err.code === 'DISALLOWED_TOOL',
  );
});

test('write_file, read_file pagination, edit_file, search_files, list_files work end-to-end', async (t) => {
  const { tmpBase, userCtx } = await makeTempUser('bob');
  t.after(() => fs.rm(tmpBase, { recursive: true, force: true }));

  const lines = Array.from({ length: 450 }, (_, i) => `Line ${i + 1}: alpha_${i % 10}`);
  const writeRes = await executeSandboxTool(userCtx, '_sandbox', TOOL_NAMES.WRITE_FILE, {
    path: 'src/story.md',
    content: lines.join('\n'),
  });
  assert.equal(writeRes.created, true);
  assert.equal(writeRes.line_count, 450);

  // Requesting 999 lines must still clamp to READ_MAX_LINES (400)
  const readPage1 = await executeSandboxTool(userCtx, '_sandbox', TOOL_NAMES.READ_FILE, {
    path: 'src/story.md',
    start_line: 1,
    line_count: 999,
  });
  assert.equal(readPage1.start_line, 1);
  assert.ok(readPage1.end_line <= 400);
  assert.equal(readPage1.has_more, true);

  // Edit unique match
  const editRes = await executeSandboxTool(userCtx, '_sandbox', TOOL_NAMES.EDIT_FILE, {
    path: 'src/story.md',
    old_text: 'Line 10: alpha_9',
    new_text: 'Line 10: UPDATED_MARKER',
  });
  assert.equal(editRes.replacements, 1);

  // Search finds updated marker
  const searchRes = await executeSandboxTool(userCtx, '_sandbox', TOOL_NAMES.SEARCH_FILES, {
    query: 'updated_marker',
  });
  assert.equal(searchRes.matches.length, 1);
  assert.equal(searchRes.matches[0].line, 10);
  assert.equal(searchRes.matches[0].path, 'src/story.md');

  // List files skips reserved .sessions dir
  const listRes = await executeSandboxTool(userCtx, '_sandbox', TOOL_NAMES.LIST_FILES, {});
  assert.ok(listRes.entries.some((e) => e.path === 'src/story.md'));
  assert.ok(!listRes.entries.some((e) => e.path.includes('.sessions')));
});

test('run_tw_card blocks disallowed subcommands and unsafe path args, and withCardLock serializes', async (t) => {
  const { tmpBase, userCtx } = await makeTempUser('carol');
  t.after(() => fs.rm(tmpBase, { recursive: true, force: true }));

  await assert.rejects(
    () => executeSandboxTool(userCtx, '_sandbox', TOOL_NAMES.RUN_TW_CARD, {
      subcommand: 'shell',
      args_json: '[]',
    }),
    (err) => err.statusCode === 403 && err.code === 'DISALLOWED_SUBCOMMAND',
  );

  await assert.rejects(
    () => executeSandboxTool(userCtx, '_sandbox', TOOL_NAMES.RUN_TW_CARD, {
      subcommand: 'check',
      args_json: '["../../etc/passwd"]',
    }),
    (err) => err.statusCode === 403 && err.code === 'UNSAFE_ARG',
  );

  // Missing TW workspace produces actionable 409
  await assert.rejects(
    () => executeSandboxTool(userCtx, '_sandbox', TOOL_NAMES.RUN_TW_CARD, {
      subcommand: 'check',
      args_json: '[]',
    }),
    (err) => err.statusCode === 409 && err.code === 'TW_WORKSPACE_MISSING',
  );

  // Verify mutex serializes overlapping tasks on same card
  const order = [];
  await Promise.all([
    withCardLock('carol:_sandbox', async () => {
      order.push('a-start');
      await new Promise((r) => setTimeout(r, 25));
      order.push('a-end');
    }),
    withCardLock('carol:_sandbox', async () => {
      order.push('b-start');
      order.push('b-end');
    }),
  ]);
  assert.deepEqual(order, ['a-start', 'a-end', 'b-start', 'b-end']);
});
