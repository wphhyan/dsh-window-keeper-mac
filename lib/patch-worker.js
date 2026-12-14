/**
 * Reusable Worker Thread entry for ASAR backup, repack, and verification
 * operations. Stays warm for sequential requests while isolating `process.noAsar`
 * and keeping the DSH desktop host event loop non-blocking.
 */

import { parentPort } from 'node:worker_threads'
import { readAsarHeader } from './asar.js'
import {
  PatchError,
  installIntoArchive,
  isBaselineFor,
  prepareBackup,
  revertFromBackup,
  upgradeArchive,
} from './patch.js'

function handleOp(op, args) {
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
    return {
      originalBytes: sizes.originalBytes,
      patchedBytes: sizes.patchedBytes,
      fileSize: header.fileSize,
    }
  }
  if (op === 'upgradeBundle') {
    const sizes = upgradeArchive({
      asarPath: args.asarPath,
      backupPath: args.backupPath,
      tempDirectory: args.tempDirectory,
    })
    const header = readAsarHeader(args.asarPath)
    return {
      originalBytes: sizes.originalBytes,
      patchedBytes: sizes.patchedBytes,
      fileSize: header.fileSize,
    }
  }
  if (op === 'revertBundle') {
    if (!isBaselineFor(args.backupPath, args.asarPath)) {
      return { baselineOk: false }
    }
    revertFromBackup({ asarPath: args.asarPath, backupPath: args.backupPath })
    return { baselineOk: true }
  }
  if (op === 'isBaselineFor') {
    return isBaselineFor(args.backupPath, args.asarPath)
  }
  throw new Error(`Unknown worker op: ${String(op)}`)
}

parentPort.on('message', ({ id, op, args }) => {
  try {
    const result = handleOp(op, args ?? {})
    parentPort.postMessage({ id, ok: true, result })
  } catch (error) {
    parentPort.postMessage({
      id,
      ok: false,
      isPatchError: error instanceof PatchError,
      message: error?.message ?? String(error),
      code: error instanceof PatchError ? error.code : null,
      params: error instanceof PatchError ? error.params : null,
    })
  }
})
