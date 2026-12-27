import { normalizeCardObject } from '../png-card.mjs';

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

export function inferAtDepthRoleFromPosition(raw) {
  if (typeof raw !== 'string') return null;
  const key = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
  return Object.prototype.hasOwnProperty.call(AT_DEPTH_ROLE_ALIASES, key)
    ? AT_DEPTH_ROLE_ALIASES[key]
    : null;
}

// CCV2/CCV3 spec guarantees 'before_char' | 'after_char' on entry.position;
// full 0..7 ST positions are always preserved losslessly in extensions.position.
export const POSITION_NUM_TO_CCV3_STR = (num) => (Number(num) === 0 ? 'before_char' : 'after_char');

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
