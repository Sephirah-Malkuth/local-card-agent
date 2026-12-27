import path from 'node:path';
import { DEFAULT_WORKSPACE_ID } from '../../shared/constants.js';
import {
  assertSafePath,
  ensureWorkspaceDirs,
  fileExists,
} from '../user-workspace.mjs';
import { normalizeCardObject, validateCardStructure } from '../png-card.mjs';
import { compileSrcToCard, readJsonOptional } from './src-codec.mjs';

const VALID_REGEX_FLAGS_RE = /^[dgimsuvy]*$/;
const CRITICAL_HTML_TAGS = ['script', 'style'];
const ALLOWLISTED_BLOCK_TAGS = ['think', 'details', 'updatevariable'];
const MACRO_TYPO_RE = /\{\{\s*(chra|cahr|usre|uesr|getvars|setvars|addvars|incvars|decvars)\b/gi;
const UNCLOSED_MACRO_RE = /\{\{[^{}\n]{1,40}\}(?!\})/g;

function parseSlashRegex(raw) {
  const s = String(raw ?? '');
  if (!s) return { pattern: '', flags: '', isSlashLiteral: false };
  if (s.startsWith('/')) {
    let lastUnescaped = -1;
    for (let i = s.length - 1; i >= 1; i -= 1) {
      if (s[i] === '/') {
        let bs = 0;
        for (let b = i - 1; b >= 1 && s[b] === '\\'; b -= 1) bs += 1;
        if (bs % 2 === 0) {
          lastUnescaped = i;
          break;
        }
      }
    }
    if (lastUnescaped > 0) {
      const candidateFlags = s.slice(lastUnescaped + 1);
      if (/^[a-zA-Z]*$/.test(candidateFlags)) {
        return {
          pattern: s.slice(1, lastUnescaped),
          flags: candidateFlags,
          isSlashLiteral: true,
        };
      }
    }
  }
  return { pattern: s, flags: '', isSlashLiteral: false };
}

function stripFencedCodeBlocks(text) {
  return String(text || '').replace(/```[\s\S]*?```/g, '');
}

function countTagBalance(rawText, tagName) {
  const cleaned = stripFencedCodeBlocks(rawText);
  const openRe = new RegExp(`<${tagName}(?:\\s[^>]*)?>`, 'gi');
  const selfCloseRe = new RegExp(`<${tagName}(?:\\s[^>]*)?\\/>`, 'gi');
  const closeRe = new RegExp(`<\\/${tagName}\\s*>`, 'gi');
  const opens = (cleaned.match(openRe) || []).length - (cleaned.match(selfCloseRe) || []).length;
  const closes = (cleaned.match(closeRe) || []).length;
  return { opens, closes };
}

function checkTextFieldIssues(fieldLabel, rawText, issues) {
  const text = String(rawText || '');
  if (!text) return;

  // 1. Critical executable HTML tags (<script>, <style>) -> Error if unclosed
  for (const tag of CRITICAL_HTML_TAGS) {
    const { opens, closes } = countTagBalance(text, tag);
    if (opens !== closes) {
      issues.push({
        severity: 'error',
        code: 'UNCLOSED_CRITICAL_TAG',
        target: fieldLabel,
        message: `${fieldLabel} 存在未闭合或多余的 <${tag}> 标签（开 ${opens} / 闭 ${closes}），可能导致酒馆渲染错乱或脚本失效`,
      });
    }
  }

  // 2. Allowlisted structured block tags (<think>, <details>, <UpdateVariable>) -> Warning
  for (const tag of ALLOWLISTED_BLOCK_TAGS) {
    const { opens, closes } = countTagBalance(text, tag);
    if (opens !== closes) {
      issues.push({
        severity: 'warning',
        code: 'UNCLOSED_BLOCK_TAG',
        target: fieldLabel,
        message: `${fieldLabel} 的 <${tag}> 标签数量不匹配（开 ${opens} / 闭 ${closes}），建议检查是否漏闭合`,
      });
    }
  }

  // 3. Macro checks (strip <script>, <style>, fenced code, and EJS <%...%> first to avoid false positives)
  const macroScanText = stripFencedCodeBlocks(text)
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<%[\s\S]*?%>/g, '');

  const typoMatches = macroScanText.match(MACRO_TYPO_RE);
  if (typoMatches && typoMatches.length > 0) {
    const uniq = [...new Set(typoMatches.map((m) => m.trim()))].slice(0, 4);
    issues.push({
      severity: 'warning',
      code: 'MACRO_TYPO',
      target: fieldLabel,
      message: `${fieldLabel} 检测到疑似拼写错误的酒馆宏：${uniq.join('、')}`,
    });
  }

  const unclosedMacros = macroScanText.match(UNCLOSED_MACRO_RE);
  if (unclosedMacros && unclosedMacros.length > 0) {
    const uniq = [...new Set(unclosedMacros.map((m) => m.trim()))].slice(0, 4);
    issues.push({
      severity: 'warning',
      code: 'UNCLOSED_MACRO',
      target: fieldLabel,
      message: `${fieldLabel} 检测到疑似缺少闭合大括号的宏语法：${uniq.join('、')}`,
    });
  }
}

/**
 * Verifies that every file referenced by `greetings/manifest.json`, `worldbook/meta.json`,
 * and `regex/manifest.json` exists on disk inside `srcDir` (prevents silent empty wipes on hot writeback).
 */
export async function lintWorkspaceManifestLinks(srcDir) {
  const issues = [];
  const cardJsonPath = path.join(srcDir, 'card.json');
  if (!(await fileExists(cardJsonPath))) {
    issues.push({
      severity: 'error',
      code: 'MISSING_CARD_JSON',
      target: 'src/card.json',
      message: '缺少核心元数据文件 src/card.json',
    });
    return issues;
  }

  const checkManifestRows = async (manifestRel, rows, label) => {
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      if (!row || typeof row !== 'object') continue;
      const relFile = typeof row.file === 'string' ? row.file.trim() : '';
      if (!relFile) continue;
      try {
        const safe = await assertSafePath(srcDir, relFile, { allowMissing: true });
        if (!safe.relPath || !(await fileExists(safe.absPath))) {
          issues.push({
            severity: 'error',
            code: 'MANIFEST_MISSING_FILE',
            target: `src/${relFile}`,
            message: `${manifestRel} 第 ${i + 1} 项引用的${label}文件不存在：src/${relFile}（若直接回写会导致内容被静默清空）`,
          });
        }
      } catch (err) {
        issues.push({
          severity: 'error',
          code: 'MANIFEST_INVALID_PATH',
          target: manifestRel,
          message: `${manifestRel} 第 ${i + 1} 项包含非法路径 "${relFile}"：${err?.message || err}`,
        });
      }
    }
  };

  const [greetingManifest, wbMeta, regexManifest] = await Promise.all([
    readJsonOptional(path.join(srcDir, 'greetings', 'manifest.json'), null),
    readJsonOptional(path.join(srcDir, 'worldbook', 'meta.json'), null),
    readJsonOptional(path.join(srcDir, 'regex', 'manifest.json'), null),
  ]);

  if (Array.isArray(greetingManifest?.greetings)) {
    await checkManifestRows('src/greetings/manifest.json', greetingManifest.greetings, '开场白');
  }
  if (Array.isArray(wbMeta?.entries)) {
    await checkManifestRows('src/worldbook/meta.json', wbMeta.entries, '世界书条目');
  }
  if (Array.isArray(regexManifest?.scripts)) {
    await checkManifestRows('src/regex/manifest.json', regexManifest.scripts, '局部正则');
  }

  return issues;
}

/**
 * Pure zero-token static card linter (zero I/O, low false-positive, mobile high-signal pitfalls).
 */
export function lintCompiledCard(rawCard, { extraIssues = [] } = {}) {
  const base = validateCardStructure(rawCard);
  const issues = [...extraIssues];

  for (const errMsg of base.errors || []) {
    issues.push({ severity: 'error', code: 'SCHEMA_ERROR', target: 'card.json', message: errMsg });
  }
  for (const warnMsg of base.warnings || []) {
    issues.push({ severity: 'warning', code: 'SCHEMA_WARNING', target: 'card.json', message: warnMsg });
  }

  if (!rawCard || typeof rawCard !== 'object' || Array.isArray(rawCard)) {
    return finalizeLintResult(base, issues, {});
  }

  const card = normalizeCardObject(rawCard);
  const data = card.data;

  // 1. Text field tag & macro checks
  checkTextFieldIssues('角色设定 (description.md)', data.description, issues);
  checkTextFieldIssues('性格 (personality.md)', data.personality, issues);
  checkTextFieldIssues('场景 (scenario.md)', data.scenario, issues);
  checkTextFieldIssues('默认开场白 (first_mes)', data.first_mes, issues);
  (data.alternate_greetings || []).forEach((g, idx) => {
    checkTextFieldIssues(`备用开场白 #${idx + 1}`, g, issues);
  });
  checkTextFieldIssues('系统提示词 (system_prompt)', data.system_prompt, issues);
  checkTextFieldIssues('历史后指令 (post_history_instructions)', data.post_history_instructions, issues);

  // 2. Worldbook high-frequency pitfalls
  const wbEntries = Array.isArray(data.character_book?.entries) ? data.character_book.entries : [];
  wbEntries.forEach((entry, idx) => {
    if (!entry || typeof entry !== 'object') return;
    const label = `世界书「${entry.comment || `#${entry.id ?? idx}`}」`;
    if (entry.enabled !== false) {
      checkTextFieldIssues(label, entry.content, issues);
    }
    if (entry.enabled !== false && !entry.constant && Array.isArray(entry.keys)) {
      const shortKeys = [];
      const unsplitKeys = [];
      let hasEmptyKey = false;
      for (const rawKey of entry.keys) {
        const k = String(rawKey ?? '').trim();
        if (!k) {
          hasEmptyKey = true;
          continue;
        }
        const isSlashRegex = k.startsWith('/') && k.lastIndexOf('/') > 0;
        if (!isSlashRegex) {
          if (Array.from(k).length === 1) {
            shortKeys.push(k);
          }
          // Detect accidental comma-joined key string (e.g. "武器，装备，背包" or "sword, shield")
          const splitTokens = k.split(/[,，、]+/).map((t) => t.trim()).filter(Boolean);
          if (splitTokens.length >= 2 && k.length <= 60) {
            unsplitKeys.push(k);
          }
        }
      }
      if (hasEmptyKey) {
        issues.push({
          severity: 'warning',
          code: 'WORLDBOOK_EMPTY_KEY',
          target: label,
          message: `${label} 的 keys 数组中包含空字符串，请清理无用空项`,
        });
      }
      if (shortKeys.length > 0) {
        issues.push({
          severity: 'warning',
          code: 'WORLDBOOK_SHORT_KEY',
          target: label,
          message: `${label} 包含单字触发词（${shortKeys.slice(0, 5).map((k) => `"${k}"`).join('、')}），极易在对话中高频误触发浪费上下文`,
        });
      }
      if (unsplitKeys.length > 0) {
        issues.push({
          severity: 'warning',
          code: 'WORLDBOOK_UNSPLIT_KEYS',
          target: label,
          message: `${label} 的触发词疑似未拆分成数组元素（"${unsplitKeys[0]}"），酒馆会把它当成一整句精确匹配导致无法触发`,
        });
      }
    }
  });

  // 3. Local regex script compile check & placement execution order summary
  const regexScripts = Array.isArray(data.extensions?.regex_scripts) ? data.extensions.regex_scripts : [];
  const regexOrderByPlacement = {};

  regexScripts.forEach((script, idx) => {
    if (!script || typeof script !== 'object') return;
    const scriptLabel = `局部正则「${script.scriptName || `#${idx}`}」`;
    const isDisabled = Boolean(script.disabled);
    const rawFind = typeof script.findRegex === 'string' ? script.findRegex : '';

    if (!rawFind.trim()) {
      if (!isDisabled) {
        issues.push({
          severity: 'warning',
          code: 'REGEX_EMPTY_PATTERN',
          target: scriptLabel,
          message: `${scriptLabel} 已启用但 findRegex 为空`,
        });
      }
    } else {
      const parsed = parseSlashRegex(rawFind);
      if (parsed.isSlashLiteral && !VALID_REGEX_FLAGS_RE.test(parsed.flags)) {
        issues.push({
          severity: 'error',
          code: 'REGEX_SYNTAX_ERROR',
          target: scriptLabel,
          message: `${scriptLabel} 包含非法正则标志 "${parsed.flags}"`,
        });
      } else {
        try {
          // Compile-only syntax check (zero execution)
          // eslint-disable-next-line no-new
          new RegExp(parsed.pattern, parsed.flags);
        } catch (err) {
          issues.push({
            severity: 'error',
            code: 'REGEX_SYNTAX_ERROR',
            target: scriptLabel,
            message: `${scriptLabel} 正则语法编译失败：${err?.message || String(err)}`,
          });
        }
      }
    }

    const placements = Array.isArray(script.placement) ? script.placement : [];
    if (!isDisabled) {
      if (placements.length === 0) {
        issues.push({
          severity: 'warning',
          code: 'REGEX_EMPTY_PLACEMENT',
          target: scriptLabel,
          message: `${scriptLabel} 已启用但未勾选任何作用位置 (placement 为空)，不会生效`,
        });
      } else {
        for (const p of placements) {
          const pKey = String(p);
          if (!regexOrderByPlacement[pKey]) regexOrderByPlacement[pKey] = [];
          regexOrderByPlacement[pKey].push(script.scriptName || `#${idx}`);
        }
      }
    }
  });

  return finalizeLintResult(base, issues, regexOrderByPlacement);
}

function finalizeLintResult(base, issues, regexOrderByPlacement) {
  const errors = [];
  const warnings = [];
  const seenErr = new Set();
  const seenWarn = new Set();

  for (const item of issues) {
    if (item.severity === 'error') {
      if (!seenErr.has(item.message)) {
        seenErr.add(item.message);
        errors.push(item.message);
      }
    } else if (!seenWarn.has(item.message)) {
      seenWarn.add(item.message);
      warnings.push(item.message);
    }
  }

  const mdLines = [
    `## 零 Token 静态预检结果（${errors.length === 0 ? '结构通过' : `发现 ${errors.length} 个阻断错误`}，${warnings.length} 条提示）`,
  ];
  if (errors.length > 0) {
    mdLines.push('', '### 阻断错误（必须修复）');
    errors.forEach((e, i) => mdLines.push(`${i + 1}. ${e}`));
  }
  if (warnings.length > 0) {
    mdLines.push('', '### 高频坑提示（建议排查）');
    warnings.forEach((w, i) => mdLines.push(`${i + 1}. ${w}`));
  }
  if (errors.length === 0 && warnings.length === 0) {
    mdLines.push('', '未发现结构错误、断链文件、正则语法错误或高频误触发坑。');
  }

  return {
    valid: errors.length === 0,
    engine: 'node-linter',
    spec: base.spec,
    name: base.name,
    stats: base.stats,
    errors,
    warnings,
    issues,
    regexOrderByPlacement,
    summaryMarkdown: mdLines.join('\n'),
  };
}

/**
 * Full workspace zero-token static pre-check (manifest file-link verification + compiled card linter).
 */
export async function lintCardWorkspace(userCtx, workspaceId = DEFAULT_WORKSPACE_ID) {
  const dirs = await ensureWorkspaceDirs(userCtx, workspaceId);
  const manifestIssues = await lintWorkspaceManifestLinks(dirs.srcDir);
  const card = await compileSrcToCard(dirs.srcDir);
  const result = lintCompiledCard(card, { extraIssues: manifestIssues });
  return {
    ok: result.valid,
    workspaceId: dirs.workspaceId,
    ...result,
    pythonHint: '已运行内置零 Token 静态预检引擎（含 manifest 断链、世界书误触发词、正则语法与标签/宏校验）；如在 Termux 需完整 tw_card.py 可选执行 pkg install python。',
  };
}

function escapeRegExpLiteral(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchSingleWorldKey(sampleText, rawKey, { useRegex = false, caseSensitive = false, matchWholeWords = false } = {}) {
  const key = String(rawKey ?? '').trim();
  if (!key) return false;

  const parsed = parseSlashRegex(key);
  if ((parsed.isSlashLiteral || useRegex) && key.length <= 240) {
    try {
      const flags = parsed.isSlashLiteral
        ? parsed.flags.replace(/g/g, '')
        : (caseSensitive ? '' : 'i');
      const re = new RegExp(parsed.isSlashLiteral ? parsed.pattern : key, flags);
      return re.test(sampleText);
    } catch {
      return false;
    }
  }

  if (matchWholeWords && /^[a-zA-Z0-9_ -]+$/.test(key)) {
    const re = new RegExp(`\\b${escapeRegExpLiteral(key)}\\b`, caseSensitive ? '' : 'i');
    return re.test(sampleText);
  }

  if (caseSensitive) {
    return sampleText.includes(key);
  }
  return sampleText.toLowerCase().includes(key.toLowerCase());
}

/**
 * Zero-Token Worldbook Trigger Simulator:
 * Evaluates which worldbook entries would be activated by `sampleText` (constant + primary/secondary keys)
 * and estimates total injected tokens without spending a single LLM token.
 */
export function simulateWorldbookTriggers(rawCard, sampleText = '') {
  const card = normalizeCardObject(rawCard);
  const entries = Array.isArray(card.data?.character_book?.entries) ? card.data.character_book.entries : [];
  const text = String(sampleText ?? '');
  const triggered = [];
  let enabledEntries = 0;
  let constantCount = 0;
  let keywordCount = 0;
  let estimatedTokens = 0;

  entries.forEach((entry, idx) => {
    if (!entry || typeof entry !== 'object' || entry.enabled === false) return;
    enabledEntries += 1;

    const content = String(entry.content || '');
    const tokens = Math.ceil(content.length / 3);
    const ext = entry.extensions && typeof entry.extensions === 'object' ? entry.extensions : {};
    const common = {
      id: entry.id ?? idx,
      comment: String(entry.comment || `条目 #${entry.id ?? idx}`),
      position: ext.position ?? entry.position ?? 1,
      depth: ext.depth ?? 4,
      order: entry.insertion_order ?? 100,
      tokens,
      charLength: content.length,
    };

    if (entry.constant) {
      constantCount += 1;
      estimatedTokens += tokens;
      triggered.push({ ...common, reason: 'constant', matchedKeys: [] });
      return;
    }

    const keys = Array.isArray(entry.keys) ? entry.keys : [];
    const matchOpts = {
      useRegex: Boolean(entry.use_regex),
      caseSensitive: Boolean(ext.case_sensitive),
      matchWholeWords: Boolean(ext.match_whole_words),
    };
    const matchedPrimary = keys.filter((k) => matchSingleWorldKey(text, k, matchOpts));
    if (matchedPrimary.length === 0) return;

    const secKeys = Array.isArray(entry.secondary_keys) ? entry.secondary_keys.filter((k) => String(k || '').trim()) : [];
    if (entry.selective !== false && secKeys.length > 0) {
      const logic = Number(ext.selectiveLogic) || 0; // 0=AND_ANY, 1=NOT_ALL, 2=NOT_ANY, 3=AND_ALL
      const matchedSecCount = secKeys.filter((k) => matchSingleWorldKey(text, k, matchOpts)).length;
      if (logic === 0 && matchedSecCount === 0) return;
      if (logic === 1 && matchedSecCount === secKeys.length) return;
      if (logic === 2 && matchedSecCount > 0) return;
      if (logic === 3 && matchedSecCount < secKeys.length) return;
    }

    keywordCount += 1;
    estimatedTokens += tokens;
    triggered.push({ ...common, reason: 'keyword', matchedKeys: matchedPrimary });
  });

  triggered.sort((a, b) => (Number(a.order) || 100) - (Number(b.order) || 100));

  return {
    totalEntries: entries.length,
    enabledEntries,
    triggeredCount: triggered.length,
    constantCount,
    keywordCount,
    estimatedTokens,
    triggered,
  };
}

export async function simulateWorkspaceWorldbook(userCtx, workspaceId = DEFAULT_WORKSPACE_ID, sampleText = '') {
  const dirs = await ensureWorkspaceDirs(userCtx, workspaceId);
  const card = await compileSrcToCard(dirs.srcDir);
  return {
    ok: true,
    workspaceId: dirs.workspaceId,
    ...simulateWorldbookTriggers(card, sampleText),
  };
}
