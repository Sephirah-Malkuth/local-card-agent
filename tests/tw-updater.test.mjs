import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { promisify } from 'node:util';

import { resolveUserContext } from '../server/user-workspace.mjs';
import {
  applyStagedTwUpdate,
  getTwStatus,
  mergeAgentsMdPreservingUserContent,
  parseTarBuffer,
  pullOrDirectUpdateTw,
  rollbackTwFromBackup,
  stageTwSmartUpdate,
} from '../server/tw-updater.mjs';

const gzipAsync = promisify(zlib.gzip);

/** Helper to construct a real POSIX ustar (+ PAX extended header when path > 100 chars) .tar.gz buffer */
async function buildTestTarGz(files) {
  const blocks = [];

  const writeHeader = (name, size, typeFlag = '0') => {
    const hdr = Buffer.alloc(512, 0);
    Buffer.from(name, 'utf8').copy(hdr, 0, 0, Math.min(100, Buffer.byteLength(name, 'utf8')));
    Buffer.from('0000644\0', 'ascii').copy(hdr, 100);
    Buffer.from('0000000\0', 'ascii').copy(hdr, 108);
    Buffer.from('0000000\0', 'ascii').copy(hdr, 116);
    const octSize = `${size.toString(8).padStart(11, '0')}\0`;
    Buffer.from(octSize, 'ascii').copy(hdr, 124);
    Buffer.from('00000000000\0', 'ascii').copy(hdr, 136);
    Buffer.from('        ', 'ascii').copy(hdr, 148);
    hdr[156] = typeFlag.charCodeAt(0);
    Buffer.from('ustar\0', 'ascii').copy(hdr, 257);
    Buffer.from('00', 'ascii').copy(hdr, 263);

    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += hdr[i];
    Buffer.from(`${sum.toString(8).padStart(6, '0')}\0 `, 'ascii').copy(hdr, 148);
    return hdr;
  };

  const padBlock = (buf) => {
    const rem = buf.length % 512;
    return rem === 0 ? buf : Buffer.concat([buf, Buffer.alloc(512 - rem, 0)]);
  };

  for (const item of files) {
    const content = Buffer.isBuffer(item.content) ? item.content : Buffer.from(String(item.content ?? ''), 'utf8');
    const typeFlag = item.typeFlag || '0';
    const pathBytes = Buffer.byteLength(item.path, 'utf8');

    if (pathBytes > 99) {
      // Emit PAX 'x' extended header record: `<len> path=<fullpath>\n`
      const bodyPart = ` path=${item.path}\n`;
      let totalLen = Buffer.byteLength(bodyPart, 'utf8') + 2;
      while (true) {
        const candidate = `${totalLen}${bodyPart}`;
        const candidateBytes = Buffer.byteLength(candidate, 'utf8');
        if (candidateBytes === totalLen) break;
        totalLen = candidateBytes;
      }
      const paxBuf = Buffer.from(`${totalLen}${bodyPart}`, 'utf8');
      blocks.push(writeHeader('PaxHeader/long', paxBuf.length, 'x'));
      blocks.push(padBlock(paxBuf));
    }

    blocks.push(writeHeader(item.path.slice(0, 99), typeFlag === '0' ? content.length : 0, typeFlag));
    if (typeFlag === '0' && content.length > 0) {
      blocks.push(padBlock(content));
    }
  }

  blocks.push(Buffer.alloc(1024, 0)); // EOF zero blocks
  return gzipAsync(Buffer.concat(blocks));
}

async function makeTempUser(handle = 'twuser') {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'lca-tw-'));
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

test('pure JS async .tar.gz parser extracts PAX long paths, strips prefix, blocks symlinks/traversal/cards', async (t) => {
  const { tmpBase, userCtx } = await makeTempUser();
  t.after(() => fs.rm(tmpBase, { recursive: true, force: true }));

  // Pre-create user card file to prove TW pull NEVER touches cards/
  const userCardFile = path.join(userCtx.cardsRoot, 'my_card', 'src', 'keep.md');
  await fs.mkdir(path.dirname(userCardFile), { recursive: true });
  await fs.writeFile(userCardFile, 'USER_CARD_SAFE', 'utf8');

  const longSkillPath =
    'TavernWeave-main/.agents/skills/consult-tavernweave-library/references/very-long-directory-segment-for-pax-verification/guide-deep-file.md';

  const tarGz = await buildTestTarGz([
    {
      path: 'TavernWeave-main/AGENTS.md',
      content: '<!-- tavernweave-host-front-door:begin version=3.3.2 -->\n## TW v3.3.2\n<!-- tavernweave-host-front-door:end -->\n',
    },
    {
      path: 'TavernWeave-main/.agents/skills/sillytavern-card-pipeline/SKILL.md',
      content: '# Card Pipeline Skill\n',
    },
    {
      path: 'TavernWeave-main/.agents/skills/sillytavern-card-pipeline/scripts/tw_card.py',
      content: 'print("ok")\n',
    },
    {
      path: longSkillPath,
      content: 'LONG_PAX_CONTENT_OK',
    },
    {
      path: 'TavernWeave-main/../../escape.txt',
      content: 'SHOULD_BE_IGNORED',
    },
    {
      path: 'TavernWeave-main/cards/my_card/src/keep.md',
      content: 'OVERWRITE_ATTEMPT',
    },
    {
      path: 'TavernWeave-main/.agents/skills/evil-link/SKILL.md',
      content: '',
      typeFlag: '2', // symlink must be skipped
    },
  ]);

  const res = await pullOrDirectUpdateTw(userCtx, { tarballBuffer: tarGz });
  assert.equal(res.ok, true);
  assert.equal(res.version, '3.3.2');
  assert.equal(res.status.installed, true);
  assert.equal(res.status.hasTwCardPy, true);
  assert.equal(res.status.skillCount, 1);

  // PAX long path extracted intact
  const longDest = path.join(
    userCtx.twWorkspaceDir,
    '.agents/skills/consult-tavernweave-library/references/very-long-directory-segment-for-pax-verification/guide-deep-file.md',
  );
  assert.equal(await fs.readFile(longDest, 'utf8'), 'LONG_PAX_CONTENT_OK');

  // Symlink & traversal & cards overwrite all blocked
  assert.equal(await fs.readFile(userCardFile, 'utf8'), 'USER_CARD_SAFE');
  await assert.rejects(() => fs.access(path.join(userCtx.twWorkspaceDir, '.agents/skills/evil-link/SKILL.md')));
  await assert.rejects(() => fs.access(path.join(tmpBase, 'escape.txt')));
});

test('mergeAgentsMdPreservingUserContent replaces only TW marker block and keeps custom user rules', () => {
  const existing = [
    '# My Top Note',
    '<!-- tavernweave-host-front-door:begin version=3.3.0 -->',
    'OLD TW RULES',
    '<!-- tavernweave-host-front-door:end -->',
    '',
    '## My Custom Card Style',
    'Keep this section untouched!',
  ].join('\n');

  const incoming = [
    '<!-- tavernweave-host-front-door:begin version=3.4.0 -->',
    'NEW TW RULES v3.4.0',
    '<!-- tavernweave-host-front-door:end -->',
  ].join('\n');

  const merged = mergeAgentsMdPreservingUserContent(existing, incoming);
  assert.ok(merged.includes('# My Top Note'));
  assert.ok(merged.includes('NEW TW RULES v3.4.0'));
  assert.ok(!merged.includes('OLD TW RULES'));
  assert.ok(merged.includes('Keep this section untouched!'));
});

test('Track 1 direct update preserves custom AGENTS.md, backs up, auto-rolls back on failed self-check, and supports manual rollback', async (t) => {
  const { tmpBase, userCtx } = await makeTempUser('rollbackuser');
  t.after(() => fs.rm(tmpBase, { recursive: true, force: true }));

  const v1TarGz = await buildTestTarGz([
    {
      path: 'TavernWeave-main/AGENTS.md',
      content: '<!-- tavernweave-host-front-door:begin version=3.3.1 -->\nV1_RULES\n<!-- tavernweave-host-front-door:end -->\n',
    },
    {
      path: 'TavernWeave-main/.agents/skills/sillytavern-card-pipeline/SKILL.md',
      content: '# v1\n',
    },
    {
      path: 'TavernWeave-main/.agents/skills/sillytavern-card-pipeline/scripts/tw_card.py',
      content: 'print("v1")\n',
    },
  ]);

  await pullOrDirectUpdateTw(userCtx, { tarballBuffer: v1TarGz });

  // Append user custom section to AGENTS.md
  const agentsPath = path.join(userCtx.twWorkspaceDir, 'AGENTS.md');
  const v1WithCustom = `${await fs.readFile(agentsPath, 'utf8')}\n## MY_PRIVATE_NOTE\nDO_NOT_LOSE\n`;
  await fs.writeFile(agentsPath, v1WithCustom, 'utf8');

  const v2TarGz = await buildTestTarGz([
    {
      path: 'TavernWeave-main/AGENTS.md',
      content: '<!-- tavernweave-host-front-door:begin version=3.4.0 -->\nV2_RULES\n<!-- tavernweave-host-front-door:end -->\n',
    },
    {
      path: 'TavernWeave-main/.agents/skills/sillytavern-card-pipeline/SKILL.md',
      content: '# v2\n',
    },
    {
      path: 'TavernWeave-main/.agents/skills/sillytavern-card-pipeline/scripts/tw_card.py',
      content: 'print("v2")\n',
    },
  ]);

  // Simulate self-check failure -> must automatically roll back to v1!
  await assert.rejects(
    () => pullOrDirectUpdateTw(userCtx, { tarballBuffer: v2TarGz, simulateSelfCheckFail: true }),
    (err) => err.code === 'TW_SELF_CHECK_FAILED' && err.details?.rolledBack === true,
  );
  const afterFailText = await fs.readFile(agentsPath, 'utf8');
  assert.ok(afterFailText.includes('V1_RULES'));
  assert.ok(afterFailText.includes('DO_NOT_LOSE'));

  // Successful v2 update preserves custom note and creates backup
  const okUpdate = await pullOrDirectUpdateTw(userCtx, { tarballBuffer: v2TarGz });
  assert.equal(okUpdate.version, '3.4.0');
  assert.equal(okUpdate.backupCreated, true);
  const afterV2Text = await fs.readFile(agentsPath, 'utf8');
  assert.ok(afterV2Text.includes('V2_RULES'));
  assert.ok(afterV2Text.includes('DO_NOT_LOSE'));

  // Manual rollback restores v1
  const rb = await rollbackTwFromBackup(userCtx);
  assert.equal(rb.ok, true);
  assert.equal(rb.status.frontDoorVersion, '3.3.1');
});

test('Track 2 smart update stages to isolated tw-staging without touching tw-workspace until applied', async (t) => {
  const { tmpBase, userCtx } = await makeTempUser('smartuser');
  t.after(() => fs.rm(tmpBase, { recursive: true, force: true }));

  const v1TarGz = await buildTestTarGz([
    {
      path: 'TavernWeave-main/AGENTS.md',
      content: '<!-- tavernweave-host-front-door:begin version=3.3.1 -->\nV1\n<!-- tavernweave-host-front-door:end -->\n',
    },
    {
      path: 'TavernWeave-main/.agents/skills/core/SKILL.md',
      content: '# v1\n',
    },
  ]);
  await pullOrDirectUpdateTw(userCtx, { tarballBuffer: v1TarGz });

  const v2TarGz = await buildTestTarGz([
    {
      path: 'TavernWeave-main/AGENTS.md',
      content: '<!-- tavernweave-host-front-door:begin version=3.5.0 -->\nV2\n<!-- tavernweave-host-front-door:end -->\n',
    },
    {
      path: 'TavernWeave-main/.agents/skills/core/SKILL.md',
      content: '# v2 updated\n',
    },
    {
      path: 'TavernWeave-main/.agents/skills/new-skill/SKILL.md',
      content: '# brand new skill\n',
    },
  ]);

  const staged = await stageTwSmartUpdate(userCtx, { tarballBuffer: v2TarGz });
  assert.equal(staged.ok, true);
  assert.equal(staged.currentVersion, '3.3.1');
  assert.equal(staged.incomingVersion, '3.5.0');
  assert.ok(staged.summary.addedCount >= 1);
  assert.ok(staged.summary.modifiedCount >= 1);

  // Active tw-workspace must still be v3.3.1 before apply!
  const beforeApplyStatus = await getTwStatus(userCtx);
  assert.equal(beforeApplyStatus.frontDoorVersion, '3.3.1');
  assert.equal(beforeApplyStatus.stagingAvailable, true);

  // Promote staged update
  const applied = await applyStagedTwUpdate(userCtx);
  assert.equal(applied.ok, true);
  assert.equal(applied.version, '3.5.0');
  assert.equal(applied.status.stagingAvailable, false);
  assert.equal(applied.status.skillCount, 2);
});

test('parseTarBuffer handles empty or truncated gracefully', () => {
  assert.deepEqual(parseTarBuffer(Buffer.alloc(1024, 0)), []);
});
