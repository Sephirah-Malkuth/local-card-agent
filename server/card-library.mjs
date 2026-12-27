/**
 * Public compatibility barrel for card library operations.
 * Preserves 100% of legacy named exports across modular sub-files:
 * - `./card-library/worldbook-codec.mjs`
 * - `./card-library/src-codec.mjs`
 * - `./card-library/diff-engine.mjs`
 * - `./card-library/st-sync.mjs`
 */
export {
  ST_WORLD_POSITION_NAMES,
  normalizeStWorldPosition,
  convertStWorldInfoToCharacterBook,
  convertCharacterBookToStWorldInfo,
  mergeExternalWorldIntoCard,
} from './card-library/worldbook-codec.mjs';

export {
  unpackCardToSrc,
  compileSrcToCard,
  listCardQuickTargets,
} from './card-library/src-codec.mjs';

export {
  getWorkspaceDiffSummary,
  getSingleFileDiff,
  revertSingleFileToBaseline,
} from './card-library/diff-engine.mjs';

export {
  buildZipBufferAsync,
  exportWorkspaceSrcZip,
} from './card-library/zip-exporter.mjs';

export {
  SUPPORTED_EXPORT_FORMATS,
  formatExportContentDisposition,
  exportWorkspaceCardPng,
  exportWorkspaceCardJson,
  exportCardWorkspace,
} from './card-library/card-exporter.mjs';

export {
  listStCharacters,
  clearStCharactersCache,
  readStWorldbookSummary,
  importCardFromSt,
  createBlankCardWorkspace,
  checkCardWorkspace,
  applyCardToSt,
  restoreCardCheckpoint,
  getCardWorkspaceDetails,
  uploadCardWorkspaceAsset,
} from './card-library/st-sync.mjs';

export {
  lintWorkspaceManifestLinks,
  lintCompiledCard,
  lintCardWorkspace,
  simulateWorldbookTriggers,
  simulateWorkspaceWorldbook,
} from './card-library/card-linter.mjs';
