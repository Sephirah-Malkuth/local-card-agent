import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { DEFAULT_WORKSPACE_ID } from '../../shared/constants.js';
import {
  WorkspaceError,
  assertSafePath,
  fileExists,
  validateWorkspaceId,
} from '../user-workspace.mjs';
import {
  crc32,
  createMinimalPngBuffer,
  isPngBuffer,
  writeCardToPngBuffer,
} from '../png-card.mjs';
import { compileSrcToCard, readCardMeta, slugifyFilePart } from './src-codec.mjs';

const deflateRawAsync = promisify(zlib.deflateRaw);
const MAX_ZIP_UNCOMPRESSED_BYTES = 48 * 1024 * 1024;
const MAX_ZIP_FILES = 1500;

function toDosDateTime(dateInput) {
  const d = dateInput instanceof Date ? dateInput : new Date(Number(dateInput) || Date.now());
  const year = Math.max(1980, Math.min(2107, d.getFullYear()));
  const month = d.getMonth() + 1;
  const day = d.getDate();
  const hours = d.getHours();
  const minutes = d.getMinutes();
  const seconds = Math.floor(d.getSeconds() / 2);
  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

/**
 * Pure async Node.js PKZIP builder (zero npm deps, zero `*Sync`, UTF-8 filenames via bit 11).
 * Automatically uses DEFLATE when it saves bytes, otherwise STORE.
 */
export async function buildZipBufferAsync(entries = []) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const item of entries) {
    const cleanName = String(item.name || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!cleanName || cleanName.includes('..')) continue;

    const rawBuf = Buffer.isBuffer(item.data) ? item.data : Buffer.from(String(item.data ?? ''), 'utf8');
    const nameBuf = Buffer.from(cleanName, 'utf8');
    const checksum = crc32(rawBuf);
    const { dosTime, dosDate } = toDosDateTime(item.mtimeMs || Date.now());

    let method = 0;
    let payloadBuf = rawBuf;
    if (rawBuf.length > 64) {
      const deflated = await deflateRawAsync(rawBuf, { level: 6 });
      if (deflated.length < rawBuf.length) {
        method = 8;
        payloadBuf = deflated;
      }
    }

    // Local File Header (30 bytes + filename)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4); // version needed 2.0
    lfh.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(dosTime, 10);
    lfh.writeUInt16LE(dosDate, 12);
    lfh.writeUInt32LE(checksum >>> 0, 14);
    lfh.writeUInt32LE(payloadBuf.length >>> 0, 18);
    lfh.writeUInt32LE(rawBuf.length >>> 0, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28); // extra len

    localParts.push(lfh, nameBuf, payloadBuf);

    // Central Directory Header (46 bytes + filename)
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(0x0314, 4); // version made by: Unix, 2.0
    cdh.writeUInt16LE(20, 6); // version needed
    cdh.writeUInt16LE(0x0800, 8); // UTF-8 flag
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(dosTime, 12);
    cdh.writeUInt16LE(dosDate, 14);
    cdh.writeUInt32LE(checksum >>> 0, 16);
    cdh.writeUInt32LE(payloadBuf.length >>> 0, 20);
    cdh.writeUInt32LE(rawBuf.length >>> 0, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30); // extra len
    cdh.writeUInt16LE(0, 32); // comment len
    cdh.writeUInt16LE(0, 34); // disk number start
    cdh.writeUInt16LE(0, 36); // internal file attrs
    cdh.writeUInt32LE((0o100644 << 16) >>> 0, 38); // external file attrs
    cdh.writeUInt32LE(offset >>> 0, 42); // relative offset of local header

    centralParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + payloadBuf.length;
  }

  const centralDirBuf = Buffer.concat(centralParts);
  const count = centralParts.length / 2;

  // End of Central Directory Record (22 bytes)
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(count, 8);
  eocd.writeUInt16LE(count, 10);
  eocd.writeUInt32LE(centralDirBuf.length >>> 0, 12);
  eocd.writeUInt32LE(offset >>> 0, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirBuf, eocd]);
}

export function resolveWorkspaceDirsReadOnly(userCtx, workspaceId = DEFAULT_WORKSPACE_ID) {
  const safeId = validateWorkspaceId(workspaceId);
  const cardDir = path.join(userCtx.cardsRoot, safeId);
  const srcDir = path.join(cardDir, 'src');
  return {
    workspaceId: safeId,
    cardDir,
    srcDir,
    sessionsDir: path.join(cardDir, '.sessions'),
    twWorkspaceDir: userCtx.twWorkspaceDir,
  };
}

export function makeExportFilenames(rawName, workspaceId, extSuffix) {
  const rawStem = slugifyFilePart(rawName || workspaceId, workspaceId);
  const asciiStem = /^[a-zA-Z0-9_-]{1,64}$/.test(rawStem) ? rawStem : workspaceId;
  return {
    rawStem,
    filename: `${rawStem}${extSuffix}`,
    asciiFallback: `${asciiStem}${extSuffix}`,
  };
}

/**
 * Strictly read-only cover resolution for card export (NEVER mutates ST cards or workspace backups):
 * 1. `.backups/custom-cover.png`
 * 2. Bound ST `characters/<stAvatar>` PNG (when bound & present)
 * 3. `.backups/original.png`
 * 4. `.backups/cover.png`
 * 5. Generated minimal placeholder PNG
 */
export async function resolveExportCoverBuffer(userCtx, dirs, meta = null) {
  const customCoverPath = path.join(dirs.cardDir, '.backups', 'custom-cover.png');
  if (await fileExists(customCoverPath)) {
    const buf = await fs.readFile(customCoverPath);
    if (isPngBuffer(buf)) return buf;
  }

  const stAvatar = typeof meta?.stAvatar === 'string' ? meta.stAvatar.trim() : '';
  if (
    stAvatar
    && stAvatar.toLowerCase().endsWith('.png')
    && !stAvatar.includes('/')
    && !stAvatar.includes('\\')
    && !stAvatar.includes('..')
    && userCtx?.charactersDir
    && (await fileExists(userCtx.charactersDir))
  ) {
    try {
      const stCardSafe = await assertSafePath(userCtx.charactersDir, stAvatar, { allowMissing: true });
      if (stCardSafe.relPath && (await fileExists(stCardSafe.absPath))) {
        const stBuf = await fs.readFile(stCardSafe.absPath);
        if (isPngBuffer(stBuf)) return stBuf;
      }
    } catch {
      // Fall through cleanly to workspace backups
    }
  }

  const fallbackCandidates = [
    path.join(dirs.cardDir, '.backups', 'original.png'),
    path.join(dirs.cardDir, '.backups', 'cover.png'),
  ];
  for (const p of fallbackCandidates) {
    if (await fileExists(p)) {
      const buf = await fs.readFile(p);
      if (isPngBuffer(buf)) return buf;
    }
  }
  return createMinimalPngBuffer();
}

/**
 * Heavy-Card Escape Hatch: Exports ONLY the unpacked `src/` tree (plus optional compiled PNG)
 * as a standard `.zip` archive for seamless handoff to desktop Vibe Coding / IDE / Git workflows.
 *
 * Strict privacy & redline guard:
 * NEVER includes `.sessions/`, `.backups/`, `.checkpoints/`, `.baseline/`, or `.meta.json`.
 * Strictly read-only: NEVER creates or mutates workspace/ST files or directories.
 */
export async function exportWorkspaceSrcZip(userCtx, workspaceId = DEFAULT_WORKSPACE_ID, { includePng = false } = {}) {
  const dirs = resolveWorkspaceDirsReadOnly(userCtx, workspaceId);
  const meta = await readCardMeta(dirs.cardDir).catch(() => null);
  const { rawStem, filename: utf8Filename, asciiFallback } = makeExportFilenames(
    meta?.cardName || dirs.workspaceId,
    dirs.workspaceId,
    '-src.zip',
  );
  const rootPrefix = rawStem || dirs.workspaceId;

  const entries = [];
  let totalBytes = 0;

  async function walkSrc(currentDir) {
    const items = await fs.readdir(currentDir, { withFileTypes: true }).catch((err) => {
      if (err?.code === 'ENOENT') return [];
      throw err;
    });
    items.sort((a, b) => a.name.localeCompare(b.name));

    for (const item of items) {
      if (item.isSymbolicLink() || item.name.includes('.tmp.') || item.name.startsWith('.')) continue;
      const abs = path.join(currentDir, item.name);
      if (item.isDirectory()) {
        await walkSrc(abs);
      } else if (item.isFile()) {
        if (entries.length >= MAX_ZIP_FILES) {
          throw new WorkspaceError(`导出文件数超出安全上限（${MAX_ZIP_FILES} 个）`, 413, 'EXPORT_TOO_MANY_FILES');
        }
        const stat = await fs.stat(abs);
        totalBytes += stat.size;
        if (totalBytes > MAX_ZIP_UNCOMPRESSED_BYTES) {
          throw new WorkspaceError('导出源码体积超出 48MB 安全上限', 413, 'EXPORT_TOO_LARGE');
        }
        const rel = path.relative(dirs.srcDir, abs).replace(/\\/g, '/');
        const data = await fs.readFile(abs);
        entries.push({
          name: `${rootPrefix}/src/${rel}`,
          data,
          mtimeMs: stat.mtimeMs,
        });
      }
    }
  }

  await walkSrc(dirs.srcDir);

  if (entries.length === 0) {
    throw new WorkspaceError('当前工作区 src/ 目录为空，没有可导出的源码文件。', 404, 'EMPTY_SRC');
  }

  if (includePng && (await fileExists(path.join(dirs.srcDir, 'card.json')))) {
    try {
      const compiled = await compileSrcToCard(dirs.srcDir);
      const cover = await resolveExportCoverBuffer(userCtx, dirs, meta);
      const pngBuf = writeCardToPngBuffer(cover, compiled);
      entries.push({
        name: `${rootPrefix}/${rootPrefix}.png`,
        data: pngBuf,
        mtimeMs: Date.now(),
      });
    } catch {
      // If card.json is mid-edit / incomplete, still export raw src/ cleanly without failing
    }
  }

  const zipBuffer = await buildZipBufferAsync(entries);

  return {
    zipBuffer,
    fileCount: entries.length,
    totalUncompressedBytes: totalBytes,
    filename: utf8Filename,
    asciiFallback,
  };
}
