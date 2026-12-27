/**
 * Safe ASAR archive operations: repack, verify, backup, install, upgrade, and revert.
 *
 * Every archive mutation writes to a unique staging `.asar` file, verifies
 * structural + Electron-reader integrity, and atomically renames over the live
 * archive with automatic rollback on post-rename mismatch.
 */
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

import {
  cloneHeaderPath,
  cloneOrCopySync,
  findEntry,
  findEntryNode,
  headersEqualExcept,
  readAsarEntry,
  readAsarHeader,
  readAsarJson,
  readEntryFrom,
  readExactSync,
  withPlainFs,
  writeExactSync,
} from './asar.js'
import { MARKER } from './region.js'
import { PatchError, patchSource } from './source-patch.js'

const MAIN_PATH = '/lib/main.js'

export const BACKUP_SUFFIX = '.window-keeper.bak'

/**
 * Unique sibling staging path ending with `.asar` so Electron's own asar reader
 * can open it before it replaces the live archive.
 * @param {string} asarPath - live archive path.
 * @returns {string} staging archive path.
 */
function stagingPathFor(asarPath) {
  const dir = path.dirname(asarPath)
  const stem = path.basename(asarPath, '.asar')
  return path.join(dir, `${stem}.window-keeper-${process.pid}-${Date.now().toString(36)}.asar`)
}

/**
 * Stream-hash a file without loading the ~250 MB archive into memory.
 * @param {string} filePath - archive on disk.
 * @returns {string} hex SHA-256 digest.
 */
function fileDigest(filePath) {
  return withPlainFs(() => {
    const hash = createHash('sha256')
    const fd = fs.openSync(filePath, 'r')
    try {
      const size = fs.fstatSync(fd).size
      const chunk = Buffer.alloc(8 * 1024 * 1024)
      let done = 0
      while (done < size) {
        const len = Math.min(chunk.length, size - done)
        readExactSync(fd, chunk, 0, len, done)
        hash.update(chunk.subarray(0, len))
        done += len
      }
    } finally {
      fs.closeSync(fd)
    }
    return hash.digest('hex')
  })
}

/**
 * Read the original 16-byte pickle envelope of an ASAR archive.
 * @param {string} asarPath - archive on disk.
 * @returns {Buffer} the first 16 bytes.
 */
function readPrefix(asarPath) {
  return withPlainFs(() => {
    const fd = fs.openSync(asarPath, 'r')
    try {
      const buffer = Buffer.alloc(16)
      readExactSync(fd, buffer, 0, 16, 0)
      return buffer
    } finally {
      fs.closeSync(fd)
    }
  })
}

/**
 * Assert the target directory is writable by the current user before touching disk.
 * @param {string} directory - directory holding the archive or backup.
 */
function assertWritable(directory) {
  try {
    withPlainFs(() => fs.accessSync(directory, fs.constants.W_OK))
  } catch (error) {
    if (error?.code === 'EACCES' || error?.code === 'EPERM' || error?.code === 'EROFS') {
      throw new PatchError(`没有写权限：当前用户无法修改 ${directory}`, 'no_write_permission', { directory })
    }
  }
}

/**
 * Copy a file in bounded chunks, fsyncing the destination and returning its SHA-256 hex digest.
 * @param {string} srcPath - source file path.
 * @param {string} destPath - destination file path.
 * @returns {string} hex SHA-256 digest of the copied bytes.
 */
function copyFileHashed(srcPath, destPath) {
  return withPlainFs(() => {
    const hash = createHash('sha256')
    const source = fs.openSync(srcPath, 'r')
    const dest = fs.openSync(destPath, 'w')
    try {
      const size = fs.fstatSync(source).size
      const chunk = Buffer.alloc(8 * 1024 * 1024)
      let done = 0
      while (done < size) {
        const len = Math.min(chunk.length, size - done)
        readExactSync(source, chunk, 0, len, done)
        writeExactSync(dest, chunk, 0, len, done)
        hash.update(chunk.subarray(0, len))
        done += len
      }
      fs.fsyncSync(dest)
    } finally {
      fs.closeSync(source)
      fs.closeSync(dest)
    }
    return hash.digest('hex')
  })
}

/**
 * Assert the destination filesystem can hold one more archive copy.
 * An install writes a staging archive plus, on the first run, a backup.
 * @param {string} directory - target directory.
 * @param {number} bytes - required free bytes.
 */
function assertFreeSpace(directory, bytes) {
  try {
    const info = withPlainFs(() => fs.statfsSync(directory))
    const free = Number(info.bavail) * Number(info.bsize)
    if (free < bytes) {
      const requiredMb = Math.ceil(bytes / 1e6)
      const availableMb = Math.floor(free / 1e6)
      throw new PatchError(
        `磁盘空间不足：需要约 ${requiredMb} MB，该目录可用 ${availableMb} MB`,
        'no_disk_space',
        { requiredMb, availableMb },
      )
    }
  } catch (error) {
    if (error instanceof PatchError) throw error
  }
}

/**
 * Rewrite an archive so that `lib/main.js` holds `newMain`, leaving every other
 * entry byte-identical.
 *
 * When the serialized header fits in the existing slot, on APFS macOS it clones
 * the archive via CoW (`cp -c`) and writes only the 6 MB header + 1 MB `main.js`.
 * On non-APFS volumes, other platforms, or header growth, it falls back to a
 * full streaming copy with SHA-256 verification.
 *
 * @param {string} asarPath - pristine archive to read.
 * @param {string} destPath - archive to write.
 * @param {Buffer} newMain - replacement `lib/main.js` bytes.
 * @param {object} [layout] - pre-parsed header layout.
 * @param {object} [options] - `{ forceCopy }` to force full streaming copy.
 * @returns {{ stagingDigest: string | null, cloned: boolean, dataOffset: number }} rewrite facts.
 */
function repack(asarPath, destPath, newMain, layout = readAsarHeader(asarPath), { forceCopy = false } = {}) {
  const header = cloneHeaderPath(layout.header, MAIN_PATH)
  const entry = findEntry(header, MAIN_PATH)
  if (entry === undefined) throw new PatchError('app.asar 里没有 lib/main.js')
  if (entry.unpacked === true) throw new PatchError('lib/main.js 是 unpacked 存放，无法重打包')
  if (typeof entry.link === 'string') throw new PatchError('lib/main.js 是符号链接，无法重打包')

  const mainEntry = findEntryNode(header, MAIN_PATH)
  if (mainEntry === undefined) throw new PatchError('app.asar 里没有 lib/main.js 节点')
  delete mainEntry.integrity

  const payloadLength = layout.fileSize - layout.dataOffset
  const atTail = entry.offset + entry.size === payloadLength
  const copyLength = atTail ? entry.offset : payloadLength
  mainEntry.offset = String(copyLength)
  mainEntry.size = newMain.length

  const json = Buffer.from(JSON.stringify(header), 'utf8')
  let prefix
  let headerBody
  let paddingBytes
  let targetDataOffset
  let canCloneFastPath = false

  if (json.length <= layout.jsonLength) {
    // Preserve all four original pickle fields verbatim when the JSON fits.
    const padding = layout.dataOffset - 16 - layout.jsonLength
    if (padding < 0) throw new PatchError('header 填充长度为负')
    prefix = readPrefix(asarPath)
    if (prefix.readUInt32LE(4) !== layout.pickleSize) throw new PatchError('pickle 大小与解析结果不一致')
    if (prefix.readUInt32LE(12) !== layout.jsonLength) throw new PatchError('JSON 长度与解析结果不一致')
    if (prefix.readUInt32LE(8) !== layout.pickleSize - 4) throw new PatchError('pickle 载荷长度与解析结果不一致')
    headerBody = json.length === layout.jsonLength
      ? json
      : Buffer.concat([json, Buffer.alloc(layout.jsonLength - json.length, 0x20)])
    paddingBytes = padding > 0 ? Buffer.alloc(padding) : null
    targetDataOffset = layout.dataOffset
    canCloneFastPath = true
  } else {
    const alignedJsonLength = (json.length + 3) & ~3
    const newPickleSize = alignedJsonLength + 8
    prefix = Buffer.alloc(16)
    prefix.writeUInt32LE(4, 0)
    prefix.writeUInt32LE(newPickleSize, 4)
    prefix.writeUInt32LE(newPickleSize - 4, 8)
    prefix.writeUInt32LE(json.length, 12)
    headerBody = json
    const tailPad = alignedJsonLength - json.length
    paddingBytes = tailPad > 0 ? Buffer.alloc(tailPad) : null
    targetDataOffset = 8 + newPickleSize
  }

  if (canCloneFastPath && cloneOrCopySync(asarPath, destPath, { forceCopy, fallbackCopy: false }).cloned) {
    withPlainFs(() => {
      const dest = fs.openSync(destPath, 'r+')
      try {
        writeExactSync(dest, headerBody, 0, headerBody.length, 16)
        if (paddingBytes !== null) {
          writeExactSync(dest, paddingBytes, 0, paddingBytes.length, 16 + headerBody.length)
        }
        if (newMain.length > 0) {
          writeExactSync(dest, newMain, 0, newMain.length, targetDataOffset + copyLength)
        }
        fs.ftruncateSync(dest, targetDataOffset + copyLength + newMain.length)
        fs.fsyncSync(dest)
      } finally {
        fs.closeSync(dest)
      }
    })
    return { stagingDigest: null, cloned: true, dataOffset: targetDataOffset }
  }

  assertFreeSpace(path.dirname(destPath), layout.fileSize + 64 * 1024 * 1024)

  const destHash = createHash('sha256')
  withPlainFs(() => {
    const source = fs.openSync(asarPath, 'r')
    const dest = fs.openSync(destPath, 'w')
    try {
      writeExactSync(dest, prefix, 0, 16, 0)
      destHash.update(prefix)

      writeExactSync(dest, headerBody, 0, headerBody.length, 16)
      destHash.update(headerBody)

      if (paddingBytes !== null) {
        writeExactSync(dest, paddingBytes, 0, paddingBytes.length, 16 + headerBody.length)
        destHash.update(paddingBytes)
      }

      const chunk = Buffer.alloc(8 * 1024 * 1024)
      let done = 0
      while (done < copyLength) {
        const size = Math.min(chunk.length, copyLength - done)
        readExactSync(source, chunk, 0, size, layout.dataOffset + done)
        writeExactSync(dest, chunk, 0, size, targetDataOffset + done)
        destHash.update(chunk.subarray(0, size))
        done += size
      }
      if (newMain.length > 0) {
        writeExactSync(dest, newMain, 0, newMain.length, targetDataOffset + copyLength)
        destHash.update(newMain)
      }
      fs.fsyncSync(dest)
    } finally {
      fs.closeSync(source)
      fs.closeSync(dest)
    }
  })

  return { stagingDigest: destHash.digest('hex'), cloned: false, dataOffset: targetDataOffset }
}

/**
 * Compare two archives byte-for-byte over one contiguous range.
 * @param {string} leftPath - archive to compare from.
 * @param {number} leftOffset - start offset in `leftPath`.
 * @param {string} rightPath - archive to compare against.
 * @param {number} rightOffset - start offset in `rightPath`.
 * @param {number} length - number of bytes to compare.
 * @returns {boolean} whether the ranges are identical.
 */
function compareRange(leftPath, leftOffset, rightPath, rightOffset, length) {
  if (length === 0) return true
  const chunk = 8 * 1024 * 1024
  return withPlainFs(() => {
    const left = fs.openSync(leftPath, 'r')
    const right = fs.openSync(rightPath, 'r')
    try {
      const a = Buffer.alloc(chunk)
      const b = Buffer.alloc(chunk)
      let done = 0
      while (done < length) {
        const size = Math.min(chunk, length - done)
        readExactSync(left, a, 0, size, leftOffset + done)
        readExactSync(right, b, 0, size, rightOffset + done)
        if (Buffer.compare(a.subarray(0, size), b.subarray(0, size)) !== 0) return false
        done += size
      }
      return true
    } finally {
      fs.closeSync(left)
      fs.closeSync(right)
    }
  })
}

/**
 * Compare every non-`lib/main.js` byte range between a pristine archive and a derived archive.
 * Handles both middle and tail `lib/main.js` placement cleanly.
 * @param {object} pristine - parsed pristine header layout.
 * @param {string} pristinePath - pristine archive path.
 * @param {object} derived - parsed derived header layout.
 * @param {string} derivedPath - derived archive path.
 * @returns {boolean} whether all non-`lib/main.js` payload ranges match byte-for-byte.
 */
function nonMainPayloadsMatch(pristine, pristinePath, derived, derivedPath) {
  const pristineMain = findEntry(pristine.header, MAIN_PATH)
  const derivedMain = findEntry(derived.header, MAIN_PATH)
  if (pristineMain === undefined || derivedMain === undefined) return false

  const pristinePayloadLength = pristine.fileSize - pristine.dataOffset
  const derivedPayloadLength = derived.fileSize - derived.dataOffset
  if (derivedMain.offset + derivedMain.size > derivedPayloadLength) return false

  const atTail = pristineMain.offset + pristineMain.size === pristinePayloadLength
  if (derivedPayloadLength < pristineMain.offset) return false
  if (!atTail && derivedPayloadLength < pristinePayloadLength) return false

  if (!compareRange(derivedPath, derived.dataOffset, pristinePath, pristine.dataOffset, pristineMain.offset)) {
    return false
  }
  if (!atTail) {
    const afterOffset = pristineMain.offset + pristineMain.size
    const afterLength = pristinePayloadLength - afterOffset
    if (!compareRange(
      derivedPath,
      derived.dataOffset + afterOffset,
      pristinePath,
      pristine.dataOffset + afterOffset,
      afterLength,
    )) {
      return false
    }
  }
  return true
}

/**
 * Assert the patched archive is structurally identical to its pristine source
 * except for `lib/main.js`.
 * @param {string} patchedPath - rewritten archive.
 * @param {string} pristinePath - archive it was derived from.
 * @param {Buffer} expectedMain - bytes `lib/main.js` must now hold.
 * @param {object} [pristineLayout] - pre-parsed pristine layout.
 * @param {object} [options] - verification options (`expectedStagingDigest`, `allowHeaderGrowth`, `cloned`).
 */
export function verifyArchive(patchedPath, pristinePath, expectedMain, pristineLayout, options = {}) {
  const pristine = pristineLayout ?? readAsarHeader(pristinePath)
  const patched = readAsarHeader(patchedPath)
  if (!options.allowHeaderGrowth && patched.dataOffset !== pristine.dataOffset) {
    throw new PatchError(`数据区基址发生变化（${pristine.dataOffset} → ${patched.dataOffset}）`)
  }
  if (!headersEqualExcept(pristine.header, patched.header, MAIN_PATH)) {
    throw new PatchError('除 lib/main.js 外的 header 条目发生了变化')
  }
  if (options.cloned !== true) {
    if (typeof options.expectedStagingDigest === 'string') {
      if (fileDigest(patchedPath) !== options.expectedStagingDigest) {
        throw new PatchError('暂存归档磁盘摘要与写入数据不一致', 'archive_mismatch')
      }
    } else if (!nonMainPayloadsMatch(pristine, pristinePath, patched, patchedPath)) {
      throw new PatchError('数据区内容与原始包不一致', 'archive_mismatch')
    }
  }
  const main = readEntryFrom(patchedPath, patched, MAIN_PATH)
  if (!main.equals(expectedMain)) throw new PatchError('写入后的 lib/main.js 与预期不一致', 'archive_mismatch')
}

/**
 * Read entries through Electron's own asar reader.
 * @param {string} archivePath - archive whose name ends with `.asar`.
 * @param {Buffer} expectedMain - exact `lib/main.js` bytes it must expose.
 */
export function verifyWithElectronReader(archivePath, expectedMain) {
  if (process.versions.electron === undefined) {
    const layout = readAsarHeader(archivePath)
    if (!readEntryFrom(archivePath, layout, MAIN_PATH).equals(expectedMain)) {
      throw new PatchError('读取到的 lib/main.js 与预期不一致')
    }
    if (readAsarJson(archivePath, '/package.json') === undefined) {
      throw new PatchError('无法读取归档的 package.json')
    }
    return
  }
  const previous = process.noAsar
  process.noAsar = false
  try {
    const main = fs.readFileSync(`${archivePath}/lib/main.js`)
    if (!main.equals(expectedMain)) throw new PatchError('Electron 读取到的 lib/main.js 与预期不一致')
    const pkg = JSON.parse(fs.readFileSync(`${archivePath}/package.json`, 'utf8'))
    if (typeof pkg?.name !== 'string' || pkg.name === '') {
      throw new PatchError('Electron 无法读取归档的 package.json')
    }
    try {
      fs.readFileSync(`${archivePath}/lib/preload-app.cjs`)
    } catch (preloadError) {
      if (preloadError?.code !== 'ENOENT') throw preloadError
    }
  } catch (error) {
    if (error instanceof PatchError) throw error
    const detail = error?.message ?? String(error)
    throw new PatchError(`Electron 无法读取重打包后的归档：${detail}`, 'electron_read_failed', { detail })
  } finally {
    process.noAsar = previous
  }
}

/**
 * Parse-check a `lib/main.js` text with the running Electron executable.
 * @param {string} source - patched module text.
 * @param {string} tempDirectory - directory for the temporary module file.
 * @returns {{ ok: boolean, output: string }} syntax outcome.
 */
export function checkSyntax(source, tempDirectory) {
  const file = path.join(tempDirectory, `main.check-${process.pid}.mjs`)
  fs.mkdirSync(tempDirectory, { recursive: true })
  fs.writeFileSync(file, source)
  try {
    const result = spawnSync(process.execPath, ['--check', file], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      encoding: 'utf8',
      timeout: 15_000,
    })
    if (result.error?.code === 'ETIMEDOUT' || result.signal === 'SIGTERM') {
      return { ok: false, output: '语法检查超时（15 秒）' }
    }
    return { ok: result.status === 0, output: `${result.stdout ?? ''}${result.stderr ?? ''}`.trim() }
  } finally {
    try { fs.rmSync(file, { force: true }) } catch {}
  }
}

/**
 * Best-effort rollback of `asarPath` from `backupPath` using staging + rename.
 * @param {string} asarPath - live archive path.
 * @param {string | undefined} backupPath - pristine backup path.
 * @returns {boolean} true if rollback succeeded.
 */
export function _tryRollbackFromBackup(asarPath, backupPath) {
  if (typeof backupPath !== 'string' || backupPath === '') return false
  if (!withPlainFs(() => fs.existsSync(backupPath))) return false
  const rollbackStaging = stagingPathFor(asarPath)
  try {
    withPlainFs(() => {
      fs.copyFileSync(backupPath, rollbackStaging)
      const fd = fs.openSync(rollbackStaging, 'r+')
      try {
        fs.fsyncSync(fd)
      } finally {
        fs.closeSync(fd)
      }
      fs.renameSync(rollbackStaging, asarPath)
    })
    return true
  } catch {
    try { withPlainFs(() => fs.rmSync(rollbackStaging, { force: true })) } catch {}
    return false
  }
}

/**
 * Shared staged repack + verify + atomic rename helper.
 * @param {object} options - write inputs.
 * @returns {{ patchedBytes: number, originalBytes: number, fileSize: number }}
 */
function writePatchedArchive({ sourceAsarPath, targetAsarPath, backupPath, tempDirectory, forceCopy = false }) {
  const layout = readAsarHeader(sourceAsarPath)
  const current = readEntryFrom(sourceAsarPath, layout, MAIN_PATH).toString('utf8')
  if (current.includes(MARKER)) throw new PatchError('当前应用已经带有窗口记忆补丁', 'already_patched')
  const patched = patchSource(current)
  const patchedBytes = Buffer.from(patched, 'utf8')
  const syntax = checkSyntax(patched, tempDirectory)
  if (!syntax.ok) {
    throw new PatchError(`打补丁后的 main.js 语法检查失败：${syntax.output}`, 'syntax_failed', { output: syntax.output })
  }

  assertWritable(path.dirname(targetAsarPath))
  assertFreeSpace(path.dirname(targetAsarPath), forceCopy ? layout.fileSize + 64 * 1024 * 1024 : 64 * 1024 * 1024)
  const staging = stagingPathFor(targetAsarPath)
  let finalFileSize = layout.fileSize
  try {
    const { stagingDigest, cloned, dataOffset } = repack(sourceAsarPath, staging, patchedBytes, layout, { forceCopy })
    verifyArchive(staging, sourceAsarPath, patchedBytes, layout, {
      cloned,
      expectedStagingDigest: stagingDigest,
      allowHeaderGrowth: dataOffset !== layout.dataOffset,
    })
    verifyWithElectronReader(staging, patchedBytes)
    const stagingStat = withPlainFs(() => fs.statSync(staging))
    finalFileSize = stagingStat.size
    const stagingLayout = readAsarHeader(staging)
    withPlainFs(() => fs.renameSync(staging, targetAsarPath))
    const liveStat = withPlainFs(() => fs.statSync(targetAsarPath))
    const sameFile = liveStat.ino === stagingStat.ino && liveStat.dev === stagingStat.dev && liveStat.size === stagingStat.size
    const mainMatches = readEntryFrom(targetAsarPath, stagingLayout, MAIN_PATH).equals(patchedBytes)
    const digestMatches = sameFile || stagingDigest === null ? true : fileDigest(targetAsarPath) === stagingDigest
    if (!sameFile || !mainMatches || !digestMatches) {
      const rolledBack = _tryRollbackFromBackup(targetAsarPath, backupPath)
      throw new PatchError(
        rolledBack
          ? '写入正式位置后字节与暂存文件不一致，已自动从备份还原'
          : '写入正式位置后字节与暂存文件不一致',
        rolledBack ? 'post_rename_rolled_back' : 'post_rename_mismatch',
      )
    }
  } catch (error) {
    try { withPlainFs(() => fs.rmSync(staging, { force: true })) } catch {}
    throw error
  }
  return {
    patchedBytes: patchedBytes.length,
    originalBytes: Buffer.byteLength(current, 'utf8'),
    fileSize: finalFileSize,
  }
}

/**
 * Install the patch into an unpatched live archive.
 * @param {object} options - install inputs.
 * @param {string} options.asarPath - live application archive.
 * @param {string} [options.backupPath] - pristine backup for post-rename emergency rollback.
 * @param {string} options.tempDirectory - scratch directory for syntax checks.
 * @param {boolean} [options.forceCopy] - bypass APFS CoW cloning when true.
 * @returns {{ patchedBytes: number, originalBytes: number, fileSize: number }} size facts.
 */
export function installIntoArchive({ asarPath, backupPath, tempDirectory, forceCopy = false }) {
  return writePatchedArchive({
    sourceAsarPath: asarPath,
    targetAsarPath: asarPath,
    backupPath,
    tempDirectory,
    forceCopy,
  })
}

/**
 * Smoothly upgrade an already-patched archive directly from its pristine backup
 * in a single atomic swap, without leaving an unpatched intermediate on disk.
 * @param {object} options - upgrade inputs.
 * @param {string} options.asarPath - live patched application archive.
 * @param {string} options.backupPath - pristine backup matching `asarPath`.
 * @param {string} options.tempDirectory - scratch directory for syntax checks.
 * @param {boolean} [options.forceCopy] - bypass APFS CoW cloning when true.
 * @returns {{ patchedBytes: number, originalBytes: number, fileSize: number }} size facts.
 */
export function upgradeArchive({ asarPath, backupPath, tempDirectory, forceCopy = false }) {
  if (!withPlainFs(() => fs.existsSync(backupPath))) {
    throw new PatchError('没有可用的官方备份，无法直接升级补丁', 'no_backup')
  }
  if (!isBaselineFor(backupPath, asarPath)) {
    throw new PatchError('官方备份与当前应用版本不匹配，无法直接升级补丁', 'backup_version_mismatch')
  }
  return writePatchedArchive({
    sourceAsarPath: backupPath,
    targetAsarPath: asarPath,
    backupPath,
    tempDirectory,
    forceCopy,
  })
}

/**
 * Replace the live archive with a pristine backup.
 * @param {object} options - revert inputs.
 * @param {string} options.asarPath - live application archive.
 * @param {string} options.backupPath - pristine archive to restore.
 * @param {boolean} [options.forceCopy] - bypass APFS CoW cloning when true.
 */
export function revertFromBackup({ asarPath, backupPath, forceCopy = false }) {
  if (!withPlainFs(() => fs.existsSync(backupPath))) {
    throw new PatchError('没有可用的官方备份，无法一键还原', 'no_backup')
  }
  const backupLayout = readAsarHeader(backupPath)
  const backupMain = readEntryFrom(backupPath, backupLayout, MAIN_PATH).toString('utf8')
  if (backupMain.includes(MARKER)) {
    throw new PatchError('备份里已经含有补丁，不能作为还原基线', 'backup_has_patch')
  }

  assertWritable(path.dirname(asarPath))
  const backupStat = withPlainFs(() => fs.statSync(backupPath))
  assertFreeSpace(path.dirname(asarPath), forceCopy ? backupStat.size + 64 * 1024 * 1024 : 64 * 1024 * 1024)
  const staging = stagingPathFor(asarPath)
  const backupBytes = Buffer.from(backupMain, 'utf8')
  try {
    const { cloned } = cloneOrCopySync(backupPath, staging, { forceCopy, fallbackCopy: false })
    if (cloned) {
      const stagingStat = withPlainFs(() => fs.statSync(staging))
      if (stagingStat.size !== backupStat.size) {
        throw new PatchError('暂存归档大小与备份不一致', 'archive_mismatch')
      }
      verifyArchive(staging, backupPath, backupBytes, backupLayout, { cloned: true })
      verifyWithElectronReader(staging, backupBytes)
      withPlainFs(() => fs.renameSync(staging, asarPath))
      const liveStat = withPlainFs(() => fs.statSync(asarPath))
      if (liveStat.ino !== stagingStat.ino || liveStat.dev !== stagingStat.dev || liveStat.size !== backupStat.size) {
        throw new PatchError('还原后文件与备份不一致', 'revert_mismatch')
      }
    } else {
      assertFreeSpace(path.dirname(asarPath), backupStat.size + 64 * 1024 * 1024)
      const backupDigest = copyFileHashed(backupPath, staging)
      verifyArchive(staging, backupPath, backupBytes, backupLayout, { expectedStagingDigest: backupDigest })
      verifyWithElectronReader(staging, backupBytes)
      withPlainFs(() => fs.renameSync(staging, asarPath))
      if (fileDigest(asarPath) !== backupDigest) {
        throw new PatchError('还原后字节与备份不一致', 'revert_mismatch')
      }
    }
  } catch (error) {
    try { withPlainFs(() => fs.rmSync(staging, { force: true })) } catch {}
    throw error
  }
}

/**
 * Whether a backup is a valid baseline for the live archive: every entry other
 * than `lib/main.js` is structurally and byte-for-byte identical.
 * @param {string} backupPath - candidate backup.
 * @param {string} asarPath - live archive.
 * @returns {boolean} whether restoring the backup only changes `lib/main.js`.
 */
export function isBaselineFor(backupPath, asarPath) {
  try {
    const pristine = readAsarHeader(backupPath)
    const live = readAsarHeader(asarPath)
    if (!headersEqualExcept(pristine.header, live.header, MAIN_PATH)) return false
    return nonMainPayloadsMatch(pristine, backupPath, live, asarPath)
  } catch {
    return false
  }
}

/**
 * Prepare the pristine archive this plugin can restore later.
 * @param {object} options - backup inputs.
 * @param {string} options.asarPath - live archive, currently pristine.
 * @param {string} options.backupPath - backup path to fill.
 * @param {string} options.version - running application version.
 * @param {string | null} options.previousVersion - version the existing backup belongs to.
 * @param {boolean} [options.forceCopy] - bypass APFS CoW cloning when true.
 * @returns {{ created: boolean, rotatedTo: string | null }} backup outcome.
 */
export function prepareBackup({ asarPath, backupPath, version, previousVersion, forceCopy = false }) {
  return withPlainFs(() => {
    const exists = fs.existsSync(backupPath)
    if (exists && previousVersion === version && isBaselineFor(backupPath, asarPath)) {
      return { created: false, rotatedTo: null }
    }
    const asarSize = fs.statSync(asarPath).size
    assertWritable(path.dirname(backupPath))
    assertFreeSpace(path.dirname(backupPath), forceCopy ? asarSize * 2 + 64 * 1024 * 1024 : 64 * 1024 * 1024)

    let rotatedTo = null
    if (exists) {
      const target = `${backupPath}.v${previousVersion ?? 'unknown'}`
      try {
        fs.rmSync(target, { force: true })
        fs.renameSync(backupPath, target)
        rotatedTo = target
      } catch {
        fs.rmSync(backupPath, { force: true })
      }
    }

    const tempBackup = `${backupPath}.tmp-${process.pid}-${Date.now().toString(36)}`
    try {
      const { cloned } = cloneOrCopySync(asarPath, tempBackup, { forceCopy, fallbackCopy: false })
      if (!cloned) {
        assertFreeSpace(path.dirname(backupPath), asarSize * 2 + 64 * 1024 * 1024)
        fs.copyFileSync(asarPath, tempBackup)
        const fd = fs.openSync(tempBackup, 'r+')
        try {
          fs.fsyncSync(fd)
        } finally {
          fs.closeSync(fd)
        }
      }
      fs.renameSync(tempBackup, backupPath)
    } catch (error) {
      try { fs.rmSync(tempBackup, { force: true }) } catch {}
      throw error
    }

    // Once the new pristine backup is safely in place, remove all obsolete
    // rotated copies so ~235 MB backups do not accumulate beside app.asar.
    const prefix = `${path.basename(backupPath)}.v`
    let prunedCount = 0
    for (const name of fs.readdirSync(path.dirname(backupPath))) {
      if (!name.startsWith(prefix)) continue
      const candidate = path.join(path.dirname(backupPath), name)
      try {
        fs.rmSync(candidate, { force: true })
        prunedCount += 1
      } catch {}
    }
    return { created: true, rotatedTo: null, prunedCount }
  })
}
