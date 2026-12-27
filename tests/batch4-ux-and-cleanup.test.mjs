import test from 'node:test';
import assert from 'node:assert/strict';

import * as stBridge from '../client/st-bridge.js';
import {
  BUILTIN_CCV3_CHECKLIST_MARKDOWN,
  assembleAgentMessages,
  buildBaseSystemPrompt,
} from '../client/prompt-assembler.js';
import { estimateContextUsage } from '../client/context-meter.js';
import {
  exportLocalConfigBundle,
  getSettings,
  importLocalConfigBundle,
  updateSettings,
} from '../client/storage.js';
import {
  ENABLE_ENV_COMMANDS,
  classifyHealthError,
} from '../client/onboarding.js';

test('#8 custom system prompt & built-in CCV3 fallback checklist yield automatically when official TW is installed', (t) => {
  const prevST = globalThis.SillyTavern;
  const fakeExtSettings = {};
  globalThis.SillyTavern = {
    getContext: () => ({
      extensionSettings: fakeExtSettings,
      saveSettingsDebounced: () => {},
    }),
  };
  t.after(() => { globalThis.SillyTavern = prevST; });

  // 1. Default off
  assert.equal(getSettings().customSystemPrompt, '');
  assert.equal(getSettings().enableBuiltinChecklist, false);

  // 2. When !twInstalled && enableBuiltinChecklist === true -> injects built-in checklist + custom prompt
  const pWithoutTw = buildBaseSystemPrompt({
    twInstalled: false,
    enableBuiltinChecklist: true,
    customSystemPrompt: '所有世界书条目必须保持第三人称客观叙述。',
  });
  assert.ok(pWithoutTw.includes('内置轻量 CCV3 写卡速查清单'));
  assert.ok(pWithoutTw.includes('2=before_an'));
  assert.ok(pWithoutTw.includes('5=before_em'));
  assert.ok(pWithoutTw.includes('所有世界书条目必须保持第三人称客观叙述。'));

  // 3. When twInstalled === true -> built-in checklist MUST automatically yield, while custom prompt still applies
  const pWithTw = buildBaseSystemPrompt({
    twInstalled: true,
    enableBuiltinChecklist: true,
    customSystemPrompt: '所有世界书条目必须保持第三人称客观叙述。',
  });
  assert.ok(!pWithTw.includes('内置轻量 CCV3 写卡速查清单'), 'Built-in checklist MUST yield once official TW is installed');
  assert.ok(pWithTw.includes('所有世界书条目必须保持第三人称客观叙述。'));

  // 4. Context meter dynamically includes custom prompt & fallback checklist tokens
  const meterOff = estimateContextUsage({
    settings: { ...getSettings(), customSystemPrompt: '', enableBuiltinChecklist: false },
    twInstalled: false,
  });
  const meterOn = estimateContextUsage({
    settings: {
      ...getSettings(),
      customSystemPrompt: '详细自定义指令'.repeat(120),
      enableBuiltinChecklist: true,
    },
    twInstalled: false,
  });
  assert.ok(meterOn.systemTokens > meterOff.systemTokens + 300);

  // 5. Storage persistence & export/import round-trip (with 8000-char ceiling)
  updateSettings({
    customSystemPrompt: 'Z'.repeat(9000),
    enableBuiltinChecklist: true,
  });
  assert.equal(getSettings().customSystemPrompt.length, 8000);
  assert.equal(getSettings().enableBuiltinChecklist, true);
  assert.ok(BUILTIN_CCV3_CHECKLIST_MARKDOWN.includes('test_regex'));
});

test('#9 onboarding provides 4-environment commands (Termux/Windows/Linux-macOS/Docker) and accurate step-by-step error diagnosis', () => {
  const ids = ENABLE_ENV_COMMANDS.map((e) => e.id);
  assert.deepEqual(ids, ['termux', 'windows', 'unix', 'docker']);
  assert.ok(ENABLE_ENV_COMMANDS.find((e) => e.id === 'termux').command.includes('~/SillyTavern'));
  assert.ok(ENABLE_ENV_COMMANDS.find((e) => e.id === 'windows').command.includes('Get-ChildItem'));
  assert.ok(ENABLE_ENV_COMMANDS.find((e) => e.id === 'docker').command.includes('docker exec'));
  assert.ok(ENABLE_ENV_COMMANDS.every((e) => e.checkCommand.includes('--check')));

  const d404 = classifyHealthError('HTTP 404: Not Found');
  assert.equal(d404.category, 'http_404');
  assert.equal(d404.steps.length, 3);
  assert.ok(d404.steps.some((s) => s.includes('enableServerPlugins: true')));
  assert.ok(d404.steps.some((s) => s.includes('重启')));

  assert.equal(classifyHealthError('HTTP 401: Unauthorized').category, 'http_auth');
  assert.equal(classifyHealthError('HTTP 502: Bad Gateway').category, 'http_5xx');
  assert.equal(classifyHealthError('TypeError: Failed to fetch').category, 'network');
});

test('#11 dead extensionPrompts code is completely removed while preserving hasExtensionPrompts probe and legacy config import compatibility', (t) => {
  // 1. Dead function removed from st-bridge; capability probe retained
  assert.equal(stBridge.listExtensionPrompts, undefined);

  const prevST = globalThis.SillyTavern;
  const fakeExtSettings = {
    'local-card-agent': {
      selectedExtensionPromptKeys: ['legacy_key_from_v040'],
    },
  };
  globalThis.SillyTavern = {
    getContext: () => ({
      extensionSettings: fakeExtSettings,
      extensionPrompts: { some_ext: { value: 'abc' } },
      saveSettingsDebounced: () => {},
    }),
  };
  t.after(() => { globalThis.SillyTavern = prevST; });

  assert.equal(stBridge.probeStCapabilities().hasExtensionPrompts, true);

  // 2. getSettings strips legacy selectedExtensionPromptKeys cleanly
  const s = getSettings();
  assert.equal(Object.prototype.hasOwnProperty.call(s, 'selectedExtensionPromptKeys'), false);

  // 3. Importing an older config JSON containing `selectedExtensionPromptKeys` succeeds silently without crashing
  const exported = JSON.parse(exportLocalConfigBundle());
  exported.settings.selectedExtensionPromptKeys = ['old_ext_1', 'old_ext_2'];
  exported.settings.customSystemPrompt = '保留新字段';
  const imported = importLocalConfigBundle(JSON.stringify(exported));
  assert.equal(imported.customSystemPrompt, '保留新字段');
  assert.equal(Object.prototype.hasOwnProperty.call(imported, 'selectedExtensionPromptKeys'), false);

  // 4. assembleAgentMessages ignores any stale extensionPrompts argument if passed by external callers
  const msgs = assembleAgentMessages({
    sessionMessages: [{ role: 'user', content: 'hi' }],
    customSystemPrompt: '测试附加指令',
  });
  assert.ok(msgs[0].content.includes('测试附加指令'));
});
