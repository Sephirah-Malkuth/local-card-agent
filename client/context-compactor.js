import {
  DEFAULT_LIMITS,
  TOOL_NAMES,
  extractPlainTextFromMessageContent,
} from '../shared/constants.js';
import { PROTOCOL_MARKERS } from '../shared/tool-protocol.js';

const FOLDABLE_READ_ONLY_TOOLS = new Set([
  TOOL_NAMES.READ_FILE,
  TOOL_NAMES.SEARCH_FILES,
  TOOL_NAMES.LIST_FILES,
  TOOL_NAMES.WEB_SEARCH,
  TOOL_NAMES.INSPECT_ST_CONTEXT,
]);

const TOOL_RESULT_BLOCK_RE = new RegExp(
  `${PROTOCOL_MARKERS.TOOL_RESULT_BEGIN}\\n([\\s\\S]*?)\\n<<<LCA_ARG:output>>>\\n([\\s\\S]*?)\\n<<<LCA_END_ARG:output>>>\\n${PROTOCOL_MARKERS.TOOL_RESULT_END}`,
  'g',
);

const CONTEXT_OVERFLOW_PATTERNS = [
  /context[_\s-]*length[_\s-]*exceeded/i,
  /maximum\s+context\s+length/i,
  /prompt\s+is\s+too\s+long/i,
  /input\s+is\s+too\s+long/i,
  /too\s+many\s+tokens/i,
  /exceeds?\s+(?:the\s+)?max(?:imum)?\s+(?:number\s+of\s+)?tokens/i,
  /token\s+limit\s+exceeded/i,
  /reduce\s+the\s+length\s+of\s+the\s+messages/i,
  /request_too_large/i,
  /tokens?\s*>\s*max/i,
  /上下文(?:长度)?超(?:限|长)/,
];

function estimateCharsToTokens(chars) {
  const n = Math.max(0, Number(chars) || 0);
  return n > 0 ? Math.ceil(n / 3) : 0;
}

export function isContextLengthExceededError(error) {
  const code = String(error?.code || '').trim().toLowerCase();
  if (code === 'context_length_exceeded' || code === 'request_too_large') {
    return true;
  }
  const msg = String(error?.message || error || '');
  return CONTEXT_OVERFLOW_PATTERNS.some((re) => re.test(msg));
}

function summarizeFoldedToolOutput(toolName, rawOutput) {
  const origChars = rawOutput.length;
  let detail = '';

  try {
    const parsed = JSON.parse(rawOutput);
    if (parsed && typeof parsed === 'object') {
      if (toolName === TOOL_NAMES.READ_FILE) {
        const scope = parsed.scope ? `scope:${parsed.scope} ` : '';
        const filePath = parsed.path || '文件';
        const range = (parsed.start_line && parsed.end_line)
          ? `L${parsed.start_line}-L${parsed.end_line}`
          : '';
        detail = `${scope}${filePath}${range ? ` (${range})` : ''}`;
      } else if (toolName === TOOL_NAMES.SEARCH_FILES) {
        const q = parsed.query ? `"${String(parsed.query).slice(0, 40)}"` : '';
        const cnt = Array.isArray(parsed.matches) ? parsed.matches.length : (parsed.match_count ?? '');
        detail = `query=${q}${cnt !== '' ? `, ${cnt} 条匹配` : ''}`;
      } else if (toolName === TOOL_NAMES.LIST_FILES) {
        const scope = parsed.scope ? `scope:${parsed.scope} ` : '';
        const dir = parsed.path || '.';
        const cnt = Array.isArray(parsed.entries) ? parsed.entries.length : '';
        detail = `${scope}${dir}${cnt !== '' ? ` (${cnt} 项)` : ''}`;
      } else if (toolName === TOOL_NAMES.INSPECT_ST_CONTEXT) {
        detail = `酒馆只读快照（字符=${parsed.activeCharacterName || '无'}）`;
      } else if (toolName === TOOL_NAMES.WEB_SEARCH) {
        const q = parsed.query ? `"${String(parsed.query).slice(0, 40)}"` : '';
        const cnt = parsed.resultCount ?? (Array.isArray(parsed.results) ? parsed.results.length : '');
        detail = `query=${q}${cnt !== '' ? `, ${cnt} 条结果` : ''}`;
      }
    }
  } catch {
    // Plain-text output (e.g. formatted web_search text)
    const firstLine = rawOutput.split('\n').map((l) => l.trim()).find(Boolean) || '';
    if (firstLine) {
      detail = firstLine.slice(0, 80);
    }
  }

  const rereadHint = toolName === TOOL_NAMES.READ_FILE
    ? '如需原文请重新调用 read_file'
    : `如需完整输出请重新调用 ${toolName}`;

  return `[已自动折叠早期只读输出：${toolName}${detail ? ` · ${detail}` : ''} · 原约 ${origChars} 字 — ${rereadHint}]`;
}

/**
 * Layer 1 (zero-token, non-destructive) context folding:
 * Returns a fresh prompt-only message view where bulky read-only tool outputs older than the
 * most recent `keepRecent` messages are folded into compact placeholders.
 * NEVER mutates the original `sessionMessages` array or its elements.
 */
export function foldToolResultsView(
  sessionMessages = [],
  {
    keepRecent = DEFAULT_LIMITS.CONTEXT_FOLD_KEEP_RECENT,
    minBlockChars = DEFAULT_LIMITS.CONTEXT_FOLD_MIN_BLOCK_CHARS,
  } = {},
) {
  const list = Array.isArray(sessionMessages) ? sessionMessages : [];
  const keepCount = Math.max(1, Number(keepRecent) || DEFAULT_LIMITS.CONTEXT_FOLD_KEEP_RECENT);
  const cutoff = Math.max(0, list.length - keepCount);

  let foldedCount = 0;
  let savedChars = 0;

  const view = list.map((msg, idx) => {
    if (idx >= cutoff || !msg || msg.role !== 'user' || typeof msg.content !== 'string') {
      return msg;
    }
    const isToolResult = msg.meta?.kind === 'tool_result'
      || msg.content.includes(PROTOCOL_MARKERS.TOOL_RESULT_BEGIN);
    if (!isToolResult) return msg;

    let changed = false;
    const replaced = msg.content.replace(TOOL_RESULT_BLOCK_RE, (fullMatch, headerPart, outputBody) => {
      const nameMatch = /^name:\s*([a-zA-Z0-9_]+)\s*$/m.exec(headerPart);
      const statusMatch = /^status:\s*([a-zA-Z0-9_]+)\s*$/m.exec(headerPart);
      const toolName = nameMatch ? nameMatch[1].trim() : '';
      const status = statusMatch ? statusMatch[1].trim() : '';

      if (
        status !== 'ok'
        || !FOLDABLE_READ_ONLY_TOOLS.has(toolName)
        || outputBody.length < minBlockChars
      ) {
        return fullMatch;
      }

      const compactBody = summarizeFoldedToolOutput(toolName, outputBody);
      if (compactBody.length >= outputBody.length) {
        return fullMatch;
      }

      changed = true;
      foldedCount += 1;
      savedChars += outputBody.length - compactBody.length;
      return [
        PROTOCOL_MARKERS.TOOL_RESULT_BEGIN,
        headerPart,
        '<<<LCA_ARG:output>>>',
        compactBody,
        '<<<LCA_END_ARG:output>>>',
        PROTOCOL_MARKERS.TOOL_RESULT_END,
      ].join('\n');
    });

    if (!changed) return msg;
    return { ...msg, content: replaced };
  });

  return {
    messages: view,
    foldedCount,
    savedChars,
    savedTokens: estimateCharsToTokens(savedChars),
  };
}

/**
 * Selects a safe split index for Layer 2 history archival & compaction.
 * Guarantees:
 * - Preserves at least `keepRecent` trailing messages;
 * - Prefers keeping the latest `user_input` turn intact when older multi-turn history exists;
 * - Also supports compacting long single-turn tool chains (where a single `user_input` triggers
 *   many sequential tool calls) by archiving early tool pairs while capturing the user goal in summary;
 * - Never splits an assistant `tool_turn` away from its paired `tool_result` / `format_correction` user message.
 */
export function selectCompactionSplit(
  sessionMessages = [],
  { keepRecent = DEFAULT_LIMITS.CONTEXT_COMPACT_KEEP_RECENT } = {},
) {
  const list = Array.isArray(sessionMessages) ? sessionMessages : [];
  const minKeep = Math.max(2, Number(keepRecent) || DEFAULT_LIMITS.CONTEXT_COMPACT_KEEP_RECENT);

  if (list.length <= minKeep + 1) {
    return { canCompact: false, splitIndex: 0, toArchive: [], toKeep: list };
  }

  const alignBoundary = (idx) => {
    let cursor = Math.max(0, Math.min(idx, list.length - 1));
    // Avoid starting `toKeep` with an orphaned `tool_result` or `format_correction`
    while (
      cursor > 0
      && (list[cursor]?.meta?.kind === 'tool_result'
        || list[cursor]?.meta?.kind === 'format_correction')
    ) {
      cursor -= 1;
    }
    return cursor;
  };

  let latestUserInputIdx = -1;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i]?.role === 'user' && list[i]?.meta?.kind === 'user_input') {
      latestUserInputIdx = i;
      break;
    }
  }

  const rawTailSplit = list.length - minKeep;
  let splitIndex = rawTailSplit;

  // Prefer keeping the latest user_input verbatim in `toKeep` whenever enough older turns exist before it.
  // Otherwise (long single-turn tool chain after `latestUserInputIdx`), fall back to `rawTailSplit`
  // so long multi-step runs can still compact repeatedly without hitting a dead zone!
  if (latestUserInputIdx >= 0 && splitIndex > latestUserInputIdx) {
    const candidateBeforeUser = alignBoundary(latestUserInputIdx);
    if (candidateBeforeUser >= 2) {
      splitIndex = candidateBeforeUser;
    } else {
      splitIndex = alignBoundary(rawTailSplit);
    }
  } else {
    splitIndex = alignBoundary(splitIndex);
  }

  if (splitIndex < 2) {
    return { canCompact: false, splitIndex: 0, toArchive: [], toKeep: list };
  }

  return {
    canCompact: true,
    splitIndex,
    toArchive: list.slice(0, splitIndex),
    toKeep: list.slice(splitIndex),
  };
}

/**
 * Zero-token deterministic fallback summary used when upstream rejects even the summary call
 * due to hard context limits (guarantees long sessions NEVER deadlock).
 */
export function buildDeterministicCompactionSummary({
  archivedMessages = [],
  touchedFiles = [],
  archiveFile = '',
} = {}) {
  const userGoals = [];
  const priorSummaries = [];
  const toolStats = new Map();
  const keyAssistantNotes = [];

  for (const msg of (archivedMessages || [])) {
    if (!msg) continue;
    const plain = extractPlainTextFromMessageContent(msg.content).trim();
    if (!plain) continue;
    const kind = msg.meta?.kind;

    if (kind === 'compaction_summary') {
      priorSummaries.push(plain.slice(0, 800));
      continue;
    }
    if (msg.role === 'user' && kind !== 'tool_result' && kind !== 'format_correction') {
      userGoals.push(plain.replace(/\s+/g, ' ').slice(0, 600));
      continue;
    }
    if (msg.role === 'assistant') {
      if (Array.isArray(msg.meta?.toolCalls)) {
        for (const call of msg.meta.toolCalls) {
          const name = String(call?.name || 'tool');
          const target = call?.args?.path || call?.args?.find_regex || call?.args?.subcommand || call?.args?.query || '';
          const entry = toolStats.get(name) || { count: 0, targets: new Set() };
          entry.count += 1;
          if (target && entry.targets.size < 6) entry.targets.add(String(target).slice(0, 60));
          toolStats.set(name, entry);
        }
      } else if (kind === 'final' || !kind) {
        keyAssistantNotes.push(plain.replace(/\s+/g, ' ').slice(0, 220));
      }
    }
  }

  const lines = [
    `【早期会话自动归档摘要（已归档 ${archivedMessages.length} 条消息${archiveFile ? ` → ${archiveFile}` : ''}）】`,
    '',
  ];

  if (priorSummaries.length > 0) {
    lines.push('### 承接更早归档背景');
    lines.push(priorSummaries[priorSummaries.length - 1]);
    lines.push('');
  }

  if (userGoals.length > 0) {
    lines.push('### 用户核心需求轨迹');
    const picked = userGoals.length <= 5
      ? userGoals
      : [userGoals[0], ...userGoals.slice(-4)];
    picked.forEach((g, idx) => lines.push(`${idx + 1}. ${g}`));
    lines.push('');
  }

  if (Array.isArray(touchedFiles) && touchedFiles.length > 0) {
    lines.push('### 已修改/写入的工作区文件');
    lines.push(touchedFiles.slice(0, 30).map((f) => `- \`${f}\``).join('\n'));
    lines.push('');
  }

  if (toolStats.size > 0) {
    lines.push('### 历史工具调用汇总');
    for (const [name, info] of toolStats.entries()) {
      const targetsStr = info.targets.size > 0 ? `（涉及：${[...info.targets].join('、')}）` : '';
      lines.push(`- ${name} × ${info.count}${targetsStr}`);
    }
    lines.push('');
  }

  if (keyAssistantNotes.length > 0) {
    lines.push('### 近期关键结论');
    keyAssistantNotes.slice(-3).forEach((note) => lines.push(`- ${note}`));
    lines.push('');
  }

  lines.push('提示：完整历史原文已安全归档至本地 `.sessions/` 目录，如需查阅具体源码细节请使用 `read_file` 重新读取当前最新文件。');

  const text = lines.join('\n').trim();
  return text.length > 3200 ? `${text.slice(0, 3200)}\n...[摘要已截断]` : text;
}

/**
 * Builds clean, tool-free messages for asking the current LLM channel to produce
 * a concise structured progress summary of `archivedMessages`.
 */
export function buildLlmCompactionMessages({
  archivedMessages = [],
  touchedFiles = [],
  maxTranscriptChars = 24_000,
} = {}) {
  // Fold bulky read-only outputs first so the summarization prompt itself stays compact
  const folded = foldToolResultsView(archivedMessages, { keepRecent: 1, minBlockChars: 300 });
  const lines = [];
  let charBudget = maxTranscriptChars;

  for (const msg of folded.messages) {
    if (!msg) continue;
    const roleTag = msg.role === 'assistant' ? 'ASSISTANT' : 'USER';
    const plain = extractPlainTextFromMessageContent(msg.content).trim();
    if (!plain) continue;
    const clipped = plain.length > 1800 ? `${plain.slice(0, 1800)}\n...[略]` : plain;
    const entry = `[${roleTag}]\n${clipped}`;
    if (entry.length > charBudget) {
      if (charBudget > 200) {
        lines.push(`${entry.slice(0, charBudget)}\n...[更早内容已截断]`);
      }
      break;
    }
    lines.push(entry);
    charBudget -= entry.length;
  }

  const touchedNote = Array.isArray(touchedFiles) && touchedFiles.length > 0
    ? `当前工作区已改文件：${touchedFiles.join(', ')}\n\n`
    : '';

  return [
    {
      role: 'system',
      content: '你是「本地Agent写卡器」的上下文压缩助手。请将用户与写卡助手的历史对话压缩为高密度、准确、可直接续写的结构化中文进度摘要。严禁调用任何工具，严禁编造未出现过的文件名或设定，总字数控制在 1200 字以内。',
    },
    {
      role: 'user',
      content: [
        '请按以下 4 节整理早期对话进展：',
        '1. **用户核心目标与约束**',
        '2. **已改文件与当前源码状态**',
        '3. **已确认的角色/世界书/正则/前端关键设定**',
        '4. **尚未完成的待办与注意事项**',
        '',
        touchedNote + lines.join('\n\n---\n\n'),
      ].join('\n'),
    },
  ];
}

export function buildCompactionSummaryMessage({
  summaryText,
  archivedCount,
  archiveFile = '',
  mode = 'llm',
}) {
  const header = `【上下文自动归档摘要｜已归档 ${archivedCount} 条早期消息${archiveFile ? ` (${archiveFile})` : ''}】`;
  const cleanBody = String(summaryText || '').trim();
  const content = cleanBody.startsWith('【') ? cleanBody : `${header}\n\n${cleanBody}`;
  return {
    role: 'user',
    content,
    ts: Date.now(),
    meta: {
      kind: 'compaction_summary',
      archiveFile: String(archiveFile || ''),
      archivedCount: Number(archivedCount) || 0,
      compactionMode: mode === 'llm' ? 'llm' : 'deterministic',
    },
  };
}

export function estimateMessagesArrayTokens(messages = []) {
  let chars = 0;
  for (const m of (messages || [])) {
    if (!m) continue;
    chars += extractPlainTextFromMessageContent(m.content).length + 12;
  }
  return estimateCharsToTokens(chars);
}
