/**
 * Backward-compatible facade re-exporting source patching and archive operations.
 *
 * Consumers may import from `./patch.js` or directly from `./source-patch.js`
 * and `./archive-ops.js`.
 */
export {
  PatchError,
  detectDefaults,
  detectInstalledPatchVersion,
  diagnosePatchability,
  patchSource,
} from './source-patch.js'

export {
  BACKUP_SUFFIX,
  _tryRollbackFromBackup,
  checkSyntax,
  installIntoArchive,
  isBaselineFor,
  prepareBackup,
  revertFromBackup,
  upgradeArchive,
  verifyArchive,
  verifyWithElectronReader,
} from './archive-ops.js'
