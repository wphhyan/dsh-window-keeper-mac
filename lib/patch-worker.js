/**
 * One-shot Worker Thread entry for heavy ASAR backup, repack, and verification
 * operations so the DSH desktop host event loop remains responsive.
 */

import { parentPort, workerData } from 'node:worker_threads'
import { readAsarHeader } from './asar.js'
import {
  PatchError,
  installIntoArchive,
  isBaselineFor,
  prepareBackup,
  revertFromBackup,
} from './patch.js'

const { op, args } = workerData ?? {}

try {
  let result
  if (op === 'applyBundle') {
    prepareBackup({
      asarPath: args.asarPath,
      backupPath: args.backupPath,
      version: args.version,
      previousVersion: args.previousVersion,
    })
    const sizes = installIntoArchive({
      asarPath: args.asarPath,
      backupPath: args.backupPath,
      tempDirectory: args.tempDirectory,
    })
    const header = readAsarHeader(args.asarPath)
    result = {
      originalBytes: sizes.originalBytes,
      patchedBytes: sizes.patchedBytes,
      fileSize: header.fileSize,
    }
  } else if (op === 'revertBundle') {
    if (!isBaselineFor(args.backupPath, args.asarPath)) {
      result = { baselineOk: false }
    } else {
      revertFromBackup({ asarPath: args.asarPath, backupPath: args.backupPath })
      result = { baselineOk: true }
    }
  } else if (op === 'isBaselineFor') {
    result = isBaselineFor(args.backupPath, args.asarPath)
  } else {
    throw new Error(`Unknown worker op: ${String(op)}`)
  }
  parentPort.postMessage({ ok: true, result })
} catch (error) {
  parentPort.postMessage({
    ok: false,
    isPatchError: error instanceof PatchError,
    message: error?.message ?? String(error),
    code: error instanceof PatchError ? error.code : null,
    params: error instanceof PatchError ? error.params : null,
  })
}
