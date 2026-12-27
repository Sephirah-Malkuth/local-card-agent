import { DEFAULT_LIMITS, PHASE1_DEFAULT_TOOLS, TOOL_NAMES, TW_CARD_ALLOWED_SUBCOMMANDS } from './constants.js';

export const PROTOCOL_MARKERS = Object.freeze({
  TOOL_CALL_BEGIN: '<<<LCA_TOOL_CALL>>>',
  TOOL_CALL_END: '<<<LCA_END_TOOL_CALL>>>',
  WAIT_TOOL_SENTINEL: '<<<LCA_WAIT_TOOL>>>',
  TOOL_RESULT_BEGIN: '<<<LCA_TOOL_RESULT>>>',
  TOOL_RESULT_END: '<<<LCA_END_TOOL_RESULT>>>',
  LEGACY_CONTENT_BEGIN: '<<<LCA_CONTENT>>>',
  LEGACY_CONTENT_END: '<<<LCA_END_CONTENT>>>',
});

const ARG_BEGIN_RE = /^<<<LCA_ARG:([a-zA-Z0-9_]+)(?::([a-zA-Z0-9_-]{1,32}))?>>>$/;
const ARG_END_RE = /^<<<LCA_END_ARG:([a-zA-Z0-9_]+)(?::([a-zA-Z0-9_-]{1,32}))?>>>$/;
const SCALAR_LINE_RE = /^([a-zA-Z0-9_]+)\s*[:：]\s*(.*)$/;
const CODE_FENCE_LINE_RE = /^```[a-zA-Z0-9_-]*\s*$/;

export const TOOL_SCHEMAS = Object.freeze({
  [TOOL_NAMES.LIST_FILES]: {
    description: '列出当前用户工作区或当前卡工作目录中的文件列表（自动跳过内部隐藏备份目录）。',
    args: {
      scope: { type: 'string', required: false, enum: ['card', 'tw'], default: 'card', desc: 'card=当前卡工作区，tw=官方 TW 只读规则与技能目录' },
      path: { type: 'string', required: false, default: '', desc: '相对路径，默认根目录' },
      max_depth: { type: 'integer', required: false, default: 4, min: 1, max: 8, desc: '最大递归层数' },
    },
  },
  [TOOL_NAMES.READ_FILE]: {
    description: `分页读取文本文件（单次最多 ${DEFAULT_LIMITS.READ_MAX_LINES} 行 / ${Math.round(DEFAULT_LIMITS.READ_MAX_BYTES / 1024)}KB）。`,
    args: {
      scope: { type: 'string', required: false, enum: ['card', 'tw'], default: 'card', desc: 'card=当前卡工作区，tw=TW 只读目录' },
      path: { type: 'string', required: true, desc: '相对文件路径' },
      start_line: { type: 'integer', required: false, default: 1, min: 1, desc: '起始行号（1-based）' },
      line_count: { type: 'integer', required: false, default: DEFAULT_LIMITS.READ_DEFAULT_LINES, min: 1, max: DEFAULT_LIMITS.READ_MAX_LINES, desc: '读取行数' },
    },
  },
  [TOOL_NAMES.WRITE_FILE]: {
    description: '在当前卡可写源码区新建或覆盖写入文件（使用原始非转义块传递正文，禁止修改 TW 只读目录与备份目录）。',
    args: {
      path: { type: 'string', required: true, desc: '当前卡工作区内相对文件路径（如 src/greeting.html）' },
      content: { type: 'string', required: true, multiline: true, desc: '完整文件正文（无需 JSON 转义）' },
    },
  },
  [TOOL_NAMES.EDIT_FILE]: {
    description: '精确替换当前卡工作区内的指定文本片段（old_text 必须唯一匹配，使用原始非转义块传递）。',
    args: {
      path: { type: 'string', required: true, desc: '当前卡工作区内相对文件路径' },
      old_text: { type: 'string', required: true, multiline: true, desc: '要替换的原文片段（必须精确匹配且唯一）' },
      new_text: { type: 'string', required: true, multiline: true, desc: '替换后的新文本（可为空字符串以删除）' },
      replace_all: { type: 'boolean', required: false, default: false, desc: '是否替换所有匹配项（默认 false）' },
    },
  },
  [TOOL_NAMES.SEARCH_FILES]: {
    description: `在工作区文本文件中搜索关键字或简单字符串（最多返回 ${DEFAULT_LIMITS.SEARCH_MAX_RESULTS} 条匹配）。`,
    args: {
      scope: { type: 'string', required: false, enum: ['card', 'tw'], default: 'card', desc: 'card=当前卡工作区，tw=TW 只读目录' },
      query: { type: 'string', required: true, desc: '搜索关键字（不区分大小写）' },
      path: { type: 'string', required: false, default: '', desc: '可选限定子目录' },
    },
  },
  [TOOL_NAMES.RUN_TW_CARD]: {
    description: `以白名单参数调用 tw_card.py（支持：${TW_CARD_ALLOWED_SUBCOMMANDS.join(', ')}；禁止任何 Shell 拼接）。`,
    args: {
      subcommand: { type: 'string', required: true, enum: TW_CARD_ALLOWED_SUBCOMMANDS, desc: '白名单子命令' },
      args_json: { type: 'string', required: false, default: '[]', desc: '可选附加参数数组（JSON 字符串，如 ["--type","text"]）' },
    },
  },
  [TOOL_NAMES.INSPECT_ST_CONTEXT]: {
    description: '只读获取当前酒馆前端上下文摘要（当前选中角色、世界书绑定名、API 模式、按需前端体检快照等；绝不修改聊天记录）。',
    args: {
      include_recent_messages: { type: 'integer', required: false, default: 0, min: 0, max: 10, desc: '可选读取最近试玩楼层数（0 表示不读正文）' },
      include_frontend_errors: { type: 'boolean', required: false, default: false, desc: '是否执行一次按需视口前端体检并附带报错摘要' },
    },
  },
  [TOOL_NAMES.TEST_REGEX]: {
    description: '在独立只读沙盒 Web Worker 中测试正则表达式对样本文本的匹配与替换效果（1000ms 硬超时防 ReDoS，零主线程阻塞，只读不改文件）。',
    args: {
      find_regex: { type: 'string', required: true, desc: '待测正则（支持 SillyTavern /pattern/flags 字面量或纯 pattern）' },
      replace_string: { type: 'string', required: false, default: '', multiline: true, desc: '可选替换模板（支持 $1 / $& 等捕获组，默认空字符串）' },
      sample_text: { type: 'string', required: true, multiline: true, desc: '用于实测匹配与替换的样本文本（≤100KB）' },
      flags: { type: 'string', required: false, default: '', desc: '可选正则标志（如 gm / gis，仅限 dgimsuvy）' },
      max_matches: { type: 'integer', required: false, default: DEFAULT_LIMITS.REGEX_TEST_DEFAULT_MAX_MATCHES, min: 1, max: DEFAULT_LIMITS.REGEX_TEST_MAX_MATCHES, desc: '最多返回匹配详情条数（默认 20，上限 50）' },
    },
  },
  [TOOL_NAMES.SPAWN_SUBAGENT]: {
    description: '派发一个受控单层子代理完成子任务（如专项检索、初稿撰写、规范核对；硬限嵌套深度 1，子代理不可再派发子代理）。',
    args: {
      task: { type: 'string', required: true, multiline: true, desc: '清晰、自包含的子任务说明与期望输出格式' },
      model_id: { type: 'string', required: false, default: '', desc: '可选指定模型池中的方案 ID（仅在“多模型池”模式下生效；留空则按当前策略自动选择）' },
    },
  },
  [TOOL_NAMES.WEB_SEARCH]: {
    description: '调用用户主动开启并自配的外部搜索引擎检索公开参考资料（仅在用户设置中显式开启后可用，结果已截断）。',
    args: {
      query: { type: 'string', required: true, desc: '搜索关键词' },
      max_results: { type: 'integer', required: false, default: DEFAULT_LIMITS.WEB_SEARCH_DEFAULT_RESULTS, min: 1, max: DEFAULT_LIMITS.WEB_SEARCH_MAX_RESULTS, desc: '最多返回结果条数' },
    },
  },
});

function normalizeNewlines(text) {
  return String(text ?? '').replace(/\r\n?/g, '\n');
}

function coerceScalarValue(rawValue, schema) {
  const trimmed = String(rawValue ?? '').trim();
  if (schema.type === 'integer') {
    if (!/^-?\d+$/.test(trimmed)) {
      return { ok: false, error: `参数必须为整数，收到 "${trimmed}"` };
    }
    const num = Number.parseInt(trimmed, 10);
    if (typeof schema.min === 'number' && num < schema.min) {
      return { ok: false, error: `参数不能小于 ${schema.min}，收到 ${num}` };
    }
    if (typeof schema.max === 'number' && num > schema.max) {
      return { ok: false, error: `参数不能大于 ${schema.max}，收到 ${num}` };
    }
    return { ok: true, value: num };
  }
  if (schema.type === 'boolean') {
    const lower = trimmed.toLowerCase();
    if (lower === 'true' || lower === '1' || lower === 'yes') return { ok: true, value: true };
    if (lower === 'false' || lower === '0' || lower === 'no') return { ok: true, value: false };
    return { ok: false, error: `参数必须为布尔值 true/false，收到 "${trimmed}"` };
  }
  if (schema.enum && !schema.enum.includes(trimmed)) {
    return { ok: false, error: `参数值 "${trimmed}" 不在允许集合 [${schema.enum.join(', ')}] 中` };
  }
  return { ok: true, value: trimmed };
}

function validateToolArgs(toolName, rawArgs, allowedTools) {
  const schema = TOOL_SCHEMAS[toolName];
  if (!schema || (allowedTools && !allowedTools.includes(toolName))) {
    return { ok: false, error: `未知或未启用的工具 "${toolName}"` };
  }
  const normalized = {};
  const errors = [];

  for (const [argName, argDef] of Object.entries(schema.args)) {
    const hasKey = Object.prototype.hasOwnProperty.call(rawArgs, argName);
    if (!hasKey) {
      if (argDef.required) {
        errors.push(`工具 ${toolName} 缺少必填参数 "${argName}"`);
      } else if (Object.prototype.hasOwnProperty.call(argDef, 'default')) {
        normalized[argName] = argDef.default;
      }
      continue;
    }

    const rawVal = rawArgs[argName];
    if (argDef.multiline) {
      // Preserve exact multiline content without trimming
      normalized[argName] = typeof rawVal === 'string' ? rawVal : String(rawVal ?? '');
      if (argDef.required && (argName === 'old_text' || argName === 'task') && normalized[argName].trim().length === 0) {
        errors.push(`工具 ${toolName} 的 "${argName}" 不能为空`);
      }
      continue;
    }

    const coerced = coerceScalarValue(rawVal, argDef);
    if (!coerced.ok) {
      errors.push(`工具 ${toolName} 参数 "${argName}" 无效：${coerced.error}`);
    } else if (argDef.required && argDef.type === 'string' && coerced.value.length === 0) {
      errors.push(`工具 ${toolName} 的必填参数 "${argName}" 不能为空`);
    } else {
      normalized[argName] = coerced.value;
    }
  }

  if (errors.length > 0) {
    return { ok: false, error: errors.join('；') };
  }
  return { ok: true, args: normalized };
}

/**
 * Streaming scanner for the tool-wait sentinel (`<<<LCA_WAIT_TOOL>>>`).
 * Safe even when the sentinel is split across arbitrary SSE chunks.
 */
export function createSentinelScanner(sentinel = PROTOCOL_MARKERS.WAIT_TOOL_SENTINEL) {
  let fullBuffer = '';
  let emittedLength = 0;
  let hitSentinel = false;
  let cleanText = '';

  function push(delta) {
    if (hitSentinel || !delta) {
      return { hitSentinel, newDelta: '', cleanSoFar: cleanText };
    }
    fullBuffer += String(delta);
    const hitIndex = fullBuffer.indexOf(sentinel);
    if (hitIndex !== -1) {
      hitSentinel = true;
      cleanText = fullBuffer.slice(0, hitIndex);
      const newDelta = cleanText.slice(emittedLength);
      emittedLength = cleanText.length;
      return { hitSentinel: true, newDelta, cleanSoFar: cleanText };
    }

    // Hold back at most (sentinel.length - 1) chars so a split sentinel never leaks into displayed delta
    const safeLimit = Math.max(emittedLength, fullBuffer.length - (sentinel.length - 1));
    const newDelta = fullBuffer.slice(emittedLength, safeLimit);
    emittedLength = safeLimit;
    cleanText = fullBuffer.slice(0, emittedLength);
    return { hitSentinel: false, newDelta, cleanSoFar: cleanText };
  }

  function finish() {
    if (hitSentinel) {
      return { hitSentinel: true, fullText: cleanText, tailDelta: '' };
    }
    const tailDelta = fullBuffer.slice(emittedLength);
    emittedLength = fullBuffer.length;
    cleanText = fullBuffer;
    return { hitSentinel: false, fullText: cleanText, tailDelta };
  }

  return {
    push,
    finish,
    isHit: () => hitSentinel,
    getCleanText: () => (hitSentinel ? cleanText : fullBuffer),
  };
}

/**
 * Parse an assistant response using the anti-collision plain-text tool protocol.
 * Any text after WAIT_TOOL_SENTINEL is defensively truncated and ignored.
 */
export function parseAssistantTurn(rawText, options = {}) {
  const allowedTools = options.allowedTools ?? PHASE1_DEFAULT_TOOLS;
  const normalized = normalizeNewlines(rawText);
  const sentinelIdx = normalized.indexOf(PROTOCOL_MARKERS.WAIT_TOOL_SENTINEL);
  const hasSentinel = sentinelIdx !== -1;
  const workingText = hasSentinel ? normalized.slice(0, sentinelIdx) : normalized;

  const lines = workingText.split('\n');
  const proseLines = [];
  const toolCalls = [];
  const errors = [];

  let inToolCall = false;
  let currentBlockLines = [];
  let currentToolName = '';
  let currentArgs = {};
  let activeMultilineArg = null;
  let activeMultilineTag = '';
  let activeMultilineLines = [];
  let activeMultilineIsLegacy = false;
  let toolIndex = 0;
  let wrappedInFence = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!inToolCall) {
      if (trimmed === PROTOCOL_MARKERS.TOOL_CALL_BEGIN) {
        // Strip a stray opening Markdown code fence immediately preceding <<<LCA_TOOL_CALL>>>
        if (proseLines.length > 0 && CODE_FENCE_LINE_RE.test(proseLines[proseLines.length - 1].trim())) {
          proseLines.pop();
          wrappedInFence = true;
        }
        inToolCall = true;
        currentBlockLines = [line];
        currentToolName = '';
        currentArgs = {};
        activeMultilineArg = null;
        activeMultilineTag = '';
        activeMultilineLines = [];
        activeMultilineIsLegacy = false;
      } else if (trimmed === PROTOCOL_MARKERS.TOOL_CALL_END) {
        errors.push(`第 ${i + 1} 行出现孤立的 ${PROTOCOL_MARKERS.TOOL_CALL_END}`);
      } else if (wrappedInFence && trimmed === '```') {
        // Consume the matching closing Markdown code fence right after a fenced tool block
        wrappedInFence = false;
      } else {
        proseLines.push(line);
      }
      continue;
    }

    currentBlockLines.push(line);

    if (activeMultilineArg !== null) {
      const isLegacyEnd = activeMultilineIsLegacy && trimmed === PROTOCOL_MARKERS.LEGACY_CONTENT_END;
      const endMatch = ARG_END_RE.exec(trimmed);
      const isExactArgEnd = Boolean(
        endMatch
        && endMatch[1] === activeMultilineArg
        && String(endMatch[2] || '') === activeMultilineTag,
      );
      if (isLegacyEnd || isExactArgEnd) {
        currentArgs[activeMultilineArg] = activeMultilineLines.join('\n');
        activeMultilineArg = null;
        activeMultilineTag = '';
        activeMultilineLines = [];
        activeMultilineIsLegacy = false;
      } else {
        activeMultilineLines.push(line);
      }
      continue;
    }

    if (trimmed === PROTOCOL_MARKERS.TOOL_CALL_END) {
      toolIndex += 1;
      if (!currentToolName) {
        errors.push(`第 ${toolIndex} 个工具调用缺少必填字段 name`);
      } else {
        const validation = validateToolArgs(currentToolName, currentArgs, allowedTools);
        if (!validation.ok) {
          errors.push(`第 ${toolIndex} 个工具调用（${currentToolName}）校验失败：${validation.error}`);
        } else {
          toolCalls.push({
            id: `call_${toolIndex}`,
            name: currentToolName,
            args: validation.args,
            rawBlock: currentBlockLines.join('\n'),
          });
        }
      }
      inToolCall = false;
      currentBlockLines = [];
      currentToolName = '';
      currentArgs = {};
      continue;
    }

    if (trimmed === PROTOCOL_MARKERS.LEGACY_CONTENT_BEGIN) {
      activeMultilineArg = 'content';
      activeMultilineTag = '';
      activeMultilineLines = [];
      activeMultilineIsLegacy = true;
      continue;
    }

    const argBeginMatch = ARG_BEGIN_RE.exec(trimmed);
    if (argBeginMatch) {
      activeMultilineArg = argBeginMatch[1];
      activeMultilineTag = String(argBeginMatch[2] || '');
      activeMultilineLines = [];
      activeMultilineIsLegacy = false;
      continue;
    }

    if (!trimmed) {
      continue;
    }

    const scalarMatch = SCALAR_LINE_RE.exec(trimmed);
    if (!scalarMatch) {
      errors.push(`工具块内第 ${i + 1} 行格式无法识别："${trimmed.slice(0, 60)}"`);
      continue;
    }

    const [, key, val] = scalarMatch;
    if (key === 'name') {
      currentToolName = val.trim();
    } else {
      currentArgs[key] = val;
    }
  }

  if (inToolCall) {
    if (activeMultilineArg !== null) {
      errors.push(`工具调用参数块 "${activeMultilineArg}" 未正确闭合`);
    }
    errors.push(`工具调用块缺少结束标记 ${PROTOCOL_MARKERS.TOOL_CALL_END}`);
  }

  const hasToolIntent =
    hasSentinel ||
    toolCalls.length > 0 ||
    errors.length > 0 ||
    workingText.includes('<<<LCA_TOOL_CALL');

  if (hasSentinel && toolCalls.length === 0 && errors.length === 0) {
    errors.push(`输出了 ${PROTOCOL_MARKERS.WAIT_TOOL_SENTINEL} 哨兵，但前面没有合法的工具调用块`);
  }

  return {
    prose: proseLines.join('\n').trim(),
    toolCalls,
    errors,
    hasSentinel,
    hasToolIntent,
  };
}

const THINK_OPEN_RE = /<(think|thinking|thought)>/i;

/**
 * Extracts `<think>...</think>`, `<thinking>...</thinking>`, or `<thought>...</thought>`
 * segments from assistant natural-language prose (safe for partial streaming text).
 * Only run on prose outside tool argument blocks so card HTML/EJS markup is never touched.
 */
export function extractThinkingTags(rawText) {
  const src = normalizeNewlines(rawText);
  if (!THINK_OPEN_RE.test(src)) {
    return { thinkingText: '', visibleText: src, isThinkingOpen: false };
  }

  let cursor = 0;
  let isThinkingOpen = false;
  const thinkingParts = [];
  const visibleParts = [];

  while (cursor < src.length) {
    const rest = src.slice(cursor);
    const openMatch = THINK_OPEN_RE.exec(rest);
    if (!openMatch) {
      visibleParts.push(rest);
      break;
    }
    const openIdx = cursor + openMatch.index;
    const tagName = openMatch[1];
    if (openIdx > cursor) {
      visibleParts.push(src.slice(cursor, openIdx));
    }
    const contentStart = openIdx + openMatch[0].length;
    const closeRe = new RegExp(`</${tagName}>`, 'i');
    const closeMatch = closeRe.exec(src.slice(contentStart));
    if (!closeMatch) {
      thinkingParts.push(src.slice(contentStart));
      isThinkingOpen = true;
      break;
    }
    thinkingParts.push(src.slice(contentStart, contentStart + closeMatch.index));
    cursor = contentStart + closeMatch.index + closeMatch[0].length;
  }

  return {
    thinkingText: thinkingParts.join('\n\n').trim(),
    visibleText: visibleParts.join('').trim(),
    isThinkingOpen,
  };
}

/**
 * Strip raw tool protocol markup from streaming text for clean user-facing display,
 * while surfacing live inline `<think>` blocks and in-progress tool metadata.
 */
export function extractStreamingPreview(rawSoFar) {
  const normalized = normalizeNewlines(rawSoFar);
  const firstToolIdx = normalized.indexOf(PROTOCOL_MARKERS.TOOL_CALL_BEGIN);
  if (firstToolIdx === -1) {
    const sentinelIdx = normalized.indexOf(PROTOCOL_MARKERS.WAIT_TOOL_SENTINEL);
    const clean = (sentinelIdx === -1 ? normalized : normalized.slice(0, sentinelIdx)).trim();
    const thought = extractThinkingTags(clean);
    return {
      visibleProse: thought.visibleText,
      inlineThinking: thought.thinkingText,
      isInlineThinkingOpen: thought.isThinkingOpen,
      inToolBlock: false,
      pendingToolName: '',
      pendingToolTarget: '',
      toolBlockChars: 0,
    };
  }

  const prosePart = normalized.slice(0, firstToolIdx).trim();
  const thought = extractThinkingTags(prosePart);
  const toolSegment = normalized.slice(firstToolIdx);
  const lastBeginIdx = toolSegment.lastIndexOf(PROTOCOL_MARKERS.TOOL_CALL_BEGIN);
  const activeBlock = lastBeginIdx >= 0 ? toolSegment.slice(lastBeginIdx) : toolSegment;
  const nameMatch = /^\s*name\s*[:：]\s*([a-zA-Z0-9_]+)/m.exec(activeBlock);
  const targetMatch = /^\s*(?:path|query|subcommand|find_regex|scope)\s*[:：]\s*([^\n]+)/m.exec(activeBlock);

  return {
    visibleProse: thought.visibleText,
    inlineThinking: thought.thinkingText,
    isInlineThinkingOpen: thought.isThinkingOpen,
    inToolBlock: true,
    pendingToolName: nameMatch ? nameMatch[1].trim() : '',
    pendingToolTarget: targetMatch ? targetMatch[1].trim().slice(0, 80) : '',
    toolBlockChars: toolSegment.length,
  };
}

export function buildToolProtocolPrompt(allowedTools = PHASE1_DEFAULT_TOOLS, options = {}) {
  const toolDocs = allowedTools
    .filter((name) => Boolean(TOOL_SCHEMAS[name]))
    .map((name) => {
      const def = TOOL_SCHEMAS[name];
      const argLines = Object.entries(def.args).map(([argName, argDef]) => {
        const req = argDef.required ? '必填' : `可选，默认=${JSON.stringify(argDef.default)}`;
        const mode = argDef.multiline ? `使用多行原始块 <<<LCA_ARG:${argName}>>> ... <<<LCA_END_ARG:${argName}>>>` : `单行 ${argName}: 值`;
        return `  - ${argName} (${req}；${mode})：${argDef.desc}`;
      });
      return `- **${name}**：${def.description}\n${argLines.join('\n')}`;
    })
    .join('\n');

  const poolModels = Array.isArray(options?.subagentPool) ? options.subagentPool : [];
  const subagentPoolSection = allowedTools.includes(TOOL_NAMES.SPAWN_SUBAGENT) && poolModels.length > 0
    ? [
        '',
        '### 可选子代理模型池（调用 spawn_subagent 时可按任务特长指定 model_id）',
        ...poolModels.map((m) => `- \`model_id: ${m.id}\` — ${m.name}${m.model ? ` (${m.model})` : ''}${m.specialty ? `：${m.specialty}` : ''}`),
      ]
    : [];

  return [
    '## 工具调用协议（纯文本防碰撞格式，严格遵守）',
    '当你需要查看、搜索、写入、修改工作区文件或校验角色卡时，请按下方纯文本格式输出工具调用；不要使用 JSON 转义包裹文件正文，也不要编造工具返回结果。',
    '',
    '### 语法格式',
    '```text',
    PROTOCOL_MARKERS.TOOL_CALL_BEGIN,
    'name: write_file',
    'path: src/example.html',
    '<<<LCA_ARG:content>>>',
    '这里直接写原始 HTML / CSS / JS / Markdown 正文，无需任何 JSON 转义',
    '<<<LCA_END_ARG:content>>>',
    PROTOCOL_MARKERS.TOOL_CALL_END,
    PROTOCOL_MARKERS.WAIT_TOOL_SENTINEL,
    '```',
    '',
    '### 关键规则',
    `1. 每次要调用工具时，可在同一回复中连续写 1~4 个 ${PROTOCOL_MARKERS.TOOL_CALL_BEGIN} ... ${PROTOCOL_MARKERS.TOOL_CALL_END} 块，并在最后一个工具块之后**立刻换行输出** ${PROTOCOL_MARKERS.WAIT_TOOL_SENTINEL} 停止生成，等待系统回传真实工具结果。`,
    `2. 严禁在 ${PROTOCOL_MARKERS.WAIT_TOOL_SENTINEL} 之后继续猜测或假装工具返回结果。`,
    '3. 当任务已完成、无需再调用工具时，直接用自然语言回复用户，不要输出工具块和哨兵。',
    '4. 写文件（write_file）、改文件（edit_file）和派发子代理（spawn_subagent）的多行正文必须放在 `<<<LCA_ARG:参数名>>>` 与 `<<<LCA_END_ARG:参数名>>>` 独占行之间；若正文内字面包含该标记，可追加自定义标签如 `<<<LCA_ARG:content:EOF1>>>` ... `<<<LCA_END_ARG:content:EOF1>>>` 防碰撞。',
    '',
    '### 当前可用工具列表',
    toolDocs,
    ...subagentPoolSection,
  ].join('\n');
}

export function formatToolResultsMessage(results) {
  const blocks = results.map((item) => {
    const statusLine = item.ok ? 'status: ok' : 'status: error';
    const body = typeof item.output === 'string'
      ? item.output
      : JSON.stringify(item.output ?? item.error ?? '', null, 2);
    return [
      PROTOCOL_MARKERS.TOOL_RESULT_BEGIN,
      `call_id: ${item.id}`,
      `name: ${item.name}`,
      statusLine,
      '<<<LCA_ARG:output>>>',
      body,
      '<<<LCA_END_ARG:output>>>',
      PROTOCOL_MARKERS.TOOL_RESULT_END,
    ].join('\n');
  });

  return `以下是系统执行工具后的真实返回结果，请基于这些结果继续下一步或总结回答：\n\n${blocks.join('\n\n')}`;
}

export function buildFormatCorrectionMessage(errors) {
  return [
    '你上一轮的工具调用格式存在语法或参数错误，系统未能执行：',
    ...errors.map((err, idx) => `${idx + 1}. ${err}`),
    '',
    `请严格按照 ${PROTOCOL_MARKERS.TOOL_CALL_BEGIN} ... ${PROTOCOL_MARKERS.TOOL_CALL_END} 并在末尾输出 ${PROTOCOL_MARKERS.WAIT_TOOL_SENTINEL} 重新输出本次工具调用（多行内容使用 <<<LCA_ARG:参数名>>> 与 <<<LCA_END_ARG:参数名>>> 包裹）。`,
  ].join('\n');
}
