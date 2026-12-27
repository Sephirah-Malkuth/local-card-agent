import { DEFAULT_WORKSPACE_ID } from '../../shared/constants.js';
import { WorkspaceError } from '../user-workspace.mjs';
import { writeCardToPngBuffer } from '../png-card.mjs';
import { lintCompiledCard, lintWorkspaceManifestLinks } from './card-linter.mjs';
import { compileSrcToCard, readCardMeta } from './src-codec.mjs';
import {
  exportWorkspaceSrcZip,
  makeExportFilenames,
  resolveExportCoverBuffer,
  resolveWorkspaceDirsReadOnly,
} from './zip-exporter.mjs';

export const SUPPORTED_EXPORT_FORMATS = Object.freeze(['png', 'json', 'zip']);

function encodeRfc5987(str) {
  return encodeURIComponent(String(str || ''))
    .replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

export function formatExportContentDisposition(asciiFallback, utf8Filename) {
  const safeAscii = String(asciiFallback || 'export.bin').replace(/["\\\r\n]/g, '_');
  const utf8Name = String(utf8Filename || safeAscii);
  return `attachment; filename="${safeAscii}"; filename*=UTF-8''${encodeRfc5987(utf8Name)}`;
}

async function compileAndValidateForFinishedExport(dirs) {
  const manifestIssues = await lintWorkspaceManifestLinks(dirs.srcDir);
  let compiledCard;
  try {
    compiledCard = await compileSrcToCard(dirs.srcDir);
  } catch (err) {
    if (err instanceof WorkspaceError && (err.code === 'MISSING_CARD_JSON' || err.code === 'INVALID_SRC_JSON')) {
      const wrapped = new WorkspaceError(
        `角色卡静态预检未通过，拒绝导出成品卡：${err.message}`,
        400,
        'CARD_VALIDATION_FAILED',
      );
      wrapped.details = {
        errors: [err.message],
        warnings: [],
      };
      throw wrapped;
    }
    throw err;
  }

  const validation = lintCompiledCard(compiledCard, { extraIssues: manifestIssues });
  if (!validation.valid) {
    const err = new WorkspaceError(
      `角色卡静态预检未通过，拒绝导出成品卡：${validation.errors.join('；')}`,
      400,
      'CARD_VALIDATION_FAILED',
    );
    err.details = {
      errors: validation.errors,
      warnings: validation.warnings,
    };
    throw err;
  }

  return { compiledCard, validation };
}

/**
 * Strictly read-only finished PNG character card export:
 * - Runs zero-token manifest + compiled card linter; blocks ONLY on errors (`400 CARD_VALIDATION_FAILED`),
 *   allows warnings and reports integer `warningCount` (never embeds card prose in headers).
 * - Cover priority (strictly read-only):
 *   `.backups/custom-cover.png` -> bound ST `characters/<stAvatar>` -> `.backups/original.png`
 *   -> `.backups/cover.png` -> `createMinimalPngBuffer()`.
 * - Writes dual V2 (`chara`) + V3 (`ccv3`) PNG chunks with full `character_book`, `regex_scripts`,
 *   `tavern_helper`, and `residual`.
 * - NEVER mutates ST `characters/`/`worlds/`, workspace `src/`, `.baseline/`, `.meta.json`, or checkpoints.
 */
export async function exportWorkspaceCardPng(userCtx, workspaceId = DEFAULT_WORKSPACE_ID) {
  const dirs = resolveWorkspaceDirsReadOnly(userCtx, workspaceId);
  const meta = await readCardMeta(dirs.cardDir).catch(() => null);
  const { compiledCard, validation } = await compileAndValidateForFinishedExport(dirs);
  const coverBuf = await resolveExportCoverBuffer(userCtx, dirs, meta);
  const buffer = writeCardToPngBuffer(coverBuf, compiledCard);
  const { filename, asciiFallback } = makeExportFilenames(
    compiledCard.data?.name || meta?.cardName,
    dirs.workspaceId,
    '.png',
  );

  return {
    format: 'png',
    contentType: 'image/png',
    buffer,
    filename,
    asciiFallback,
    warningCount: validation.warnings.length,
    cardName: compiledCard.data?.name || '',
  };
}

/**
 * Strictly read-only finished JSON character card export (dual V2/V3 CCV3 JSON, no cover pixels).
 */
export async function exportWorkspaceCardJson(userCtx, workspaceId = DEFAULT_WORKSPACE_ID) {
  const dirs = resolveWorkspaceDirsReadOnly(userCtx, workspaceId);
  const meta = await readCardMeta(dirs.cardDir).catch(() => null);
  const { compiledCard, validation } = await compileAndValidateForFinishedExport(dirs);
  const buffer = Buffer.from(JSON.stringify(compiledCard, null, 2), 'utf8');
  const { filename, asciiFallback } = makeExportFilenames(
    compiledCard.data?.name || meta?.cardName,
    dirs.workspaceId,
    '.json',
  );

  return {
    format: 'json',
    contentType: 'application/json; charset=utf-8',
    buffer,
    filename,
    asciiFallback,
    warningCount: validation.warnings.length,
    cardName: compiledCard.data?.name || '',
  };
}

/**
 * Unified tri-format card export entrypoint (`png` | `json` | `zip`).
 * Strictly read-only and privacy-isolated (never leaks `.sessions/`, `.backups/`, `.checkpoints/`, `.baseline/`, `.meta.json`).
 */
export async function exportCardWorkspace(
  userCtx,
  workspaceId = DEFAULT_WORKSPACE_ID,
  { format = '', includePng = false } = {},
) {
  const fmt = String(format || '').trim().toLowerCase();
  if (fmt === 'png') {
    return exportWorkspaceCardPng(userCtx, workspaceId);
  }
  if (fmt === 'json') {
    return exportWorkspaceCardJson(userCtx, workspaceId);
  }
  if (fmt === 'zip') {
    const exported = await exportWorkspaceSrcZip(userCtx, workspaceId, { includePng: Boolean(includePng) });
    return {
      format: 'zip',
      contentType: 'application/zip',
      buffer: exported.zipBuffer,
      filename: exported.filename,
      asciiFallback: exported.asciiFallback,
      warningCount: 0,
      fileCount: exported.fileCount,
      totalUncompressedBytes: exported.totalUncompressedBytes,
    };
  }
  throw new WorkspaceError(
    `不支持的导出格式："${fmt || '(空)'}"，仅支持 png、json 或 zip。`,
    400,
    'INVALID_EXPORT_FORMAT',
  );
}
