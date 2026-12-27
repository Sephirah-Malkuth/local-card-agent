import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildStGeneratePayload,
  refreshStCachesAfterApply,
} from '../client/st-bridge.js';
import {
  applyCardToSt,
  createBlankCardWorkspace,
} from '../server/card-library.mjs';
import { resolveUserContext } from '../server/user-workspace.mjs';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

function withMockST(t, oaiSettings, extraCtx = {}) {
  const prevST = globalThis.SillyTavern;
  t.after(() => {
    if (prevST === undefined) delete globalThis.SillyTavern;
    else globalThis.SillyTavern = prevST;
  });
  globalThis.SillyTavern = {
    getContext: () => ({
      mainApi: 'openai',
      getRequestHeaders: () => ({ 'X-CSRF-Token': 'csrf-compat-test' }),
      chatCompletionSettings: oaiSettings,
      ...extraCtx,
    }),
  };
}

test('ST v1.20.1 include_reasoning contract: explicit reasoning_effort, show_thoughts passthrough, and AUTO fidelity', (t) => {
  // Case 1: AUTO (empty reasoningEffort) + oai.show_thoughts === false -> include_reasoning: false (matches ST openai.js L2858)
  withMockST(t, {
    chat_completion_source: 'claude',
    claude_model: 'claude-opus-4-7',
    show_thoughts: false,
    use_sysprompt: true,
  });
  const autoFalse = buildStGeneratePayload([{ role: 'user', content: 'hi' }], {});
  assert.equal(autoFalse.include_reasoning, false);
  assert.equal(autoFalse.show_thoughts, false);
  assert.equal(autoFalse.use_sysprompt, true);
  assert.equal(Object.prototype.hasOwnProperty.call(autoFalse, 'reasoning_effort'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(autoFalse, 'thinking'), false);

  // Case 2: AUTO + oai.show_thoughts === true -> include_reasoning: true
  withMockST(t, {
    chat_completion_source: 'makersuite',
    google_model: 'gemini-2.5-pro',
    show_thoughts: true,
    use_sysprompt: true,
  });
  const autoTrue = buildStGeneratePayload([{ role: 'user', content: 'hi' }], { reasoningEffort: '' });
  assert.equal(autoTrue.include_reasoning, true);
  assert.equal(autoTrue.show_thoughts, true);
  assert.equal(autoTrue.use_sysprompt, true);

  // Case 3: Explicit non-empty reasoningEffort overrides oai.show_thoughts === false -> include_reasoning: true
  withMockST(t, {
    chat_completion_source: 'deepseek',
    deepseek_model: 'deepseek-reasoner',
    show_thoughts: false,
  });
  const explicitOverride = buildStGeneratePayload([{ role: 'user', content: 'hi' }], {
    reasoningEffort: 'high',
  });
  assert.equal(explicitOverride.reasoning_effort, 'high');
  assert.equal(explicitOverride.include_reasoning, true);
  assert.equal(explicitOverride.show_thoughts, false);

  // Case 4: Explicit non-empty reasoningEffort when oai.show_thoughts is undefined -> include_reasoning: true
  withMockST(t, {
    chat_completion_source: 'claude',
    claude_model: 'claude-sonnet-4-5',
  });
  const explicitNoFlag = buildStGeneratePayload([{ role: 'user', content: 'hi' }], {
    reasoningEffort: 'medium',
  });
  assert.equal(explicitNoFlag.include_reasoning, true);
  assert.equal(Object.prototype.hasOwnProperty.call(explicitNoFlag, 'show_thoughts'), false);

  // Case 5: AUTO + oai.show_thoughts undefined -> neither field emitted
  const autoUndefined = buildStGeneratePayload([{ role: 'user', content: 'hi' }], {});
  assert.equal(Object.prototype.hasOwnProperty.call(autoUndefined, 'include_reasoning'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(autoUndefined, 'show_thoughts'), false);
});

test('ST v1.20.1 multi-source payload audit across claude / makersuite / vertexai / openai / custom', (t) => {
  const msg = [{ role: 'user', content: 'test card' }];

  // 1. claude: include_reasoning + reasoning_effort + thinking + use_sysprompt (legacy claude_use_sysprompt fallback), no sampling on 4.7+
  withMockST(t, {
    chat_completion_source: 'claude',
    claude_model: 'claude-opus-4-7',
    claude_use_sysprompt: true,
    show_thoughts: false,
  });
  const claudePayload = buildStGeneratePayload(msg, {
    temperature: 0.9,
    topP: 0.95,
    maxTokens: 4096,
    reasoningEffort: 'high',
  });
  assert.equal(claudePayload.chat_completion_source, 'claude');
  assert.equal(claudePayload.include_reasoning, true);
  assert.equal(claudePayload.reasoning_effort, 'high');
  assert.deepEqual(claudePayload.thinking, { type: 'enabled', budget_tokens: 3072 });
  assert.equal(claudePayload.use_sysprompt, true);
  assert.equal(claudePayload.claude_use_sysprompt, true);
  assert.equal(Object.prototype.hasOwnProperty.call(claudePayload, 'temperature'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(claudePayload, 'top_p'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(claudePayload, 'thinkingConfig'), false);

  // 2. makersuite: Gemini 2.5 Pro & Gemini 3 Pro
  withMockST(t, {
    chat_completion_source: 'makersuite',
    google_model: 'gemini-3-pro',
    use_makersuite_sysprompt: true,
    show_thoughts: false,
  });
  const msPayload = buildStGeneratePayload(msg, { reasoningEffort: 'high' });
  assert.equal(msPayload.chat_completion_source, 'makersuite');
  assert.equal(msPayload.include_reasoning, true);
  assert.equal(msPayload.reasoning_effort, 'high');
  assert.deepEqual(msPayload.thinkingConfig, { thinkingLevel: 'HIGH' });
  assert.equal(msPayload.use_sysprompt, true);
  assert.equal(Object.prototype.hasOwnProperty.call(msPayload, 'thinking'), false);

  // 3. vertexai: Gemini 2.5 Flash clamp (24576) + Vertex auth/region metadata passthrough
  withMockST(t, {
    chat_completion_source: 'vertexai',
    vertexai_model: 'gemini-2.5-flash',
    vertexai_auth_mode: 'express',
    vertexai_region: 'us-central1',
    vertexai_express_project_id: 'proj-123',
    use_sysprompt: true,
    show_thoughts: false,
  });
  const vxPayload = buildStGeneratePayload(msg, { reasoningEffort: 'max' });
  assert.equal(vxPayload.chat_completion_source, 'vertexai');
  assert.equal(vxPayload.include_reasoning, true);
  assert.equal(vxPayload.reasoning_effort, 'max');
  assert.deepEqual(vxPayload.thinkingConfig, { thinkingBudget: 24576 });
  assert.equal(vxPayload.use_sysprompt, true);
  assert.equal(vxPayload.vertexai_auth_mode, 'express');
  assert.equal(vxPayload.vertexai_region, 'us-central1');
  assert.equal(vxPayload.vertexai_express_project_id, 'proj-123');

  // 4. openai: reasoning_effort + include_reasoning, ZERO Anthropic/Gemini vendor fields
  withMockST(t, {
    chat_completion_source: 'openai',
    openai_model: 'o3',
    show_thoughts: false,
  });
  const oaiPayload = buildStGeneratePayload(msg, { reasoningEffort: 'xhigh' });
  assert.equal(oaiPayload.chat_completion_source, 'openai');
  assert.equal(oaiPayload.include_reasoning, true);
  assert.equal(oaiPayload.reasoning_effort, 'xhigh');
  assert.equal(Object.prototype.hasOwnProperty.call(oaiPayload, 'thinking'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(oaiPayload, 'thinkingConfig'), false);

  // 5. custom: custom_url + include_reasoning + zero forbidden main-chat pollution fields
  withMockST(t, {
    chat_completion_source: 'custom',
    custom_url: 'https://proxy.example.com/v1',
    custom_model: 'gpt-5',
    show_thoughts: true,
  });
  const customPayload = buildStGeneratePayload(msg, { reasoningEffort: 'medium' });
  assert.equal(customPayload.chat_completion_source, 'custom');
  assert.equal(customPayload.custom_url, 'https://proxy.example.com/v1');
  assert.equal(customPayload.include_reasoning, true);
  assert.equal(customPayload.reasoning_effort, 'medium');
  for (const forbidden of ['dryRun', 'type', 'tools', 'response_format']) {
    assert.equal(Object.prototype.hasOwnProperty.call(customPayload, forbidden), false);
  }
});

test('ST v1.20.1 refreshStCachesAfterApply busts stale worldInfoCache via /api/worldinfo/get + saveWorldInfo and keeps exact event signatures', async (t) => {
  const staleCache = new Map([
    ['HeroWorld', { entries: { '0': { uid: 0, content: 'STALE_OLD_LORE' } } }],
  ]);
  const freshDiskData = { entries: { '0': { uid: 0, content: 'FRESH_NEW_LORE_V2' } } };

  let getCharsCalled = 0;
  let updateWiListCalled = 0;
  let loadWiCalled = 0;
  let reloadEditorArgs = null;
  const emitted = [];
  const savedCalls = [];

  const mockCtx = {
    characters: [{ name: 'Hero', avatar: 'Hero.png' }],
    getRequestHeaders: () => ({ 'X-CSRF-Token': 'csrf-wb' }),
    getCharacters: async () => { getCharsCalled += 1; },
    updateWorldInfoList: async () => { updateWiListCalled += 1; },
    loadWorldInfo: async (name) => {
      loadWiCalled += 1;
      // Reproduces ST v1.20.1 world-info.js L2088: returns stale cached object!
      return staleCache.get(name) || null;
    },
    saveWorldInfo: async (name, data, immediately) => {
      savedCalls.push({ name, data, immediately });
      staleCache.set(name, data);
      await mockCtx.eventSource.emit(mockCtx.eventTypes.WORLDINFO_UPDATED, name, data);
    },
    reloadWorldInfoEditor: (name, loadIfNotSelected) => {
      reloadEditorArgs = { name, loadIfNotSelected };
    },
    eventTypes: {
      CHARACTER_EDITED: 'character_edited',
      WORLDINFO_UPDATED: 'worldinfo_updated',
    },
    eventSource: {
      emit: async (evt, ...args) => emitted.push({ evt, args }),
    },
  };

  withMockST(t, { chat_completion_source: 'openai' }, mockCtx);

  let fetchedEndpoint = '';
  const res = await refreshStCachesAfterApply({
    avatar: 'Hero.png',
    worldName: 'HeroWorld',
    fetchImpl: async (url, init) => {
      fetchedEndpoint = url;
      assert.equal(init.method, 'POST');
      assert.equal(JSON.parse(init.body).name, 'HeroWorld');
      return new Response(JSON.stringify(freshDiskData), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });

  assert.equal(getCharsCalled, 1);
  assert.equal(updateWiListCalled, 1);
  assert.equal(fetchedEndpoint, '/api/worldinfo/get');
  assert.equal(loadWiCalled, 0, 'Should bypass stale loadWorldInfo when saveWorldInfo succeeds');
  assert.equal(savedCalls.length, 1);
  assert.equal(savedCalls[0].immediately, true);
  assert.deepEqual(staleCache.get('HeroWorld'), freshDiskData, 'ST in-memory worldInfoCache MUST hold fresh data');
  assert.deepEqual(reloadEditorArgs, { name: 'HeroWorld', loadIfNotSelected: false });
  assert.equal(res.refreshedCharacters, true);
  assert.equal(res.refreshedWorldInfo, true);
  assert.equal(res.refreshedWorldInfoCache, true);

  // Verify exact ST v1.20.1 event signatures and ZERO duplicate WORLDINFO_UPDATED emissions
  const charEvents = emitted.filter((e) => e.evt === 'character_edited');
  const wiEvents = emitted.filter((e) => e.evt === 'worldinfo_updated');
  assert.equal(charEvents.length, 1);
  assert.deepEqual(charEvents[0].args, [{ detail: { id: 0, character: mockCtx.characters[0] } }]);
  assert.equal(wiEvents.length, 1, 'WORLDINFO_UPDATED must fire exactly once (not duplicated)');
  assert.deepEqual(wiEvents[0].args, ['HeroWorld', freshDiskData]);
});

test('ST v1.20.1 external worldbook 4-space serialization matches /api/worldinfo/edit with zero 409 hash drift', async (t) => {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'lca-st120-wb-hash-'));
  t.after(() => fs.rm(tmpBase, { recursive: true, force: true }));

  const userRoot = path.join(tmpBase, 'data', 'wb_user');
  const charsDir = path.join(userRoot, 'characters');
  const worldsDir = path.join(userRoot, 'worlds');
  await fs.mkdir(charsDir, { recursive: true });
  await fs.mkdir(worldsDir, { recursive: true });

  const userCtx = resolveUserContext({
    user: {
      profile: { handle: 'wb_user' },
      directories: { root: userRoot, characters: charsDir, worlds: worldsDir },
    },
  });

  await createBlankCardWorkspace(userCtx, {
    workspaceId: 'wb_hash_ws',
    name: 'SyncCheck',
    firstMes: 'Hello',
    worldName: 'SyncWorld',
  });
  // Add one worldbook entry so applyCardToSt writes worlds/SyncWorld.json
  const wbDir = path.join(userCtx.cardsRoot, 'wb_hash_ws', 'src', 'worldbook');
  await fs.mkdir(path.join(wbDir, 'entries'), { recursive: true });
  await fs.writeFile(path.join(wbDir, 'entries', '000-lore.md'), 'World lore content', 'utf8');
  await fs.writeFile(
    path.join(wbDir, 'meta.json'),
    JSON.stringify({
      name: 'SyncWorld',
      entries: [{
        file: 'worldbook/entries/000-lore.md',
        entry: { id: 0, keys: ['lore'], comment: 'Lore', enabled: true, constant: false, extensions: { position: 1 } },
      }],
    }, null, 2),
    'utf8',
  );

  const firstApply = await applyCardToSt(userCtx, 'wb_hash_ws');
  assert.equal(firstApply.ok, true);
  assert.equal(firstApply.worldUpdated, true);

  // Simulate ST v1.20.1 `saveWorldInfo(..., true)` -> `/api/worldinfo/edit` rewriting with JSON.stringify(data, null, 4)
  const worldPath = path.join(worldsDir, 'SyncWorld.json');
  const beforeText = await fs.readFile(worldPath, 'utf8');
  const stRewrittenText = JSON.stringify(JSON.parse(beforeText), null, 4);
  assert.equal(stRewrittenText, beforeText, 'st-sync worldbook output must match ST 4-space JSON byte-for-byte');
  await fs.writeFile(worldPath, stRewrittenText, 'utf8');

  // Subsequent apply MUST succeed without triggering a false-positive HTTP 409 ST_CONFLICT!
  const secondApply = await applyCardToSt(userCtx, 'wb_hash_ws');
  assert.equal(secondApply.ok, true);
  assert.equal(secondApply.action, 'in_place_update');
});

test('ST v1.20.1 CSS z-index layering, host style isolation, and 360px mobile overflow guards', async () => {
  const css = await fs.readFile(path.join(REPO_ROOT, 'style.css'), 'utf8');
  const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, '');

  const extractZ = (selector) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`${escaped}\\s*\\{[^}]*?z-index\\s*:\\s*(\\d+)`, 's');
    const m = re.exec(cssNoComments);
    assert.ok(m, `Expected z-index declaration for ${selector}`);
    return Number(m[1]);
  };

  const orbZ = extractZ('.lca-orb');
  const backdropZ = extractZ('.lca-backdrop');
  const shellZ = extractZ('.lca-shell');

  // ST v1.20.1 layers: topbar=3005/4005, swipe_left/dialogue_popup=9999, ui-front=10000, popper-modal=29999
  assert.equal(orbZ, 9990, '.lca-orb must stay at 9990 (above topbar 4005, below ST popups 9999)');
  assert.equal(backdropZ, 10010, '.lca-backdrop must be 10010 (above ST 9999/10000 chrome)');
  assert.equal(shellZ, 10011, '.lca-shell must be 10011 (above backdrop, safely below ST 29999 popper modals)');
  assert.ok(backdropZ > 10000 && shellZ > backdropZ && shellZ < 29999);

  // Redlines: zero :root, zero backdrop-filter
  assert.ok(!/:root\b/.test(cssNoComments));
  assert.ok(!/backdrop-filter\s*:/i.test(cssNoComments));

  // Host global bare-element collision defenses inside .lca-shell
  assert.ok(cssNoComments.includes('.lca-shell input[type="checkbox"]'));
  assert.ok(cssNoComments.includes('.lca-shell .lca-select'));
  assert.ok(cssNoComments.includes('.lca-shell code'));
  assert.ok(cssNoComments.includes('.lca-shell a'));

  // 360px narrow mobile guards
  assert.ok(cssNoComments.includes('@media (max-width: 420px)'));
  assert.ok(/\.lca-compact-trigger\s*\{[^}]*flex:\s*0\s+1\s+auto/s.test(cssNoComments));
  assert.ok(/\.lca-header-left\s*\{[^}]*min-width:\s*0/s.test(cssNoComments));
  assert.ok(/\.lca-scroll\s*\{[^}]*overflow-x:\s*hidden/s.test(cssNoComments));
});
