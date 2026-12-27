import fs from 'node:fs/promises';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { WorkspaceError } from './user-workspace.mjs';

const deflateAsync = promisify(zlib.deflate);

export const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const MAX_CARD_JSON_BYTES = 24 * 1024 * 1024;
const MAX_CARD_ENCODED_TEXT_BYTES = Math.ceil((MAX_CARD_JSON_BYTES * 4) / 3) + 64 * 1024;
const PAYLOAD_KEYWORDS = new Set(['chara', 'ccv3']);
const CHUNK_PRIORITY = Object.freeze({ tEXt: 3, iTXt: 2, zTXt: 1 });

// Standard IEEE 802.3 CRC32 lookup table (compatible with all Node 20+ versions)
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export function isPngBuffer(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIGNATURE);
}

export function buildPngChunk(type, dataBuf) {
  const typeBuf = Buffer.from(type, 'ascii');
  if (typeBuf.length !== 4) {
    throw new WorkspaceError(`非法 PNG chunk 类型："${type}"`, 400, 'INVALID_PNG_CHUNK');
  }
  const payload = Buffer.isBuffer(dataBuf) ? dataBuf : Buffer.from(dataBuf);
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(payload.length, 0);

  const crcInput = Buffer.concat([typeBuf, payload]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);

  return Buffer.concat([lenBuf, typeBuf, payload, crcBuf]);
}

export function parsePngChunks(buf, { verifyCrc = false } = {}) {
  if (!isPngBuffer(buf)) {
    throw new WorkspaceError('文件内容不是有效的 PNG 图像（缺少 PNG 文件头）', 400, 'INVALID_PNG');
  }

  const chunks = [];
  let offset = 8;
  let sawIend = false;

  while (offset < buf.length) {
    if (offset + 12 > buf.length) {
      throw new WorkspaceError('PNG 数据被截断（chunk 头不完整）', 400, 'INVALID_PNG');
    }
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    const crcEnd = dataEnd + 4;

    if (crcEnd > buf.length) {
      throw new WorkspaceError(`PNG chunk "${type}" 长度超出文件范围`, 400, 'INVALID_PNG');
    }

    const data = buf.subarray(dataStart, dataEnd);
    const storedCrc = buf.readUInt32BE(dataEnd);
    const computedCrc = crc32(buf.subarray(offset + 4, dataEnd));
    const crcValid = storedCrc === computedCrc;

    if (verifyCrc && !crcValid) {
      throw new WorkspaceError(`PNG chunk "${type}" CRC32 校验失败`, 400, 'INVALID_PNG_CRC');
    }

    chunks.push({ type, data, crcValid });
    offset = crcEnd;
    if (type === 'IEND') {
      sawIend = true;
      break;
    }
  }

  if (!sawIend) {
    throw new WorkspaceError('PNG 缺少 IEND 结束块', 400, 'INVALID_PNG');
  }

  return chunks;
}

function getTextChunkKeyword(chunk) {
  if (chunk.type !== 'tEXt' && chunk.type !== 'iTXt' && chunk.type !== 'zTXt') return null;
  const zeroIdx = chunk.data.indexOf(0);
  if (zeroIdx <= 0) return null;
  return chunk.data.subarray(0, zeroIdx).toString('latin1').toLowerCase();
}

/**
 * Streaming asynchronous zlib inflate with hard output byte cap to defeat decompression bombs
 * without blocking the single-threaded SillyTavern event loop (strictly zero `*Sync` APIs).
 */
export function inflateBufferBoundedAsync(compressedBuf, maxOutputBytes = MAX_CARD_ENCODED_TEXT_BYTES) {
  return new Promise((resolve, reject) => {
    const inflate = zlib.createInflate();
    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      inflate.destroy();
      reject(err);
    };

    inflate.on('data', (chunk) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxOutputBytes) {
        fail(new WorkspaceError(
          `PNG 压缩数据块解压后超过安全上限（${Math.round(maxOutputBytes / (1024 * 1024))}MB），已中止以防解压炸弹`,
          413,
          'CARD_TOO_LARGE',
        ));
        return;
      }
      chunks.push(chunk);
    });

    inflate.on('error', (err) => {
      fail(new WorkspaceError(`PNG 压缩数据块解压失败：${err?.message || 'zlib error'}`, 400, 'INVALID_PNG'));
    });

    inflate.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, totalBytes));
    });

    inflate.end(compressedBuf);
  });
}

async function extractTextChunkPayloadStringAsync(chunk, keyword) {
  const zeroIdx = chunk.data.indexOf(0);
  if (zeroIdx <= 0) return null;

  if (chunk.type === 'tEXt') {
    const rawBuf = chunk.data.subarray(zeroIdx + 1);
    if (rawBuf.length > MAX_CARD_ENCODED_TEXT_BYTES) {
      throw new WorkspaceError(`PNG tEXt "${keyword}" 载荷超过安全上限`, 413, 'CARD_TOO_LARGE');
    }
    return rawBuf.toString('utf8');
  }

  if (chunk.type === 'zTXt') {
    // PNG zTXt layout: keyword \0 compressionMethod(1) compressedText
    if (zeroIdx + 2 > chunk.data.length) {
      throw new WorkspaceError(`PNG zTXt "${keyword}" 块格式不完整`, 400, 'INVALID_PNG');
    }
    const compressionMethod = chunk.data[zeroIdx + 1];
    if (compressionMethod !== 0) {
      throw new WorkspaceError(
        `PNG zTXt "${keyword}" 使用了不支持的压缩方法（${compressionMethod}）`,
        400,
        'INVALID_PNG_COMPRESSION',
      );
    }
    const compressed = chunk.data.subarray(zeroIdx + 2);
    const inflated = await inflateBufferBoundedAsync(compressed, MAX_CARD_ENCODED_TEXT_BYTES);
    return inflated.toString('utf8');
  }

  if (chunk.type === 'iTXt') {
    // PNG iTXt layout: keyword \0 compressionFlag(1) compressionMethod(1) langTag \0 translatedKeyword \0 text
    if (zeroIdx + 3 > chunk.data.length) {
      throw new WorkspaceError(`PNG iTXt "${keyword}" 块格式不完整`, 400, 'INVALID_PNG');
    }
    const compressionFlag = chunk.data[zeroIdx + 1];
    const compressionMethod = chunk.data[zeroIdx + 2];
    if (compressionFlag !== 0 && compressionFlag !== 1) {
      throw new WorkspaceError(`PNG iTXt "${keyword}" 压缩标志无效（${compressionFlag}）`, 400, 'INVALID_PNG');
    }
    const langEnd = chunk.data.indexOf(0, zeroIdx + 3);
    if (langEnd === -1) {
      throw new WorkspaceError(`PNG iTXt "${keyword}" 块缺少语言结束符`, 400, 'INVALID_PNG');
    }
    const transEnd = chunk.data.indexOf(0, langEnd + 1);
    if (transEnd === -1) {
      throw new WorkspaceError(`PNG iTXt "${keyword}" 块缺少关键字结束符`, 400, 'INVALID_PNG');
    }
    const textBytes = chunk.data.subarray(transEnd + 1);
    if (compressionFlag === 1) {
      if (compressionMethod !== 0) {
        throw new WorkspaceError(
          `PNG iTXt "${keyword}" 使用了不支持的压缩方法（${compressionMethod}）`,
          400,
          'INVALID_PNG_COMPRESSION',
        );
      }
      const inflated = await inflateBufferBoundedAsync(textBytes, MAX_CARD_ENCODED_TEXT_BYTES);
      return inflated.toString('utf8');
    }
    if (textBytes.length > MAX_CARD_ENCODED_TEXT_BYTES) {
      throw new WorkspaceError(`PNG iTXt "${keyword}" 载荷超过安全上限`, 413, 'CARD_TOO_LARGE');
    }
    return textBytes.toString('utf8');
  }

  return null;
}

/**
 * Pure async Node.js PNG character card reader (`ccv3` preferred, `chara` fallback).
 * Supports `tEXt`, uncompressed & zlib-compressed `iTXt`, and `zTXt` chunks (case-insensitive keyword),
 * with streaming bounded inflation to guard against decompression bombs.
 * Priority per keyword: `tEXt` > `iTXt` > `zTXt`.
 */
export async function readCardFromPngBuffer(buf) {
  const chunks = parsePngChunks(buf);
  const payloads = {};
  const payloadPriority = {};

  for (const chunk of chunks) {
    const keyword = getTextChunkKeyword(chunk);
    if (!keyword || !PAYLOAD_KEYWORDS.has(keyword)) continue;

    const nextPrio = CHUNK_PRIORITY[chunk.type] || 0;
    if (!nextPrio) continue;

    const rawText = await extractTextChunkPayloadStringAsync(chunk, keyword);
    if (rawText === null) continue;

    const trimmed = rawText.trim();
    let jsonText = '';
    if (trimmed.startsWith('{')) {
      jsonText = trimmed.replace(/^\uFEFF/, '');
      if (Buffer.byteLength(jsonText, 'utf8') > MAX_CARD_JSON_BYTES) {
        throw new WorkspaceError(`PNG ${keyword} 载荷超过 24MB 限制`, 413, 'CARD_TOO_LARGE');
      }
    } else {
      const b64Clean = trimmed.replace(/\s+/g, '');
      const decoded = Buffer.from(b64Clean, 'base64');
      if (decoded.length > MAX_CARD_JSON_BYTES) {
        throw new WorkspaceError(`PNG ${keyword} 载荷超过 24MB 限制`, 413, 'CARD_TOO_LARGE');
      }
      jsonText = decoded.toString('utf8').replace(/^\uFEFF/, '');
    }

    let parsed;
    try {
      parsed = JSON.parse(jsonText);
    } catch {
      throw new WorkspaceError(`PNG 内的 ${keyword} 块不是合法 JSON`, 400, 'INVALID_CARD_JSON');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new WorkspaceError(`PNG 内的 ${keyword} 块必须是 JSON 对象`, 400, 'INVALID_CARD_JSON');
    }
    // Prefer tEXt > iTXt > zTXt when multiple chunks share the same keyword
    if (!payloads[keyword] || nextPrio > (payloadPriority[keyword] || 0)) {
      payloads[keyword] = parsed;
      payloadPriority[keyword] = nextPrio;
    }
  }

  if (!payloads.ccv3 && !payloads.chara) {
    throw new WorkspaceError('该 PNG 不包含角色卡 chara 或 ccv3 数据块', 400, 'MISSING_CARD_PAYLOAD');
  }

  const primarySpec = payloads.ccv3 ? 'ccv3' : 'chara';
  const card = normalizeCardObject(payloads[primarySpec]);

  return {
    primarySpec,
    card,
    payloads,
  };
}

/**
 * Lightweight streaming PNG metadata reader for character list scanning.
 * Seeks directly past non-text chunks (including multi-MB IDAT pixel data) using async `fs.open`
 * and skips full `normalizeCardObject` deep cloning to prevent mobile RAM spikes on large libraries.
 */
export async function readCardMetadataFromPngFile(absPath) {
  const fh = await fs.open(absPath, 'r');
  try {
    const stat = await fh.stat();
    const fileSize = stat.size;
    if (fileSize < 8) {
      throw new WorkspaceError('文件内容不是有效的 PNG 图像（缺少 PNG 文件头）', 400, 'INVALID_PNG');
    }

    const sigBuf = Buffer.alloc(8);
    const sigRead = await fh.read(sigBuf, 0, 8, 0);
    if (sigRead.bytesRead < 8 || !sigBuf.equals(PNG_SIGNATURE)) {
      throw new WorkspaceError('文件内容不是有效的 PNG 图像（缺少 PNG 文件头）', 400, 'INVALID_PNG');
    }

    const hdrBuf = Buffer.alloc(8);
    const keyProbeBuf = Buffer.alloc(16);
    const payloads = {};
    const payloadPriority = {};
    let offset = 8;
    let sawIend = false;

    while (offset + 12 <= fileSize) {
      const hdrRead = await fh.read(hdrBuf, 0, 8, offset);
      if (hdrRead.bytesRead < 8) break;
      const length = hdrBuf.readUInt32BE(0);
      const type = hdrBuf.subarray(4, 8).toString('ascii');
      const dataStart = offset + 8;
      const nextOffset = dataStart + length + 4;
      if (nextOffset > fileSize) {
        throw new WorkspaceError(`PNG chunk "${type}" 长度超出文件范围`, 400, 'INVALID_PNG');
      }

      if (type === 'IEND') {
        sawIend = true;
        break;
      }

      const nextPrio = CHUNK_PRIORITY[type] || 0;
      if (nextPrio && length > 0) {
        const probeLen = Math.min(length, keyProbeBuf.length);
        const probeRead = await fh.read(keyProbeBuf, 0, probeLen, dataStart);
        const probeSlice = keyProbeBuf.subarray(0, probeRead.bytesRead);
        const zeroIdx = probeSlice.indexOf(0);
        const keyword = zeroIdx > 0 ? probeSlice.subarray(0, zeroIdx).toString('latin1').toLowerCase() : null;

        if (keyword && PAYLOAD_KEYWORDS.has(keyword) && (!payloads[keyword] || nextPrio > (payloadPriority[keyword] || 0))) {
          if (length > MAX_CARD_ENCODED_TEXT_BYTES + 1024) {
            throw new WorkspaceError(`PNG ${type} "${keyword}" 载荷超过安全上限`, 413, 'CARD_TOO_LARGE');
          }
          const dataBuf = Buffer.alloc(length);
          let got = 0;
          while (got < length) {
            const r = await fh.read(dataBuf, got, length - got, dataStart + got);
            if (r.bytesRead <= 0) break;
            got += r.bytesRead;
          }
          const rawText = await extractTextChunkPayloadStringAsync({ type, data: dataBuf.subarray(0, got) }, keyword);
          if (rawText !== null) {
            const trimmed = rawText.trim();
            let jsonText = '';
            if (trimmed.startsWith('{')) {
              jsonText = trimmed.replace(/^\uFEFF/, '');
              if (Buffer.byteLength(jsonText, 'utf8') > MAX_CARD_JSON_BYTES) {
                throw new WorkspaceError(`PNG ${keyword} 载荷超过 24MB 限制`, 413, 'CARD_TOO_LARGE');
              }
            } else {
              const decoded = Buffer.from(trimmed.replace(/\s+/g, ''), 'base64');
              if (decoded.length > MAX_CARD_JSON_BYTES) {
                throw new WorkspaceError(`PNG ${keyword} 载荷超过 24MB 限制`, 413, 'CARD_TOO_LARGE');
              }
              jsonText = decoded.toString('utf8').replace(/^\uFEFF/, '');
            }
            let parsed;
            try {
              parsed = JSON.parse(jsonText);
            } catch {
              throw new WorkspaceError(`PNG 内的 ${keyword} 块不是合法 JSON`, 400, 'INVALID_CARD_JSON');
            }
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              payloads[keyword] = parsed;
              payloadPriority[keyword] = nextPrio;
            }
          }
        }
      }

      offset = nextOffset;
    }

    if (!sawIend) {
      throw new WorkspaceError('PNG 缺少 IEND 结束块', 400, 'INVALID_PNG');
    }
    if (!payloads.ccv3 && !payloads.chara) {
      throw new WorkspaceError('该 PNG 不包含角色卡 chara 或 ccv3 数据块', 400, 'MISSING_CARD_PAYLOAD');
    }

    const primarySpec = payloads.ccv3 ? 'ccv3' : 'chara';
    const rawCard = payloads[primarySpec];
    const rawData = (rawCard.data && typeof rawCard.data === 'object' && !Array.isArray(rawCard.data))
      ? rawCard.data
      : rawCard;
    const rawBookEntries = rawData.character_book?.entries;
    const embeddedWorldEntries = Array.isArray(rawBookEntries)
      ? rawBookEntries.length
      : (rawBookEntries && typeof rawBookEntries === 'object' ? Object.keys(rawBookEntries).length : 0);

    return {
      primarySpec,
      name: typeof rawData.name === 'string' && rawData.name ? rawData.name : (typeof rawCard.name === 'string' ? rawCard.name : ''),
      creator: typeof rawData.creator === 'string' ? rawData.creator : '',
      version: typeof rawData.character_version === 'string' ? rawData.character_version : '',
      boundWorld: String(rawData.extensions?.world || rawCard.worldbook || '').trim(),
      embeddedWorldEntries,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    };
  } finally {
    await fh.close().catch(() => {});
  }
}

/**
 * Normalizes V1 / V2 / V3 card objects into a consistent dual-compatible CCV3 structure
 * (preserving V1 top-level fields + V2/V3 `data` object + valid `extensions` objects).
 */
export function normalizeCardObject(rawCard) {
  const src = rawCard && typeof rawCard === 'object' ? rawCard : {};
  const isWrapped = src.data && typeof src.data === 'object' && !Array.isArray(src.data);
  const rawData = isWrapped ? src.data : src;

  const str = (v) => (typeof v === 'string' ? v : '');
  const strArray = (v) => (Array.isArray(v) ? v.map((item) => String(item ?? '')) : []);

  const extensions = rawData.extensions && typeof rawData.extensions === 'object' && !Array.isArray(rawData.extensions)
    ? JSON.parse(JSON.stringify(rawData.extensions))
    : {};

  if (!Array.isArray(extensions.regex_scripts) && Array.isArray(src.regex_scripts)) {
    extensions.regex_scripts = JSON.parse(JSON.stringify(src.regex_scripts));
  }

  const data = {
    ...JSON.parse(JSON.stringify(rawData)),
    name: str(rawData.name || src.name),
    description: str(rawData.description ?? src.description),
    personality: str(rawData.personality ?? src.personality),
    scenario: str(rawData.scenario ?? src.scenario),
    first_mes: str(rawData.first_mes ?? src.first_mes),
    mes_example: str(rawData.mes_example ?? src.mes_example),
    creator_notes: str(rawData.creator_notes ?? src.creatorcomment),
    system_prompt: str(rawData.system_prompt),
    post_history_instructions: str(rawData.post_history_instructions),
    alternate_greetings: strArray(rawData.alternate_greetings),
    tags: strArray(rawData.tags ?? src.tags),
    creator: str(rawData.creator),
    character_version: str(rawData.character_version || '1.0'),
    extensions,
  };

  if (Array.isArray(rawData.group_only_greetings)) {
    data.group_only_greetings = strArray(rawData.group_only_greetings);
  }

  if (data.character_book && typeof data.character_book === 'object') {
    if (!data.character_book.extensions || typeof data.character_book.extensions !== 'object' || Array.isArray(data.character_book.extensions)) {
      data.character_book.extensions = {};
    }
    if (!Array.isArray(data.character_book.entries)) {
      if (data.character_book.entries && typeof data.character_book.entries === 'object') {
        data.character_book.entries = Object.values(data.character_book.entries).filter((e) => e && typeof e === 'object');
      } else {
        data.character_book.entries = [];
      }
    }
  }

  const normalized = {
    ...JSON.parse(JSON.stringify(src)),
    spec: src.spec === 'chara_card_v2' ? 'chara_card_v2' : 'chara_card_v3',
    spec_version: src.spec === 'chara_card_v2' ? '2.0' : '3.0',
    name: data.name,
    description: data.description,
    personality: data.personality,
    scenario: data.scenario,
    first_mes: data.first_mes,
    mes_example: data.mes_example,
    creatorcomment: data.creator_notes,
    tags: [...data.tags],
    data,
  };

  return normalized;
}

/**
 * Embeds both V2-compatible `chara` and V3 `ccv3` tEXt chunks into a cover PNG buffer.
 * Preserves all non-payload image chunks verbatim and writes valid CRC32 checksums.
 */
export function writeCardToPngBuffer(coverBuf, cardObj) {
  const chunks = parsePngChunks(coverBuf);
  const normalized = normalizeCardObject(cardObj);

  const v2Card = {
    ...normalized,
    spec: 'chara_card_v2',
    spec_version: '2.0',
  };
  const v3Card = {
    ...normalized,
    spec: 'chara_card_v3',
    spec_version: '3.0',
  };

  const charaB64 = Buffer.from(JSON.stringify(v2Card), 'utf8').toString('base64');
  const ccv3B64 = Buffer.from(JSON.stringify(v3Card), 'utf8').toString('base64');

  const charaChunk = buildPngChunk('tEXt', Buffer.concat([
    Buffer.from('chara\0', 'ascii'),
    Buffer.from(charaB64, 'ascii'),
  ]));
  const ccv3Chunk = buildPngChunk('tEXt', Buffer.concat([
    Buffer.from('ccv3\0', 'ascii'),
    Buffer.from(ccv3B64, 'ascii'),
  ]));

  const outParts = [PNG_SIGNATURE];
  let iendChunk = null;

  for (const chunk of chunks) {
    if (chunk.type === 'IEND') {
      iendChunk = buildPngChunk('IEND', Buffer.alloc(0));
      break;
    }
    const keyword = getTextChunkKeyword(chunk);
    if (keyword && PAYLOAD_KEYWORDS.has(keyword)) {
      continue;
    }
    outParts.push(buildPngChunk(chunk.type, chunk.data));
  }

  outParts.push(charaChunk, ccv3Chunk);
  outParts.push(iendChunk || buildPngChunk('IEND', Buffer.alloc(0)));

  return Buffer.concat(outParts);
}

/**
 * Generates a valid minimal dark-accent placeholder PNG asynchronously (for blank cards).
 */
export async function createMinimalPngBuffer({ width = 64, height = 64 } = {}) {
  const w = Math.max(1, Math.min(256, Math.floor(width)));
  const h = Math.max(1, Math.min(256, Math.floor(height)));

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB color type
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const rowStride = 1 + w * 3;
  const rawPixels = Buffer.alloc(rowStride * h);
  for (let y = 0; y < h; y += 1) {
    const rowStart = y * rowStride;
    rawPixels[rowStart] = 0; // filter type None
    for (let x = 0; x < w; x += 1) {
      const px = rowStart + 1 + x * 3;
      // Subtle dark AGY indigo gradient
      rawPixels[px] = 22 + Math.floor((x / w) * 20);
      rawPixels[px + 1] = 26 + Math.floor((y / h) * 24);
      rawPixels[px + 2] = 48 + Math.floor(((x + y) / (w + h)) * 55);
    }
  }

  const compressed = await deflateAsync(rawPixels);
  return Buffer.concat([
    PNG_SIGNATURE,
    buildPngChunk('IHDR', ihdr),
    buildPngChunk('IDAT', compressed),
    buildPngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * Pure Node.js structural validator for SillyTavern CCV2 / CCV3 cards.
 * Used as automatic fallback when `python3` / `tw_card.py` is unavailable (e.g. mobile Termux).
 */
export function validateCardStructure(rawCard) {
  const errors = [];
  const warnings = [];

  if (!rawCard || typeof rawCard !== 'object' || Array.isArray(rawCard)) {
    return { valid: false, engine: 'node-fallback', errors: ['角色卡根对象必须是 JSON Object'], warnings };
  }

  const card = normalizeCardObject(rawCard);
  const data = card.data;

  if (!data.name || !data.name.trim()) {
    errors.push('缺少必填字段 data.name（角色名称不能为空）');
  }
  if (!data.first_mes || !data.first_mes.trim()) {
    warnings.push('data.first_mes（开场白）目前为空，建议补充开场内容');
  }
  if (!Array.isArray(data.alternate_greetings)) {
    errors.push('data.alternate_greetings 必须是字符串数组');
  }
  if (!Array.isArray(data.tags)) {
    errors.push('data.tags 必须是字符串数组');
  }
  if (!data.extensions || typeof data.extensions !== 'object' || Array.isArray(data.extensions)) {
    errors.push('data.extensions 必须是对象');
  }

  if (data.character_book !== undefined && data.character_book !== null) {
    const book = data.character_book;
    if (typeof book !== 'object' || Array.isArray(book)) {
      errors.push('data.character_book 必须是对象');
    } else {
      if (!book.extensions || typeof book.extensions !== 'object') {
        errors.push('data.character_book 缺少 extensions 对象（ST V2 验证器强制要求）');
      }
      if (!Array.isArray(book.entries)) {
        errors.push('data.character_book.entries 必须是数组');
      } else {
        const seenIds = new Set();
        for (let i = 0; i < book.entries.length; i += 1) {
          const entry = book.entries[i];
          if (!entry || typeof entry !== 'object') {
            errors.push(`character_book.entries[${i}] 不是有效对象`);
            continue;
          }
          if (entry.id !== undefined && entry.id !== null) {
            if (seenIds.has(entry.id)) {
              warnings.push(`世界书条目存在重复 id=${entry.id}`);
            }
            seenIds.add(entry.id);
          }
          if (entry.enabled !== false && !entry.constant && (!Array.isArray(entry.keys) || entry.keys.length === 0)) {
            warnings.push(`世界书条目 "${entry.comment || i}" 为非常驻启用条目但未配置触发关键词 keys`);
          }
        }
      }
    }
  }

  const regexScripts = data.extensions?.regex_scripts;
  if (regexScripts !== undefined) {
    if (!Array.isArray(regexScripts)) {
      errors.push('data.extensions.regex_scripts 必须是数组');
    } else {
      for (let i = 0; i < regexScripts.length; i += 1) {
        const script = regexScripts[i];
        if (!script || typeof script !== 'object') {
          errors.push(`regex_scripts[${i}] 不是有效对象`);
        } else if (typeof script.findRegex !== 'string') {
          warnings.push(`regex_scripts[${i}]（${script.scriptName || '未命名'}）缺少字符串 findRegex`);
        }
      }
    }
  }

  return {
    valid: errors.length === 0,
    engine: 'node-fallback',
    spec: card.spec,
    name: data.name,
    stats: {
      greetings: 1 + data.alternate_greetings.length,
      worldbookEntries: Array.isArray(data.character_book?.entries) ? data.character_book.entries.length : 0,
      regexScripts: Array.isArray(regexScripts) ? regexScripts.length : 0,
    },
    errors,
    warnings,
  };
}
