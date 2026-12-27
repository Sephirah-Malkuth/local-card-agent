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
  withCardLock,
} from './user-workspace.mjs';
import {
  createMinimalPngBuffer,
  isPngBuffer,
  normalizeCardObject,
  parsePngChunks,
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
    .replace(/^\.+|\.+$/g, '')
    .slice(0, 64) || 'New_Card';
  return `${stem}.png`;
}

function isSafeFlatWorldName(worldName) {
  const s = String(worldName || '').trim();
  if (!s || s === '.' || s === '..') return false;
  if (s.includes('/') || s.includes('\\') || s.includes('\0') || s.includes('..')) return false;
  return true;
}

function parseFiniteNum(raw, fallback) {
  if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') {
    return fallback;
  }
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

function preserveDelayUntilRecursion(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw;
  }
  return Boolean(raw);
}

// ── External Worldbook ↔ CCV3 character_book Conversion & Merge ──
// Authoritative SillyTavern world-info.js position enum:
// 0=before_char, 1=after_char, 2=before_an (ANTop), 3=after_an (ANBottom),
// 4=at_depth (@D), 5=before_em (EMTop), 6=after_em (EMBottom), 7=outlet.
export const ST_WORLD_POSITION_NAMES = Object.freeze({
  0: 'before_char',
  1: 'after_char',
  2: 'before_an',
  3: 'after_an',
  4: 'at_depth',
  5: 'before_em',
  6: 'after_em',
  7: 'outlet',
});

const WORLD_POSITION_ALIASES = Object.freeze({
  '0': 0,
  before_char: 0,
  before_character_definition: 0,
  beforechar: 0,
  '1': 1,
  after_char: 1,
  after_character_definition: 1,
  afterchar: 1,
  '2': 2,
  before_an: 2,
  before_author_note: 2,
  before_authors_note: 2,
  antop: 2,
  an_top: 2,
  '3': 3,
  after_an: 3,
  after_author_note: 3,
  after_authors_note: 3,
  anbottom: 3,
  an_bottom: 3,
  '4': 4,
  at_depth: 4,
  atdepth: 4,
  at_depth_as_system: 4,
  at_depth_as_user: 4,
  at_depth_as_assistant: 4,
  '5': 5,
  before_em: 5,
  before_example_messages: 5,
  before_examples: 5,
  emtop: 5,
  em_top: 5,
  '6': 6,
  after_em: 6,
  after_example_messages: 6,
  after_examples: 6,
  embottom: 6,
  em_bottom: 6,
  '7': 7,
  outlet: 7,
});

const AT_DEPTH_ROLE_ALIASES = Object.freeze({
  at_depth_as_system: 0,
  at_depth_as_user: 1,
  at_depth_as_assistant: 2,
});

export function normalizeStWorldPosition(raw, fallback = 1) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const truncated = Math.trunc(raw);
    return truncated >= 0 && truncated <= 7 ? truncated : fallback;
  }
  if (typeof raw === 'string') {
    const key = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
    if (key && Object.prototype.hasOwnProperty.call(WORLD_POSITION_ALIASES, key)) {
      return WORLD_POSITION_ALIASES[key];
    }
  }
  return fallback;
}

function inferAtDepthRoleFromPosition(raw) {
  if (typeof raw !== 'string') return null;
  const key = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
  return Object.prototype.hasOwnProperty.call(AT_DEPTH_ROLE_ALIASES, key)
    ? AT_DEPTH_ROLE_ALIASES[key]
    : null;
}

// CCV2/CCV3 spec guarantees 'before_char' | 'after_char' on entry.position;
// full 0..7 ST positions are always preserved losslessly in extensions.position.
const POSITION_NUM_TO_CCV3_STR = (num) => (Number(num) === 0 ? 'before_char' : 'after_char');

const KNOWN_ST_WORLD_KEYS = new Set([
  'uid', 'id', 'key', 'keys', 'keysecondary', 'secondary_keys', 'comment', 'content',
  'constant', 'vectorized', 'selective', 'selectiveLogic', 'addMemo', 'order', 'insertion_order',
  'position', 'disable', 'enabled', 'excludeRecursion', 'preventRecursion', 'delayUntilRecursion',
  'probability', 'useProbability', 'depth', 'group', 'groupOverride', 'groupWeight',
  'scanDepth', 'caseSensitive', 'matchWholeWords', 'useGroupScoring', 'automationId',
  'role', 'sticky', 'cooldown', 'delay', 'displayIndex', 'use_regex', 'extensions',
]);

export function convertStWorldInfoToCharacterBook(stWorldObj, worldName = '') {
  const rawEntriesObj = stWorldObj?.entries;
  const rawList = Array.isArray(rawEntriesObj)
    ? rawEntriesObj
    : (rawEntriesObj && typeof rawEntriesObj === 'object' ? Object.values(rawEntriesObj) : []);

  const usedIds = new Set();
  const entries = rawList
    .filter((e) => e && typeof e === 'object')
    .map((e, idx) => {
      const numericPos = normalizeStWorldPosition(e.position, 1);
      let id = parseFiniteNum(e.uid, parseFiniteNum(e.id, idx));
      while (usedIds.has(id)) {
        id += 1;
      }
      usedIds.add(id);

      // Preserve any extra ST 1.12–1.19 fields (e.g. outletName, triggers, ignoreBudget, characterFilter, match*)
      const extraStFields = {};
      for (const [k, v] of Object.entries(e)) {
        if (!KNOWN_ST_WORLD_KEYS.has(k) && v !== undefined) {
          extraStFields[k] = v;
        }
      }

      const extensions = {
        position: numericPos,
        exclude_recursion: Boolean(e.excludeRecursion),
        display_index: parseFiniteNum(e.displayIndex, idx),
        probability: parseFiniteNum(e.probability, 100),
        useProbability: e.useProbability !== undefined && e.useProbability !== null ? Boolean(e.useProbability) : true,
        depth: parseFiniteNum(e.depth, 4),
        selectiveLogic: parseFiniteNum(e.selectiveLogic, 0),
        group: String(e.group || ''),
        group_override: Boolean(e.groupOverride),
        group_weight: parseFiniteNum(e.groupWeight, 100),
        prevent_recursion: Boolean(e.preventRecursion),
        delay_until_recursion: preserveDelayUntilRecursion(e.delayUntilRecursion),
        scan_depth: e.scanDepth ?? null,
        match_whole_words: e.matchWholeWords ?? null,
        use_group_scoring: e.useGroupScoring ?? false,
        case_sensitive: e.caseSensitive ?? null,
        automation_id: String(e.automationId || ''),
        role: parseFiniteNum(e.role, 0),
        vectorized: Boolean(e.vectorized),
        sticky: parseFiniteNum(e.sticky, 0),
        cooldown: parseFiniteNum(e.cooldown, 0),
        delay: parseFiniteNum(e.delay, 0),
      };
      if (Object.keys(extraStFields).length > 0) {
        extensions._st_extra = extraStFields;
      }

      return {
        id,
        keys: Array.isArray(e.key) ? e.key.map(String) : (Array.isArray(e.keys) ? e.keys.map(String) : []),
        secondary_keys: Array.isArray(e.keysecondary)
          ? e.keysecondary.map(String)
          : (Array.isArray(e.secondary_keys) ? e.secondary_keys.map(String) : []),
        comment: String(e.comment || ''),
        content: String(e.content || ''),
        constant: Boolean(e.constant),
        selective: e.selective !== undefined && e.selective !== null ? Boolean(e.selective) : true,
        insertion_order: parseFiniteNum(e.order, parseFiniteNum(e.insertion_order, 100)),
        enabled: e.disable !== undefined && e.disable !== null ? !e.disable : (e.enabled !== false),
        position: POSITION_NUM_TO_CCV3_STR(numericPos),
        use_regex: Boolean(e.use_regex),
        extensions,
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
  const usedUids = new Set();

  rawEntries.forEach((entry, idx) => {
    if (!entry || typeof entry !== 'object') return;
    const ext = entry?.extensions && typeof entry.extensions === 'object' ? entry.extensions : {};
    let uid = parseFiniteNum(entry?.id, idx);
    while (usedUids.has(uid)) {
      uid += 1;
    }
    usedUids.add(uid);

    const extPos = normalizeStWorldPosition(ext.position, null);
    const numericPos = extPos !== null ? extPos : normalizeStWorldPosition(entry?.position, 1);
    const inferredRole = inferAtDepthRoleFromPosition(entry?.position);
    const extraStFields = ext._st_extra && typeof ext._st_extra === 'object' && !Array.isArray(ext._st_extra)
      ? ext._st_extra
      : {};

    entriesObj[String(uid)] = {
      ...extraStFields,
      uid,
      key: Array.isArray(entry?.keys) ? entry.keys.map(String) : [],
      keysecondary: Array.isArray(entry?.secondary_keys) ? entry.secondary_keys.map(String) : [],
      comment: String(entry?.comment || ''),
      content: String(entry?.content || ''),
      constant: Boolean(entry?.constant),
      vectorized: Boolean(ext.vectorized),
      selective: entry?.selective !== undefined && entry?.selective !== null ? Boolean(entry.selective) : true,
      selectiveLogic: parseFiniteNum(ext.selectiveLogic, 0),
      addMemo: true,
      order: parseFiniteNum(entry?.insertion_order, 100),
      position: numericPos,
      disable: entry?.enabled === false,
      excludeRecursion: Boolean(ext.exclude_recursion),
      preventRecursion: Boolean(ext.prevent_recursion),
      delayUntilRecursion: preserveDelayUntilRecursion(ext.delay_until_recursion),
      probability: parseFiniteNum(ext.probability, 100),
      useProbability: ext.useProbability !== undefined && ext.useProbability !== null ? Boolean(ext.useProbability) : true,
      depth: parseFiniteNum(ext.depth, 4),
      group: String(ext.group || ''),
      groupOverride: Boolean(ext.group_override),
      groupWeight: parseFiniteNum(ext.group_weight, 100),
      scanDepth: ext.scan_depth ?? null,
      caseSensitive: ext.case_sensitive ?? null,
      matchWholeWords: ext.match_whole_words ?? null,
      useGroupScoring: ext.use_group_scoring ?? null,
      automationId: String(ext.automation_id || ''),
      role: parseFiniteNum(ext.role, inferredRole !== null ? inferredRole : 0),
      sticky: parseFiniteNum(ext.sticky, 0),
      cooldown: parseFiniteNum(ext.cooldown, 0),
      delay: parseFiniteNum(ext.delay, 0),
      displayIndex: parseFiniteNum(ext.display_index, idx),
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
      if (!item || typeof item !== 'object') continue;
      const relFile = typeof item.file === 'string' ? item.file.trim() : '';
      if (!relFile) continue;
      const { absPath, relPath } = await assertSafePath(srcDir, relFile, { allowMissing: true });
      if (!relPath) continue;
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
  if (wbMeta && typeof wbMeta === 'object' && !Array.isArray(wbMeta)) {
    const entries = [];
    for (const row of Array.isArray(wbMeta.entries) ? wbMeta.entries : []) {
      if (!row || typeof row !== 'object') continue;
      const relFile = typeof row.file === 'string' ? row.file.trim() : '';
      let content = typeof row.entry?.content === 'string' ? row.entry.content : '';
      if (relFile) {
        const { absPath, relPath } = await assertSafePath(srcDir, relFile, { allowMissing: true });
        if (relPath) {
          content = await readTextOptional(absPath, content);
        }
      }
      const rawEntry = row.entry && typeof row.entry === 'object' ? { ...row.entry } : {};
      const entryExt = rawEntry.extensions && typeof rawEntry.extensions === 'object' && !Array.isArray(rawEntry.extensions)
        ? { ...rawEntry.extensions }
        : {};
      const extPos = normalizeStWorldPosition(entryExt.position, null);
      const entryPos = normalizeStWorldPosition(rawEntry.position, null);
      if (extPos !== null) {
        entryExt.position = extPos;
      } else if (entryPos !== null) {
        entryExt.position = entryPos;
        rawEntry.position = POSITION_NUM_TO_CCV3_STR(entryPos);
      }
      const inferredRole = inferAtDepthRoleFromPosition(row.entry?.position);
      if (inferredRole !== null && (entryExt.role === undefined || entryExt.role === null || entryExt.role === '')) {
        entryExt.role = inferredRole;
      }
      if (Object.keys(entryExt).length > 0 || rawEntry.extensions !== undefined) {
        rawEntry.extensions = entryExt;
      }
      entries.push({
        ...rawEntry,
        content,
      });
    }
    characterBook = {
      name: String(wbMeta.name || ''),
      description: String(wbMeta.description || ''),
      extensions: wbMeta.extensions && typeof wbMeta.extensions === 'object' && !Array.isArray(wbMeta.extensions) ? wbMeta.extensions : {},
      entries,
    };
  }

  // Compile regex scripts
  const regexScripts = [];
  if (Array.isArray(regexManifest?.scripts)) {
    for (const row of regexManifest.scripts) {
      if (!row || typeof row !== 'object') continue;
      const relFile = typeof row.file === 'string' ? row.file.trim() : '';
      if (!relFile) continue;
      const { absPath, relPath } = await assertSafePath(srcDir, relFile, { allowMissing: true });
      if (!relPath) continue;
      const scriptObj = await readJsonOptional(absPath, null);
      if (scriptObj) regexScripts.push(scriptObj);
    }
  }

  const extensions = {
    ...(cardMeta.extensions && typeof cardMeta.extensions === 'object' && !Array.isArray(cardMeta.extensions) ? cardMeta.extensions : {}),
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
 * Exact O(ND) Myers line diff with O(N) prefix/suffix trimming and mobile-safe edit cap.
 * Guarantees minimal accurate hunks and <20ms runtime on 5000+ line rolecard files.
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
  const N = midOld.length;
  const M = midNew.length;

  if (N === 0) {
    for (let j = 0; j < M; j += 1) {
      ops.push({ type: 'add', oldLine: null, newLine: prefix + j + 1, text: midNew[j] });
    }
  } else if (M === 0) {
    for (let i = 0; i < N; i += 1) {
      ops.push({ type: 'del', oldLine: prefix + i + 1, newLine: null, text: midOld[i] });
    }
  } else {
    const maxD = Math.min(N + M, 1200);
    const offset = maxD;
    const v = new Int32Array(2 * maxD + 1);
    const trace = [];
    let foundD = -1;

    for (let d = 0; d <= maxD; d += 1) {
      for (let k = -d; k <= d; k += 2) {
        let x;
        if (d === 0) {
          x = 0;
        } else if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
          x = v[offset + k + 1];
        } else {
          x = v[offset + k - 1] + 1;
        }
        let y = x - k;
        while (x < N && y < M && midOld[x] === midNew[y]) {
          x += 1;
          y += 1;
        }
        v[offset + k] = x;
        if (x >= N && y >= M) {
          foundD = d;
          break;
        }
      }
      trace.push(v.slice(offset - d, offset + d + 1));
      if (foundD !== -1) break;
    }

    if (foundD !== -1) {
      const midOpsRev = [];
      let x = N;
      let y = M;
      for (let d = foundD; d >= 1; d -= 1) {
        const prev = trace[d - 1];
        const prevOff = d - 1;
        const k = x - y;
        let prevK;
        if (k === -d || (k !== d && prev[k - 1 + prevOff] < prev[k + 1 + prevOff])) {
          prevK = k + 1;
        } else {
          prevK = k - 1;
        }
        const prevX = prev[prevK + prevOff];
        const prevY = prevX - prevK;

        while (x > prevX && y > prevY) {
          x -= 1;
          y -= 1;
          midOpsRev.push({ type: 'context', oldLine: prefix + x + 1, newLine: prefix + y + 1, text: midOld[x] });
        }

        if (x === prevX) {
          midOpsRev.push({ type: 'add', oldLine: null, newLine: prefix + prevY + 1, text: midNew[prevY] });
        } else {
          midOpsRev.push({ type: 'del', oldLine: prefix + prevX + 1, newLine: null, text: midOld[prevX] });
        }
        x = prevX;
        y = prevY;
      }

      while (x > 0 && y > 0) {
        x -= 1;
        y -= 1;
        midOpsRev.push({ type: 'context', oldLine: prefix + x + 1, newLine: prefix + y + 1, text: midOld[x] });
      }

      for (let idx = midOpsRev.length - 1; idx >= 0; idx -= 1) {
        ops.push(midOpsRev[idx]);
      }
    } else {
      // Edit distance > 1200 lines (massive rewrite): emit clean delete+add block without stalling event loop
      for (let i = 0; i < N; i += 1) {
        ops.push({ type: 'del', oldLine: prefix + i + 1, newLine: null, text: midOld[i] });
      }
      for (let j = 0; j < M; j += 1) {
        ops.push({ type: 'add', oldLine: null, newLine: prefix + j + 1, text: midNew[j] });
      }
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

const DIFF_BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.ico', '.bmp', '.avif',
  '.mp3', '.wav', '.ogg', '.mp4', '.webm', '.zip', '.gz', '.tar', '.7z',
  '.pdf', '.woff', '.woff2', '.ttf', '.otf', '.exe', '.dll', '.so',
]);

function isBinaryDiffTarget(relPath, oldBuf, newBuf) {
  const ext = path.extname(String(relPath || '')).toLowerCase();
  if (DIFF_BINARY_EXTENSIONS.has(ext)) return true;
  const checkBuf = (buf) => {
    if (!Buffer.isBuffer(buf)) return false;
    const len = Math.min(buf.length, 4096);
    for (let i = 0; i < len; i += 1) {
      if (buf[i] === 0) return true;
    }
    return false;
  };
  return checkBuf(oldBuf) || checkBuf(newBuf);
}

/**
 * Lazy Diff Step 1: Returns ONLY the changed file list and line delta counts (no diff bodies).
 */
export async function getWorkspaceDiffSummary(userCtx, workspaceId = DEFAULT_WORKSPACE_ID) {
  const dirs = await ensureWorkspaceDirs(userCtx, workspaceId);
  const baselineDir = path.join(dirs.cardDir, '.baseline');
  const customCoverPath = path.join(dirs.cardDir, '.backups', 'custom-cover.png');

  const [baseMap, srcMap, meta, hasCustomCoverFile] = await Promise.all([
    scanTextFilesMap(baselineDir),
    scanTextFilesMap(dirs.srcDir),
    readCardMeta(dirs.cardDir),
    fileExists(customCoverPath),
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

    const binary = isBinaryDiffTarget(rel, oldBuf, newBuf);
    const bytes = Math.max(oldBuf?.length || 0, newBuf?.length || 0);
    let status = !oldBuf ? 'added' : (!newBuf ? 'deleted' : 'modified');
    let addedLines = 0;
    let removedLines = 0;
    let lines = 0;
    let largeFile = false;

    if (!binary) {
      const oldText = oldBuf ? oldBuf.toString('utf8') : '';
      const newText = newBuf ? newBuf.toString('utf8') : '';
      const oldLines = splitLines(oldText);
      const newLines = splitLines(newText);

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
        if (addedLines === 0 && removedLines === 0) {
          continue;
        }
      }

      lines = Math.max(oldLines.length, newLines.length);
      largeFile = bytes > DEFAULT_LIMITS.DIFF_LARGE_FILE_BYTES || lines > DEFAULT_LIMITS.DIFF_LARGE_FILE_LINES;
    }

    totalAdded += addedLines;
    totalRemoved += removedLines;

    files.push({
      path: `src/${rel}`,
      status,
      binary,
      addedLines,
      removedLines,
      bytes,
      oldBytes: oldBuf?.length || 0,
      newBytes: newBuf?.length || 0,
      lines,
      largeFile,
    });
  }

  const hasCustomCover = Boolean(hasCustomCoverFile || meta?.hasCustomCover);

  return {
    workspaceId: dirs.workspaceId,
    hasChanges: files.length > 0 || hasCustomCover,
    hasCustomCover,
    fileCount: files.length,
    totalAdded,
    totalRemoved,
    meta: meta ? {
      origin: meta.origin,
      cardName: meta.cardName,
      stAvatar: meta.stAvatar || null,
      boundWorldName: meta.boundWorldName || null,
      hasCustomCover,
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

  const bytes = Math.max(oldBuf?.length || 0, newBuf?.length || 0);
  const status = !oldBuf ? 'added' : (!newBuf ? 'deleted' : 'modified');

  if (isBinaryDiffTarget(srcCheck.relPath, oldBuf, newBuf)) {
    const oldKb = oldBuf ? `${Math.max(1, Math.round(oldBuf.length / 1024))} KB` : '无';
    const newKb = newBuf ? `${Math.max(1, Math.round(newBuf.length / 1024))} KB` : '已删除';
    return {
      workspaceId: dirs.workspaceId,
      path: `src/${srcCheck.relPath}`,
      status,
      binary: true,
      bytes,
      oldBytes: oldBuf?.length || 0,
      newBytes: newBuf?.length || 0,
      totalLines: 0,
      largeFile: false,
      folded: false,
      contextLines: 0,
      addedLines: 0,
      removedLines: 0,
      binaryNotice: `二进制资产文件（原：${oldKb} → 现：${newKb}），跳过文本行级 Diff 以防止手机端乱码与卡顿。`,
      hunks: [],
    };
  }

  const oldText = oldBuf ? oldBuf.toString('utf8') : '';
  const newText = newBuf ? newBuf.toString('utf8') : '';
  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);

  const totalLines = Math.max(oldLines.length, newLines.length);
  const largeFile = bytes > DEFAULT_LIMITS.DIFF_LARGE_FILE_BYTES || totalLines > DEFAULT_LIMITS.DIFF_LARGE_FILE_LINES;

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
    binary: false,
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
      const { primarySpec, card } = await readCardFromPngBuffer(buf);
      const boundWorld = String(card.data?.extensions?.world || card.worldbook || '').trim();
      let hasExternalWorld = false;
      if (boundWorld && userCtx.worldsDir && isSafeFlatWorldName(boundWorld)) {
        const safeWorld = await assertSafePath(userCtx.worldsDir, `${boundWorld}.json`, { allowMissing: true }).catch(() => null);
        if (safeWorld) {
          hasExternalWorld = await fileExists(safeWorld.absPath);
        }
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
  if (!isSafeFlatWorldName(cleanName)) {
    throw new WorkspaceError(`非法的世界书名称："${cleanName}"`, 403, 'PATH_TRAVERSAL');
  }
  const safeCheck = await assertSafePath(userCtx.worldsDir, `${cleanName}.json`, { allowMissing: true });
  if (!(await fileExists(safeCheck.absPath))) {
    return { found: false, name: cleanName, entries: [] };
  }
  const raw = await fs.readFile(safeCheck.absPath, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new WorkspaceError(`外部世界书 JSON 解析失败：${cleanName}.json`, 422, 'INVALID_WORLDBOOK_JSON');
  }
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
  const { primarySpec, card: rawCard } = await readCardFromPngBuffer(pngBuffer);

  const boundWorldName = String(rawCard.data?.extensions?.world || rawCard.worldbook || '').trim();
  let worldJsonText = null;
  let stWorldHash = null;
  let mergedCard = rawCard;
  let worldMergeInfo = { mergedFromExternalWorld: false, externalEntryCount: 0, preservedEmbeddedCount: 0 };

  if (boundWorldName && userCtx.worldsDir && isSafeFlatWorldName(boundWorldName)) {
    const worldSafe = await assertSafePath(userCtx.worldsDir, `${boundWorldName}.json`, { allowMissing: true });
    if (await fileExists(worldSafe.absPath)) {
      worldJsonText = await fs.readFile(worldSafe.absPath, 'utf8');
      stWorldHash = sha256(worldJsonText);
      let parsedWorld;
      try {
        parsedWorld = JSON.parse(worldJsonText);
      } catch {
        throw new WorkspaceError(`绑定外部世界书 JSON 损坏：${boundWorldName}.json`, 422, 'INVALID_WORLDBOOK_JSON');
      }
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

  if (workspaceId) {
    const existingMeta = await readCardMeta(path.join(userCtx.cardsRoot, safeWsId));
    if (existingMeta?.stAvatar && existingMeta.stAvatar !== rawAvatar) {
      throw new WorkspaceError(
        `工作区 "${safeWsId}" 已绑定角色卡 "${existingMeta.stAvatar}"，请换一个工作区 ID 以防原卡备份错配`,
        409,
        'WORKSPACE_EXISTS',
      );
    }
  }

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
  // User-uploaded custom cover takes highest priority (never overwrites permanent original.png!)
  const customCoverPath = path.join(dirs.cardDir, '.backups', 'custom-cover.png');
  if (await fileExists(customCoverPath)) return fs.readFile(customCoverPath);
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
  const tmpPath = path.join(
    dir,
    `${path.basename(filePath)}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`,
  );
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
      if (meta.boundWorldName && userCtx.worldsDir && isSafeFlatWorldName(meta.boundWorldName)) {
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
        const { card: latestCard } = await readCardFromPngBuffer(existingStPngBuf);
        let mergedLatest = latestCard;
        if (existingStWorldText && meta.boundWorldName) {
          let parsedWorld;
          try {
            parsedWorld = JSON.parse(existingStWorldText);
          } catch {
            throw new WorkspaceError(`酒馆端世界书 JSON 损坏：${meta.boundWorldName}.json`, 422, 'INVALID_WORLDBOOK_JSON');
          }
          mergedLatest = mergeExternalWorldIntoCard(latestCard, parsedWorld, meta.boundWorldName).card;
        }
        await unpackCardToSrc(dirs.srcDir, mergedLatest);
        await syncBaselineFromSrc(dirs.cardDir);

        meta.cardName = mergedLatest.data?.name || meta.cardName;
        meta.lastSyncAt = Date.now();
        meta.lastSyncStCardHash = currentStCardHash;
        meta.lastSyncStWorldHash = currentStWorldHash;
        meta.hasCustomCover = false;
        await fs.unlink(path.join(dirs.cardDir, '.backups', 'custom-cover.png')).catch(() => {});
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
    if (targetWorldName && !isSafeFlatWorldName(targetWorldName)) {
      throw new WorkspaceError(`非法的绑定世界书名称："${targetWorldName}"（禁止包含路径分隔符或 ..）`, 400, 'INVALID_WORLD_NAME');
    }
    let action = 'in_place_update';
    let renamedCardInSrc = false;
    let renamedWorldInSrc = false;

    if (resolution === 'save_as_new' || !meta.stAvatar) {
      const requestedName = String(options.newCardName || compiledCard.data.name || dirs.workspaceId).trim();
      if (resolution === 'save_as_new' && requestedName && requestedName !== compiledCard.data.name) {
        compiledCard.data.name = requestedName;
        compiledCard.name = requestedName;
        renamedCardInSrc = true;
      }
      targetAvatar = await findUniqueAvatarName(charactersDir, requestedName);
      if (resolution === 'save_as_new' && targetWorldName && userCtx.worldsDir) {
        const candidateSafe = await assertSafePath(userCtx.worldsDir, `${targetWorldName}.json`, { allowMissing: true });
        if (await fileExists(candidateSafe.absPath)) {
          targetWorldName = `${targetWorldName}_${Date.now().toString(36).slice(-4)}`;
          compiledCard.data.extensions.world = targetWorldName;
          if (compiledCard.data.character_book) {
            compiledCard.data.character_book.name = targetWorldName;
          }
          renamedWorldInSrc = true;
        }
      }
      action = resolution === 'save_as_new' ? 'saved_as_new' : 'created_in_st';
    } else {
      // In-place overwrite — ZERO duplicates!
      targetAvatar = meta.stAvatar;
      action = resolution === 'overwrite_st_from_src' ? 'conflict_overwrote_st' : 'in_place_update';
    }

    // Keep PNG extensions.world in sync with targetWorldName when bound
    if (targetWorldName && !compiledCard.data.extensions.world) {
      compiledCard.data.extensions.world = targetWorldName;
    }

    // Sync renamed name/worldName back into src/ before updating baseline so subsequent in-place updates stay consistent
    if (renamedCardInSrc || renamedWorldInSrc) {
      const cardJsonPath = path.join(dirs.srcDir, 'card.json');
      const cardMetaObj = await readJsonOptional(cardJsonPath, null);
      if (cardMetaObj && typeof cardMetaObj === 'object') {
        if (renamedCardInSrc) cardMetaObj.name = compiledCard.data.name;
        if (renamedWorldInSrc) {
          cardMetaObj.extensions = {
            ...(cardMetaObj.extensions && typeof cardMetaObj.extensions === 'object' ? cardMetaObj.extensions : {}),
            world: targetWorldName,
          };
        }
        await atomicWriteFile(cardJsonPath, JSON.stringify(cardMetaObj, null, 2));
      }
      if (renamedWorldInSrc) {
        const wbMetaPath = path.join(dirs.srcDir, 'worldbook', 'meta.json');
        const wbMetaObj = await readJsonOptional(wbMetaPath, null);
        if (wbMetaObj && typeof wbMetaObj === 'object') {
          wbMetaObj.name = targetWorldName;
          await atomicWriteFile(wbMetaPath, JSON.stringify(wbMetaObj, null, 2));
        }
      }
    }

    const targetCardSafe = await assertSafePath(charactersDir, targetAvatar, { allowMissing: true });
    const customCoverPath = path.join(dirs.cardDir, '.backups', 'custom-cover.png');
    const hadCustomCover = await fileExists(customCoverPath);
    const coverBuf = await resolveCoverBuffer(dirs, action === 'in_place_update' || action === 'conflict_overwrote_st' ? existingStPngBuf : null);
    const outPngBuf = writeCardToPngBuffer(coverBuf, compiledCard);
    await writeBinaryAtomic(targetCardSafe.absPath, outPngBuf);
    const newStCardHash = sha256(outPngBuf);

    // Once a custom uploaded cover is applied to ST, archive it as workspace cover.png and clear the override flag
    // so future native cover edits in SillyTavern are not overwritten by stale custom-cover.png
    if (hadCustomCover) {
      await writeBinaryAtomic(path.join(dirs.cardDir, '.backups', 'cover.png'), coverBuf);
      await fs.unlink(customCoverPath).catch(() => {});
    }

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
      hasCustomCover: false,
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
        const { card } = await readCardFromPngBuffer(pngBuf);
        let restoredCard = card;
        if (await fileExists(origWorldPath)) {
          const worldRaw = await fs.readFile(origWorldPath, 'utf8');
          restoredCard = mergeExternalWorldIntoCard(card, JSON.parse(worldRaw), origMeta?.worldName || '').card;
        }
        const files = await unpackCardToSrc(cardDirs.srcDir, restoredCard);
        await fs.unlink(path.join(cardDirs.cardDir, '.backups', 'custom-cover.png')).catch(() => {});
        const curMeta = await readCardMeta(cardDirs.cardDir);
        if (curMeta) {
          curMeta.hasCustomCover = false;
          await writeCardMeta(cardDirs.cardDir, curMeta);
        }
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

// ── Sandboxed Card Cover / Workspace Asset Direct Upload (P1-3) ──

const ALLOWED_ASSET_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg',
  '.json', '.txt', '.md', '.css', '.html', '.htm', '.js',
]);

function detectBinaryImageType(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return '';
  if (isPngBuffer(buf)) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }
  if (buf.subarray(0, 6).toString('ascii') === 'GIF87a' || buf.subarray(0, 6).toString('ascii') === 'GIF89a') {
    return 'image/gif';
  }
  return '';
}

function decodeUploadBase64(dataBase64, dataUrl) {
  let raw = typeof dataBase64 === 'string' ? dataBase64.trim() : '';
  let declaredMime = '';
  if (!raw && typeof dataUrl === 'string' && dataUrl.trim().startsWith('data:')) {
    const commaIdx = dataUrl.indexOf(',');
    if (commaIdx > 5) {
      const header = dataUrl.slice(5, commaIdx);
      declaredMime = header.split(';')[0].trim().toLowerCase();
      raw = dataUrl.slice(commaIdx + 1).trim();
    }
  }
  if (!raw) {
    throw new WorkspaceError('缺少上传文件内容（需要 dataBase64 或 dataUrl）', 400, 'MISSING_UPLOAD_DATA');
  }
  const cleaned = raw.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/=]+$/.test(cleaned)) {
    throw new WorkspaceError('上传文件 Base64 编码格式无效', 400, 'INVALID_BASE64');
  }
  // Quick pre-check before allocating full decoded buffer
  const approxBytes = Math.floor((cleaned.length * 3) / 4);
  if (approxBytes > DEFAULT_LIMITS.ASSET_UPLOAD_MAX_BYTES + 16) {
    throw new WorkspaceError(
      `上传文件超过体积上限（${(DEFAULT_LIMITS.ASSET_UPLOAD_MAX_BYTES / (1024 * 1024)).toFixed(1)} MB）`,
      413,
      'ASSET_TOO_LARGE',
    );
  }
  const buf = Buffer.from(cleaned, 'base64');
  if (buf.length === 0) {
    throw new WorkspaceError('上传文件内容为空', 400, 'EMPTY_UPLOAD');
  }
  if (buf.length > DEFAULT_LIMITS.ASSET_UPLOAD_MAX_BYTES) {
    throw new WorkspaceError(
      `上传文件超过体积上限（${(DEFAULT_LIMITS.ASSET_UPLOAD_MAX_BYTES / (1024 * 1024)).toFixed(1)} MB）`,
      413,
      'ASSET_TOO_LARGE',
    );
  }
  return { buf, declaredMime };
}

/**
 * Sandboxed upload route handler for:
 * - mode: 'cover' -> replaces card cover PNG in `.backups/custom-cover.png` (preserving permanent `.backups/original.png`)
 * - mode: 'asset' -> writes image/text asset under `src/assets/` (or caller-specified safe relative path inside cardDir)
 */
export async function uploadCardWorkspaceAsset(userCtx, workspaceId = DEFAULT_WORKSPACE_ID, options = {}) {
  const dirs = await ensureWorkspaceDirs(userCtx, workspaceId);
  const mode = String(options.mode || 'asset').trim().toLowerCase();
  if (mode !== 'cover' && mode !== 'asset') {
    throw new WorkspaceError(`不支持的上传模式："${mode}"（仅支持 cover 或 asset）`, 400, 'INVALID_UPLOAD_MODE');
  }

  const { buf, declaredMime } = decodeUploadBase64(options.dataBase64, options.dataUrl);
  const detectedImgMime = detectBinaryImageType(buf);
  const fileHash = sha256(buf);

  return withCardLock(`${userCtx.handle}:${dirs.workspaceId}`, async () => {
    if (mode === 'cover') {
      if (detectedImgMime !== 'image/png') {
        throw new WorkspaceError('角色卡封面仅支持有效的 PNG 图像', 400, 'INVALID_COVER_PNG');
      }
      // Validate PNG chunk structure without touching permanent original.png
      parsePngChunks(buf, { verifyCrc: false });
      const coverPath = path.join(dirs.cardDir, '.backups', 'custom-cover.png');
      await writeBinaryAtomic(coverPath, buf);

      const meta = (await readCardMeta(dirs.cardDir)) || {
        schemaVersion: 1,
        workspaceId: dirs.workspaceId,
        origin: 'blank',
        cardName: dirs.workspaceId,
        stAvatar: null,
        boundWorldName: '',
      };
      meta.hasCustomCover = true;
      meta.customCoverUpdatedAt = Date.now();
      meta.customCoverHash = fileHash;
      await writeCardMeta(dirs.cardDir, meta);

      return {
        ok: true,
        mode: 'cover',
        workspaceId: dirs.workspaceId,
        coverUpdated: true,
        size: buf.length,
        mimeType: 'image/png',
        sha256: fileHash,
      };
    }

    // mode === 'asset': strictly sandboxed inside cardDir (forbidReserved blocks .backups/.sessions/.checkpoints/.baseline/.meta.json)
    const rawTarget = String(options.targetPath || '').trim();
    let relCandidate = rawTarget;
    if (!relCandidate) {
      const rawName = path.basename(String(options.filename || 'asset.png').replace(/\\/g, '/'));
      const ext = path.extname(rawName).toLowerCase() || (detectedImgMime === 'image/png' ? '.png' : '.bin');
      const stem = slugifyFilePart(rawName.slice(0, rawName.length - path.extname(rawName).length), 'asset');
      const safeDir = String(options.targetDir || 'src/assets').trim().replace(/^\/+|\/+$/g, '') || 'src/assets';
      relCandidate = `${safeDir}/${stem}${ext}`;
    }

    const extLower = path.extname(relCandidate).toLowerCase();
    if (!ALLOWED_ASSET_EXTS.has(extLower)) {
      throw new WorkspaceError(`不支持上传该扩展名资产："${extLower || '(无)'}"`, 400, 'DISALLOWED_ASSET_EXT');
    }

    // If claiming to be PNG/JPG/WebP/GIF, verify magic bytes match
    if (['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(extLower)) {
      const expectedMime = extLower === '.jpg' || extLower === '.jpeg'
        ? 'image/jpeg'
        : `image/${extLower.slice(1)}`;
      if (detectedImgMime !== expectedMime) {
        throw new WorkspaceError(`文件内容与扩展名 ${extLower} 不匹配（图片魔数校验未通过）`, 400, 'INVALID_IMAGE_BYTES');
      }
    }

    const safe = await assertSafePath(dirs.cardDir, relCandidate, {
      allowMissing: true,
      forbidReserved: true,
    });
    if (!safe.relPath) {
      throw new WorkspaceError('目标资产路径不能为空', 400, 'INVALID_ASSET_PATH');
    }

    await writeBinaryAtomic(safe.absPath, buf);

    return {
      ok: true,
      mode: 'asset',
      workspaceId: dirs.workspaceId,
      path: safe.relPath,
      size: buf.length,
      mimeType: detectedImgMime || declaredMime || String(options.mimeType || 'application/octet-stream'),
      sha256: fileHash,
    };
  });
}
