import fs from 'node:fs/promises';
import path from 'node:path';
import {
  WorkspaceError,
  assertSafePath,
  atomicWriteFile,
  ensureWorkspaceDirs,
  fileExists,
} from '../user-workspace.mjs';
import { DEFAULT_WORKSPACE_ID } from '../../shared/constants.js';
import { normalizeCardObject } from '../png-card.mjs';
import {
  POSITION_NUM_TO_CCV3_STR,
  inferAtDepthRoleFromPosition,
  normalizeStWorldPosition,
} from './worldbook-codec.mjs';

export function slugifyFilePart(raw, fallback = 'item') {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '-')
    .replace(/\s+/g, '_')
    .replace(/\.+$/g, '')
    .slice(0, 42);
  return cleaned || fallback;
}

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

export async function readTextOptional(filePath, fallback = '') {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return fallback;
    throw err;
  }
}

export async function readJsonOptional(filePath, fallback = null) {
  const raw = await readTextOptional(filePath, '');
  if (!raw.trim()) return fallback;
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new WorkspaceError(`解析 JSON 文件失败 (${path.basename(filePath)})：${err.message}`, 400, 'INVALID_SRC_JSON');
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

export async function readCardMeta(cardDir) {
  return readJsonOptional(path.join(cardDir, '.meta.json'), null);
}

export async function writeCardMeta(cardDir, meta) {
  await atomicWriteFile(path.join(cardDir, '.meta.json'), JSON.stringify(meta, null, 2));
}

export async function syncBaselineFromSrc(cardDir) {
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

export async function scanTextFilesMap(rootDir, baseDir = rootDir, out = new Map()) {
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

/**
 * Maps a workspace's `src/` tree into human-friendly semantic Quick-Edit targets
 * (Core fields / Greetings / Worldbook entries / Local Regex / Scripts)
 * so mobile users can jump directly to editing a single item in 1 turn without full repo scanning.
 */
export async function listCardQuickTargets(userCtx, workspaceId = DEFAULT_WORKSPACE_ID) {
  const dirs = await ensureWorkspaceDirs(userCtx, workspaceId);
  const srcDir = dirs.srcDir;

  const [cardJson, greetingManifest, wbMeta, regexManifest, hasDesc, hasPers, hasScen, hasEx, hasTh] = await Promise.all([
    readJsonOptional(path.join(srcDir, 'card.json'), null).catch(() => null),
    readJsonOptional(path.join(srcDir, 'greetings', 'manifest.json'), null).catch(() => null),
    readJsonOptional(path.join(srcDir, 'worldbook', 'meta.json'), null).catch(() => null),
    readJsonOptional(path.join(srcDir, 'regex', 'manifest.json'), null).catch(() => null),
    fileExists(path.join(srcDir, 'description.md')),
    fileExists(path.join(srcDir, 'personality.md')),
    fileExists(path.join(srcDir, 'scenario.md')),
    fileExists(path.join(srcDir, 'mes_example.md')),
    fileExists(path.join(srcDir, 'scripts', 'tavern_helper.json')),
  ]);

  const groups = [];

  const coreItems = [];
  if (hasDesc) coreItems.push({ kind: 'core', label: '角色设定 (description)', path: 'src/description.md', hint: '外貌 / 背景 / 人设主体' });
  if (hasPers) coreItems.push({ kind: 'core', label: '性格摘要 (personality)', path: 'src/personality.md', hint: '简明性格特征' });
  if (hasScen) coreItems.push({ kind: 'core', label: '场景背景 (scenario)', path: 'src/scenario.md', hint: '开场世界观与情景' });
  if (hasEx) coreItems.push({ kind: 'core', label: '对话示例 (mes_example)', path: 'src/mes_example.md', hint: '文风与台词范例' });
  if (cardJson) coreItems.push({ kind: 'core', label: '卡元数据 (card.json)', path: 'src/card.json', hint: '角色名 / 标签 / 系统提示词' });
  if (coreItems.length > 0) {
    groups.push({ id: 'core', label: '核心字段', items: coreItems });
  }

  const greetingItems = [];
  if (Array.isArray(greetingManifest?.greetings)) {
    greetingManifest.greetings.forEach((g, idx) => {
      if (!g?.file) return;
      const label = g.kind === 'default'
        ? '默认开场白 (first_mes)'
        : (g.kind === 'groupOnly' ? `群聊开场白 #${(g.index ?? idx) + 1}` : `备用开场白 #${(g.index ?? idx) + 1}`);
      greetingItems.push({
        kind: 'greeting',
        label,
        path: `src/${String(g.file).replace(/^src\//, '')}`,
        hint: g.file,
      });
    });
  } else if (await fileExists(path.join(srcDir, 'greetings', '000-first_mes.md'))) {
    greetingItems.push({ kind: 'greeting', label: '默认开场白 (first_mes)', path: 'src/greetings/000-first_mes.md', hint: 'greetings/000-first_mes.md' });
  }
  if (greetingItems.length > 0) {
    groups.push({ id: 'greetings', label: '开场白', items: greetingItems });
  }

  const wbItems = [];
  if (Array.isArray(wbMeta?.entries)) {
    wbMeta.entries.slice(0, 120).forEach((row, idx) => {
      if (!row?.file) return;
      const entry = row.entry || {};
      const keys = Array.isArray(entry.keys) ? entry.keys.slice(0, 4).join(', ') : '';
      wbItems.push({
        kind: 'worldbook',
        label: String(entry.comment || `世界书条目 #${entry.id ?? idx}`),
        path: `src/${String(row.file).replace(/^src\//, '')}`,
        metaPath: 'src/worldbook/meta.json',
        hint: `${entry.enabled === false ? '[已禁用] ' : ''}${entry.constant ? '常驻' : (keys ? `词: ${keys}` : '无关键词')}`,
        entryMeta: {
          id: entry.id ?? idx,
          comment: entry.comment || '',
          keys: Array.isArray(entry.keys) ? entry.keys : [],
          constant: Boolean(entry.constant),
          enabled: entry.enabled !== false,
          position: entry.extensions?.position ?? entry.position ?? 1,
          depth: entry.extensions?.depth ?? 4,
          order: entry.insertion_order ?? 100,
        },
      });
    });
  }
  if (wbItems.length > 0) {
    groups.push({ id: 'worldbook', label: `世界书 (${wbMeta.entries.length})`, items: wbItems });
  }

  const regexItems = [];
  if (Array.isArray(regexManifest?.scripts)) {
    regexManifest.scripts.slice(0, 80).forEach((row, idx) => {
      if (!row?.file) return;
      regexItems.push({
        kind: 'regex',
        label: String(row.scriptName || `局部正则 #${idx + 1}`),
        path: `src/${String(row.file).replace(/^src\//, '')}`,
        hint: row.file,
      });
    });
  }
  if (regexItems.length > 0) {
    groups.push({ id: 'regex', label: `局部正则 (${regexManifest.scripts.length})`, items: regexItems });
  }

  if (hasTh) {
    groups.push({
      id: 'scripts',
      label: '酒馆助手脚本',
      items: [{ kind: 'script', label: 'TavernHelper 脚本配置', path: 'src/scripts/tavern_helper.json', hint: 'tavern_helper.json' }],
    });
  }

  return {
    ok: true,
    workspaceId: dirs.workspaceId,
    cardName: cardJson?.name || '',
    groups,
    totalTargets: groups.reduce((acc, g) => acc + g.items.length, 0),
  };
}
