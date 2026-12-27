import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';

import * as serverEntry from '../server/index.mjs';
import { createMinimalPngBuffer, writeCardToPngBuffer } from '../server/png-card.mjs';
import { createCardLibraryView } from '../client/card-library-view.js';
import { createHomeView } from '../client/home-view.js';

import {
  CHANNEL_MODES,
  DEFAULT_WORKSPACE_ID,
  SUBAGENT_MODES,
  WINDOW_MODES,
} from '../shared/constants.js';
import {
  PROTOCOL_MARKERS,
  extractStreamingPreview,
  extractThinkingTags,
} from '../shared/tool-protocol.js';
import { createAgentRunner } from '../client/agent-runner.js';
import { createChatView } from '../client/chat-view.js';
import {
  buildContextRingSvgMarkup,
  estimateContextUsage,
  renderContextPopoverContent,
} from '../client/context-meter.js';
import { renderSafeMarkdownHtml } from '../client/chat/message-renderer.js';
import { extractSsePayloadDelta } from '../client/llm-dispatcher.js';
import { renderSettingsPanel } from '../client/settings-panel.js';
import { getSettings, getSubagentPoolDescriptors, updateSettings } from '../client/storage.js';
import {
  computeFloatingDimensions,
  createViewportController,
} from '../client/viewport.js';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

function createMockNode(tagName, ownerDoc) {
  const attrs = new Map();
  const listeners = new Map();
  const classes = new Set();
  const styleProps = new Map();
  const styleProxy = new Proxy({}, {
    get(_target, prop) {
      if (prop === 'setProperty') return (k, v) => styleProps.set(String(k), String(v));
      if (prop === 'getPropertyValue') return (k) => styleProps.get(String(k)) || '';
      return styleProps.get(String(prop)) || '';
    },
    set(_target, prop, val) {
      styleProps.set(String(prop), String(val));
      return true;
    },
  });

  const node = {
    tagName: String(tagName || 'DIV').toUpperCase(),
    nodeType: 1,
    ownerDocument: ownerDoc,
    parentNode: null,
    children: [],
    style: styleProxy,
    dataset: {},
    value: '',
    open: false,
    disabled: false,
    checked: false,
    title: '',
    scrollTop: 0,
    scrollHeight: 200,
    clientHeight: 200,
    _text: '',
    _html: '',
    classList: {
      add(...cls) { cls.forEach((c) => { if (c) classes.add(c); }); },
      remove(...cls) { cls.forEach((c) => classes.delete(c)); },
      toggle(c, force) {
        if (force === undefined) {
          if (classes.has(c)) { classes.delete(c); return false; }
          classes.add(c); return true;
        }
        if (force) classes.add(c);
        else classes.delete(c);
        return Boolean(force);
      },
      contains(c) { return classes.has(c); },
      toArray() { return [...classes]; },
    },
    get className() { return [...classes].join(' '); },
    set className(v) {
      classes.clear();
      String(v || '').split(/\s+/).filter(Boolean).forEach((c) => classes.add(c));
    },
    get textContent() {
      if (this.children.length === 0) return this._text;
      return this.children.map((c) => c.textContent).join('');
    },
    set textContent(v) {
      this.children = [];
      this._html = '';
      this._text = String(v ?? '');
    },
    get innerHTML() { return this._html || this.textContent; },
    set innerHTML(v) {
      this.children = [];
      this._text = '';
      this._html = String(v ?? '');
    },
    setAttribute(k, v) {
      attrs.set(String(k), String(v));
      if (k === 'class') this.className = v;
    },
    getAttribute(k) { return attrs.has(String(k)) ? attrs.get(String(k)) : null; },
    appendChild(child) {
      if (!child) return child;
      if (child.nodeType === 11) {
        const moved = child.children.slice();
        child.children = [];
        for (const item of moved) this.appendChild(item);
        return child;
      }
      if (child.parentNode && child.parentNode !== this) {
        const idx = child.parentNode.children.indexOf(child);
        if (idx >= 0) child.parentNode.children.splice(idx, 1);
      }
      child.parentNode = this;
      this.children.push(child);
      return child;
    },
    append(...items) {
      for (const it of items) {
        if (typeof it === 'string') {
          const tn = { nodeType: 3, textContent: it, parentNode: this, children: [] };
          this.children.push(tn);
        } else if (it) {
          this.appendChild(it);
        }
      }
    },
    replaceChildren(...items) {
      this.children = [];
      this._text = '';
      this._html = '';
      this.append(...items);
    },
    replaceWith(next) {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) {
        next.parentNode = this.parentNode;
        this.parentNode.children.splice(idx, 1, next);
        this.parentNode = null;
      }
    },
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
    },
    contains(other) {
      if (other === this) return true;
      for (const ch of this.children) {
        if (ch.contains?.(other)) return true;
      }
      return false;
    },
    focus() {},
    getBoundingClientRect() {
      return { left: 20, top: 40, width: 318, height: 390 };
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    async dispatchEvent(type, extra = {}) {
      const evt = {
        type,
        target: this,
        preventDefault() {},
        stopPropagation() {},
        ...extra,
      };
      for (const fn of [...(listeners.get(type) || [])]) {
        await fn(evt);
      }
    },
    click() { return this.dispatchEvent('click'); },
    matches(selector) {
      const parts = String(selector).split(',').map((s) => s.trim()).filter(Boolean);
      return parts.some((sel) => {
        if (sel.startsWith('.')) return classes.has(sel.slice(1));
        return this.tagName === sel.toUpperCase();
      });
    },
    querySelectorAll(selector) {
      const out = [];
      const walk = (n) => {
        for (const ch of (n.children || [])) {
          if (ch.nodeType === 1) {
            if (ch.matches(selector)) out.push(ch);
            walk(ch);
          }
        }
      };
      walk(this);
      return out;
    },
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    },
  };
  return node;
}

function createMockDoc() {
  const docListeners = new Map();
  const doc = {
    body: null,
    createElement(tag) { return createMockNode(tag, doc); },
    createDocumentFragment() {
      return {
        nodeType: 11,
        children: [],
        appendChild(c) { this.children.push(c); return c; },
        append(...items) { items.forEach((it) => { if (it) this.children.push(it); }); },
      };
    },
    createTextNode(txt) { return { nodeType: 3, textContent: String(txt ?? ''), children: [] }; },
    addEventListener(t, fn) {
      if (!docListeners.has(t)) docListeners.set(t, new Set());
      docListeners.get(t).add(fn);
    },
    removeEventListener(t, fn) { docListeners.get(t)?.delete(fn); },
  };
  doc.body = createMockNode('body', doc);
  return doc;
}

test('CSS host isolation locks textarea/input/select contrast in light & dark themes, strips fullscreen shadow, and shrinks floating window on mobile', async () => {
  const css = await fs.readFile(path.join(REPO_ROOT, 'style.css'), 'utf8');
  const cssClean = css.replace(/\/\*[\s\S]*?\*\//g, '');

  // Redlines intact
  assert.ok(!/:root\b/.test(cssClean));
  assert.ok(!/backdrop-filter\s*:/i.test(cssClean));

  // Composer textarea & form controls strictly isolated from ST dark-skin globals
  assert.ok(cssClean.includes('.lca-shell textarea.lca-composer-input'));
  assert.ok(
    /\.lca-shell textarea\.lca-composer-input[\s\S]*?background-color:\s*transparent\s*!important[\s\S]*?color:\s*var\(--lca-text\)\s*!important[\s\S]*?caret-color:\s*var\(--lca-text\)\s*!important/i.test(cssClean),
    'Composer textarea MUST force transparent background + theme text & caret color with !important',
  );
  assert.ok(cssClean.includes('.lca-shell textarea.lca-code-editor'));
  assert.ok(cssClean.includes('.lca-shell input.lca-input'));
  assert.ok(cssClean.includes('.lca-shell textarea.lca-composer-input::placeholder'));
  assert.ok(/\.lca-shell \.lca-double-composer-inner[\s\S]*?background-color:\s*var\(--lca-bg\)\s*!important/i.test(cssClean));

  // Performance guards: no wasted fullscreen shadow + layout containment on scroll panes
  assert.ok(/\.lca-shell\.mode-fullscreen\s*\{[^}]*box-shadow:\s*none/s.test(cssClean));
  assert.ok(/\.lca-messages\s*\{[^}]*contain:\s*layout style/s.test(cssClean));
  assert.ok(/\.lca-scroll\s*\{[^}]*contain:\s*layout style/s.test(cssClean));

  // Compact mobile floating window rule exists & actually shrinks below viewport
  assert.ok(/@media\s*\(max-width:\s*639px\)\s*\{[\s\S]*?\.lca-shell\.mode-floating[\s\S]*?width:\s*min\(318px/s.test(cssClean));
  assert.ok(cssClean.includes('.lca-live-status'));
  assert.ok(cssClean.includes('.lca-thinking-pill'));

  // Unified terminology: zero stray "浮板" in client UI code
  const uiFiles = [
    'client/workbench.js',
    'client/viewport.js',
    'client/settings/dom-helpers.js',
    'client/settings/agent-ui-storage-pages.js',
  ];
  for (const rel of uiFiles) {
    const src = await fs.readFile(path.join(REPO_ROOT, rel), 'utf8');
    assert.ok(!src.includes('浮板'), `${rel} must use "浮窗" rather than "浮板"`);
  }
});

test('Mobile 360x650 floating window stays genuinely compact (no fullscreen fallback) and viewport sync deduplicates redundant layout writes', (t) => {
  const prevVV = globalThis.visualViewport;
  const prevInnerW = globalThis.innerWidth;
  const prevInnerH = globalThis.innerHeight;
  const prevRAF = globalThis.requestAnimationFrame;
  const prevCAF = globalThis.cancelAnimationFrame;

  const vvListeners = new Map();
  const mockVV = {
    offsetLeft: 0,
    offsetTop: 0,
    width: 360,
    height: 650,
    addEventListener(type, fn) {
      if (!vvListeners.has(type)) vvListeners.set(type, new Set());
      vvListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { vvListeners.get(type)?.delete(fn); },
  };

  globalThis.visualViewport = mockVV;
  globalThis.innerWidth = 360;
  globalThis.innerHeight = 650;
  globalThis.requestAnimationFrame = (fn) => { fn(); return 1; };
  globalThis.cancelAnimationFrame = () => {};

  t.after(() => {
    globalThis.visualViewport = prevVV;
    globalThis.innerWidth = prevInnerW;
    globalThis.innerHeight = prevInnerH;
    globalThis.requestAnimationFrame = prevRAF;
    globalThis.cancelAnimationFrame = prevCAF;
  });

  // Compact floating dimensions on 360x650 mobile vs 1280x800 desktop
  const mobDims = computeFloatingDimensions({ width: 360, height: 650 }, false);
  assert.ok(mobDims.width <= 324 && mobDims.width >= 280, `Mobile floating width (${mobDims.width}) must be visibly shrunk`);
  assert.ok(mobDims.height <= 410 && mobDims.height >= 280, `Mobile floating height (${mobDims.height}) must be visibly shrunk`);
  const deskDims = computeFloatingDimensions({ width: 1280, height: 800 }, false);
  assert.equal(deskDims.width, 520);
  assert.equal(deskDims.height, 580);

  const doc = createMockDoc();
  const shell = doc.createElement('section');
  const header = doc.createElement('header');
  let setPropCount = 0;
  const origSetProp = shell.style.setProperty;
  shell.style.setProperty = (k, v) => {
    setPropCount += 1;
    origSetProp(k, v);
  };

  let viewportChangeCalls = 0;
  let lastMode = '';
  const ctrl = createViewportController(shell, header, {
    onViewportChange: ({ effectiveMode }) => {
      viewportChangeCalls += 1;
      lastMode = effectiveMode;
    },
  });

  // Switch to floating on 360px phone -> MUST stay mode-floating, NOT forced back to mode-fullscreen!
  ctrl.setMode(WINDOW_MODES.FLOATING);
  assert.equal(lastMode, WINDOW_MODES.FLOATING);
  assert.equal(shell.classList.contains('mode-floating'), true);
  assert.equal(shell.classList.contains('mode-fullscreen'), false);

  const floatLeft = parseInt(shell.style.getPropertyValue('--lca-float-left'), 10);
  const floatTop = parseInt(shell.style.getPropertyValue('--lca-float-top'), 10);
  assert.ok(floatLeft >= 8 && floatLeft <= 360 - 318, `Initial floatLeft (${floatLeft}) must be centered inside 360px screen`);
  assert.ok(floatTop >= 8 && floatTop <= 650 - 390, `Initial floatTop (${floatTop}) must stay inside 650px screen`);

  // Firing redundant identical visualViewport scroll events MUST trigger ZERO CSS property writes / callbacks
  const propWritesBefore = setPropCount;
  const callbacksBefore = viewportChangeCalls;
  for (let i = 0; i < 10; i += 1) {
    for (const fn of (vvListeners.get('scroll') || [])) fn();
  }
  assert.equal(setPropCount, propWritesBefore, 'Unchanged viewport scroll events must NOT rewrite CSS custom properties');
  assert.equal(viewportChangeCalls, callbacksBefore, 'Unchanged viewport scroll events must NOT spam onViewportChange');

  ctrl.destroy();
});

test('extractThinkingTags, extractStreamingPreview, and extractSsePayloadDelta surface live reasoning & in-progress tool metadata', () => {
  // 1. Streaming unclosed <think> tag
  const openThink = extractThinkingTags('<think>先分析角色卡结构\n查看世界书条目');
  assert.equal(openThink.isThinkingOpen, true);
  assert.equal(openThink.thinkingText, '先分析角色卡结构\n查看世界书条目');
  assert.equal(openThink.visibleText, '');

  // 2. Closed <think> + visible prose + streaming tool call block
  const streamText = [
    '<think>需要修改开场白</think>',
    '我先更新一下开场白文件。',
    PROTOCOL_MARKERS.TOOL_CALL_BEGIN,
    'name: edit_file',
    'path: src/first_mes.md',
    '<<<LCA_ARG:old_text>>>',
    '旧内容',
  ].join('\n');
  const preview = extractStreamingPreview(streamText);
  assert.equal(preview.inlineThinking, '需要修改开场白');
  assert.equal(preview.isInlineThinkingOpen, false);
  assert.equal(preview.visibleProse, '我先更新一下开场白文件。');
  assert.equal(preview.inToolBlock, true);
  assert.equal(preview.pendingToolName, 'edit_file');
  assert.equal(preview.pendingToolTarget, 'src/first_mes.md');
  assert.ok(preview.toolBlockChars > 20);

  // 3. OpenAI-compatible array content with thought part & Anthropic thinking content array
  const arrDelta = extractSsePayloadDelta({
    choices: [{
      delta: {
        content: [
          { thought: true, text: '推理一步' },
          { text: '正式回复' },
        ],
      },
    }],
  });
  assert.equal(arrDelta.reasoning, '推理一步');
  assert.equal(arrDelta.content, '正式回复');

  const anthFull = extractSsePayloadDelta({
    content: [
      { type: 'thinking', thinking: 'Claude思考' },
      { type: 'text', text: 'Claude结论' },
    ],
  });
  assert.equal(anthFull.reasoning, 'Claude思考');
  assert.equal(anthFull.content, 'Claude结论');
});

test('Live chat streams reasoning, tool progress, status heartbeat, keeps bottom scroll on large burst updates, and persists reasoning after completion', async (t) => {
  const doc = createMockDoc();
  const fakeLs = new Map();
  const stExtSettings = {};

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevLs = globalThis.localStorage;
  const prevST = globalThis.SillyTavern;
  const prevRAF = globalThis.requestAnimationFrame;
  const prevCAF = globalThis.cancelAnimationFrame;

  globalThis.document = doc;
  globalThis.window = { innerWidth: 360, innerHeight: 650 };
  globalThis.localStorage = {
    getItem: (k) => (fakeLs.has(k) ? fakeLs.get(k) : null),
    setItem: (k, v) => fakeLs.set(k, String(v)),
    removeItem: (k) => fakeLs.delete(k),
  };
  let showdownCalls = 0;
  globalThis.SillyTavern = {
    getContext: () => ({
      mainApi: 'openai',
      extensionSettings: stExtSettings,
      saveSettingsDebounced: () => {},
      chatCompletionSettings: { chat_completion_source: 'openai', openai_model: 'gpt-4o', prompts: [] },
      chat: [],
      characters: [],
    }),
    libs: {
      showdown: {
        Converter: class {
          makeHtml(md) {
            showdownCalls += 1;
            return `<p>${md}</p>`;
          }
        },
      },
      DOMPurify: {
        sanitize: (h) => h,
      },
    },
  };
  globalThis.requestAnimationFrame = (fn) => { fn(); return 1; };
  globalThis.cancelAnimationFrame = () => {};

  t.after(() => {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.localStorage = prevLs;
    globalThis.SillyTavern = prevST;
    globalThis.requestAnimationFrame = prevRAF;
    globalThis.cancelAnimationFrame = prevCAF;
  });

  // Verify Markdown LRU cache eliminates redundant showdown+DOMPurify passes
  showdownCalls = 0;
  renderSafeMarkdownHtml('缓存测试段落 **bold**');
  renderSafeMarkdownHtml('缓存测试段落 **bold**');
  assert.equal(showdownCalls, 1, 'Repeated renders of identical history markdown must hit LRU cache');

  // Verify switching workspace automatically clears stale activeSessionId to avoid 404 errors
  updateSettings({ activeWorkspaceId: DEFAULT_WORKSPACE_ID, activeSessionId: 's_old_ws' });
  assert.equal(getSettings().activeSessionId, 's_old_ws');
  updateSettings({ activeWorkspaceId: 'card_9d0d12' });
  assert.equal(getSettings().activeSessionId, '', 'Switching activeWorkspaceId MUST clear stale activeSessionId');
  updateSettings({ activeWorkspaceId: 'card_9d0d12', activeSessionId: 's_new_ws' });
  assert.equal(getSettings().activeSessionId, 's_new_ws', 'Explicit activeSessionId in same patch is preserved');

  // End-to-end streaming test with native reasoning + tool call + burst height growth (simulating fake-streaming proxy)
  const pane = doc.createElement('div');
  doc.body.appendChild(pane);
  const session = {
    id: 's_live_stream',
    workspaceId: 'card_9d0d12',
    title: '写卡对话',
    messages: [],
    stepCount: 0,
    touchedFiles: [],
  };

  let turnCounter = 0;
  let sawLiveStatus = false;
  let sawLiveThinkingDuringRun = false;
  let sawLiveRunningTool = false;

  const runner = createAgentRunner({
    apiClient: {
      persistSessionStep: async (_ws, _sid, patch) => ({ session: { ...session, ...patch } }),
      executeTool: async (_ws, name) => {
        // While tool runs, verify live running pill & status bar are already in DOM!
        const runningStep = pane.querySelector('.lca-step-pill');
        if (runningStep && runningStep.textContent.includes(name)) {
          sawLiveRunningTool = true;
        }
        return { output: { entries: [{ path: 'src/card.json', type: 'file' }] }, durationMs: 12 };
      },
    },
    llmDispatcher: {
      runCompletion: async ({ onDelta, onReasoning }) => {
        turnCounter += 1;
        const msgEl = pane.querySelector('.lca-messages');
        if (pane.querySelector('.lca-live-status')) {
          sawLiveStatus = true;
        }
        if (turnCounter === 1) {
          onReasoning?.('第一步思考：先列出工作区文件', '第一步思考：先列出工作区文件');
          await new Promise((r) => setTimeout(r, 120));
          const thinkEl = pane.querySelector('.lca-thinking-pill');
          if (thinkEl && thinkEl.textContent.includes('第一步思考')) {
            sawLiveThinkingDuringRun = true;
          }
          // Simulate fake-streaming burst growing scrollHeight by +400px in a single chunk!
          const toolText = [
            PROTOCOL_MARKERS.TOOL_CALL_BEGIN,
            'name: list_files',
            'scope: card',
            PROTOCOL_MARKERS.TOOL_CALL_END,
            PROTOCOL_MARKERS.WAIT_TOOL_SENTINEL,
          ].join('\n');
          onDelta?.(toolText, toolText);
          msgEl.scrollHeight = 900;
          return { text: toolText, reasoning: '第一步思考：先列出工作区文件', abortedBySentinel: true };
        }
        const finalText = '已完成全部文件检查与优化！';
        onReasoning?.('第二步思考：总结结果', '第二步思考：总结结果');
        onDelta?.(finalText, finalText);
        // Simulate huge final response burst (+500px) — pre-mutation scroll sampling MUST keep user scrolled to bottom!
        await new Promise((r) => setTimeout(r, 130));
        msgEl.scrollHeight = 1400;
        return { text: finalText, reasoning: '第二步思考：总结结果', abortedBySentinel: false };
      },
    },
    getSettings,
    getActiveCustomProfile: () => null,
    getHealthSnapshot: () => ({ ok: true, twWorkspace: { installed: true } }),
    listPresetEntriesFn: () => [],
    inspectStContextFn: () => ({ available: true }),
  });

  const chatView = createChatView(pane, {
    apiClient: {
      getSession: async () => ({ session }),
      getCardDiffSummary: async () => ({ hasChanges: false }),
    },
    agentRunner: runner,
    getSettings,
    getHealth: () => ({ ok: true }),
  });

  await chatView.activate({ workspaceId: 'card_9d0d12', sessionId: 's_live_stream' });
  const msgEl = pane.querySelector('.lca-messages');
  msgEl.clientHeight = 300;
  msgEl.scrollHeight = 300;
  msgEl.scrollTop = 0;

  const ta = pane.querySelector('.lca-composer-input');
  ta.value = '帮我检查当前角色卡文件';
  await pane.querySelector('.lca-send-btn').click();

  assert.equal(sawLiveStatus, true, 'Live status heartbeat bar MUST appear immediately on turn start');
  assert.equal(sawLiveThinkingDuringRun, true, 'Live streaming reasoning pill MUST render during model execution');
  assert.equal(sawLiveRunningTool, true, 'Live tool step pill MUST appear in DOM while tool is executing');

  // After completion, live status bar is cleaned up, persisted reasoning pills & tool pills remain, and scrollTop followed to bottom!
  assert.equal(pane.querySelector('.lca-live-status'), null, 'Live status bar must be removed once turn finishes');
  const thinkingPills = pane.querySelectorAll('.lca-thinking-pill');
  assert.equal(thinkingPills.length, 2, 'Both turns reasoning must persist into rendered session history');
  assert.ok(thinkingPills[0].textContent.includes('第一步思考'));
  assert.ok(thinkingPills[1].textContent.includes('第二步思考'));
  assert.equal(pane.querySelectorAll('.lca-step-pill').length, 1);
  assert.equal(msgEl.scrollTop, msgEl.scrollHeight, 'Auto-scroll MUST track to bottom across large burst updates without requiring close/reopen');

  chatView.destroy();
});

test('Workbench reopen preserves mounted chat view instead of tearing down active view back to home, and mode button cycles to floating', async () => {
  const wbSrc = await fs.readFile(path.join(REPO_ROOT, 'client', 'workbench.js'), 'utf8');
  assert.ok(
    wbSrc.includes('if (hasMountedView && !preferredView && !needsOnboarding && activeView !== \'onboarding\')'),
    'workbench.open() must preserve mounted activeView when reopened without explicit preferredView',
  );
  assert.ok(
    wbSrc.includes('chatViewInstance?.onWorkbenchReopened?.()'),
    'workbench.open() must notify running chatViewInstance on reopen instead of destroying it',
  );
  assert.ok(
    wbSrc.includes('WINDOW_ICONS') && wbSrc.includes('showModeToast'),
    'workbench header mode button must update per-mode icon and display floating toast feedback',
  );
});

test('Context ring resets cleanly to 0 when outside an active session (Home / exited chat) even with selected presets', (t) => {
  const doc = createMockDoc();
  const prevDoc = globalThis.document;
  globalThis.document = doc;
  t.after(() => { globalThis.document = prevDoc; });

  const mockSettings = {
    selectedPresetPromptIds: ['jb1', 'jb2'],
    contextWindowAuto: true,
    contextWindowTokens: 128_000,
    permissionMode: 'workspace_auto',
    webSearch: { enabled: false },
    subagent: { mode: 'follow_main', pool: [] },
  };
  const mockPresets = [
    { identifier: 'jb1', content: 'A'.repeat(3000) },
    { identifier: 'jb2', content: 'B'.repeat(3000) },
  ];

  // 1. Exited session (hasActiveSession: false) + empty draft -> ring & totalTokens MUST be strictly 0!
  const idleUsage = estimateContextUsage({
    sessionMessages: [],
    lastUsage: { promptTokens: 5000, completionTokens: 1000, totalTokens: 6000 },
    modelId: 'gemini-3.8-flash',
    draftText: '',
    attachments: [],
    settings: mockSettings,
    presetEntries: mockPresets,
    hasActiveSession: false,
  });
  assert.equal(idleUsage.hasActiveSession, false);
  assert.equal(idleUsage.totalTokens, 0, 'Exited session ring reading must be 0 when draft is empty');
  assert.equal(idleUsage.ratio, 0);
  assert.equal(idleUsage.percent, 0);
  assert.ok(idleUsage.baselineTokens > 2000, 'Baseline tokens remain available for reference breakdown');

  // Zero-ratio SVG arc has stroke-dashoffset equal to full circumference (no lit blue arc)
  const svgMarkup = buildContextRingSvgMarkup(idleUsage.ratio, idleUsage.level);
  assert.ok(svgMarkup.includes('stroke-dasharray="47.12" stroke-dashoffset="47.12"'));

  // Popover clearly states not in session and sets progress bar width to 0%
  const pop = doc.createElement('div');
  renderContextPopoverContent(pop, idleUsage);
  assert.ok(pop.textContent.includes('未在会话中'));
  assert.ok(pop.textContent.includes('已退出会话'));
  assert.ok(pop.textContent.includes('0 /'));
  const bar = pop.querySelector('.lca-ctx-bar-fill');
  assert.equal(bar.style.width, '0%');

  // 2. Typing draft on Home counts ONLY the pending draft tokens without re-inflating with idle baseline
  const typingIdle = estimateContextUsage({
    sessionMessages: [],
    modelId: 'gemini-3.8-flash',
    draftText: '帮我写一张新角色卡',
    settings: mockSettings,
    presetEntries: mockPresets,
    hasActiveSession: false,
  });
  assert.ok(typingIdle.totalTokens > 0 && typingIdle.totalTokens < 50);

  // 3. Inside an active session (default hasActiveSession: true), full system + preset + history counts normally
  const activeUsage = estimateContextUsage({
    sessionMessages: [{ role: 'user', content: '你好' }],
    modelId: 'gemini-3.8-flash',
    settings: mockSettings,
    presetEntries: mockPresets,
    hasActiveSession: true,
  });
  assert.equal(activeUsage.hasActiveSession, true);
  assert.ok(activeUsage.totalTokens > activeUsage.baselineTokens);
});

test('Settings & full shell CSS defenses lock buttons, cards, folds, checkboxes, pre/code boxes, labels, and select options against ST dark-skin bleed', async () => {
  const css = await fs.readFile(path.join(REPO_ROOT, 'style.css'), 'utf8');
  const cssClean = css.replace(/\/\*[\s\S]*?\*\//g, '');

  assert.ok(!/:root\b/.test(cssClean));
  assert.ok(!/backdrop-filter\s*:/i.test(cssClean));

  const requiredLocks = [
    '.lca-shell button.lca-menu-item',
    '.lca-shell button.lca-btn',
    '.lca-shell button.lca-btn.is-primary',
    '.lca-shell button.lca-tab-btn',
    '.lca-shell label.lca-check-item',
    '.lca-shell details.lca-fold',
    '.lca-shell summary.lca-fold-summary',
    '.lca-shell pre.lca-code-box',
    '.lca-shell select option',
    '.lca-shell input[type="checkbox"]::before',
    '.lca-shell .lca-card',
  ];
  for (const sel of requiredLocks) {
    assert.ok(cssClean.includes(sel), `style.css MUST include high-specificity host-bleed lock for ${sel}`);
  }
});

test('Subagent master toggle disables spawn_subagent in prompt, context meter, pool descriptors, runtime execution, and settings UI', async (t) => {
  const doc = createMockDoc();
  const fakeLs = new Map();
  const stExtSettings = {};

  const prevDoc = globalThis.document;
  const prevLs = globalThis.localStorage;
  const prevST = globalThis.SillyTavern;

  globalThis.document = doc;
  globalThis.localStorage = {
    getItem: (k) => (fakeLs.has(k) ? fakeLs.get(k) : null),
    setItem: (k, v) => fakeLs.set(k, String(v)),
    removeItem: (k) => fakeLs.delete(k),
  };
  globalThis.SillyTavern = {
    getContext: () => ({
      mainApi: 'openai',
      extensionSettings: stExtSettings,
      saveSettingsDebounced: () => {},
      chatCompletionSettings: { chat_completion_source: 'openai', openai_model: 'gpt-4o', prompts: [] },
      chat: [],
      characters: [],
    }),
    libs: {},
  };

  t.after(() => {
    globalThis.document = prevDoc;
    globalThis.localStorage = prevLs;
    globalThis.SillyTavern = prevST;
  });

  // 1. Default enabled is true; disabling hides pool descriptors & reduces system prompt tokens
  updateSettings({
    subagent: {
      enabled: true,
      mode: SUBAGENT_MODES.MODEL_POOL,
      fixedProfileId: 'st',
      pool: [{ profileId: 'st', specialty: '快速检索' }],
    },
  });
  assert.equal(getSettings().subagent.enabled, true);
  assert.equal(getSubagentPoolDescriptors().length, 1);
  const tokensWhenOn = estimateContextUsage({ settings: getSettings(), hasActiveSession: true }).systemTokens;

  updateSettings({
    subagent: {
      ...getSettings().subagent,
      enabled: false,
    },
  });
  assert.equal(getSettings().subagent.enabled, false);
  assert.equal(getSubagentPoolDescriptors().length, 0, 'Disabled subagent must not inject model pool descriptors');
  const tokensWhenOff = estimateContextUsage({ settings: getSettings(), hasActiveSession: true }).systemTokens;
  assert.ok(tokensWhenOff < tokensWhenOn, 'Disabling subagent must reduce system prompt token overhead');

  // 2. AgentRunner omits spawn_subagent from prompt AND blocks hallucinated spawn_subagent calls
  let sawSubagentInPrompt = false;
  let subagentDispatchCalls = 0;
  let turn = 0;
  const session = { id: 's_sub_off', workspaceId: '_sandbox', title: '子代理开关测试', messages: [], stepCount: 0, touchedFiles: [] };
  const runner = createAgentRunner({
    apiClient: {
      persistSessionStep: async (_ws, _sid, patch) => ({ session: { ...session, ...patch } }),
      executeTool: async () => ({ output: { ok: true }, durationMs: 1 }),
    },
    llmDispatcher: {
      runCompletion: async ({ messages }) => {
        turn += 1;
        if (turn === 1) {
          sawSubagentInPrompt = messages[0].content.includes('- **spawn_subagent**');
          // Model tries to call spawn_subagent anyway despite not being exposed
          return {
            text: [
              PROTOCOL_MARKERS.TOOL_CALL_BEGIN,
              'name: spawn_subagent',
              '<<<LCA_ARG:task>>>',
              '帮我写简介',
              '<<<LCA_END_ARG:task>>>',
              PROTOCOL_MARKERS.TOOL_CALL_END,
              PROTOCOL_MARKERS.WAIT_TOOL_SENTINEL,
            ].join('\n'),
            abortedBySentinel: true,
          };
        }
        if (messages[0].content.includes('子代理')) {
          // Only main prompt retry should run; never a child subagent turn
          if (messages[0].content.includes('受控子代理')) subagentDispatchCalls += 1;
        }
        return { text: '好的，我直接由主模型完成。', abortedBySentinel: false };
      },
    },
    getSettings,
    getActiveCustomProfile: () => null,
    getHealthSnapshot: () => ({ ok: true, twWorkspace: { installed: true } }),
    listPresetEntriesFn: () => [],
    inspectStContextFn: () => ({ available: true }),
  });

  await runner.sendUserMessage(session, { text: '帮我写个角色简介' });
  assert.equal(sawSubagentInPrompt, false, 'When subagent.enabled is false, prompt MUST NOT expose spawn_subagent');
  assert.equal(subagentDispatchCalls, 0, 'Disabled subagent must NEVER spawn child LLM calls');

  // 3. Settings UI renders toggle checkbox, collapses mode radios when disabled, and toggles cleanly
  const host = doc.createElement('div');
  const panel = renderSettingsPanel(host, {
    initialSubpage: 'subagent-search',
    health: { ok: true },
    onSettingsChanged: () => {},
  });
  assert.ok(host.textContent.includes('启用子代理协作功能'));
  assert.ok(host.textContent.includes('当前已关闭子代理功能'));
  assert.equal(host.querySelectorAll('input').filter((i) => i.getAttribute('type') === 'radio').length, 0, 'Mode radios must be collapsed while subagent is disabled');

  const toggleCb = host.querySelectorAll('input').find((i) => i.getAttribute('type') === 'checkbox');
  assert.ok(toggleCb);
  toggleCb.checked = true;
  await toggleCb.dispatchEvent('change');
  assert.equal(getSettings().subagent.enabled, true, 'Checking master toggle must enable subagent');
  assert.equal(host.querySelectorAll('input').filter((i) => i.getAttribute('type') === 'radio').length, 3, 'Mode radios must appear once subagent is enabled');

  panel.destroy();
});

test('Workspace DELETE API removes card project safely without touching ST characters/worlds, detects removed ST avatar, preserves meta.reasoning, and guards _sandbox/symlinks/multi-user', async (t) => {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'lca-ws-del-'));
  t.after(() => fs.rm(tmpBase, { recursive: true, force: true }));

  const aliceRoot = path.join(tmpBase, 'data', 'alice');
  const bobRoot = path.join(tmpBase, 'data', 'bob');
  const outsideDir = path.join(tmpBase, 'outside-secret');
  await fs.mkdir(path.join(aliceRoot, 'characters'), { recursive: true });
  await fs.mkdir(path.join(aliceRoot, 'worlds'), { recursive: true });
  await fs.mkdir(path.join(bobRoot, 'characters'), { recursive: true });
  await fs.mkdir(outsideDir, { recursive: true });
  await fs.writeFile(path.join(outsideDir, 'keep.txt'), 'DO_NOT_DELETE', 'utf8');

  const aliceUser = {
    profile: { handle: 'alice' },
    directories: {
      root: aliceRoot,
      characters: path.join(aliceRoot, 'characters'),
      worlds: path.join(aliceRoot, 'worlds'),
    },
  };
  const bobUser = {
    profile: { handle: 'bob' },
    directories: {
      root: bobRoot,
      characters: path.join(bobRoot, 'characters'),
      worlds: path.join(bobRoot, 'worlds'),
    },
  };

  // Minimal Express-like router dispatcher
  const middlewares = [];
  const routes = [];
  const errorHandlers = [];
  const reg = (method, pattern, handler) => {
    const paramNames = [];
    const regex = new RegExp(`^${pattern.replace(/:([a-zA-Z0-9_]+)/g, (_m, n) => { paramNames.push(n); return '([^/]+)'; })}$`);
    routes.push({ method, regex, paramNames, handler });
  };
  const router = {
    use(fn) { if (fn.length === 4) errorHandlers.push(fn); else middlewares.push(fn); },
    get: (p, h) => reg('GET', p, h),
    post: (p, h) => reg('POST', p, h),
    patch: (p, h) => reg('PATCH', p, h),
    delete: (p, h) => reg('DELETE', p, h),
  };
  await serverEntry.init(router);
  t.after(() => serverEntry.exit());

  const dispatch = async ({ method = 'GET', url = '/', body = undefined, user = aliceUser }) => {
    const [pathname, qs] = url.split('?');
    const req = Object.assign(new EventEmitter(), {
      method,
      url,
      path: pathname,
      query: Object.fromEntries(new URLSearchParams(qs || '')),
      params: {},
      body,
      user,
      headers: body !== undefined ? { 'content-type': 'application/json' } : {},
    });
    const out = { statusCode: 200, body: null };
    const res = {
      status(c) { out.statusCode = c; return this; },
      setHeader() {},
      json(obj) { out.body = obj; return this; },
      end() { return this; },
    };
    const runErr = (err) => errorHandlers.forEach((eh) => eh(err, req, res, () => {}));
    try {
      for (const mw of middlewares) {
        let nextErr = null;
        let called = false;
        await mw(req, res, (err) => { called = true; nextErr = err || null; });
        if (nextErr) { runErr(nextErr); return out; }
        if (!called) return out;
      }
      const matched = routes.find((r) => r.method === method && r.regex.test(pathname));
      if (!matched) { out.statusCode = 404; out.body = { ok: false }; return out; }
      const m = matched.regex.exec(pathname);
      matched.paramNames.forEach((n, i) => { req.params[n] = decodeURIComponent(m[i + 1]); });
      await matched.handler(req, res, (err) => { if (err) runErr(err); });
    } catch (err) {
      runErr(err);
    }
    return out;
  };

  // Seed ST character PNG + external worldbook & import into plugin workspace
  const cover = await createMinimalPngBuffer({ width: 8, height: 8 });
  const charPngPath = path.join(aliceRoot, 'characters', 'Removable.png');
  const worldJsonPath = path.join(aliceRoot, 'worlds', 'RemovableWorld.json');
  await fs.writeFile(
    charPngPath,
    writeCardToPngBuffer(cover, {
      spec: 'chara_card_v3',
      data: { name: 'Removable', description: 'desc', first_mes: 'hi', extensions: { world: 'RemovableWorld' } },
    }),
  );
  await fs.writeFile(worldJsonPath, JSON.stringify({ entries: {} }, null, 4), 'utf8');

  const imported = await dispatch({
    method: 'POST',
    url: '/cards/import-from-st',
    body: { avatar: 'Removable.png', workspaceId: 'proj_del_1' },
  });
  assert.equal(imported.statusCode, 201);

  // Create session & verify meta.reasoning survives persistence round-trip
  const createdSess = await dispatch({
    method: 'POST',
    url: '/sessions',
    body: { workspaceId: 'proj_del_1', title: '带思考的会话' },
  });
  const sid = createdSess.body.session.id;
  await dispatch({
    method: 'POST',
    url: `/sessions/${sid}/step`,
    body: {
      workspaceId: 'proj_del_1',
      status: 'completed',
      messages: [
        { role: 'user', content: '你好' },
        { role: 'assistant', content: '完成', meta: { kind: 'final', reasoning: '持久化思考链条' } },
      ],
    },
  });
  const loadedSess = await dispatch({ method: 'GET', url: `/sessions/${sid}?workspaceId=proj_del_1` });
  assert.equal(loadedSess.body.session.messages[1].meta.reasoning, '持久化思考链条');

  // Verify stAvatarExists flips from true -> false when user deletes ST card
  const listBeforeStDel = await dispatch({ method: 'GET', url: '/workspaces' });
  const wsBefore = listBeforeStDel.body.workspaces.find((w) => w.id === 'proj_del_1');
  assert.equal(wsBefore.stAvatarExists, true);

  await fs.unlink(charPngPath);
  const listAfterStDel = await dispatch({ method: 'GET', url: '/workspaces' });
  const wsAfterStDel = listAfterStDel.body.workspaces.find((w) => w.id === 'proj_del_1');
  assert.equal(wsAfterStDel.stAvatarExists, false, 'Plugin must detect when bound ST character was removed');

  // Guard 1: cannot delete built-in _sandbox
  const delSandbox = await dispatch({ method: 'DELETE', url: `/workspaces/${DEFAULT_WORKSPACE_ID}` });
  assert.equal(delSandbox.statusCode, 400);
  assert.equal(delSandbox.body.code, 'CANNOT_DELETE_SANDBOX');

  // Guard 2: symlink escape inside cardsRoot MUST be rejected without touching outsideDir
  const symlinkWs = path.join(aliceRoot, 'local-card-agent', 'cards', 'evil_link');
  await fs.symlink(outsideDir, symlinkWs);
  const delLink = await dispatch({ method: 'DELETE', url: '/workspaces/evil_link' });
  assert.equal(delLink.statusCode, 403);
  assert.equal(delLink.body.code, 'SYMLINK_ESCAPE');
  assert.equal(await fs.readFile(path.join(outsideDir, 'keep.txt'), 'utf8'), 'DO_NOT_DELETE');

  // Guard 3: Bob cannot delete Alice's workspace
  const bobDel = await dispatch({ method: 'DELETE', url: '/workspaces/proj_del_1', user: bobUser });
  assert.equal(bobDel.statusCode, 404);

  // Legitimate delete by Alice succeeds, clears workspace & sessions, and NEVER touches ST worlds/
  const aliceDel = await dispatch({ method: 'DELETE', url: '/workspaces/proj_del_1', user: aliceUser });
  assert.equal(aliceDel.statusCode, 200);
  assert.equal(aliceDel.body.deleted, true);
  assert.equal(aliceDel.body.workspaceId, 'proj_del_1');

  const listAfterDel = await dispatch({ method: 'GET', url: '/workspaces', user: aliceUser });
  assert.equal(listAfterDel.body.workspaces.some((w) => w.id === 'proj_del_1'), false);
  const allSessAfterDel = await dispatch({ method: 'GET', url: '/sessions?scope=all', user: aliceUser });
  assert.equal(allSessAfterDel.body.sessions.some((s) => s.workspaceId === 'proj_del_1'), false);
  // ST worldbook remains untouched
  assert.ok(await fs.readFile(worldJsonPath, 'utf8'));
});

test('Card Library and Home views provide confirmed project deletion with Escape cancel and activeWorkspaceId fallback', async (t) => {
  const doc = createMockDoc();
  const fakeLs = new Map();
  const stExtSettings = {};

  const prevDoc = globalThis.document;
  const prevLs = globalThis.localStorage;
  const prevST = globalThis.SillyTavern;

  globalThis.document = doc;
  globalThis.localStorage = {
    getItem: (k) => (fakeLs.has(k) ? fakeLs.get(k) : null),
    setItem: (k, v) => fakeLs.set(k, String(v)),
    removeItem: (k) => fakeLs.delete(k),
  };
  globalThis.SillyTavern = {
    getContext: () => ({
      mainApi: 'openai',
      extensionSettings: stExtSettings,
      saveSettingsDebounced: () => {},
      chatCompletionSettings: { chat_completion_source: 'openai', openai_model: 'gpt-4o', prompts: [] },
      chat: [],
      characters: [],
    }),
    libs: {},
  };

  t.after(() => {
    globalThis.document = prevDoc;
    globalThis.localStorage = prevLs;
    globalThis.SillyTavern = prevST;
  });

  // 1. Card Library delete flow
  let wsList = [
    { id: '_sandbox', isSandbox: true, cardName: '', origin: 'sandbox', sessionCount: 0, lastUpdatedAt: 100 },
    { id: 'card_del_ui', isSandbox: false, cardName: '旧角色', origin: 'st_import', stAvatar: 'Old.png', stAvatarExists: false, sessionCount: 2, totalSessionCount: 2, lastUpdatedAt: 200 },
  ];
  const deletedIds = [];
  updateSettings({ activeWorkspaceId: 'card_del_ui', activeSessionId: 's_123' });

  const libHost = doc.createElement('div');
  const libView = createCardLibraryView(libHost, {
    apiClient: {
      listWorkspaces: async () => ({ workspaces: wsList.slice() }),
      deleteWorkspace: async (id) => {
        deletedIds.push(id);
        wsList = wsList.filter((w) => w.id !== id);
        return { ok: true, deleted: true, workspaceId: id };
      },
    },
    getHealth: () => ({ ok: true, workspacePathDisplay: './data/u/local-card-agent' }),
    onWorkspaceChanged: () => {},
    onWorkspaceDeleted: () => {},
  });
  await libView.activate();

  assert.ok(libHost.textContent.includes('酒馆原卡已移除'), 'Card library must mark workspaces whose bound ST card was deleted');
  const delButtons = libHost.querySelectorAll('button').filter((b) => b.textContent === '删除项目');
  assert.equal(delButtons.length, 1, 'Only non-sandbox workspaces should show delete button');

  // Open confirm dialog -> Escape cancels cleanly
  await delButtons[0].click();
  assert.ok(libHost.querySelector('.lca-confirm-modal'), 'Confirm modal must open on delete click');
  assert.equal(libView.handleEscape(), true);
  assert.equal(libHost.querySelector('.lca-confirm-modal'), null, 'Escape must cancel delete confirmation');

  // Reopen & confirm delete -> workspace removed & activeWorkspaceId falls back to _sandbox
  await delButtons[0].click();
  const confirmBtn = libHost.querySelector('.lca-confirm-modal').querySelectorAll('button').find((b) => b.textContent === '确认删除项目');
  assert.ok(confirmBtn);
  await confirmBtn.click();

  assert.deepEqual(deletedIds, ['card_del_ui']);
  assert.equal(getSettings().activeWorkspaceId, DEFAULT_WORKSPACE_ID, 'Deleting active workspace must fall back to _sandbox');
  assert.equal(getSettings().activeSessionId, '');
  libView.destroy();

  // 2. Home View project list delete flow
  let homeWsList = [
    { id: '_sandbox', isSandbox: true, cardName: '', origin: 'sandbox', sessionCount: 0, lastUpdatedAt: 100 },
    { id: 'proj_home_1', isSandbox: false, cardName: '首页项目', origin: 'blank', sessionCount: 0, lastUpdatedAt: 300 },
  ];
  const homeDeleted = [];
  updateSettings({ activeWorkspaceId: 'proj_home_1' });

  const homeHost = doc.createElement('div');
  const homeView = createHomeView(homeHost, {
    apiClient: {
      listWorkspaces: async () => ({ workspaces: homeWsList.slice() }),
      listAllSessions: async () => ({ sessions: [] }),
      deleteWorkspace: async (id) => {
        homeDeleted.push(id);
        homeWsList = homeWsList.filter((w) => w.id !== id);
        return { ok: true, deleted: true, workspaceId: id };
      },
    },
    getHealth: () => ({ ok: true }),
    onSettingsChanged: () => {},
    onSessionMutated: () => {},
  });
  await homeView.activate();

  const homeDelBtn = homeHost.querySelectorAll('button').find((b) => (b.getAttribute('aria-label') || '').includes('删除项目 首页项目'));
  assert.ok(homeDelBtn, 'Home project group header must render delete button for non-sandbox project');
  await homeDelBtn.click();
  const homeConfirmBtn = homeHost.querySelector('.lca-confirm-modal').querySelectorAll('button').find((b) => b.textContent === '确认删除项目');
  assert.ok(homeConfirmBtn);
  await homeConfirmBtn.click();

  assert.deepEqual(homeDeleted, ['proj_home_1']);
  assert.equal(getSettings().activeWorkspaceId, DEFAULT_WORKSPACE_ID);
  homeView.destroy();
});

test('User-facing client UI copy never leaks internal design-doc jargon (e.g. 方案1A / 轨道1 / 导出1 / 起点1 / AGY / Antigravity)', async () => {
  const uiFiles = [
    'client/workbench.js',
    'client/home-view.js',
    'client/chat-view.js',
    'client/card-library-view.js',
    'client/diff-view.js',
    'client/ide-view.js',
    'client/onboarding.js',
    'client/entries.js',
    'client/settings-panel.js',
    'client/settings/dom-helpers.js',
    'client/settings/api-pages.js',
    'client/settings/presets-tw-pages.js',
    'client/settings/subagent-search-page.js',
    'client/settings/agent-ui-storage-pages.js',
  ];
  const forbiddenUiPatterns = [
    /方案\s*1A/i,
    /导出\s*[12]\s*·/,
    /起点\s*[12]\s*·/,
    /轨道\s*[12]/,
    /双导出彻底分家/,
    /层级收纳/,
    /Antigravity/,
    /AGY\s*左侧/,
    /安全沙箱红线/,
    /Mobile-First/,
    /纯血/,
  ];

  for (const rel of uiFiles) {
    const raw = await fs.readFile(path.join(REPO_ROOT, rel), 'utf8');
    // Strip JS comments so code comments don't trigger false positives; only inspect live runtime strings
    const noComments = raw
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    for (const re of forbiddenUiPatterns) {
      assert.ok(
        !re.test(noComments),
        `Internal design-doc jargon ${re} leaked into user-facing UI file ${rel}`,
      );
    }
  }
});
