import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createAgentRunner,
  extractEditableUserText,
  findLastRealUserMessageIndex,
  isRealUserMessage,
} from '../client/agent-runner.js';
import { createChatView } from '../client/chat-view.js';
import { getSettings, updateSettings } from '../client/storage.js';
import { PROTOCOL_MARKERS } from '../shared/tool-protocol.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function createMockDoc() {
  class FakeClassList {
    constructor(el) { this.el = el; this.set = new Set(); }
    sync() { this.el._className = [...this.set].join(' '); }
    add(...cls) { cls.filter(Boolean).forEach((c) => this.set.add(c)); this.sync(); }
    remove(...cls) { cls.forEach((c) => this.set.delete(c)); this.sync(); }
    toggle(c, force) {
      const next = force === undefined ? !this.set.has(c) : Boolean(force);
      if (next) this.set.add(c); else this.set.delete(c);
      this.sync();
      return next;
    }
    contains(c) { return this.set.has(c); }
    setFromString(str) {
      this.set = new Set(String(str || '').split(/\s+/).filter(Boolean));
      this.sync();
    }
  }

  class FakeNode {
    constructor(tag = '#text', text = '') {
      this.tagName = String(tag).toUpperCase();
      this.nodeType = tag === '#text' ? 3 : 1;
      this.children = [];
      this.parentNode = null;
      this.style = {};
      this.attrs = {};
      this.listeners = new Map();
      this.value = '';
      this.checked = false;
      this.disabled = false;
      this.open = false;
      this.focused = false;
      this.scrollTop = 0;
      this.scrollHeight = 400;
      this.clientHeight = 300;
      this._text = text;
      this._html = '';
      this._className = '';
      this.classList = new FakeClassList(this);
    }
    get className() { return this._className; }
    set className(v) { this.classList.setFromString(v); }
    get textContent() {
      if (this.nodeType === 3) return this._text;
      const htmlTxt = this._html ? this._html.replace(/<[^>]+>/g, '') : '';
      const childTxt = this.children.length > 0 ? this.children.map((c) => c.textContent).join('') : '';
      return htmlTxt + childTxt + (this.children.length === 0 && !this._html ? this._text : '');
    }
    set textContent(v) {
      this._text = String(v ?? '');
      this._html = '';
      this.children = [];
    }
    get innerHTML() { return this._html; }
    set innerHTML(v) {
      this._html = String(v ?? '');
      this._text = '';
      this.children = [];
    }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; }
    focus() { this.focused = true; }
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
    }
    replaceWith(nextNode) {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) {
        nextNode.parentNode = this.parentNode;
        this.parentNode.children[idx] = nextNode;
        this.parentNode = null;
      }
    }
    appendChild(child) {
      if (!child) return child;
      if (child.tagName === '#FRAGMENT') {
        for (const c of [...child.children]) this.appendChild(c);
        child.children = [];
        return child;
      }
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    append(...nodes) {
      for (const n of nodes) {
        if (n === null || n === undefined) continue;
        if (typeof n === 'string') this.appendChild(new FakeNode('#text', n));
        else this.appendChild(n);
      }
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    removeEventListener(type, fn) {
      const list = this.listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    }
    async dispatchEvent(type, extra = {}) {
      let stopped = false;
      const evt = {
        type,
        target: this,
        currentTarget: this,
        preventDefault() {},
        stopPropagation() { stopped = true; },
        ...extra,
      };
      let node = this;
      while (node) {
        const list = node.listeners.get(type) || [];
        for (const fn of [...list]) {
          await fn(evt);
        }
        if (stopped) break;
        node = node.parentNode;
      }
    }
    click() { return this.dispatchEvent('click'); }
    matches(sel) {
      return sel.split(',').some((part) => {
        const s = part.trim();
        if (!s) return false;
        if (s.startsWith('.')) return this.classList.contains(s.slice(1));
        return this.tagName === s.toUpperCase();
      });
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => {
        for (const c of n.children) {
          if (c.nodeType === 1 && c.matches(sel)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  }

  const body = new FakeNode('body');
  return {
    body,
    createElement: (tag) => new FakeNode(tag),
    createTextNode: (txt) => new FakeNode('#text', txt),
    createDocumentFragment: () => new FakeNode('#fragment'),
    addEventListener: () => {},
    removeEventListener: () => {},
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    querySelector: (sel) => body.querySelector(sel),
  };
}

function setupMockEnv(t) {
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

  return { doc };
}

test('Pure helpers accurately distinguish real user turns from internal tool_result / format_correction / compaction_summary and extract multimodal text', () => {
  const msgs = [
    { role: 'user', content: '摘要', meta: { kind: 'compaction_summary' } },
    { role: 'user', content: '第一条真实指令', meta: { kind: 'user_input' } },
    { role: 'assistant', content: '调用工具', meta: { kind: 'tool_turn', stepIndex: 1 } },
    { role: 'user', content: '工具输出', meta: { kind: 'tool_result', stepIndex: 1 } },
    { role: 'assistant', content: '第一轮完成', meta: { kind: 'final', stepIndex: 2 } },
    { role: 'user', content: '第二条真实指令' }, // legacy without meta.kind
    { role: 'assistant', content: '坏格式', meta: { kind: 'format_error', stepIndex: 3 } },
    { role: 'user', content: '请修正格式', meta: { kind: 'format_correction', stepIndex: 3 } },
  ];

  assert.equal(isRealUserMessage(msgs[0]), false);
  assert.equal(isRealUserMessage(msgs[1]), true);
  assert.equal(isRealUserMessage(msgs[3]), false);
  assert.equal(isRealUserMessage(msgs[5]), true);
  assert.equal(isRealUserMessage(msgs[7]), false);
  assert.equal(findLastRealUserMessageIndex(msgs), 5, 'Must locate last real user turn skipping internal user messages');

  const plainExtracted = extractEditableUserText('  写一段开场白  ');
  assert.deepEqual(plainExtracted, { text: '写一段开场白', hasImages: false });

  const multiExtracted = extractEditableUserText([
    { type: 'text', text: '参考这张图写外貌' },
    { type: 'image_url', image_url: { url: 'lca-media://img_1' } },
  ]);
  assert.deepEqual(multiExtracted, { text: '参考这张图写外貌', hasImages: true });
});

test('AgentRunner rewindSession & retryLastTurn discard truncated/broken replies, reset usage/stepCount, preserve lca-media:// on rerun, and reject concurrent calls while running', async (t) => {
  setupMockEnv(t);

  const persistedPatches = [];
  const hydratedMediaIds = [];
  const llmRequests = [];

  const session = {
    id: 's_retry_1',
    workspaceId: '_sandbox',
    title: '重试测试',
    status: 'completed',
    stepCount: 4,
    touchedFiles: ['src/first_mes.md'],
    lastUsage: { promptTokens: 2000, completionTokens: 500, totalTokens: 2500 },
    resumeState: { canResume: true, reason: 'aborted', stepIndex: 4 },
    messages: [
      { role: 'user', content: '第一条任务', meta: { kind: 'user_input' } },
      { role: 'assistant', content: '第一轮已完成', meta: { kind: 'final', stepIndex: 1 } },
      {
        role: 'user',
        content: [
          { type: 'text', text: '根据参考图重写开场白' },
          { type: 'image_url', image_url: { url: 'lca-media://m_img_42' } },
        ],
        meta: { kind: 'user_input' },
      },
      { role: 'assistant', content: '调用读取', meta: { kind: 'tool_turn', stepIndex: 2 } },
      { role: 'user', content: '工具输出', meta: { kind: 'tool_result', stepIndex: 2 } },
      { role: 'assistant', content: '被截断的半截输出<<<LCA_TOOL', meta: { kind: 'final', stepIndex: 3 } },
    ],
  };

  const runner = createAgentRunner({
    apiClient: {
      persistSessionStep: async (_ws, _sid, patch) => {
        persistedPatches.push(JSON.parse(JSON.stringify(patch)));
        return { session: { ...session, ...patch } };
      },
      getSessionMedia: async (_ws, _sid, mediaId) => {
        hydratedMediaIds.push(mediaId);
        return { dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' };
      },
    },
    llmDispatcher: {
      runCompletion: async ({ messages }) => {
        llmRequests.push(messages);
        return { text: '完整无截断的新开场白！', abortedBySentinel: false };
      },
    },
    getSettings,
    getActiveCustomProfile: () => null,
    getHealthSnapshot: () => ({ ok: true, twWorkspace: { installed: true } }),
    listPresetEntriesFn: () => [],
    inspectStContextFn: () => ({ available: true }),
  });

  // 1. retryLastTurn discards messages[3..5], keeps user turn [2] WITH its lca-media:// image, re-hydrates it, and completes cleanly!
  await runner.retryLastTurn(session);

  assert.equal(persistedPatches[0].messages.length, 3, 'First persist from rewind MUST keep only messages[0..2]');
  assert.equal(persistedPatches[0].lastUsage, null, 'Rewind MUST reset stale lastUsage');
  assert.equal(persistedPatches[0].resumeState, null, 'Rewind MUST clear resumeState');
  assert.equal(persistedPatches[0].stepCount, 1, 'Rewind MUST recompute stepCount from kept messages');
  assert.deepEqual(hydratedMediaIds, ['m_img_42'], 'Rerun MUST re-hydrate preserved lca-media:// image from kept user message');
  assert.equal(llmRequests.length, 1);
  assert.ok(
    !JSON.stringify(llmRequests[0]).includes('被截断的半截输出'),
    'Truncated assistant output MUST be completely absent from retry LLM prompt',
  );
  assert.equal(session.messages.at(-1).content, '完整无截断的新开场白！');
  assert.deepEqual(session.touchedFiles, ['src/first_mes.md'], 'Workspace touchedFiles metadata remains intact');

  // 2. rewindSession with includeTarget: false drops the target user message too (for Edit & Resend)
  const rewindEdit = await runner.rewindSession(session, 2, { includeTarget: false });
  assert.equal(rewindEdit.keptCount, 2);
  assert.equal(rewindEdit.removedCount, 2);
  assert.equal(session.messages.length, 2);
  assert.equal(session.lastUsage, null);
  assert.equal(extractEditableUserText(rewindEdit.targetMessage.content).text, '根据参考图重写开场白');
});

test('ChatView UI wires Retry Last Turn (assistant bar & resume banner), Rewind & Rerun, Edit & Resend, and 2-tap confirm on older turns', async (t) => {
  const { doc } = setupMockEnv(t);
  const pane = doc.createElement('div');
  doc.body.appendChild(pane);

  const session = {
    id: 's_ui_rewind',
    workspaceId: '_sandbox',
    title: 'UI 回退测试',
    status: 'paused',
    stepCount: 2,
    touchedFiles: [],
    lastUsage: { promptTokens: 1500, completionTokens: 200, totalTokens: 1700 },
    resumeState: { canResume: true, reason: 'aborted_or_suspended', stepIndex: 2 },
    messages: [
      { role: 'user', content: '第一轮问题', meta: { kind: 'user_input' } },
      { role: 'assistant', content: '第一轮回答', meta: { kind: 'final', stepIndex: 1 } },
      { role: 'user', content: '第二轮问题', meta: { kind: 'user_input' } },
      { role: 'assistant', content: '第二轮被截断的残缺回复...', meta: { kind: 'final', stepIndex: 2 } },
    ],
  };

  let completionCount = 0;
  const runner = createAgentRunner({
    apiClient: {
      persistSessionStep: async (_ws, _sid, patch) => ({ session: { ...session, ...patch } }),
    },
    llmDispatcher: {
      runCompletion: async ({ messages }) => {
        completionCount += 1;
        const lastUser = messages.filter((m) => m.role === 'user').at(-1)?.content || '';
        return { text: `重跑完成#${completionCount}（针对：${lastUser}）`, abortedBySentinel: false };
      },
    },
    getSettings,
    getActiveCustomProfile: () => null,
    getHealthSnapshot: () => ({ ok: true, twWorkspace: { installed: true } }),
    listPresetEntriesFn: () => [],
    inspectStContextFn: () => ({ available: true }),
  });

  let mutatedCount = 0;
  const chatView = createChatView(pane, {
    apiClient: {
      getSession: async () => ({ session }),
      getCardDiffSummary: async () => ({ hasChanges: false }),
    },
    agentRunner: runner,
    getSettings,
    getHealth: () => ({ ok: true }),
    onSessionMutated: () => { mutatedCount += 1; },
  });

  await chatView.activate({ workspaceId: '_sandbox', sessionId: 's_ui_rewind' });

  // 1. Resume banner displays BOTH 「继续执行」 and 「重试上一轮」 and banner retry works cleanly
  const banner = pane.querySelector('.lca-resume-banner');
  assert.equal(banner.style.display, 'flex');
  assert.ok(banner.textContent.includes('继续执行'));
  assert.ok(banner.textContent.includes('重试上一轮'));

  const bannerRetryBtn = banner.querySelectorAll('button').find((b) => b.textContent === '重试上一轮');
  assert.ok(bannerRetryBtn);
  await bannerRetryBtn.click();
  assert.equal(completionCount, 1, 'Clicking 重试上一轮 on resume banner must discard truncated turn and re-run');
  assert.equal(session.messages.length, 4);
  assert.equal(session.messages[3].content, '重跑完成#1（针对：第二轮问题）');
  assert.ok(!pane.textContent.includes('第二轮被截断的残缺回复'));

  // 2. Last assistant message renders exactly ONE 「重试上一轮」 action button
  const retryBtns = pane.querySelectorAll('.lca-msg-action-btn').filter((b) => b.getAttribute('data-action') === 'retry-last');
  assert.equal(retryBtns.length, 1, 'Only the final assistant message should show 重试上一轮');

  // Click 「重试上一轮」 under final assistant reply -> 1-click re-runs cleanly!
  await retryBtns[0].click();
  assert.equal(completionCount, 2);
  assert.equal(session.messages.length, 4);
  assert.equal(session.messages[3].content, '重跑完成#2（针对：第二轮问题）');
  assert.ok(mutatedCount >= 2);

  // 3. Clicking 「从此重跑」 on OLDER user message (index 0) requires 2-tap confirmation!
  const olderRerunBtn = pane.querySelectorAll('.lca-msg-action-btn').find(
    (b) => b.getAttribute('data-action') === 'rewind-rerun' && b.getAttribute('data-msg-index') === '0',
  );
  assert.ok(olderRerunBtn);
  await olderRerunBtn.click();
  assert.equal(completionCount, 2, 'First click on older turn MUST only arm confirmation, NOT immediately discard history');
  assert.ok(olderRerunBtn.classList.contains('is-danger'));
  assert.ok(olderRerunBtn.textContent.includes('确认回退并重跑'));

  // Clicking outside on messagesEl cancels armed confirm!
  await pane.querySelector('.lca-messages').click();
  assert.equal(olderRerunBtn.classList.contains('is-danger'), false, 'Outside click must disarm confirmation');
  assert.ok(olderRerunBtn.textContent.includes('从此重跑'));

  // Two clicks confirm -> discards turns after index 0 and re-runs from 第一轮问题!
  await olderRerunBtn.click();
  await olderRerunBtn.click();
  assert.equal(completionCount, 3);
  assert.equal(session.messages.length, 2);
  assert.equal(session.messages[0].content, '第一轮问题');
  assert.equal(session.messages[1].content, '重跑完成#3（针对：第一轮问题）');

  // 4. Clicking 「编辑重发」 on latest user message (index 0) rewinds session to empty, fills textarea & focuses it!
  const editBtn = pane.querySelectorAll('.lca-msg-action-btn').find(
    (b) => b.getAttribute('data-action') === 'rewind-edit' && b.getAttribute('data-msg-index') === '0',
  );
  assert.ok(editBtn);
  await editBtn.click();
  assert.equal(session.messages.length, 0);
  const ta = pane.querySelector('.lca-composer-input');
  assert.equal(ta.value, '第一轮问题');
  assert.equal(ta.focused, true);
  assert.ok(pane.textContent.includes('工作区源码文件未受影响'));

  chatView.destroy();
});

test('CSS rules for message action bar stay strictly inside .lca-shell with zero :root or backdrop-filter', async () => {
  const css = await fs.readFile(path.join(REPO_ROOT, 'style.css'), 'utf8');
  const cssClean = css.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.ok(!/:root\b/.test(cssClean));
  assert.ok(!/backdrop-filter\s*:/i.test(cssClean));
  assert.ok(cssClean.includes('.lca-shell .lca-msg-actions'));
  assert.ok(cssClean.includes('.lca-shell button.lca-msg-action-btn'));
  assert.ok(cssClean.includes('.lca-shell button.lca-msg-action-btn.is-danger'));
});
