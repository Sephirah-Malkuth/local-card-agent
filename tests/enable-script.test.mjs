import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

import {
  detectExtensionDirs,
  enableServerPlugin,
  patchConfigYamlText,
} from '../scripts/enable-server-plugin.mjs';

const require = createRequire(import.meta.url);

async function setupFakeExt(extDir) {
  await fs.mkdir(path.join(extDir, 'server'), { recursive: true });
  await fs.writeFile(
    path.join(extDir, 'manifest.json'),
    JSON.stringify({ display_name: '本地Agent写卡器 (Local Card Agent)' }),
    'utf8',
  );
  await fs.writeFile(
    path.join(extDir, 'server', 'index.js'),
    "module.exports = { info: { id: 'local-card-agent' }, init: async () => {}, exit: async () => {} };\n",
    'utf8',
  );
}

test('patchConfigYamlText updates false->true, appends if absent, and is idempotent', () => {
  const sample = 'port: 8000\nenableServerPlugins: false # default\nlisten: false\n';
  const r1 = patchConfigYamlText(sample);
  assert.equal(r1.changed, true);
  assert.ok(r1.content.includes('enableServerPlugins: true # default'));

  const r2 = patchConfigYamlText(r1.content);
  assert.equal(r2.changed, false);

  const missing = 'port: 8000\n';
  const r3 = patchConfigYamlText(missing);
  assert.equal(r3.changed, true);
  assert.ok(r3.content.includes('enableServerPlugins: true'));
});

test('enableServerPlugin dual-path probes user data/*/extensions/ and creates working CJS shim + disable cleanup', async (t) => {
  const stRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'lca-st-root-'));
  t.after(() => fs.rm(stRoot, { recursive: true, force: true }));

  await fs.writeFile(path.join(stRoot, 'config.yaml'), 'port: 8000\nenableServerPlugins: false\n', 'utf8');
  const userExtDir = path.join(stRoot, 'data', 'default-user', 'extensions', 'local-card-agent');
  await setupFakeExt(userExtDir);

  const detected = await detectExtensionDirs(stRoot);
  assert.equal(detected.length, 1);
  assert.equal(detected[0].source, 'user:default-user');

  const enabled = await enableServerPlugin({ stRoot });
  assert.equal(enabled.action, 'enabled');
  assert.equal(enabled.configUpdated, true);

  // Verify shim actually loads the server module via CommonJS require
  const loaded = require(enabled.shimPath);
  assert.equal(loaded.info.id, 'local-card-agent');

  // Verify config.yaml backup & update
  const backup = await fs.readFile(path.join(stRoot, 'config.yaml.lca.bak'), 'utf8');
  assert.ok(backup.includes('enableServerPlugins: false'));
  const updatedConfig = await fs.readFile(path.join(stRoot, 'config.yaml'), 'utf8');
  assert.ok(updatedConfig.includes('enableServerPlugins: true'));

  // Verify --disable cleanly removes shim
  const disabled = await enableServerPlugin({ stRoot, disable: true });
  assert.equal(disabled.removed, true);
});

test('enableServerPlugin also probes public/scripts/extensions/third-party/ and prefers global when both exist', async (t) => {
  const stRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'lca-st-both-'));
  t.after(() => fs.rm(stRoot, { recursive: true, force: true }));

  await fs.writeFile(path.join(stRoot, 'config.yaml'), 'enableServerPlugins: true\n', 'utf8');
  const globalExtDir = path.join(stRoot, 'public', 'scripts', 'extensions', 'third-party', 'local-card-agent');
  const userExtDir = path.join(stRoot, 'data', 'alice', 'extensions', 'local-card-agent');
  await setupFakeExt(globalExtDir);
  await setupFakeExt(userExtDir);

  const detected = await detectExtensionDirs(stRoot);
  assert.equal(detected.length, 2);

  const enabled = await enableServerPlugin({ stRoot });
  assert.equal(enabled.extDir, globalExtDir);
  assert.equal(enabled.configUpdated, false);
});
