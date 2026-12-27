import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PROTOCOL_MARKERS,
  buildFormatCorrectionMessage,
  buildToolProtocolPrompt,
  createSentinelScanner,
  extractStreamingPreview,
  formatToolResultsMessage,
  parseAssistantTurn,
} from '../shared/tool-protocol.js';
import { TOOL_NAMES } from '../shared/constants.js';

test('createSentinelScanner detects sentinel split across arbitrary 1-char chunks and strips hallucination tail', () => {
  const full = [
    '我将创建测试文件。',
    PROTOCOL_MARKERS.TOOL_CALL_BEGIN,
    'name: write_file',
    'path: src/test.html',
    '<<<LCA_ARG:content>>>',
    '<div class="x"><script>alert("hi")</script></div>',
    '<<<LCA_END_ARG:content>>>',
    PROTOCOL_MARKERS.TOOL_CALL_END,
    PROTOCOL_MARKERS.WAIT_TOOL_SENTINEL,
    '\n幻觉工具输出：写入成功！',
  ].join('\n');

  const scanner = createSentinelScanner();
  let accumulatedDelta = '';
  let hitAt = -1;

  for (let i = 0; i < full.length; i += 1) {
    const res = scanner.push(full[i]);
    accumulatedDelta += res.newDelta;
    if (res.hitSentinel) {
      hitAt = i;
      break;
    }
  }

  assert.ok(hitAt > 0, 'sentinel should have triggered');
  assert.equal(scanner.isHit(), true);
  assert.ok(!accumulatedDelta.includes(PROTOCOL_MARKERS.WAIT_TOOL_SENTINEL));
  assert.ok(!accumulatedDelta.includes('幻觉工具输出'));

  // Subsequent chunks after hit must be ignored
  const afterRes = scanner.push('更多幻觉');
  assert.equal(afterRes.newDelta, '');

  const finished = scanner.finish();
  assert.equal(finished.hitSentinel, true);
  assert.equal(finished.fullText, accumulatedDelta);
  assert.ok(finished.fullText.includes('<script>alert("hi")</script>'));
});

test('createSentinelScanner emits trailing text on finish when no sentinel appears', () => {
  const scanner = createSentinelScanner();
  const r1 = scanner.push('你好，这是一段普通回答<<<LC');
  assert.equal(r1.hitSentinel, false);
  const done = scanner.finish();
  assert.equal(done.hitSentinel, false);
  assert.equal(r1.newDelta + done.tailDelta, '你好，这是一段普通回答<<<LC');
  assert.equal(done.fullText, '你好，这是一段普通回答<<<LC');
});

test('parseAssistantTurn parses raw unescaped HTML/JS/EJS/backticks without JSON escaping', () => {
  const htmlBody = [
    '<!-- complex card frontend -->',
    '<style>.a::after { content: "quotes \\"here\\""; }</style>',
    '```html',
    '<script>',
    'const tpl = `Hello {{user}} & {{char}}`;',
    'console.log(tpl);',
    '</script>',
    '```',
  ].join('\n');

  const raw = [
    '先写入前端测试文件。',
    PROTOCOL_MARKERS.TOOL_CALL_BEGIN,
    'name: write_file',
    'path: src/hud.html',
    '<<<LCA_ARG:content>>>',
    htmlBody,
    '<<<LCA_END_ARG:content>>>',
    PROTOCOL_MARKERS.TOOL_CALL_END,
    PROTOCOL_MARKERS.WAIT_TOOL_SENTINEL,
    '伪造的后续内容',
  ].join('\n');

  const parsed = parseAssistantTurn(raw);
  assert.equal(parsed.errors.length, 0);
  assert.equal(parsed.hasSentinel, true);
  assert.equal(parsed.hasToolIntent, true);
  assert.equal(parsed.prose, '先写入前端测试文件。');
  assert.equal(parsed.toolCalls.length, 1);
  assert.equal(parsed.toolCalls[0].name, TOOL_NAMES.WRITE_FILE);
  assert.equal(parsed.toolCalls[0].args.path, 'src/hud.html');
  assert.equal(parsed.toolCalls[0].args.content, htmlBody);
});

test('parseAssistantTurn supports multiple tool calls and edit_file raw blocks + legacy content alias', () => {
  const raw = [
    PROTOCOL_MARKERS.TOOL_CALL_BEGIN,
    'name: read_file',
    'scope: card',
    'path: src/app.js',
    'start_line: 10',
    'line_count: 50',
    PROTOCOL_MARKERS.TOOL_CALL_END,
    PROTOCOL_MARKERS.TOOL_CALL_BEGIN,
    'name: edit_file',
    'path: src/app.js',
    '<<<LCA_ARG:old_text>>>',
    'const a = 1;',
    '<<<LCA_END_ARG:old_text>>>',
    '<<<LCA_ARG:new_text>>>',
    'const a = 2;',
    '<<<LCA_END_ARG:new_text>>>',
    'replace_all: true',
    PROTOCOL_MARKERS.TOOL_CALL_END,
    PROTOCOL_MARKERS.TOOL_CALL_BEGIN,
    'name: write_file',
    'path: src/legacy.txt',
    '<<<LCA_CONTENT>>>',
    'legacy body',
    '<<<LCA_END_CONTENT>>>',
    PROTOCOL_MARKERS.TOOL_CALL_END,
    PROTOCOL_MARKERS.WAIT_TOOL_SENTINEL,
  ].join('\n');

  const parsed = parseAssistantTurn(raw);
  assert.equal(parsed.errors.length, 0);
  assert.equal(parsed.toolCalls.length, 3);
  assert.deepEqual(parsed.toolCalls[0].args, {
    scope: 'card',
    path: 'src/app.js',
    start_line: 10,
    line_count: 50,
  });
  assert.deepEqual(parsed.toolCalls[1].args, {
    path: 'src/app.js',
    old_text: 'const a = 1;',
    new_text: 'const a = 2;',
    replace_all: true,
  });
  assert.equal(parsed.toolCalls[2].args.content, 'legacy body');
});

test('parseAssistantTurn rejects disallowed tools, unclosed blocks, and invalid integers', () => {
  const raw = [
    PROTOCOL_MARKERS.TOOL_CALL_BEGIN,
    'name: bash',
    'cmd: rm -rf /',
    PROTOCOL_MARKERS.TOOL_CALL_END,
    PROTOCOL_MARKERS.TOOL_CALL_BEGIN,
    'name: read_file',
    'path: src/a.txt',
    'start_line: abc',
    PROTOCOL_MARKERS.TOOL_CALL_END,
    PROTOCOL_MARKERS.TOOL_CALL_BEGIN,
    'name: write_file',
    'path: src/b.txt',
    '<<<LCA_ARG:content>>>',
    'unclosed',
  ].join('\n');

  const parsed = parseAssistantTurn(raw);
  assert.equal(parsed.toolCalls.length, 0);
  assert.equal(parsed.hasToolIntent, true);
  assert.ok(parsed.errors.length >= 3);
  assert.ok(parsed.errors.some((e) => e.includes('未知或未启用的工具')));
  assert.ok(parsed.errors.some((e) => e.includes('整数')));
  assert.ok(parsed.errors.some((e) => e.includes('未正确闭合')));

  const correction = buildFormatCorrectionMessage(parsed.errors);
  assert.ok(correction.includes(PROTOCOL_MARKERS.WAIT_TOOL_SENTINEL));
});

test('extractStreamingPreview hides tool markup while showing leading prose', () => {
  const partial = `正在检查目录...\n${PROTOCOL_MARKERS.TOOL_CALL_BEGIN}\nname: list_files`;
  const preview = extractStreamingPreview(partial);
  assert.equal(preview.visibleProse, '正在检查目录...');
  assert.equal(preview.inToolBlock, true);
});

test('buildToolProtocolPrompt only exposes enabled tools and formatToolResultsMessage formats cleanly', () => {
  const prompt = buildToolProtocolPrompt([TOOL_NAMES.LIST_FILES, TOOL_NAMES.READ_FILE]);
  assert.ok(prompt.includes('list_files'));
  assert.ok(prompt.includes('read_file'));
  assert.ok(!prompt.includes('web_search'));
  assert.ok(!prompt.includes('bash'));

  const resMsg = formatToolResultsMessage([
    { id: 'call_1', name: 'list_files', ok: true, output: { files: ['src/a.md'] } },
  ]);
  assert.ok(resMsg.includes(PROTOCOL_MARKERS.TOOL_RESULT_BEGIN));
  assert.ok(resMsg.includes('src/a.md'));
});

test('parseAssistantTurn parses read-only test_regex multiline blocks cleanly', () => {
  const raw = [
    PROTOCOL_MARKERS.TOOL_CALL_BEGIN,
    'name: test_regex',
    'find_regex: /<hp>(\\d+)<\\/hp>/g',
    '<<<LCA_ARG:replace_string>>>',
    '<span class="hp">$1</span>',
    '<<<LCA_END_ARG:replace_string>>>',
    '<<<LCA_ARG:sample_text>>>',
    '当前生命 <hp>95</hp> 点',
    '<<<LCA_END_ARG:sample_text>>>',
    'max_matches: 10',
    PROTOCOL_MARKERS.TOOL_CALL_END,
    PROTOCOL_MARKERS.WAIT_TOOL_SENTINEL,
  ].join('\n');

  const parsed = parseAssistantTurn(raw);
  assert.equal(parsed.errors.length, 0);
  assert.equal(parsed.toolCalls.length, 1);
  assert.equal(parsed.toolCalls[0].name, TOOL_NAMES.TEST_REGEX);
  assert.equal(parsed.toolCalls[0].args.find_regex, '/<hp>(\\d+)<\\/hp>/g');
  assert.equal(parsed.toolCalls[0].args.replace_string, '<span class="hp">$1</span>');
  assert.equal(parsed.toolCalls[0].args.sample_text, '当前生命 <hp>95</hp> 点');
  assert.equal(parsed.toolCalls[0].args.max_matches, 10);
});
