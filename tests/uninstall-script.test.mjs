import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { enableServerPlugin } from '../scripts/enable-server-plugin.mjs';
import { executeUninstall, planUninstall } from '../scripts/uninstall.mjs';

async function exists(p) {
  try {
    await fs.lstat(p);
    return true;
  } catch {
    return false;
  }
}

async function createFakeValidPlugin(extDir) {
  await fs.mkdir(path.join(extDir, 'server'), { recursive: true });
  await fs.mkdir(path.join(extDir, 'shared'), { recursive: true });
  await fs.writeFile(
    path.join(extDir, 'manifest.json'),
    JSON.stringify({
      display_name: '本地Agent写卡器 (Local Card Agent)',
      js: 'index.js',
    }),
    'utf8',
  );
  await fs.writeFile(path.join(extDir, 'server', 'index.mjs'), 'export const info = {};\n', 'utf8');
  await fs.writeFile(path.join(extDir, 'server', 'index.js'), 'export { info } from "./index.mjs";\n', 'utf8');
  await fs.writeFile(path.join(extDir, 'shared', 'tool-protocol.js'), 'export const X = 1;\n', 'utf8');
}

async function createFakeStInstance(baseDir) {
  const stRoot = path.join(baseDir, 'SillyTavern');
  await fs.mkdir(path.join(stRoot, 'plugins', 'other-plugin'), { recursive: true });
  await fs.writeFile(path.join(stRoot, 'plugins', 'other-plugin', 'index.js'), '// other plugin\n', 'utf8');
  await fs.writeFile(path.join(stRoot, 'config.yaml'), 'port: 8000\nenableServerPlugins: false\n', 'utf8');

  // Create two users: alice and bob
  for (const handle of ['alice', 'bob']) {
    const userRoot = path.join(stRoot, 'data', handle);
    await fs.mkdir(path.join(userRoot, 'characters'), { recursive: true });
    await fs.mkdir(path.join(userRoot, 'worlds'), { recursive: true });
    await fs.mkdir(path.join(userRoot, 'chats'), { recursive: true });
    await fs.mkdir(path.join(userRoot, 'extensions', 'unrelated-ext'), { recursive: true });
    await fs.mkdir(path.join(userRoot, 'local-card-agent', 'cards', '_sandbox', '.sessions'), { recursive: true });
    await fs.mkdir(path.join(userRoot, 'local-card-agent', 'tw-workspace'), { recursive: true });

    // Precious SillyTavern user data that MUST NEVER be touched
    await fs.writeFile(path.join(userRoot, 'characters', 'hero.png'), 'PNG_DATA', 'utf8');
    await fs.writeFile(path.join(userRoot, 'worlds', 'lore.json'), '{"entries":{}}', 'utf8');
    await fs.writeFile(path.join(userRoot, 'chats', 'chat1.jsonl'), '{}\n', 'utf8');
    await fs.writeFile(path.join(userRoot, 'secrets.json'), '{"api_key":"keep-me"}', 'utf8');
    await fs.writeFile(
      path.join(userRoot, 'extensions', 'unrelated-ext', 'manifest.json'),
      JSON.stringify({ display_name: 'Unrelated Ext', js: 'index.js' }),
      'utf8',
    );
    await fs.writeFile(
      path.join(userRoot, 'local-card-agent', 'cards', '_sandbox', 'src.txt'),
      'workspace file',
      'utf8',
    );
    await fs.writeFile(
      path.join(userRoot, 'settings.json'),
      JSON.stringify({
        power_user: { theme: 'dark' },
        extension_settings: {
          'local-card-agent': { channel: 'st', maxSteps: 25 },
          'other-ext': { enabled: true },
        },
      }, null, 2),
      'utf8',
    );
  }

  // Install verified local-card-agent extension for alice + enable Server Plugin shim
  const aliceExt = path.join(stRoot, 'data', 'alice', 'extensions', 'local-card-agent');
  await createFakeValidPlugin(aliceExt);
  await enableServerPlugin({ stRoot });

  return stRoot;
}

test('uninstall rejects non-ST directory to prevent accidental deletion', async (t) => {
  const randomDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lca-not-st-'));
  t.after(() => fs.rm(randomDir, { recursive: true, force: true }));

  await assert.rejects(
    () => planUninstall({ stRoot: randomDir }),
    /不像是有效的 SillyTavern 根目录/,
  );
});

test('dry-run lists every footprint without modifying disk, then full uninstall cleans cleanly with zero collateral damage', async (t) => {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'lca-uninst-full-'));
  t.after(() => fs.rm(tmpBase, { recursive: true, force: true }));
  const stRoot = await createFakeStInstance(tmpBase);

  // 1. Dry-run must leave everything intact
  const dry = await executeUninstall({ stRoot, dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.plan.serverPluginShims.length, 1);
  assert.equal(dry.plan.extensionDirs.length, 1);
  assert.equal(dry.plan.workspaceDirs.length, 2);
  assert.equal(dry.plan.settingsJsonTargets.length, 2);
  assert.equal(await exists(path.join(stRoot, 'plugins', 'local-card-agent', 'index.mjs')), true);

  // 2. Full uninstall
  const res = await executeUninstall({ stRoot, dryRun: false });
  assert.equal(res.removedShims.length, 1);
  assert.equal(res.removedExtensions.length, 1);
  assert.equal(res.removedWorkspaces.length, 2);
  assert.equal(res.cleanedSettingsFiles.length, 2);

  // Verify plugin footprints are completely gone
  assert.equal(await exists(path.join(stRoot, 'plugins', 'local-card-agent')), false);
  assert.equal(await exists(path.join(stRoot, 'data', 'alice', 'extensions', 'local-card-agent')), false);
  assert.equal(await exists(path.join(stRoot, 'data', 'alice', 'local-card-agent')), false);
  assert.equal(await exists(path.join(stRoot, 'data', 'bob', 'local-card-agent')), false);

  // Verify ZERO collateral damage to SillyTavern host, other plugins, other extensions, characters, worlds, chats, secrets
  assert.equal(await exists(path.join(stRoot, 'plugins', 'other-plugin', 'index.js')), true);
  assert.equal(await exists(path.join(stRoot, 'data', 'alice', 'extensions', 'unrelated-ext', 'manifest.json')), true);
  assert.equal(await exists(path.join(stRoot, 'data', 'alice', 'characters', 'hero.png')), true);
  assert.equal(await exists(path.join(stRoot, 'data', 'alice', 'worlds', 'lore.json')), true);
  assert.equal(await exists(path.join(stRoot, 'data', 'alice', 'chats', 'chat1.jsonl')), true);
  assert.equal(await exists(path.join(stRoot, 'data', 'alice', 'secrets.json')), true);

  // Verify config.yaml was NOT forcibly mutated back to false (other-plugin may rely on it)
  const cfg = await fs.readFile(path.join(stRoot, 'config.yaml'), 'utf8');
  assert.ok(cfg.includes('enableServerPlugins: true'));

  // Verify settings.json surgically removed ONLY extension_settings['local-card-agent']
  const aliceSettings = JSON.parse(await fs.readFile(path.join(stRoot, 'data', 'alice', 'settings.json'), 'utf8'));
  assert.equal(aliceSettings.power_user.theme, 'dark');
  assert.equal(aliceSettings.extension_settings['other-ext'].enabled, true);
  assert.equal(aliceSettings.extension_settings['local-card-agent'], undefined);
});

test('uninstall respects --keep-workspaces, --user filter, symlink protection, and non-generated shim guard', async (t) => {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'lca-uninst-guards-'));
  t.after(() => fs.rm(tmpBase, { recursive: true, force: true }));
  const stRoot = await createFakeStInstance(tmpBase);

  // External dev repo symlinked into global third-party folder — MUST unlink symlink ONLY, never delete external repo!
  const externalRepo = path.join(tmpBase, 'my-dev-repo');
  await createFakeValidPlugin(externalRepo);
  const globalThirdParty = path.join(stRoot, 'public', 'scripts', 'extensions', 'third-party');
  await fs.mkdir(globalThirdParty, { recursive: true });
  const symlinkExt = path.join(globalThirdParty, 'local-card-agent');
  await fs.symlink(externalRepo, symlinkExt);

  // Replace shim with hand-written file (no SHIM_HEADER) -> must skip with warning
  const shimPath = path.join(stRoot, 'plugins', 'local-card-agent', 'index.mjs');
  await fs.writeFile(shimPath, '// custom user server plugin\nexport default {};\n', 'utf8');

  // Test --user alice --keep-workspaces first: bob must be untouched, alice workspace preserved
  const resAlice = await executeUninstall({ stRoot, userHandle: 'alice', keepWorkspaces: true });
  assert.equal(resAlice.removedExtensions.length, 1);
  assert.equal(resAlice.removedWorkspaces.length, 0);
  assert.equal(await exists(path.join(stRoot, 'data', 'alice', 'local-card-agent', 'cards', '_sandbox', 'src.txt')), true);
  assert.equal(await exists(path.join(stRoot, 'data', 'bob', 'local-card-agent', 'cards', '_sandbox', 'src.txt')), true);

  // Now run full uninstall: symlink removed, external dev repo STILL INTACT, hand-written shim SKIPPED
  const resFull = await executeUninstall({ stRoot });
  assert.equal(await exists(symlinkExt), false);
  assert.equal(await exists(path.join(externalRepo, 'manifest.json')), true, 'External symlink target MUST remain intact');
  assert.equal(await exists(shimPath), true, 'Hand-written non-shim file MUST NOT be deleted');
  assert.ok(resFull.skippedWarnings.some((w) => w.includes('自动生成签章')));
});
