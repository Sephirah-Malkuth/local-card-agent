import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { resolveUserContext } from '../server/user-workspace.mjs';
import { createMinimalPngBuffer, readCardFromPngBuffer, writeCardToPngBuffer } from '../server/png-card.mjs';
import {
  ST_WORLD_POSITION_NAMES,
  applyCardToSt,
  compileSrcToCard,
  convertCharacterBookToStWorldInfo,
  convertStWorldInfoToCharacterBook,
  createBlankCardWorkspace,
  getSingleFileDiff,
  getWorkspaceDiffSummary,
  importCardFromSt,
  listStCharacters,
  restoreCardCheckpoint,
} from '../server/card-library.mjs';
import { createCheckpoint, listCheckpoints } from '../server/checkpoints.mjs';

async function makeStUserEnv(handle = 'carduser') {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'lca-cards-'));
  const userRoot = path.join(tmpBase, 'data', handle);
  const charactersDir = path.join(userRoot, 'characters');
  const worldsDir = path.join(userRoot, 'worlds');
  await fs.mkdir(charactersDir, { recursive: true });
  await fs.mkdir(worldsDir, { recursive: true });

  const userCtx = resolveUserContext({
    user: {
      profile: { handle },
      directories: {
        root: userRoot,
        characters: charactersDir,
        worlds: worldsDir,
      },
    },
  });

  return { tmpBase, userCtx, charactersDir, worldsDir };
}

test('ST card import preserves permanent read-only original backup and auto-merges bound external worldbook', async (t) => {
  const { tmpBase, userCtx, charactersDir, worldsDir } = await makeStUserEnv();
  t.after(() => fs.rm(tmpBase, { recursive: true, force: true }));

  const cover = await createMinimalPngBuffer({ width: 16, height: 16 });
  const initialCard = {
    spec: 'chara_card_v3',
    spec_version: '3.0',
    data: {
      name: '林雾',
      description: '旧描述',
      first_mes: '旧开场白',
      extensions: { world: 'Linwu_World' },
      character_book: {
        name: 'Linwu_World',
        extensions: {},
        entries: [
          { id: 0, comment: '共享条目', keys: ['旧词'], constant: true, enabled: true, content: '旧内嵌版本' },
          { id: 9, comment: '仅内嵌条目', keys: ['秘密'], constant: false, enabled: true, content: '保留内嵌独有设定' },
        ],
      },
    },
  };
  const pngBuf = writeCardToPngBuffer(cover, initialCard);
  await fs.writeFile(path.join(charactersDir, 'Linwu.png'), pngBuf);

  const externalWorld = {
    entries: {
      0: {
        uid: 0,
        key: ['新词'],
        keysecondary: [],
        comment: '共享条目',
        content: '外部世界书最新版本',
        constant: true,
        order: 100,
        position: 4,
        depth: 2,
        role: 0,
        disable: false,
      },
      1: {
        uid: 1,
        key: ['霓虹城'],
        keysecondary: [],
        comment: '外部新增设定',
        content: '外部独立世界书新增内容',
        constant: false,
        order: 101,
        position: 1,
        disable: false,
      },
    },
  };
  await fs.writeFile(path.join(worldsDir, 'Linwu_World.json'), JSON.stringify(externalWorld, null, 2), 'utf8');

  // List ST characters finds card with external worldbook flag
  const chars = await listStCharacters(userCtx);
  assert.equal(chars.length, 1);
  assert.equal(chars[0].avatar, 'Linwu.png');
  assert.equal(chars[0].hasExternalWorld, true);

  // Import from ST
  const imported = await importCardFromSt(userCtx, { avatar: 'Linwu.png', workspaceId: 'linwu_ws' });
  assert.equal(imported.ok, true);
  assert.equal(imported.worldMergeInfo.mergedFromExternalWorld, true);
  assert.equal(imported.worldMergeInfo.externalEntryCount, 2);
  assert.equal(imported.worldMergeInfo.preservedEmbeddedCount, 1);

  // Permanent original backup exists and matches exact bytes
  const backupPng = await fs.readFile(path.join(userCtx.cardsRoot, 'linwu_ws', '.backups', 'original.png'));
  assert.equal(backupPng.equals(pngBuf), true);

  // Re-importing or modifying ST never overwrites permanent original backup
  const modifiedPng = writeCardToPngBuffer(cover, { ...initialCard, data: { ...initialCard.data, description: '篡改版' } });
  await fs.writeFile(path.join(charactersDir, 'Linwu.png'), modifiedPng);
  await importCardFromSt(userCtx, { avatar: 'Linwu.png', workspaceId: 'linwu_ws' });
  const backupPngAfter = await fs.readFile(path.join(userCtx.cardsRoot, 'linwu_ws', '.backups', 'original.png'));
  assert.equal(backupPngAfter.equals(pngBuf), true, 'Permanent original.png MUST NEVER be overwritten');
});

test('lazy Diff folds >1500 lines / >50KB files to ±5 context lines, and rolling 10 checkpoints evict oldest while preserving original backup', async (t) => {
  const { tmpBase, userCtx } = await makeStUserEnv('diffuser');
  t.after(() => fs.rm(tmpBase, { recursive: true, force: true }));

  await createBlankCardWorkspace(userCtx, {
    workspaceId: 'big_card',
    name: '大文件测试卡',
    description: Array.from({ length: 1600 }, (_, i) => `Line ${i + 1}: steady content block`).join('\n'),
  });

  // Modify ONLY line 800 in a 1600-line file (>1500 lines threshold)
  const descPath = path.join(userCtx.cardsRoot, 'big_card', 'src', 'description.md');
  const lines = (await fs.readFile(descPath, 'utf8')).split('\n');
  lines[799] = 'Line 800: MODIFIED_IN_MIDDLE';
  await fs.writeFile(descPath, lines.join('\n'), 'utf8');

  // Summary returns metadata without full hunks
  const summary = await getWorkspaceDiffSummary(userCtx, 'big_card');
  assert.equal(summary.hasChanges, true);
  assert.equal(summary.fileCount, 1);
  assert.equal(summary.files[0].path, 'src/description.md');
  assert.equal(summary.files[0].largeFile, true);
  assert.equal(summary.files[0].addedLines, 1);
  assert.equal(summary.files[0].removedLines, 1);

  // Single-file lazy diff folds to ±5 lines context
  const fileDiff = await getSingleFileDiff(userCtx, 'big_card', 'src/description.md');
  assert.equal(fileDiff.folded, true);
  assert.equal(fileDiff.contextLines, 5);
  assert.equal(fileDiff.hunks.length, 1);
  assert.ok(fileDiff.hunks[0].skippedBefore > 700);
  assert.ok(fileDiff.hunks[0].skippedAfter > 700);
  // 5 before + 1 del + 1 add + 5 after = 12 lines total (NOT 1600!)
  assert.equal(fileDiff.hunks[0].lines.length, 12);

  // Create 13 checkpoints -> rolling limit MUST keep strictly <= 10!
  for (let i = 1; i <= 13; i += 1) {
    await fs.writeFile(path.join(userCtx.cardsRoot, 'big_card', 'src', 'personality.md'), `state-${i}`, 'utf8');
    await new Promise((r) => setTimeout(r, 3));
    await createCheckpoint(userCtx, 'big_card', { reason: 'manual', label: `cp-${i}` });
  }
  const cpInfo = await listCheckpoints(userCtx, 'big_card');
  assert.equal(cpInfo.checkpoints.length, 10);
  assert.equal(cpInfo.checkpoints[0].label, 'cp-13');
  assert.equal(cpInfo.checkpoints[9].label, 'cp-4');

  // Restore checkpoint cp-8 -> personality.md returns to state-8!
  const cp8 = cpInfo.checkpoints.find((c) => c.label === 'cp-8');
  assert.ok(cp8);
  const restored = await restoreCardCheckpoint(userCtx, 'big_card', cp8.id);
  assert.equal(restored.ok, true);
  assert.equal(await fs.readFile(path.join(userCtx.cardsRoot, 'big_card', 'src', 'personality.md'), 'utf8'), 'state-8');
});

test('in-place hot apply produces zero duplicate cards, updates external worldbook, and returns HTTP 409 conflict with 3 working resolutions', async (t) => {
  const { tmpBase, userCtx, charactersDir, worldsDir } = await makeStUserEnv('applyuser');
  t.after(() => fs.rm(tmpBase, { recursive: true, force: true }));

  const cover = await createMinimalPngBuffer({ width: 16, height: 16 });
  const origCard = {
    spec: 'chara_card_v3',
    spec_version: '3.0',
    data: {
      name: '艾拉',
      description: '初始设定',
      first_mes: '初始开场',
      extensions: { world: 'Aila_World' },
      character_book: {
        name: 'Aila_World',
        extensions: {},
        entries: [{ id: 0, comment: '背景', keys: ['城镇'], constant: true, enabled: true, content: '旧背景' }],
      },
    },
  };
  await fs.writeFile(path.join(charactersDir, 'Aila.png'), writeCardToPngBuffer(cover, origCard));
  await fs.writeFile(
    path.join(worldsDir, 'Aila_World.json'),
    JSON.stringify({ entries: { 0: { uid: 0, comment: '背景', key: ['城镇'], constant: true, content: '旧背景', disable: false } } }),
    'utf8',
  );

  await importCardFromSt(userCtx, { avatar: 'Aila.png', workspaceId: 'aila_ws' });

  // Edit description & worldbook entry in src/
  await fs.writeFile(path.join(userCtx.cardsRoot, 'aila_ws', 'src', 'description.md'), '更新后的全新设定', 'utf8');
  const wbDir = path.join(userCtx.cardsRoot, 'aila_ws', 'src', 'worldbook', 'entries');
  const wbFiles = await fs.readdir(wbDir);
  await fs.writeFile(path.join(wbDir, wbFiles[0]), '热回写同步后的新背景', 'utf8');

  // Normal in-place hot apply -> ZERO duplicates in charactersDir!
  const applyRes = await applyCardToSt(userCtx, 'aila_ws');
  assert.equal(applyRes.ok, true);
  assert.equal(applyRes.action, 'in_place_update');
  assert.equal(applyRes.stAvatar, 'Aila.png');
  assert.equal(applyRes.worldUpdated, true);

  const charFiles = await fs.readdir(charactersDir);
  assert.deepEqual(charFiles, ['Aila.png'], 'Must overwrite in-place with ZERO duplicate copies');

  const updatedPng = await readCardFromPngBuffer(await fs.readFile(path.join(charactersDir, 'Aila.png')));
  assert.equal(updatedPng.card.data.description, '更新后的全新设定');
  const updatedWorld = JSON.parse(await fs.readFile(path.join(worldsDir, 'Aila_World.json'), 'utf8'));
  assert.equal(updatedWorld.entries['0'].content, '热回写同步后的新背景');

  // Simulate external hand-edit in ST -> next apply MUST return 409 ST_CONFLICT!
  const handEdited = writeCardToPngBuffer(cover, {
    ...updatedPng.card,
    data: { ...updatedPng.card.data, description: '用户在酒馆界面手改的新版本' },
  });
  await fs.writeFile(path.join(charactersDir, 'Aila.png'), handEdited);
  await fs.writeFile(path.join(userCtx.cardsRoot, 'aila_ws', 'src', 'description.md'), '工作区再次修改的版本', 'utf8');

  await assert.rejects(
    () => applyCardToSt(userCtx, 'aila_ws'),
    (err) => err.statusCode === 409 && err.code === 'ST_CONFLICT' && err.details?.conflict?.cardChangedExternally === true,
  );

  // Resolution 1: overwrite_src_from_st pulls latest ST edit into src/ and checkpoints old src
  const pullLatest = await applyCardToSt(userCtx, 'aila_ws', {
    resolution: 'overwrite_src_from_st',
  });
  assert.equal(pullLatest.ok, true);
  assert.equal(pullLatest.action, 'overwrote_src_from_st');
  assert.equal(await fs.readFile(path.join(userCtx.cardsRoot, 'aila_ws', 'src', 'description.md'), 'utf8'), '用户在酒馆界面手改的新版本');

  // Create another external conflict, then test Resolution 2: overwrite_st_from_src (backs up ST first!)
  await fs.writeFile(
    path.join(charactersDir, 'Aila.png'),
    writeCardToPngBuffer(cover, { ...updatedPng.card, data: { ...updatedPng.card.data, description: '外部手改第二版' } }),
  );
  await fs.writeFile(path.join(userCtx.cardsRoot, 'aila_ws', 'src', 'description.md'), '源码强制覆盖版', 'utf8');
  const forceOver = await applyCardToSt(userCtx, 'aila_ws', {
    resolution: 'overwrite_st_from_src',
  });
  assert.equal(forceOver.ok, true);
  assert.equal(forceOver.action, 'conflict_overwrote_st');
  assert.equal(
    (await readCardFromPngBuffer(await fs.readFile(path.join(charactersDir, 'Aila.png')))).card.data.description,
    '源码强制覆盖版',
  );
  // Confirm ST snapshot was preserved inside the pre-overwrite checkpoint
  const stSnapPng = await fs.readFile(
    path.join(userCtx.cardsRoot, 'aila_ws', '.checkpoints', forceOver.checkpointId, 'st-snapshot', 'card.png'),
  );
  assert.equal((await readCardFromPngBuffer(stSnapPng)).card.data.description, '外部手改第二版');

  // Create another conflict to test Resolution 3: save_as_new creates a clean new card without overwriting Aila.png
  await fs.writeFile(
    path.join(charactersDir, 'Aila.png'),
    writeCardToPngBuffer(cover, { ...updatedPng.card, data: { ...updatedPng.card.data, description: '用户在酒馆界面手改的新版本' } }),
  );
  await fs.writeFile(path.join(userCtx.cardsRoot, 'aila_ws', 'src', 'description.md'), '工作区再次修改的版本', 'utf8');

  const saveNewRes = await applyCardToSt(userCtx, 'aila_ws', {
    resolution: 'save_as_new',
    newCardName: '艾拉_二创分支',
  });
  assert.equal(saveNewRes.ok, true);
  assert.equal(saveNewRes.action, 'saved_as_new');
  assert.notEqual(saveNewRes.stAvatar, 'Aila.png');

  // Original Aila.png still holds user's hand-edited version
  const stillHandEdited = await readCardFromPngBuffer(await fs.readFile(path.join(charactersDir, 'Aila.png')));
  assert.equal(stillHandEdited.card.data.description, '用户在酒馆界面手改的新版本');

  // Restore permanent original backup -> src returns to exact original import!
  const restoreOrig = await restoreCardCheckpoint(userCtx, 'aila_ws', 'original');
  assert.equal(restoreOrig.ok, true);
  assert.equal(await fs.readFile(path.join(userCtx.cardsRoot, 'aila_ws', 'src', 'description.md'), 'utf8'), '初始设定');
});

test('worldbook position 0..7 authoritative ST enum round-trips losslessly and backfills missing extensions.position on compile', async (t) => {
  // Authoritative SillyTavern world-info.js mapping check:
  // 0=before_char, 1=after_char, 2=before_an, 3=after_an, 4=at_depth, 5=before_em, 6=after_em, 7=outlet
  assert.deepEqual(ST_WORLD_POSITION_NAMES, {
    0: 'before_char',
    1: 'after_char',
    2: 'before_an',
    3: 'after_an',
    4: 'at_depth',
    5: 'before_em',
    6: 'after_em',
    7: 'outlet',
  });

  // 1. ST -> CCV3 -> ST lossless round-trip for ALL 0..7 positions
  const stWorld = { entries: {} };
  for (let pos = 0; pos <= 7; pos += 1) {
    stWorld.entries[String(pos)] = {
      uid: pos,
      key: [`k${pos}`],
      comment: `pos_${pos}_${ST_WORLD_POSITION_NAMES[pos]}`,
      content: `content_${pos}`,
      constant: true,
      order: 100 + pos,
      position: pos,
      depth: pos === 4 ? 3 : 4,
      disable: false,
    };
  }
  const book = convertStWorldInfoToCharacterBook(stWorld, 'FullEnumWorld');
  assert.equal(book.entries.length, 8);
  for (let pos = 0; pos <= 7; pos += 1) {
    const entry = book.entries[pos];
    // CCV2/CCV3 compatibility: entry.position is 'before_char' for 0 and 'after_char' otherwise
    assert.equal(entry.position, pos === 0 ? 'before_char' : 'after_char');
    assert.equal(entry.extensions.position, pos);
  }
  const stRoundTripped = convertCharacterBookToStWorldInfo(book);
  for (let pos = 0; pos <= 7; pos += 1) {
    assert.equal(stRoundTripped.entries[String(pos)].position, pos);
  }

  // 2. CCV3 -> ST restores exact 0..7 numeric positions when extensions.position is MISSING!
  const sparseBook = {
    entries: [
      { id: 0, comment: 'p0', position: 'before_char', content: 'a', extensions: {} },
      { id: 1, comment: 'p1', position: 'after_character_definition', content: 'b', extensions: {} },
      { id: 2, comment: 'p2', position: 'before_an', content: 'c', extensions: {} },
      { id: 3, comment: 'p3', position: 'ANBottom', content: 'd', extensions: {} },
      { id: 4, comment: 'p4', position: 'at_depth_as_assistant', content: 'e', extensions: {} },
      { id: 5, comment: 'p5', position: 'before_em', content: 'f', extensions: {} },
      { id: 6, comment: 'p6', position: 'EMBottom', content: 'g', extensions: {} },
      { id: 7, comment: 'p7', position: 'outlet', content: 'h', extensions: {} },
      { id: 8, comment: 'p2_alias', position: 'before_author_note', content: 'i', extensions: {} },
      { id: 9, comment: 'p5_alias', position: 'before_example_messages', content: 'j', extensions: {} },
    ],
  };
  const restoredSt = convertCharacterBookToStWorldInfo(sparseBook);
  assert.equal(restoredSt.entries['0'].position, 0);
  assert.equal(restoredSt.entries['1'].position, 1);
  assert.equal(restoredSt.entries['2'].position, 2);
  assert.equal(restoredSt.entries['3'].position, 3);
  assert.equal(restoredSt.entries['4'].position, 4);
  assert.equal(restoredSt.entries['4'].role, 2); // assistant
  assert.equal(restoredSt.entries['5'].position, 5);
  assert.equal(restoredSt.entries['6'].position, 6);
  assert.equal(restoredSt.entries['7'].position, 7);
  assert.equal(restoredSt.entries['8'].position, 2);
  assert.equal(restoredSt.entries['9'].position, 5);

  // 3. compileSrcToCard backfills extensions.position when meta.json omits it
  const { tmpBase, userCtx } = await makeStUserEnv('poscompile');
  t.after(() => fs.rm(tmpBase, { recursive: true, force: true }));
  await createBlankCardWorkspace(userCtx, { workspaceId: 'pos_ws', name: 'PosCard' });
  const srcDir = path.join(userCtx.cardsRoot, 'pos_ws', 'src');
  await fs.mkdir(path.join(srcDir, 'worldbook', 'entries'), { recursive: true });
  await fs.writeFile(path.join(srcDir, 'worldbook', 'entries', 'e0.md'), 'depth body', 'utf8');
  await fs.writeFile(path.join(srcDir, 'worldbook', 'entries', 'e1.md'), 'before an body', 'utf8');
  await fs.writeFile(path.join(srcDir, 'worldbook', 'entries', 'e2.md'), 'before em body', 'utf8');
  await fs.writeFile(path.join(srcDir, 'worldbook', 'entries', 'e3.md'), 'outlet body', 'utf8');
  await fs.writeFile(path.join(srcDir, 'worldbook', 'meta.json'), JSON.stringify({
    name: 'PosWorld',
    description: '',
    extensions: {},
    entries: [
      { file: 'worldbook/entries/e0.md', entry: { id: 0, comment: 'atDepth', keys: ['d'], position: 'at_depth' } },
      { file: 'worldbook/entries/e1.md', entry: { id: 1, comment: 'beforeAn', keys: ['a'], position: 'before_an' } },
      { file: 'worldbook/entries/e2.md', entry: { id: 2, comment: 'beforeEm', keys: ['e'], position: 'before_em' } },
      { file: 'worldbook/entries/e3.md', entry: { id: 3, comment: 'outlet', keys: ['o'], position: 'outlet' } },
    ],
  }, null, 2), 'utf8');

  const compiled = await compileSrcToCard(srcDir);
  const compiledEntries = compiled.data.character_book.entries;
  assert.equal(compiledEntries[0].extensions.position, 4);
  assert.equal(compiledEntries[0].position, 'after_char');
  assert.equal(compiledEntries[1].extensions.position, 2);
  assert.equal(compiledEntries[2].extensions.position, 5);
  assert.equal(compiledEntries[3].extensions.position, 7);
});
