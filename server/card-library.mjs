import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { DEFAULT_LIMITS, DEFAULT_WORKSPACE_ID } from '../shared/constants.js';
import {
  WorkspaceError,
  assertSafePath,
  atomicWriteFile,
  ensureWorkspaceDirs,
  fileExists,
  validateWorkspaceId,
} from './user-workspace.mjs';
import {
  createMinimalPngBuffer,
  normalizeCardObject,
  readCardFromPngBuffer,
  validateCardStructure,
  writeCardToPngBuffer,
} from './png-card.mjs';
import {
  createCheckpoint,
  listCheckpoints,
  restoreCheckpoint,
  savePermanentOriginalBackup,
} from './checkpoints.mjs';
import { withCardLock } from './sandbox-tools.mjs';

function sha256(bufOrStr) {
  return crypto.createHash('sha256').update(bufOrStr).digest('hex');
}

function slugifyFilePart(raw, fallback = 'item') {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '-')
    .replace(/\s+/g, '_')
    .replace(/\.+$/g, '')
    .slice(0, 42);
  return cleaned || fallback;
}

function makeWorkspaceIdFromName(rawName, prefix = 'card') {
  const ascii = String(rawName || '')
    .normalize('NFKD')
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 36);
  const suffix = crypto.randomBytes(3).toString('hex');
  const base = ascii ? `${ascii}_${suffix}` : `${prefix}_${suffix}`;
  return validateWorkspaceId(base);
}

function sanitizeAvatarFileName(cardName) {
  const stem = String(cardName || 'New_Card')
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_')
    .replace(/\.+$/g, '')
    .slice(0, 64) || 'New_Card';
  return `${stem}.png`;
}

// ── External Worldbook ↔ CCV3 character_book Conversion & Merge ──

const POSITION_NUM_TO_STR = (num) => (Number(num) === 0 ? 'before_char' : 'after_char');
const POSITION_STR_TO_NUM = (str) => (str === 'before_char' ? 0 : 1);

export function convertStWorldInfoToCharacterBook(stWorldObj, worldName = '') {
  const rawEntriesObj = stWorldObj?.entries;
  const rawList = Array.isArray(rawEntriesObj)
    ? rawEntriesObj
    : (rawEntriesObj && typeof rawEntriesObj === 'object' ? Object.values(rawEntriesObj) : []);

  const entries = rawList
    .filter((e) => e && typeof e === 'object')
    .map((e, idx) => {
      const numericPos = Number.isFinite(Number(e.position)) ? Number(e.position) : 1;
      const id = Number.isFinite(Number(e.uid)) ? Number(e.uid) : (Number.isFinite(Number(e.id)) ? Number(e.id) : idx);
      return {
        id,
        keys: Array.isArray(e.key) ? e.key.map(String) : (Array.isArray(e.keys) ? e.keys.map(String) : []),
        secondary_keys: Array.isArray(e.keysecondary)
          ? e.keysecondary.map(String)
          : (Array.isArray(e.secondary_keys) ? e.secondary_keys.map(String) : []),
        comment: String(e.comment || ''),
        content: String(e.content || ''),
        constant: Boolean(e.constant),
        selective: e.selective !== undefined ? Boolean(e.selective) : true,
        insertion_order: Number.isFinite(Number(e.order))
          ? Number(e.order)
          : (Number.isFinite(Number(e.insertion_order)) ? Number(e.insertion_order) : 100),
        enabled: e.disable !== undefined ? !e.disable : (e.enabled !== false),
        position: POSITION_NUM_TO_STR(numericPos),
        use_regex: Boolean(e.use_regex),
        extensions: {
          position: numericPos,
          exclude_recursion: Boolean(e.excludeRecursion),
          display_index: Number.isFinite(Number(e.displayIndex)) ? Number(e.displayIndex) : idx,
          probability: Number.isFinite(Number(e.probability)) ? Number(e.probability) : 100,
          useProbability: e.useProbability !== undefined ? Boolean(e.useProbability) : true,
          depth: Number.isFinite(Number(e.depth)) ? Number(e.depth) : 4,
          selectiveLogic: Number.isFinite(Number(e.selectiveLogic)) ? Number(e.selectiveLogic) : 0,
          group: String(e.group || ''),
          group_override: Boolean(e.groupOverride),
          group_weight: Number.isFinite(Number(e.groupWeight)) ? Number(e.groupWeight) : 100,
          prevent_recursion: Boolean(e.preventRecursion),
          delay_until_recursion: Boolean(e.delayUntilRecursion),
          scan_depth: e.scanDepth ?? null,
          match_whole_words: e.matchWholeWords ?? null,
          use_group_scoring: e.useGroupScoring ?? false,
          case_sensitive: e.caseSensitive ?? null,
          automation_id: String(e.automationId || ''),
          role: Number.isFinite(Number(e.role)) ? Number(e.role) : 0,
          vectorized: Boolean(e.vectorized),
          sticky: Number.isFinite(Number(e.sticky)) ? Number(e.sticky) : 0,
          cooldown: Number.isFinite(Number(e.cooldown)) ? Number(e.cooldown) : 0,
          delay: Number.isFinite(Number(e.delay)) ? Number(e.delay) : 0,
        },
      };
    });

  return {
    name: String(stWorldObj?.name || worldName || ''),
    description: String(stWorldObj?.description || ''),
    extensions: stWorldObj?.extensions && typeof stWorldObj.extensions === 'object' ? { ...stWorldObj.extensions } : {},
    entries,
  };
}

export function convertCharacterBookToStWorldInfo(characterBook) {
  const rawEntries = Array.isArray(characterBook?.entries) ? characterBook.entries : [];
  const entriesObj = {};

  rawEntries.forEach((entry, idx) => {
    const ext = entry?.extensions && typeof entry.extensions === 'object' ? entry.extensions : {};
    const uid = Number.isFinite(Number(entry?.id)) ? Number(entry.id) : idx;
    const numericPos = Number.isFinite(Number(ext.position))
      ? Number(ext.position)
      : POSITION_STR_TO_NUM(entry?.position);

    entriesObj[String(uid)] = {
      uid,
      key: Array.isArray(entry?.keys) ? entry.keys.map(String) : [],
      keysecondary: Array.isArray(entry?.secondary_keys) ? entry.secondary_keys.map(String) : [],
      comment: String(entry?.comment || ''),
      content: String(entry?.content || ''),
      constant: Boolean(entry?.constant),
      vectorized: Boolean(ext.vectorized),
      selective: entry?.selective !== undefined ? Boolean(entry.selective) : true,
      selectiveLogic: Number.isFinite(Number(ext.selectiveLogic)) ? Number(ext.selectiveLogic) : 0,
      addMemo: true,
      order: Number.isFinite(Number(entry?.insertion_order)) ? Number(entry.insertion_order) : 100,
      position: numericPos,
      disable: entry?.enabled === false,
      excludeRecursion: Boolean(ext.exclude_recursion),
      preventRecursion: Boolean(ext.prevent_recursion),
      delayUntilRecursion: Boolean(ext.delay_until_recursion),
      probability: Number.isFinite(Number(ext.probability)) ? Number(ext.probability) : 100,
      useProbability: ext.useProbability !== undefined ? Boolean(ext.useProbability) : true,
      depth: Number.isFinite(Number(ext.depth)) ? Number(ext.depth) : 4,
      group: String(ext.group || ''),
      groupOverride: Boolean(ext.group_override),
      groupWeight: Number.isFinite(Number(ext.group_weight)) ? Number(ext.group_weight) : 100,
      scanDepth: ext.scan_depth ?? null,
      caseSensitive: ext.case_sensitive ?? null,
      matchWholeWords: ext.match_whole_words ?? null,
      useGroupScoring: ext.use_group_scoring ?? null,
      automationId: String(ext.automation_id || ''),
      role: Number.isFinite(Number(ext.role)) ? Number(ext.role) : 0,
      sticky: Number.isFinite(Number(ext.sticky)) ? Number(ext.sticky) : 0,
      cooldown: Number.isFinite(Number(ext.cooldown)) ? Number(ext.cooldown) : 0,
      delay: Number.isFinite(Number(ext.delay)) ? Number(ext.delay) : 0,
      displayIndex: Number.isFinite(Number(ext.display_index)) ? Number(ext.display_index) : idx,
      use_regex: Boolean(entry?.use_regex),
    };
  });

  return { entries: entriesObj };
}

/**
 * Merges a bound ST external worldbook into the card's `character_book`.
 * External entries take precedence (matching ST's runtime authority), while preserving
 * non-colliding embedded-only entries and book-level metadata.
 */
export function mergeExternalWorldIntoCard(cardObj, stWorldObj, worldName) {
  const card = normalizeCardObject(cardObj);
  const extBook = convertStWorldInfoToCharacterBook(stWorldObj, worldName);
  const embeddedBook = card.data.character_book && typeof card.data.character_book === 'object'
    ? card.data.character_book
    : null;

  const mergedEntries = [...extBook.entries];
  const extIds = new Set(extBook.entries.map((e) => e.id));
  const extComments = new Set(
    extBook.entries.map((e) => String(e.comment || '').trim().toLowerCase()).filter(Boolean),
  );

  let preservedEmbeddedCount = 0;
  if (embeddedBook && Array.isArray(embeddedBook.entries)) {
    let nextId = mergedEntries.reduce((m, e) => Math.max(m, Number(e.id) || 0), -1) + 1;
    for (const emb of embeddedBook.entries) {
      if (!emb || typeof emb !== 'object') continue;
      const embComment = String(emb.comment || '').trim().toLowerCase();
      if (extIds.has(emb.id) || (embComment && extComments.has(embComment))) {
        continue;
      }
      const copy = JSON.parse(JSON.stringify(emb));
      if (extIds.has(copy.id)) {
        copy.id = nextId;
        nextId += 1;
      }
      mergedEntries.push(copy);
      preservedEmbeddedCount += 1;
    }
  }

  card.data.character_book = {
    name: worldName || extBook.name || embeddedBook?.name || `${card.data.name || 'Card'} World`,
    description: extBook.description || embeddedBook?.description || '',
    extensions: {
      ...(embeddedBook?.extensions && typeof embeddedBook.extensions === 'object' ? embeddedBook.extensions : {}),
      ...(extBook.extensions || {}),
    },
    entries: mergedEntries,
  };

  if (worldName) {
    card.data.extensions.world = worldName;
  }

  return {
    card,
    externalEntryCount: extBook.entries.length,
    preservedEmbeddedCount,
    totalEntryCount: mergedEntries.length,
  };
}

// ── Unpack Card ↔ Editable Human-Readable `src/` Layout ──

const CORE_DATA_KEYS = new Set([
  'name', 'description', 'personality', 'scenario', 'first_mes', 'mes_example',
  'creator_notes', 'system_prompt', 'post_history_instructions',
  'alternate_greetings', 'group_only_greetings', 'tags', 'creator',
  'character_version', 'extensions', 'character_book',
]);

const CORE_TOP_KEYS = new Set([
  'spec', 'spec_version', 'name', 'description', 'personality', 'scenario',
  'first_mes', 'mes_example', 'creatorcomment', 'tags', 'data',
]);

async function writeCleanDirFiles(targetDir, fileMap) {
  await fs.rm(targetDir, { recursive: true, force: true });
  await fs.mkdir(targetDir, { recursive: true });
  for (const [relPath, content] of fileMap.entries()) {
    const abs = path.join(targetDir, relPath);
    await atomicWriteFile(abs, content);
  }
}

export async function unpackCardToSrc(srcDir, cardObj) {
  const card = normalizeCardObject(cardObj);
  const data = card.data;
  const files = new Map();

  // Separate residual top-level & data fields so round-trip is lossless
  const extraTop = {};
  for (const [k, v] of Object.entries(card)) {
    if (!CORE_TOP_KEYS.has(k)) extraTop[k] = v;
  }
  const extraData = {};
  for (const [k, v] of Object.entries(data)) {
    if (!CORE_DATA_KEYS.has(k)) extraData[k] = v;
  }

  const extCopy = { ...(data.extensions || {}) };
  const regexScripts = Array.isArray(extCopy.regex_scripts) ? extCopy.regex_scripts : [];
  const tavernHelper = extCopy.tavern_helper !== undefined ? extCopy.tavern_helper : null;
  delete extCopy.regex_scripts;
  delete extCopy.tavern_helper;

  // 1. Core metadata JSON
  files.set('card.json', JSON.stringify({
    spec: card.spec,
    spec_version: card.spec_version,
    name: data.name,
    creator: data.creator,
    character_version: data.character_version,
    tags: data.tags,
    creator_notes: data.creator_notes,
    system_prompt: data.system_prompt,
    post_history_instructions: data.post_history_instructions,
    extensions: extCopy,
  }, null, 2));

  // 2. Core prose fields as Markdown
  files.set('description.md', data.description || '');
  files.set('personality.md', data.personality || '');
  files.set('scenario.md', data.scenario || '');
  files.set('mes_example.md', data.mes_example || '');

  // 3. Greetings
  const greetingManifest = [];
  files.set('greetings/000-first_mes.md', data.first_mes || '');
  greetingManifest.push({ kind: 'default', file: 'greetings/000-first_mes.md' });

  (data.alternate_greetings || []).forEach((text, i) => {
    const rel = `greetings/${String(i + 1).padStart(3, '0')}-alt.md`;
    files.set(rel, String(text ?? ''));
    greetingManifest.push({ kind: 'alternate', index: i, file: rel });
  });

  (data.group_only_greetings || []).forEach((text, i) => {
    const rel = `greetings/group-${String(i).padStart(3, '0')}.md`;
    files.set(rel, String(text ?? ''));
    greetingManifest.push({ kind: 'groupOnly', index: i, file: rel });
  });
  files.set('greetings/manifest.json', JSON.stringify({ greetings: greetingManifest }, null, 2));

  // 4. Worldbook entries
  const book = data.character_book || {
    name: data.extensions?.world || `${data.name || 'Card'} World`,
    description: '',
    extensions: {},
    entries: [],
  };
  const wbMetaEntries = [];
  const usedEntryFiles = new Set();
  (book.entries || []).forEach((entry, idx) => {
    const stem = `${String(idx).padStart(3, '0')}-${slugifyFilePart(entry.comment || `entry_${idx}`)}`;
    let rel = `worldbook/entries/${stem}.md`;
    let suffix = 1;
    while (usedEntryFiles.has(rel)) {
      rel = `worldbook/entries/${stem}_${suffix}.md`;
      suffix += 1;
    }
    usedEntryFiles.add(rel);
    files.set(rel, String(entry.content || ''));
    const entryMeta = { ...entry };
    delete entryMeta.content;
    wbMetaEntries.push({ file: rel, entry: entryMeta });
  });
  files.set('worldbook/meta.json', JSON.stringify({
    name: book.name || '',
    description: book.description || '',
    extensions: book.extensions && typeof book.extensions === 'object' ? book.extensions : {},
    entries: wbMetaEntries,
  }, null, 2));

  // 5. Local regex scripts
  if (regexScripts.length > 0) {
    const regexManifest = [];
    regexScripts.forEach((script, idx) => {
      const rel = `regex/${String(idx).padStart(3, '0')}-${slugifyFilePart(script?.scriptName || `regex_${idx}`)}.json`;
      files.set(rel, JSON.stringify(script, null, 2));
      regexManifest.push({ file: rel, scriptName: script?.scriptName || '' });
    });
    files.set('regex/manifest.json', JSON.stringify({ scripts: regexManifest }, null, 2));
  }

  // 6. TavernHelper scripts/variables (lossless)
  if (tavernHelper !== null) {
    files.set('scripts/tavern_helper.json', JSON.stringify(tavernHelper, null, 2));
  }

  // 7. Residual lossless bag (only when non-empty)
  if (Object.keys(extraTop).length > 0 || Object.keys(extraData).length > 0) {
    files.set('residual.json', JSON.stringify({ extraTop, extraData }, null, 2));
  }

  await writeCleanDirFiles(srcDir, files);
  return [...files.keys()].sort();
}

async function readTextOptional(filePath, fallback = '') {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return fallback;
    throw err;
  }
}

async function readJsonOptional(filePath, fallback = null) {
  const raw = await readTextOptional(filePath, '');
  if (!raw.trim()) return fallback;
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new WorkspaceError(`解析 JSON 文件失败 (${path.basename(filePath)})：${err.message}`, 400, 'INVALID_SRC_JSON');
  }
}

export async function compileSrcToCard(srcDir) {
  const cardMeta = await readJsonOptional(path.join(srcDir, 'card.json'), null);
  if (!cardMeta || typeof cardMeta !== 'object') {
    throw new WorkspaceError('当前工作区缺少有效的 src/card.json，请先从酒馆入库或新建空白卡。', 400, 'MISSING_CARD_JSON');
  }

  const [description, personality, scenario, mesExample, greetingManifest, wbMeta, regexManifest, tavernHelper, residual] = await Promise.all([
    readTextOptional(path.join(srcDir, 'description.md'), ''),
    readTextOptional(path.join(srcDir, 'personality.md'), ''),
    readTextOptional(path.join(srcDir, 'scenario.md'), ''),
    readTextOptional(path.join(srcDir, 'mes_example.md'), ''),
    readJsonOptional(path.join(srcDir, 'greetings', 'manifest.json'), null),
    readJsonOptional(path.join(srcDir, 'worldbook', 'meta.json'), null),
    readJsonOptional(path.join(srcDir, 'regex', 'manifest.json'), null),
    readJsonOptional(path.join(srcDir, 'scripts', 'tavern_helper.json'), null),
    readJsonOptional(path.join(srcDir, 'residual.json'), null),
  ]);

  // Compile greetings
  let firstMes = '';
  const alternateGreetings = [];
  const groupOnlyGreetings = [];

  if (Array.isArray(greetingManifest?.greetings)) {
    for (const item of greetingManifest.greetings) {
      const { absPath } = await assertSafePath(srcDir, item.file, { allowMissing: true });
      const text = await readTextOptional(absPath, '');
      if (item.kind === 'default') firstMes = text;
      else if (item.kind === 'groupOnly') groupOnlyGreetings.push(text);
      else alternateGreetings.push(text);
    }
  } else {
    firstMes = await readTextOptional(path.join(srcDir, 'greetings', '000-first_mes.md'), '');
  }

  // Compile worldbook
  let characterBook = undefined;
  if (wbMeta && typeof wbMeta === 'object') {
    const entries = [];
    for (const row of wbMeta.entries || []) {
      const { absPath } = await assertSafePath(srcDir, row.file, { allowMissing: true });
      const content = await readTextOptional(absPath, '');
      entries.push({
        ...(row.entry || {}),
        content,
      });
    }
    characterBook = {
      name: String(wbMeta.name || ''),
      description: String(wbMeta.description || ''),
      extensions: wbMeta.extensions && typeof wbMeta.extensions === 'object' ? wbMeta.extensions : {},
      entries,
    };
  }

  // Compile regex scripts
  const regexScripts = [];
  if (Array.isArray(regexManifest?.scripts)) {
    for (const row of regexManifest.scripts) {
      const { absPath } = await assertSafePath(srcDir, row.file, { allowMissing: true });
      const scriptObj = await readJsonOptional(absPath, null);
      if (scriptObj) regexScripts.push(scriptObj);
    }
  }

  const extensions = {
    ...(cardMeta.extensions && typeof cardMeta.extensions === 'object' ? cardMeta.extensions : {}),
  };
  if (regexScripts.length > 0) {
    extensions.regex_scripts = regexScripts;
  }
  if (tavernHelper !== null) {
    extensions.tavern_helper = tavernHelper;
  }

  const rawCard = {
    ...(residual?.extraTop || {}),
    spec: cardMeta.spec || 'chara_card_v3',
    spec_version: cardMeta.spec_version || '3.0',
    data: {
      ...(residual?.extraData || {}),
      name: String(cardMeta.name || ''),
      description,
      personality,
      scenario,
      first_mes: firstMes,
      mes_example: mesExample,
      creator_notes: String(cardMeta.creator_notes || ''),
      system_prompt: String(cardMeta.system_prompt || ''),
      post_history_instructions: String(cardMeta.post_history_instructions || ''),
      alternate_greetings: alternateGreetings,
      ...(groupOnlyGreetings.length > 0 ? { group_only_greetings: groupOnlyGreetings } : {}),
      tags: Array.isArray(cardMeta.tags) ? cardMeta.tags.map(String) : [],
      creator: String(cardMeta.creator || ''),
      character_version: String(cardMeta.character_version || '1.0'),
      extensions,
      ...(characterBook ? { character_book: characterBook } : {}),
    },
  };

  return normalizeCardObject(rawCard);
}

// ── Workspace Metadata & Baseline Snapshots ──

async function readCardMeta(cardDir) {
  return readJsonOptional(path.join(cardDir, '.meta.json'), null);
}

async function writeCardMeta(cardDir, meta) {
  await atomicWriteFile(path.join(cardDir, '.meta.json'), JSON.stringify(meta, null, 2));
}

async function syncBaselineFromSrc(cardDir) {
  const srcDir = path.join(cardDir, 'src');
  const baselineDir = path.join(cardDir, '.baseline');
  await fs.rm(baselineDir, { recursive: true, force: true });
  await fs.mkdir(baselineDir, { recursive: true });

  async function copyRec(from, to) {
    const items = await fs.readdir(from, { withFileTypes: true }).catch(() => []);
    for (const item of items) {
      if (item.isSymbolicLink() || item.name.includes('.tmp.')) continue;
      const srcPath = path.join(from, item.name);
      const dstPath = path.join(to, item.name);
      if (item.isDirectory()) {
        await fs.mkdir(dstPath, { recursive: true });
        await copyRec(srcPath, dstPath);
      } else if (item.isFile()) {
        await fs.copyFile(srcPath, dstPath);
      }
    }
  }
  await copyRec(srcDir, baselineDir);
}

async function scanTextFilesMap(rootDir, baseDir = rootDir, out = new Map()) {
  const items = await fs.readdir(rootDir, { withFileTypes: true }).catch((err) => {
    if (err?.code === 'ENOENT') return [];
    throw err;
  });
  for (const item of items) {
    if (item.isSymbolicLink() || item.name.includes('.tmp.')) continue;
    const abs = path.join(rootDir, item.name);
    if (item.isDirectory()) {
      await scanTextFilesMap(abs, baseDir, out);
    } else if (item.isFile()) {
      const rel = path.relative(baseDir, abs).replace(/\\/g, '/');
      const buf = await fs.readFile(abs);
      out.set(rel, buf);
    }
  }
  return out;
}

// ── Line-Level Diff Algorithm with Large-File ±5 Context Folding ──

function splitLines(text) {
  if (!text) return [];
  return String(text).replace(/\r\n?/g, '\n').split('\n');
}

/**
 * Computes line operations (`equal`, `del`, `add`) with O(N) prefix/suffix trimming
 * and safe fallback for extremely large diffs to guarantee zero event-loop stall on mobile Termux.
 */
function computeLineOps(oldLines, newLines) {
  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const ops = [];
  for (let i = 0; i < prefix; i += 1) {
    ops.push({ type: 'context', oldLine: i + 1, newLine: i + 1, text: oldLines[i] });
  }

  const midOld = oldLines.slice(prefix, oldLines.length - suffix);
  const midNew = newLines.slice(prefix, newLines.length - suffix);

  // Use exact LCS DP when cell count is small (<= 600k cells), else fast line-anchored diff
  if (midOld.length * midNew.length <= 600_000) {
    const m = midOld.length;
    const n = midNew.length;
    const dp = new Uint32Array((m + 1) * (n + 1));
    const stride = n + 1;

    for (let i = m - 1; i >= 0; i -= 1) {
      const rowOffset = i * stride;
      const nextRowOffset = (i + 1) * stride;
      for (let j = n - 1; j >= 0; j -= 1) {
        if (midOld[i] === midNew[j]) {
          dp[rowOffset + j] = dp[nextRowOffset + j + 1] + 1;
        } else {
          const down = dp[nextRowOffset + j];
          const right = dp[rowOffset + j + 1];
          dp[rowOffset + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midOld[i] === midNew[j]) {
        ops.push({ type: 'context', oldLine: prefix + i + 1, newLine: prefix + j + 1, text: midOld[i] });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
        ops.push({ type: 'del', oldLine: prefix + i + 1, newLine: null, text: midOld[i] });
        i += 1;
      } else {
        ops.push({ type: 'add', oldLine: null, newLine: prefix + j + 1, text: midNew[j] });
        j += 1;
      }
    }
    while (i < m) {
      ops.push({ type: 'del', oldLine: prefix + i + 1, newLine: null, text: midOld[i] });
      i += 1;
    }
    while (j < n) {
      ops.push({ type: 'add', oldLine: null, newLine: prefix + j + 1, text: midNew[j] });
      j += 1;
    }
  } else {
    // Fast O(N) anchor-based fallback for huge modified mid-sections
    const newIndexMap = new Map();
    for (let j = 0; j < midNew.length; j += 1) {
      const line = midNew[j];
      if (!newIndexMap.has(line)) newIndexMap.set(line, []);
      const list = newIndexMap.get(line);
      if (list.length < 4) list.push(j);
    }
    let i = 0;
    let j = 0;
    while (i < midOld.length && j < midNew.length) {
      if (midOld[i] === midNew[j]) {
        ops.push({ type: 'context', oldLine: prefix + i + 1, newLine: prefix + j + 1, text: midOld[i] });
        i += 1;
        j += 1;
        continue;
      }
      const candidates = newIndexMap.get(midOld[i]);
      const matchJ = candidates ? candidates.find((pos) => pos > j && pos - j <= 40) : -1;
      if (matchJ !== undefined && matchJ > j) {
        while (j < matchJ) {
          ops.push({ type: 'add', oldLine: null, newLine: prefix + j + 1, text: midNew[j] });
          j += 1;
        }
      } else {
        ops.push({ type: 'del', oldLine: prefix + i + 1, newLine: null, text: midOld[i] });
        i += 1;
      }
    }
    while (i < midOld.length) {
      ops.push({ type: 'del', oldLine: prefix + i + 1, newLine: null, text: midOld[i] });
      i += 1;
    }
    while (j < midNew.length) {
      ops.push({ type: 'add', oldLine: null, newLine: prefix + j + 1, text: midNew[j] });
      j += 1;
    }
  }

  for (let s = 0; s < suffix; s += 1) {
    const oldIdx = oldLines.length - suffix + s;
    const newIdx = newLines.length - suffix + s;
    ops.push({ type: 'context', oldLine: oldIdx + 1, newLine: newIdx + 1, text: oldLines[oldIdx] });
  }

  return ops;
}

function buildFoldedHunks(ops, contextLines = DEFAULT_LIMITS.DIFF_CONTEXT_LINES) {
  const changeIndices = [];
  for (let i = 0; i < ops.length; i += 1) {
    if (ops[i].type !== 'context') changeIndices.push(i);
  }
  if (changeIndices.length === 0) return [];

  const ranges = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(ops.length - 1, idx + contextLines);
    if (ranges.length > 0 && start <= ranges[ranges.length - 1].end + 1) {
      ranges[ranges.length - 1].end = Math.max(ranges[ranges.length - 1].end, end);
    } else {
      ranges.push({ start, end });
    }
  }

  const hunks = [];
  let prevEnd = -1;
  for (const r of ranges) {
    const slice = ops.slice(r.start, r.end + 1);
    const firstOld = slice.find((l) => l.oldLine !== null)?.oldLine ?? 1;
    const firstNew = slice.find((l) => l.newLine !== null)?.newLine ?? 1;
    const oldCount = slice.filter((l) => l.type !== 'add').length;
    const newCount = slice.filter((l) => l.type !== 'del').length;
    hunks.push({
      skippedBefore: r.start - (prevEnd + 1),
      oldStart: firstOld,
      oldCount,
      newStart: firstNew,
      newCount,
      lines: slice,
    });
    prevEnd = r.end;
  }

  const skippedAfter = ops.length - 1 - prevEnd;
  if (hunks.length > 0 && skippedAfter > 0) {
    hunks[hunks.length - 1].skippedAfter = skippedAfter;
  }
  return hunks;
}

/**
 * Lazy Diff Step 1: Returns ONLY the changed file list and line delta counts (no diff bodies).
 */
export async function getWorkspaceDiffSummary(userCtx, workspaceId = DEFAULT_WORKSPACE_ID) {
  const dirs = await ensureWorkspaceDirs(userCtx, workspaceId);
  const baselineDir = path.join(dirs.cardDir, '.baseline');

  const [baseMap, srcMap, meta] = await Promise.all([
    scanTextFilesMap(baselineDir),
    scanTextFilesMap(dirs.srcDir),
    readCardMeta(dirs.cardDir),
  ]);

  const allPaths = new Set([...baseMap.keys(), ...srcMap.keys()]);
  const files = [];
  let totalAdded = 0;
  let totalRemoved = 0;

  for (const rel of [...allPaths].sort()) {
    const oldBuf = baseMap.get(rel) || null;
    const newBuf = srcMap.get(rel) || null;

    if (oldBuf && newBuf && oldBuf.equals(newBuf)) {
      continue;
    }

    const oldText = oldBuf ? oldBuf.toString('utf8') : '';
    const newText = newBuf ? newBuf.toString('utf8') : '';
    const oldLines = splitLines(oldText);
    const newLines = splitLines(newText);

    let status = 'modified';
    let addedLines = 0;
    let removedLines = 0;

    if (!oldBuf && newBuf) {
      status = 'added';
      addedLines = newLines.length;
    } else if (oldBuf && !newBuf) {
      status = 'deleted';
      removedLines = oldLines.length;
    } else {
      // Quick count via line ops without retaining full hunks
      const ops = computeLineOps(oldLines, newLines);
      for (const op of ops) {
        if (op.type === 'add') addedLines += 1;
        else if (op.type === 'del') removedLines += 1;
      }
    }

    const bytes = Math.max(oldBuf?.length || 0, newBuf?.length || 0);
    const lines = Math.max(oldLines.length, newLines.length);
    const largeFile = bytes > DEFAULT_LIMITS.DIFF_LARGE_FILE_BYTES || lines > DEFAULT_LIMITS.DIFF_LARGE_FILE_LINES;

    totalAdded += addedLines;
    totalRemoved += removedLines;

    files.push({
      path: `src/${rel}`,
      status,
      addedLines,
      removedLines,
      bytes,
      lines,
      largeFile,
    });
  }

  return {
    workspaceId: dirs.workspaceId,
    hasChanges: files.length > 0,
    fileCount: files.length,
    totalAdded,
    totalRemoved,
    meta: meta ? {
      origin: meta.origin,
      cardName: meta.cardName,
      stAvatar: meta.stAvatar || null,
      boundWorldName: meta.boundWorldName || null,
      lastSyncAt: meta.lastSyncAt || null,
    } : null,
    files,
  };
}

/**
 * Lazy Diff Step 2: Computes diff for ONE single file on demand.
 * Automatically folds >50KB / >1500-line files into ±5 line context hunks!
 */
export async function getSingleFileDiff(userCtx, workspaceId = DEFAULT_WORKSPACE_ID, requestedPath) {
  const dirs = await ensureWorkspaceDirs(userCtx, workspaceId);
  const cleanReq = String(requestedPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const innerRel = cleanReq.startsWith('src/') ? cleanReq.slice(4) : cleanReq;
  if (!innerRel) {
    throw new WorkspaceError('请指定要查看 Diff 的文件路径', 400, 'MISSING_PATH');
  }

  // Validate safe relative path against srcDir
  const srcCheck = await assertSafePath(dirs.srcDir, innerRel, { allowMissing: true });
  const baselineDir = path.join(dirs.cardDir, '.baseline');
  await fs.mkdir(baselineDir, { recursive: true });
  const baseCheck = await assertSafePath(baselineDir, innerRel, { allowMissing: true });

  const [oldBuf, newBuf] = await Promise.all([
    fs.readFile(baseCheck.absPath).catch((e) => (e?.code === 'ENOENT' ? null : Promise.reject(e))),
    fs.readFile(srcCheck.absPath).catch((e) => (e?.code === 'ENOENT' ? null : Promise.reject(e))),
  ]);

  if (!oldBuf && !newBuf) {
    throw new WorkspaceError(`文件不存在：src/${innerRel}`, 404, 'NOT_FOUND');
  }

  const oldText = oldBuf ? oldBuf.toString('utf8') : '';
  const newText = newBuf ? newBuf.toString('utf8') : '';
  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);

  const bytes = Math.max(oldBuf?.length || 0, newBuf?.length || 0);
  const totalLines = Math.max(oldLines.length, newLines.length);
  const largeFile = bytes > DEFAULT_LIMITS.DIFF_LARGE_FILE_BYTES || totalLines > DEFAULT_LIMITS.DIFF_LARGE_FILE_LINES;

  const status = !oldBuf ? 'added' : (!newBuf ? 'deleted' : 'modified');
  const ops = computeLineOps(oldLines, newLines);

  let addedLines = 0;
  let removedLines = 0;
  for (const op of ops) {
    if (op.type === 'add') addedLines += 1;
    else if (op.type === 'del') removedLines += 1;
  }

  const contextLines = DEFAULT_LIMITS.DIFF_CONTEXT_LINES;
  const hunks = largeFile
    ? buildFoldedHunks(ops, contextLines)
    : (ops.length > 0 ? buildFoldedHunks(ops, Math.max(contextLines, 20)) : []);

  return {
    workspaceId: dirs.workspaceId,
    path: `src/${srcCheck.relPath}`,
    status,
    bytes,
    totalLines,
    largeFile,
    folded: largeFile,
    contextLines: largeFile ? contextLines : 20,
    addedLines,
    removedLines,
    hunks,
  };
}

// ── ST Character & Worldbook Read-Only Listing ──

function assertCharactersDirAvailable(userCtx) {
  if (!userCtx.charactersDir) {
    throw new WorkspaceError('当前酒馆用户上下文未提供角色卡目录（directories.characters）', 500, 'MISSING_CHARACTERS_DIR');
  }
  return userCtx.charactersDir;
}

export async function listStCharacters(userCtx) {
  if (!userCtx.charactersDir) return [];
  const entries = await fs.readdir(userCtx.charactersDir, { withFileTypes: true }).catch((err) => {
    if (err?.code === 'ENOENT') return [];
    throw err;
  });

  const pngFiles = entries.filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.png'));
  const results = [];

  for (const entry of pngFiles) {
    const absPath = path.join(userCtx.charactersDir, entry.name);
    try {
      const [stat, buf] = await Promise.all([fs.stat(absPath), fs.readFile(absPath)]);
      const { primarySpec, card } = readCardFromPngBuffer(buf);
      const boundWorld = String(card.data?.extensions?.world || card.worldbook || '').trim();
      let hasExternalWorld = false;
      if (boundWorld && userCtx.worldsDir) {
        hasExternalWorld = await fileExists(path.join(userCtx.worldsDir, `${boundWorld}.json`));
      }
      results.push({
        avatar: entry.name,
        name: card.data?.name || entry.name.replace(/\.png$/i, ''),
        spec: primarySpec,
        creator: card.data?.creator || '',
        version: card.data?.character_version || '',
        boundWorld,
        hasExternalWorld,
        embeddedWorldEntries: Array.isArray(card.data?.character_book?.entries) ? card.data.character_book.entries.length : 0,
        size: stat.size,
        updatedAt: Math.round(stat.mtimeMs),
      });
    } catch {
      // Skip non-card PNGs cleanly
    }
  }

  results.sort((a, b) => b.updatedAt - a.updatedAt || a.name.localeCompare(b.name));
  return results;
}

export async function readStWorldbookSummary(userCtx, worldName) {
  const cleanName = String(worldName || '').trim();
  if (!cleanName || !userCtx.worldsDir) {
    return { found: false, name: cleanName, entries: [] };
  }
  const safeCheck = await assertSafePath(userCtx.worldsDir, `${cleanName}.json`, { allowMissing: true });
  if (!(await fileExists(safeCheck.absPath))) {
    return { found: false, name: cleanName, entries: [] };
  }
  const raw = await fs.readFile(safeCheck.absPath, 'utf8');
  const parsed = JSON.parse(raw);
  const book = convertStWorldInfoToCharacterBook(parsed, cleanName);
  return {
    found: true,
    name: cleanName,
    entryCount: book.entries.length,
    entries: book.entries.slice(0, 80).map((e) => ({
      id: e.id,
      comment: e.comment,
      keys: e.keys,
      constant: e.constant,
      enabled: e.enabled,
      position: e.extensions?.position ?? e.position,
      depth: e.extensions?.depth,
      charLength: e.content.length,
      preview: e.content.replace(/\s+/g, ' ').trim().slice(0, 160),
    })),
  };
}

// ── Card Library Dual Starting Points ──

/**
 * Starting Point 1: Import an existing SillyTavern character card into an isolated card workspace.
 * - Permanent read-only `.backups/original.png` backup (never overwritten)
 * - Auto-merges bound ST external worldbook (`worlds/<world>.json`) into `src/worldbook/`
 */
export async function importCardFromSt(userCtx, { avatar, workspaceId = '' } = {}) {
  const charactersDir = assertCharactersDirAvailable(userCtx);
  const rawAvatar = String(avatar || '').trim();
  if (!rawAvatar || !rawAvatar.toLowerCase().endsWith('.png') || rawAvatar.includes('/') || rawAvatar.includes('\\')) {
    throw new WorkspaceError('请选择有效的酒馆角色卡 PNG 文件名', 400, 'INVALID_AVATAR');
  }

  const { absPath: stCardPath } = await assertSafePath(charactersDir, rawAvatar, { allowMissing: false });
  const pngBuffer = await fs.readFile(stCardPath);
  const stCardHash = sha256(pngBuffer);
  const { primarySpec, card: rawCard } = readCardFromPngBuffer(pngBuffer);

  const boundWorldName = String(rawCard.data?.extensions?.world || rawCard.worldbook || '').trim();
  let worldJsonText = null;
  let stWorldHash = null;
  let mergedCard = rawCard;
  let worldMergeInfo = { mergedFromExternalWorld: false, externalEntryCount: 0, preservedEmbeddedCount: 0 };

  if (boundWorldName && userCtx.worldsDir) {
    const worldSafe = await assertSafePath(userCtx.worldsDir, `${boundWorldName}.json`, { allowMissing: true });
    if (await fileExists(worldSafe.absPath)) {
      worldJsonText = await fs.readFile(worldSafe.absPath, 'utf8');
      stWorldHash = sha256(worldJsonText);
      const parsedWorld = JSON.parse(worldJsonText);
      const merged = mergeExternalWorldIntoCard(rawCard, parsedWorld, boundWorldName);
      mergedCard = merged.card;
      worldMergeInfo = {
        mergedFromExternalWorld: true,
        externalEntryCount: merged.externalEntryCount,
        preservedEmbeddedCount: merged.preservedEmbeddedCount,
        totalEntryCount: merged.totalEntryCount,
      };
    }
  }

  const safeWsId = workspaceId
    ? validateWorkspaceId(workspaceId)
    : makeWorkspaceIdFromName(mergedCard.data?.name || rawAvatar.replace(/\.png$/i, ''), 'card');

  const dirs = await ensureWorkspaceDirs(userCtx, safeWsId);

  return withCardLock(`${userCtx.handle}:${dirs.workspaceId}`, async () => {
    await savePermanentOriginalBackup(userCtx, dirs.workspaceId, {
      cardPngBuffer: pngBuffer,
      worldJsonText,
      worldName: boundWorldName,
      stAvatar: rawAvatar,
    });

    const extractedFiles = await unpackCardToSrc(dirs.srcDir, mergedCard);
    await syncBaselineFromSrc(dirs.cardDir);

    const meta = {
      schemaVersion: 1,
      workspaceId: dirs.workspaceId,
      origin: 'st_import',
      cardName: mergedCard.data?.name || rawAvatar.replace(/\.png$/i, ''),
      primarySpec,
      stAvatar: rawAvatar,
      boundWorldName,
      lastSyncAt: Date.now(),
      lastSyncStCardHash: stCardHash,
      lastSyncStWorldHash: stWorldHash,
      worldMergeInfo,
    };
    await writeCardMeta(dirs.cardDir, meta);

    const cpRes = await createCheckpoint(userCtx, dirs.workspaceId, {
      reason: 'import_baseline',
      label: `入库初始快照 (${meta.cardName})`,
      stCardBuffer: pngBuffer,
      stWorldText: worldJsonText,
    });

    return {
      ok: true,
      workspaceId: dirs.workspaceId,
      meta,
      extractedFileCount: extractedFiles.length,
      checkpointId: cpRes.checkpoint.id,
      worldMergeInfo,
    };
  });
}

/**
 * Starting Point 2: Create a brand-new blank CCV3 character card workspace from scratch.
 */
export async function createBlankCardWorkspace(userCtx, {
  workspaceId = '',
  name = '未命名新角色',
  creator = '',
  description = '',
  firstMes = '',
  worldName = '',
} = {}) {
  const cardName = String(name || '未命名新角色').trim().slice(0, 80) || '未命名新角色';
  const safeWsId = workspaceId
    ? validateWorkspaceId(workspaceId)
    : makeWorkspaceIdFromName(cardName, 'newcard');

  const cardDir = path.join(userCtx.cardsRoot, safeWsId);
  if (await fileExists(path.join(cardDir, 'src', 'card.json'))) {
    throw new WorkspaceError(`工作区 "${safeWsId}" 已包含角色卡源码，请换一个工作区 ID`, 409, 'WORKSPACE_EXISTS');
  }

  const dirs = await ensureWorkspaceDirs(userCtx, safeWsId);
  const resolvedWorldName = String(worldName || `${cardName} World`).trim();

  const blankCard = normalizeCardObject({
    spec: 'chara_card_v3',
    spec_version: '3.0',
    data: {
      name: cardName,
      description: String(description || `# ${cardName}\n\n在此编写角色设定、背景故事与外貌特征。`),
      personality: '',
      scenario: '',
      first_mes: String(firstMes || `（${cardName} 的默认开场白，待完善）`),
      mes_example: '',
      creator_notes: '由 本地Agent写卡器 (local-card-agent) 从零新建。',
      system_prompt: '',
      post_history_instructions: '',
      alternate_greetings: [],
      tags: [],
      creator: String(creator || ''),
      character_version: '1.0',
      extensions: {
        world: resolvedWorldName,
      },
      character_book: {
        name: resolvedWorldName,
        description: '',
        extensions: {},
        entries: [],
      },
    },
  });

  return withCardLock(`${userCtx.handle}:${dirs.workspaceId}`, async () => {
    const backupsDir = path.join(dirs.cardDir, '.backups');
    await fs.mkdir(backupsDir, { recursive: true });
    const placeholderPng = await createMinimalPngBuffer();
    await fs.writeFile(path.join(backupsDir, 'cover.png'), placeholderPng);

    const extractedFiles = await unpackCardToSrc(dirs.srcDir, blankCard);
    await syncBaselineFromSrc(dirs.cardDir);

    const meta = {
      schemaVersion: 1,
      workspaceId: dirs.workspaceId,
      origin: 'blank',
      cardName,
      primarySpec: 'ccv3',
      stAvatar: null,
      boundWorldName: resolvedWorldName,
      lastSyncAt: null,
      lastSyncStCardHash: null,
      lastSyncStWorldHash: null,
    };
    await writeCardMeta(dirs.cardDir, meta);

    const cpRes = await createCheckpoint(userCtx, dirs.workspaceId, {
      reason: 'blank_init',
      label: `空白卡初始骨架 (${cardName})`,
    });

    return {
      ok: true,
      workspaceId: dirs.workspaceId,
      meta,
      extractedFileCount: extractedFiles.length,
      checkpointId: cpRes.checkpoint.id,
    };
  });
}

// ── Card Structural Validation (Pure Node Fallback + Optional tw_card.py Hint) ──

export async function checkCardWorkspace(userCtx, workspaceId = DEFAULT_WORKSPACE_ID) {
  const dirs = await ensureWorkspaceDirs(userCtx, workspaceId);
  const card = await compileSrcToCard(dirs.srcDir);
  const validation = validateCardStructure(card);
  return {
    ok: validation.valid,
    workspaceId: dirs.workspaceId,
    ...validation,
    pythonHint: '已使用内置纯 Node.js 轻量校验器；如在 Termux 需要运行完整 tw_card.py 工具链，可选执行 pkg install python。',
  };
}

// ── Conflict 3-Choice & In-Place Hot Writeback to SillyTavern ──

async function findUniqueAvatarName(charactersDir, preferredName) {
  const baseFile = sanitizeAvatarFileName(preferredName);
  const stem = baseFile.replace(/\.png$/i, '');
  let candidate = baseFile;
  let counter = 2;
  while (await fileExists(path.join(charactersDir, candidate))) {
    candidate = `${stem}_${counter}.png`;
    counter += 1;
  }
  return candidate;
}

async function resolveCoverBuffer(dirs, existingStPngBuf = null) {
  if (Buffer.isBuffer(existingStPngBuf)) return existingStPngBuf;
  const origPath = path.join(dirs.cardDir, '.backups', 'original.png');
  if (await fileExists(origPath)) return fs.readFile(origPath);
  const coverPath = path.join(dirs.cardDir, '.backups', 'cover.png');
  if (await fileExists(coverPath)) return fs.readFile(coverPath);
  return createMinimalPngBuffer();
}

async function writeBinaryAtomic(filePath, buf) {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = path.join(dir, `${path.basename(filePath)}.tmp.${process.pid}.${Date.now()}`);
  try {
    await fs.writeFile(tmpPath, buf);
    await fs.rename(tmpPath, filePath);
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

/**
 * Applies `cards/<workspaceId>/src/` back to SillyTavern in-place (zero duplicate copies),
 * with automatic rolling checkpoint, external worldbook sync, and 3-choice conflict handling.
 */
export async function applyCardToSt(userCtx, workspaceId = DEFAULT_WORKSPACE_ID, options = {}) {
  const charactersDir = assertCharactersDirAvailable(userCtx);
  const dirs = await ensureWorkspaceDirs(userCtx, workspaceId);
  const resolution = String(options.resolution || '').trim(); // '' | 'overwrite_src_from_st' | 'overwrite_st_from_src' | 'save_as_new'

  return withCardLock(`${userCtx.handle}:${dirs.workspaceId}`, async () => {
    const meta = (await readCardMeta(dirs.cardDir)) || {
      schemaVersion: 1,
      workspaceId: dirs.workspaceId,
      origin: 'blank',
      cardName: dirs.workspaceId,
      stAvatar: null,
      boundWorldName: '',
      lastSyncAt: null,
      lastSyncStCardHash: null,
      lastSyncStWorldHash: null,
    };

    // Check ST external modifications when bound to an existing ST card
    let existingStPngBuf = null;
    let currentStCardHash = null;
    let existingStWorldText = null;
    let currentStWorldHash = null;

    if (meta.stAvatar) {
      const stCardSafe = await assertSafePath(charactersDir, meta.stAvatar, { allowMissing: true });
      if (await fileExists(stCardSafe.absPath)) {
        existingStPngBuf = await fs.readFile(stCardSafe.absPath);
        currentStCardHash = sha256(existingStPngBuf);
      }
      if (meta.boundWorldName && userCtx.worldsDir) {
        const stWorldSafe = await assertSafePath(userCtx.worldsDir, `${meta.boundWorldName}.json`, { allowMissing: true });
        if (await fileExists(stWorldSafe.absPath)) {
          existingStWorldText = await fs.readFile(stWorldSafe.absPath, 'utf8');
          currentStWorldHash = sha256(existingStWorldText);
        }
      }

      const cardChangedExternally = Boolean(
        meta.lastSyncStCardHash && currentStCardHash && currentStCardHash !== meta.lastSyncStCardHash,
      );
      const worldChangedExternally = Boolean(
        meta.lastSyncStWorldHash && currentStWorldHash && currentStWorldHash !== meta.lastSyncStWorldHash,
      );

      // Conflict Choice 1: Overwrite src/ from latest SillyTavern card & worldbook
      if (resolution === 'overwrite_src_from_st') {
        if (!existingStPngBuf) {
          throw new WorkspaceError(`酒馆原卡文件不存在：${meta.stAvatar}`, 404, 'ST_CARD_MISSING');
        }
        const cpRes = await createCheckpoint(userCtx, dirs.workspaceId, {
          reason: 'before_overwrite_src_from_st',
          label: '拉取酒馆最新覆盖源码前快照',
          stCardBuffer: existingStPngBuf,
          stWorldText: existingStWorldText,
        });
        const { card: latestCard } = readCardFromPngBuffer(existingStPngBuf);
        let mergedLatest = latestCard;
        if (existingStWorldText && meta.boundWorldName) {
          mergedLatest = mergeExternalWorldIntoCard(latestCard, JSON.parse(existingStWorldText), meta.boundWorldName).card;
        }
        await unpackCardToSrc(dirs.srcDir, mergedLatest);
        await syncBaselineFromSrc(dirs.cardDir);

        meta.cardName = mergedLatest.data?.name || meta.cardName;
        meta.lastSyncAt = Date.now();
        meta.lastSyncStCardHash = currentStCardHash;
        meta.lastSyncStWorldHash = currentStWorldHash;
        await writeCardMeta(dirs.cardDir, meta);

        return {
          ok: true,
          action: 'overwrote_src_from_st',
          workspaceId: dirs.workspaceId,
          stAvatar: meta.stAvatar,
          boundWorldName: meta.boundWorldName || null,
          checkpointId: cpRes.checkpoint.id,
          cardName: meta.cardName,
        };
      }

      // Return HTTP 409 CONFLICT if external changes exist and caller hasn't chosen a resolution
      if ((cardChangedExternally || worldChangedExternally) && resolution !== 'overwrite_st_from_src' && resolution !== 'save_as_new') {
        const err = new WorkspaceError(
          '检测到酒馆端的角色卡或绑定世界书在你上次同步后被外部修改过，请选择处理方式。',
          409,
          'ST_CONFLICT',
        );
        err.details = {
          conflict: {
            cardChangedExternally,
            worldChangedExternally,
            stAvatar: meta.stAvatar,
            boundWorldName: meta.boundWorldName || null,
            choices: [
              { id: 'overwrite_src_from_st', label: '① 以酒馆最新覆盖当前源码（先自动备份当前源码）' },
              { id: 'overwrite_st_from_src', label: '② 以当前源码覆盖酒馆（先自动备份酒馆现状）' },
              { id: 'save_as_new', label: '③ 另存为一张新的酒馆角色卡（不覆盖原卡）' },
            ],
          },
        };
        throw err;
      }
    }

    // Compile & validate src/
    const compiledCard = await compileSrcToCard(dirs.srcDir);
    const validation = validateCardStructure(compiledCard);
    if (!validation.valid) {
      throw new WorkspaceError(`角色卡校验未通过，拒绝写回酒馆：${validation.errors.join('；')}`, 400, 'CARD_VALIDATION_FAILED');
    }

    // Create rolling checkpoint BEFORE modifying ST (including ST pre-apply snapshot!)
    const cpRes = await createCheckpoint(userCtx, dirs.workspaceId, {
      reason: resolution === 'overwrite_st_from_src' ? 'conflict_overwrite_st' : (resolution === 'save_as_new' ? 'save_as_new' : 'before_apply'),
      label: resolution === 'overwrite_st_from_src'
        ? '冲突覆盖酒馆前自动备份'
        : (resolution === 'save_as_new' ? '另存为新卡前快照' : `热回写前自动备份 (${compiledCard.data.name})`),
      stCardBuffer: existingStPngBuf,
      stWorldText: existingStWorldText,
    });

    // Determine target avatar & worldbook
    let targetAvatar;
    let targetWorldName = String(
      compiledCard.data?.extensions?.world || meta.boundWorldName || '',
    ).trim();
    let action = 'in_place_update';

    if (resolution === 'save_as_new' || !meta.stAvatar) {
      const requestedName = String(options.newCardName || compiledCard.data.name || dirs.workspaceId).trim();
      if (resolution === 'save_as_new' && requestedName && requestedName !== compiledCard.data.name) {
        compiledCard.data.name = requestedName;
        compiledCard.name = requestedName;
      }
      targetAvatar = await findUniqueAvatarName(charactersDir, requestedName);
      if (resolution === 'save_as_new' && targetWorldName && userCtx.worldsDir) {
        if (await fileExists(path.join(userCtx.worldsDir, `${targetWorldName}.json`))) {
          targetWorldName = `${targetWorldName}_${Date.now().toString(36).slice(-4)}`;
          compiledCard.data.extensions.world = targetWorldName;
          if (compiledCard.data.character_book) {
            compiledCard.data.character_book.name = targetWorldName;
          }
        }
      }
      action = resolution === 'save_as_new' ? 'saved_as_new' : 'created_in_st';
    } else {
      // In-place overwrite — ZERO duplicates!
      targetAvatar = meta.stAvatar;
      action = resolution === 'overwrite_st_from_src' ? 'conflict_overwrote_st' : 'in_place_update';
    }

    const targetCardSafe = await assertSafePath(charactersDir, targetAvatar, { allowMissing: true });
    const coverBuf = await resolveCoverBuffer(dirs, action === 'in_place_update' || action === 'conflict_overwrote_st' ? existingStPngBuf : null);
    const outPngBuf = writeCardToPngBuffer(coverBuf, compiledCard);
    await writeBinaryAtomic(targetCardSafe.absPath, outPngBuf);
    const newStCardHash = sha256(outPngBuf);

    // Sync bound external worldbook in-place if worldsDir available and card has worldbook entries (or already bound)
    let worldUpdated = false;
    let newStWorldHash = null;
    const hasEntries = Array.isArray(compiledCard.data.character_book?.entries) && compiledCard.data.character_book.entries.length > 0;
    if (targetWorldName && userCtx.worldsDir && (hasEntries || existingStWorldText !== null)) {
      await fs.mkdir(userCtx.worldsDir, { recursive: true });
      const worldSafe = await assertSafePath(userCtx.worldsDir, `${targetWorldName}.json`, { allowMissing: true });
      const stWorldJson = JSON.stringify(
        convertCharacterBookToStWorldInfo(compiledCard.data.character_book || { entries: [] }),
        null,
        2,
      );
      await atomicWriteFile(worldSafe.absPath, stWorldJson);
      newStWorldHash = sha256(stWorldJson);
      worldUpdated = true;
    }

    // Refresh baseline & sync metadata
    await syncBaselineFromSrc(dirs.cardDir);
    const updatedMeta = {
      ...meta,
      cardName: compiledCard.data.name,
      stAvatar: targetAvatar,
      boundWorldName: targetWorldName,
      lastSyncAt: Date.now(),
      lastSyncStCardHash: newStCardHash,
      lastSyncStWorldHash: newStWorldHash,
    };
    await writeCardMeta(dirs.cardDir, updatedMeta);

    return {
      ok: true,
      action,
      workspaceId: dirs.workspaceId,
      cardName: compiledCard.data.name,
      stAvatar: targetAvatar,
      boundWorldName: targetWorldName || null,
      worldUpdated,
      checkpointId: cpRes.checkpoint.id,
      warnings: validation.warnings,
      refreshHint: {
        avatar: targetAvatar,
        worldName: worldUpdated ? targetWorldName : null,
      },
    };
  });
}

/**
 * Restores a workspace's `src/` to a rolling checkpoint or permanent original backup.
 */
export async function restoreCardCheckpoint(userCtx, workspaceId = DEFAULT_WORKSPACE_ID, checkpointId) {
  const dirs = await ensureWorkspaceDirs(userCtx, workspaceId);
  return withCardLock(`${userCtx.handle}:${dirs.workspaceId}`, async () => {
    return restoreCheckpoint(userCtx, dirs.workspaceId, checkpointId, {
      onRestoreOriginal: async (cardDirs) => {
        const origPngPath = path.join(cardDirs.cardDir, '.backups', 'original.png');
        const origWorldPath = path.join(cardDirs.cardDir, '.backups', 'original-world.json');
        const origMeta = await readJsonOptional(path.join(cardDirs.cardDir, '.backups', 'original-meta.json'), {});
        const pngBuf = await fs.readFile(origPngPath);
        const { card } = readCardFromPngBuffer(pngBuf);
        let restoredCard = card;
        if (await fileExists(origWorldPath)) {
          const worldRaw = await fs.readFile(origWorldPath, 'utf8');
          restoredCard = mergeExternalWorldIntoCard(card, JSON.parse(worldRaw), origMeta?.worldName || '').card;
        }
        const files = await unpackCardToSrc(cardDirs.srcDir, restoredCard);
        return { restoredFileCount: files.length };
      },
    });
  });
}

export async function getCardWorkspaceDetails(userCtx, workspaceId = DEFAULT_WORKSPACE_ID) {
  const dirs = await ensureWorkspaceDirs(userCtx, workspaceId);
  const [meta, diff, cpInfo] = await Promise.all([
    readCardMeta(dirs.cardDir),
    getWorkspaceDiffSummary(userCtx, dirs.workspaceId),
    listCheckpoints(userCtx, dirs.workspaceId),
  ]);
  return {
    workspaceId: dirs.workspaceId,
    meta,
    diff,
    checkpoints: cpInfo,
  };
}
