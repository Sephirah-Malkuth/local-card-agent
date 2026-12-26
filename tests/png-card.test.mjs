import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  createMinimalPngBuffer,
  isPngBuffer,
  parsePngChunks,
  readCardFromPngBuffer,
  validateCardStructure,
  writeCardToPngBuffer,
} from '../server/png-card.mjs';
import { executeSandboxTool } from '../server/sandbox-tools.mjs';
import { resolveUserContext } from '../server/user-workspace.mjs';
import { createBlankCardWorkspace } from '../server/card-library.mjs';
import { TOOL_NAMES } from '../shared/constants.js';

test('pure async Node.js PNG codec writes dual chara+ccv3 chunks with valid CRC32 and reads back losslessly', async () => {
  const cover = await createMinimalPngBuffer({ width: 32, height: 32 });
  assert.equal(isPngBuffer(cover), true);

  const sampleCard = {
    spec: 'chara_card_v3',
    spec_version: '3.0',
    data: {
      name: '星尘观测者 · Alice',
      description: '拥有 {{getvar::stat_data.hp}} 与 <%_ getvar("x") _%> 宏的角色。',
      personality: '冷静、敏锐',
      scenario: '轨交观测站',
      first_mes: '<div class="intro">你好，{{user}}！</div>',
      mes_example: '<START>\n{{char}}: 测试对话',
      creator_notes: 'UTF-8 中文测试 🎭',
      system_prompt: '',
      post_history_instructions: '',
      alternate_greetings: ['备用开场 1', '备用开场 2'],
      tags: ['sci-fi', '中文标签'],
      creator: 'AnomTokyo',
      character_version: '1.2',
      extensions: {
        world: 'Alice World',
        regex_scripts: [{ id: 'r1', scriptName: '状态栏', findRegex: '/<status>/g', replaceString: '<div>ok</div>' }],
      },
      character_book: {
        name: 'Alice World',
        description: '',
        extensions: {},
        entries: [
          { id: 0, comment: '核心设定', keys: ['观测站'], constant: true, enabled: true, content: '轨道站位于近地轨道。' },
        ],
      },
    },
  };

  const packedPng = writeCardToPngBuffer(cover, sampleCard);
  const chunks = parsePngChunks(packedPng, { verifyCrc: true });
  assert.ok(chunks.every((c) => c.crcValid), 'All PNG chunks must pass strict CRC32');

  const textTypes = chunks.filter((c) => c.type === 'tEXt').map((c) => c.data.subarray(0, c.data.indexOf(0)).toString('ascii'));
  assert.deepEqual(textTypes.sort(), ['ccv3', 'chara']);

  const readBack = readCardFromPngBuffer(packedPng);
  assert.equal(readBack.primarySpec, 'ccv3');
  assert.equal(readBack.card.data.name, '星尘观测者 · Alice');
  assert.ok(readBack.card.data.description.includes('{{getvar::stat_data.hp}}'));
  assert.equal(readBack.card.data.alternate_greetings.length, 2);
  assert.equal(readBack.card.data.character_book.entries.length, 1);
  assert.equal(readBack.payloads.chara.spec, 'chara_card_v2');
  assert.equal(readBack.payloads.ccv3.spec, 'chara_card_v3');
});

test('validateCardStructure detects missing required fields and warns on empty keyword entries', () => {
  const bad = validateCardStructure({ spec: 'chara_card_v3', data: { name: '', character_book: { entries: [] } } });
  assert.equal(bad.valid, false);
  assert.ok(bad.errors.some((e) => e.includes('data.name')));

  const goodWithWarn = validateCardStructure({
    spec: 'chara_card_v3',
    data: {
      name: 'Valid Char',
      first_mes: '',
      extensions: {},
      character_book: {
        name: 'Book',
        extensions: {},
        entries: [{ id: 1, comment: 'NoKeys', constant: false, enabled: true, keys: [], content: 'abc' }],
      },
    },
  });
  assert.equal(goodWithWarn.valid, true);
  assert.equal(goodWithWarn.engine, 'node-fallback');
  assert.ok(goodWithWarn.warnings.length >= 2);
});

test('run_tw_card check automatically falls back to pure Node.js validator when tw_card.py / python3 is unavailable on a real card workspace', async (t) => {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'lca-png-fb-'));
  t.after(() => fs.rm(tmpBase, { recursive: true, force: true }));
  const userRoot = path.join(tmpBase, 'data', 'termux-user');
  await fs.mkdir(userRoot, { recursive: true });

  const userCtx = resolveUserContext({
    user: {
      profile: { handle: 'termux-user' },
      directories: {
        root: userRoot,
        characters: path.join(userRoot, 'characters'),
        worlds: path.join(userRoot, 'worlds'),
      },
    },
  });

  const created = await createBlankCardWorkspace(userCtx, {
    workspaceId: 'termux_card',
    name: 'Termux 手机测试卡',
    firstMes: '你好，手机用户！',
  });
  assert.equal(created.ok, true);

  // Even without TW installed / python3 present, `run_tw_card check` falls back cleanly on a card workspace
  const res = await executeSandboxTool(userCtx, 'termux_card', TOOL_NAMES.RUN_TW_CARD, {
    subcommand: 'check',
    args_json: '[]',
  });
  assert.equal(res.engine, 'node-fallback');
  assert.equal(res.exit_code, 0);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.valid, true);
  assert.ok(parsed.termuxHint.includes('pkg install python'));
});
