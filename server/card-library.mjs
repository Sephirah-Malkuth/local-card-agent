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
} from './card-library/src-codec.mjs';

export {
  getWorkspaceDiffSummary,
  getSingleFileDiff,
} from './card-library/diff-engine.mjs';

export {
  listStCharacters,
  readStWorldbookSummary,
  importCardFromSt,
  createBlankCardWorkspace,
  checkCardWorkspace,
  applyCardToSt,
  restoreCardCheckpoint,
  getCardWorkspaceDetails,
  uploadCardWorkspaceAsset,
} from './card-library/st-sync.mjs';
