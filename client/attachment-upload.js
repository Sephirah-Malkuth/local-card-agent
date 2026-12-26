import { DEFAULT_LIMITS } from '../shared/constants.js';

/**
 * Local file attachment & workspace asset upload helper for the composer `+` menu.
 * - Text / code / markdown / json / html / yaml / csv files are read in-browser
 *   (bounded to 24KB) and attached as read-only text context.
 * - Image files (PNG / JPG / JPEG / WebP) are validated by magic bytes, optionally
 *   downscaled/compressed in-browser via Canvas when large, and returned as standard
 *   multimodal `uploaded_image` attachments bounded by MULTIMODAL_IMAGE_MAX_BYTES.
 * - Direct card cover PNG / workspace asset uploads read raw bytes safely bounded by
 *   ASSET_UPLOAD_MAX_BYTES without bloating chat context.
 */

const TEXT_EXT_RE = /\.(txt|md|markdown|json|html?|css|scss|less|js|mjs|cjs|ts|tsx|jsx|ya?ml|xml|svg|csv|ini|toml|log|py|ejs)$/i;
const SUPPORTED_IMAGE_EXT_RE = /\.(png|jpe?g|webp)$/i;
const UNSUPPORTED_IMAGE_EXT_RE = /\.(gif|bmp|avif|ico|tiff?)$/i;
const MAX_UPLOAD_TEXT_CHARS = 24 * 1024;

export const UPLOAD_ACCEPT_ATTR =
  '.txt,.md,.json,.html,.htm,.css,.js,.mjs,.ts,.yaml,.yml,.xml,.csv,.ejs,.py,.svg,.png,.jpg,.jpeg,.webp';

export const ASSET_UPLOAD_ACCEPT_ATTR =
  '.png,.jpg,.jpeg,.webp,.gif,.svg,.json,.txt,.md,.css,.html,.js';

function estimateTokens(text) {
  return Math.max(1, Math.ceil(String(text || '').length / 3));
}

export function estimateImageTokens(width = 0, height = 0, byteLength = 0) {
  const w = Number(width) || 0;
  const h = Number(height) || 0;
  if (w > 0 && h > 0) {
    // OpenAI / vision tile approximation: 85 base + 170 per 512x512 tile (capped reasonably)
    const tiles = Math.ceil(Math.min(w, 2048) / 512) * Math.ceil(Math.min(h, 2048) / 512);
    return Math.min(1536, 85 + 170 * Math.max(1, tiles));
  }
  const kb = Math.max(1, Math.ceil((Number(byteLength) || 0) / 1024));
  return Math.max(256, Math.min(1024, 256 + Math.round(kb * 0.75)));
}

export function detectImageMimeFromBytes(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 12) return '';
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  // WebP: RIFF .... WEBP
  if (
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  return '';
}

function uint8ToBase64(bytes) {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  }
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...sub);
  }
  return globalThis.btoa(binary);
}

async function readFileBytes(file) {
  if (typeof file?.arrayBuffer === 'function') {
    const ab = await file.arrayBuffer();
    return new Uint8Array(ab);
  }
  if (file?.bytes instanceof Uint8Array) {
    return file.bytes;
  }
  if (typeof globalThis.FileReader === 'function' && typeof Blob !== 'undefined' && file instanceof Blob) {
    return new Promise((resolve, reject) => {
      const reader = new globalThis.FileReader();
      reader.onload = () => resolve(new Uint8Array(reader.result));
      reader.onerror = () => reject(new Error('读取文件二进制内容失败'));
      reader.readAsArrayBuffer(file);
    });
  }
  return null;
}

function estimateBase64Bytes(dataUrl) {
  const idx = String(dataUrl || '').indexOf(',');
  if (idx < 0) return 0;
  const b64 = dataUrl.slice(idx + 1).replace(/\s+/g, '');
  const pad = b64.endsWith('==') ? 2 : (b64.endsWith('=') ? 1 : 0);
  return Math.max(0, Math.floor((b64.length * 3) / 4) - pad);
}

/**
 * Compresses/downscales an image in-browser when dimensions or byte size exceed multimodal limits.
 * Falls back cleanly to original bytes in headless / Node test environments without Canvas.
 */
async function maybeCompressImageInBrowser(bytes, mimeType, {
  maxBytes = DEFAULT_LIMITS.MULTIMODAL_IMAGE_MAX_BYTES,
  maxDim = DEFAULT_LIMITS.MULTIMODAL_IMAGE_MAX_DIM,
} = {}) {
  const rawBase64 = uint8ToBase64(bytes);
  const rawDataUrl = `data:${mimeType};base64,${rawBase64}`;

  const canUseCanvas = typeof globalThis.document?.createElement === 'function'
    && typeof globalThis.Image === 'function';
  if (!canUseCanvas) {
    return { dataUrl: rawDataUrl, mimeType, byteLength: bytes.length, width: 0, height: 0, compressed: false };
  }

  try {
    const img = await new Promise((resolve, reject) => {
      const el = new globalThis.Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('图片解码失败'));
      el.src = rawDataUrl;
    });
    const origW = img.naturalWidth || img.width || 0;
    const origH = img.naturalHeight || img.height || 0;
    const needsResize = origW > maxDim || origH > maxDim;
    const needsCompress = bytes.length > maxBytes;

    if (!needsResize && !needsCompress) {
      return { dataUrl: rawDataUrl, mimeType, byteLength: bytes.length, width: origW, height: origH, compressed: false };
    }

    const scale = needsResize ? Math.min(maxDim / Math.max(1, origW), maxDim / Math.max(1, origH), 1) : 1;
    const targetW = Math.max(1, Math.round(origW * scale));
    const targetH = Math.max(1, Math.round(origH * scale));
    const canvas = globalThis.document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext?.('2d');
    if (!ctx) {
      return { dataUrl: rawDataUrl, mimeType, byteLength: bytes.length, width: origW, height: origH, compressed: false };
    }
    ctx.drawImage(img, 0, 0, targetW, targetH);

    // Prefer webp/jpeg compression when shrinking large images
    const outMime = mimeType === 'image/png' && !needsCompress ? 'image/png' : 'image/jpeg';
    let bestUrl = canvas.toDataURL(outMime, 0.84);
    let bestBytes = estimateBase64Bytes(bestUrl);
    if (bestBytes > maxBytes) {
      bestUrl = canvas.toDataURL('image/jpeg', 0.68);
      bestBytes = estimateBase64Bytes(bestUrl);
    }
    const finalMime = bestUrl.startsWith('data:image/png')
      ? 'image/png'
      : (bestUrl.startsWith('data:image/webp') ? 'image/webp' : 'image/jpeg');

    return {
      dataUrl: bestUrl,
      mimeType: finalMime,
      byteLength: bestBytes,
      width: targetW,
      height: targetH,
      compressed: true,
    };
  } catch {
    return { dataUrl: rawDataUrl, mimeType, byteLength: bytes.length, width: 0, height: 0, compressed: false };
  }
}

export async function readLocalFileAsAttachment(file, options = {}) {
  if (!file) return { ok: false, error: '未选择文件。' };
  const name = String(file.name || 'attachment.txt');
  const mime = String(file.type || '').toLowerCase();
  const isSvg = name.toLowerCase().endsWith('.svg') || mime === 'image/svg+xml';

  const isSupportedImage = !isSvg && (
    mime === 'image/png'
    || mime === 'image/jpeg'
    || mime === 'image/jpg'
    || mime === 'image/webp'
    || SUPPORTED_IMAGE_EXT_RE.test(name)
  );

  if (isSupportedImage) {
    const bytes = await readFileBytes(file);
    if (!bytes || bytes.length === 0) {
      return {
        ok: false,
        unsupportedBinary: true,
        error: `无法读取图片文件「${name}」的二进制内容，请重试。`,
      };
    }
    const detectedMime = detectImageMimeFromBytes(bytes);
    if (!detectedMime) {
      return {
        ok: false,
        unsupportedBinary: true,
        error: `「${name}」不是有效的 PNG / JPG / WebP 图片文件（文件头校验未通过）。`,
      };
    }
    const maxBytes = Number(options.maxImageBytes) || DEFAULT_LIMITS.MULTIMODAL_IMAGE_MAX_BYTES;
    const processed = await maybeCompressImageInBrowser(bytes, detectedMime, {
      maxBytes,
      maxDim: Number(options.maxImageDim) || DEFAULT_LIMITS.MULTIMODAL_IMAGE_MAX_DIM,
    });

    if (processed.byteLength > maxBytes) {
      const limitKb = Math.round(maxBytes / 1024);
      const actualKb = Math.round(processed.byteLength / 1024);
      return {
        ok: false,
        tooLarge: true,
        error: `图片「${name}」体积（${actualKb} KB）超出多模态消息上限（${limitKb} KB）；如需替换卡封面或存入工作区，请使用「上传卡封面 / 工作区资产」。`,
      };
    }

    const shortName = name.length > 16 ? `${name.slice(0, 13)}...` : name;
    const kb = Math.max(1, Math.round(processed.byteLength / 1024));
    const dimTag = processed.width && processed.height ? ` ${processed.width}×${processed.height}` : '';

    return {
      ok: true,
      attachment: {
        kind: 'uploaded_image',
        path: name,
        mimeType: processed.mimeType,
        dataUrl: processed.dataUrl,
        byteLength: processed.byteLength,
        width: processed.width,
        height: processed.height,
        compressed: processed.compressed,
        label: `图片附件: ${name} (${kb}KB${dimTag})`,
        chipLabel: `图片:${shortName}`,
        content: `[图片附件: ${name} (${processed.mimeType}, ${kb}KB${dimTag})]`,
        tokens: estimateImageTokens(processed.width, processed.height, processed.byteLength),
      },
    };
  }

  if (!isSvg && (mime.startsWith('image/') || UNSUPPORTED_IMAGE_EXT_RE.test(name))) {
    return {
      ok: false,
      unsupportedBinary: true,
      error: `多模态图片附件目前支持 PNG / JPG / WebP 格式；暂不支持直接附加「${name}」。`,
    };
  }

  const isLikelyText = mime.startsWith('text/')
    || mime.includes('json')
    || mime.includes('xml')
    || mime.includes('javascript')
    || TEXT_EXT_RE.test(name);

  if (!isLikelyText) {
    return {
      ok: false,
      unsupportedBinary: true,
      error: `暂不支持直接将二进制文件「${name}」附入对话上下文；支持文本/代码文件或 PNG/JPG/WebP 图片，其它资产可使用「上传工作区资产」。`,
    };
  }

  const rawText = await file.text();
  if (rawText.includes('\u0000')) {
    return {
      ok: false,
      unsupportedBinary: true,
      error: `检测到「${name}」包含二进制空字节，已跳过；请改用纯文本类文件或有效图片。`,
    };
  }

  const truncated = rawText.length > MAX_UPLOAD_TEXT_CHARS;
  const content = truncated
    ? `${rawText.slice(0, MAX_UPLOAD_TEXT_CHARS)}\n...(已截断，原文件 ${rawText.length} 字符)`
    : rawText;

  return {
    ok: true,
    attachment: {
      kind: 'uploaded_file',
      path: name,
      label: `上传附件: ${name}${truncated ? ' (已截断前24KB)' : ''}`,
      chipLabel: `附件:${name.length > 18 ? `${name.slice(0, 15)}...` : name}`,
      content,
      tokens: estimateTokens(content),
    },
  };
}

/**
 * Reads a local binary/image file for direct sandboxed upload to `/cards/:workspaceId/upload`
 * (either card PNG cover replacement or `src/assets/` asset storage).
 */
export async function readLocalFileForWorkspaceUpload(file, { coverOnly = false } = {}) {
  if (!file) return { ok: false, error: '未选择文件。' };
  const name = String(file.name || 'asset.bin');
  const bytes = await readFileBytes(file);
  if (!bytes || bytes.length === 0) {
    return { ok: false, error: `文件「${name}」为空或无法读取。` };
  }
  if (bytes.length > DEFAULT_LIMITS.ASSET_UPLOAD_MAX_BYTES) {
    const mb = (DEFAULT_LIMITS.ASSET_UPLOAD_MAX_BYTES / (1024 * 1024)).toFixed(1);
    return { ok: false, error: `文件「${name}」超过工作区直传体积上限（${mb} MB）。` };
  }

  const detectedImgMime = detectImageMimeFromBytes(bytes);
  if (coverOnly && detectedImgMime !== 'image/png') {
    return { ok: false, error: `角色卡封面仅支持标准 PNG 图像，「${name}」不是有效的 PNG 文件。` };
  }

  return {
    ok: true,
    payload: {
      filename: name,
      mimeType: detectedImgMime || String(file.type || 'application/octet-stream'),
      dataBase64: uint8ToBase64(bytes),
      byteLength: bytes.length,
    },
  };
}
