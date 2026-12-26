/**
 * Local file attachment helper for the composer `+` menu.
 * - Text / code / markdown / json / html / yaml / csv files are read directly in-browser
 *   (strictly bounded to 24KB to protect mobile memory & context budgets) and attached as read-only context.
 * - Image / binary files (e.g. PNG/JPG/WebP) cannot yet be sent as multimodal vision blocks or uploaded to
 *   the card workspace; callers receive a clear notice referencing the follow-up fix checklist.
 */

const TEXT_EXT_RE = /\.(txt|md|markdown|json|html?|css|scss|less|js|mjs|cjs|ts|tsx|jsx|ya?ml|xml|svg|csv|ini|toml|log|py|ejs)$/i;
const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|avif|ico)$/i;
const MAX_UPLOAD_TEXT_CHARS = 24 * 1024;

export const UPLOAD_ACCEPT_ATTR =
  '.txt,.md,.json,.html,.htm,.css,.js,.mjs,.ts,.yaml,.yml,.xml,.csv,.ejs,.py,.svg,.png,.jpg,.jpeg,.webp';

function estimateTokens(text) {
  return Math.max(1, Math.ceil(String(text || '').length / 3));
}

export async function readLocalFileAsAttachment(file) {
  if (!file) return { ok: false, error: '未选择文件。' };
  const name = String(file.name || 'attachment.txt');
  const mime = String(file.type || '').toLowerCase();

  if (mime.startsWith('image/') && !name.toLowerCase().endsWith('.svg')) {
    return {
      ok: false,
      unsupportedBinary: true,
      error: `「${name}」属于图片/二进制附件：当前多模态图片消息与封面直传尚未接入后端，已记录至修正清单，待后续会话补齐；文本/JSON/HTML/Markdown 源码附件可直接上传附加。`,
    };
  }
  if (IMAGE_EXT_RE.test(name) && !name.toLowerCase().endsWith('.svg')) {
    return {
      ok: false,
      unsupportedBinary: true,
      error: `「${name}」属于图片/二进制附件：当前仅支持直接附加文本/代码类文件，图片与二进制直传已记录至修正清单。`,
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
      error: `暂不支持直接读取二进制文件「${name}」（已记录至修正清单），请选择 .txt / .md / .json / .html / .css / .js / .yaml 等文本类附件。`,
    };
  }

  const rawText = await file.text();
  if (rawText.includes('\u0000')) {
    return {
      ok: false,
      unsupportedBinary: true,
      error: `检测到「${name}」包含二进制空字节，已跳过；请改用纯文本类文件。`,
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
