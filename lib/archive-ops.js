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
import vm from 'node:vm'

import {
  cloneHeaderPath,
  cloneOrCopySync,
  fileStatFingerprint,
  findEntry,
  findEntryNode,
  findEntrySpanFast,
  headersEqualExcept,
  rawHeadersEqualExcept,
  readAsarHeader,
  readEntriesFast,
  readEntryFrom,
  readExactSync,
  readJsonFrom,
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

function copyStreamRange(source, srcStart, dest, destStart, length, chunk, hash) {
  let done = 0
  while (done < length) {
    const size = Math.min(chunk.length, length - done)
    readExactSync(source, chunk, 0, size, srcStart + done)
    writeExactSync(dest, chunk, 0, size, destStart + done)
    hash.update(chunk.subarray(0, size))
    done += size
  }
}

/**
 * Rewrite an archive so that `lib/main.js` holds `newMain`, leaving every other
 * entry byte-identical.
 *
 * When `lib/main.js` sits in the tail 64 KB of the header JSON and the stripped
 * node fits inside the original byte span, it preserves every raw header byte
 * outside that span—using APFS CoW (`cp -c`) on macOS when available, or a
 * hashed streaming copy on non-APFS volumes and other platforms. On header
 * growth or `forceCopy`, it falls back to a full JSON repack.
 *
 * @param {string} asarPath - pristine archive to read.
 * @param {string} destPath - archive to write.
 * @param {Buffer} newMain - replacement `lib/main.js` bytes.
 * @param {object} [layout] - pre-parsed header layout.
 * @param {object} [options] - `{ forceCopy }` to force full streaming copy.
 * @returns {{ stagingDigest: string | null, cloned: boolean, dataOffset: number }} rewrite facts.
 */
function repack(asarPath, destPath, newMain, layout = undefined, { forceCopy = false } = {}) {
  // Fast surgical path: when `lib/main.js` sits in the tail 64 KB of the header
  // JSON and the stripped node fits inside the original byte span, patch only
  // that ~244-byte entry span + new `main.js` (via APFS CoW on macOS, or via
  // hashed streaming copy on non-APFS volumes / Linux so raw header bytes stay
  // identical across platforms).
  if (!forceCopy) {
    const fast = findEntrySpanFast(asarPath, MAIN_PATH)
    if (fast !== null && fast.node.unpacked !== true && typeof fast.node.link !== 'string') {
      const origSize = Number(fast.node.size)
      const origOffset = Number(fast.node.offset)
      if (Number.isSafeInteger(origSize) && origSize >= 0 && Number.isSafeInteger(origOffset) && origOffset >= 0) {
        const payloadLength = fast.fileSize - fast.dataOffset
        const atTail = origOffset + origSize === payloadLength
        const copyLength = atTail ? origOffset : payloadLength
        const nextNode = { ...fast.node }
        delete nextNode.integrity
        nextNode.size = newMain.length
        nextNode.offset = String(copyLength)
        const replacement = Buffer.from(JSON.stringify(nextNode), 'utf8')
        const spanLen = fast.span.end - fast.span.start
        if (replacement.length <= spanLen) {
          const spanBuf = Buffer.alloc(spanLen, 0x20)
          replacement.copy(spanBuf, 0)
          const finalFileSize = fast.dataOffset + copyLength + newMain.length
          if (cloneOrCopySync(asarPath, destPath, { forceCopy: false, fallbackCopy: false }).cloned) {
            withPlainFs(() => {
              const dest = fs.openSync(destPath, 'r+')
              try {
                writeExactSync(dest, spanBuf, 0, spanBuf.length, 16 + fast.span.start)
                if (newMain.length > 0) {
                  writeExactSync(dest, newMain, 0, newMain.length, fast.dataOffset + copyLength)
                }
                fs.ftruncateSync(dest, finalFileSize)
                fs.fsyncSync(dest)
              } finally {
                fs.closeSync(dest)
              }
            })
            return {
              stagingDigest: null,
              cloned: true,
              dataOffset: fast.dataOffset,
              headerSpan: fast.span,
              jsonLength: fast.jsonLength,
              fileSize: finalFileSize,
            }
          }

          assertFreeSpace(path.dirname(destPath), finalFileSize + 64 * 1024 * 1024)
          const destHash = createHash('sha256')
          withPlainFs(() => {
            const source = fs.openSync(asarPath, 'r')
            const dest = fs.openSync(destPath, 'w')
            try {
              const chunk = Buffer.alloc(8 * 1024 * 1024)
              const spanStartOffset = 16 + fast.span.start
              const spanEndOffset = 16 + fast.span.end
              const afterSpanLength = (fast.dataOffset + copyLength) - spanEndOffset
              copyStreamRange(source, 0, dest, 0, spanStartOffset, chunk, destHash)
              writeExactSync(dest, spanBuf, 0, spanBuf.length, spanStartOffset)
              destHash.update(spanBuf)
              copyStreamRange(source, spanEndOffset, dest, spanEndOffset, afterSpanLength, chunk, destHash)
              if (newMain.length > 0) {
                writeExactSync(dest, newMain, 0, newMain.length, fast.dataOffset + copyLength)
                destHash.update(newMain)
              }
              fs.fsyncSync(dest)
            } finally {
              fs.closeSync(source)
              fs.closeSync(dest)
            }
          })
          return {
            stagingDigest: destHash.digest('hex'),
            cloned: false,
            dataOffset: fast.dataOffset,
            headerSpan: fast.span,
            jsonLength: fast.jsonLength,
            fileSize: finalFileSize,
          }
        }
      }
    }
  }

  const resolvedLayout = layout ?? readAsarHeader(asarPath)
  const header = cloneHeaderPath(resolvedLayout.header, MAIN_PATH)
  const entry = findEntry(header, MAIN_PATH)
  if (entry === undefined) throw new PatchError('app.asar 里没有 lib/main.js')
  if (entry.unpacked === true) throw new PatchError('lib/main.js 是 unpacked 存放，无法重打包')
  if (typeof entry.link === 'string') throw new PatchError('lib/main.js 是符号链接，无法重打包')

  const mainEntry = findEntryNode(header, MAIN_PATH)
  if (mainEntry === undefined) throw new PatchError('app.asar 里没有 lib/main.js 节点')
  delete mainEntry.integrity

  const payloadLength = resolvedLayout.fileSize - resolvedLayout.dataOffset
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

  if (json.length <= resolvedLayout.jsonLength) {
    // Preserve all four original pickle fields verbatim when the JSON fits.
    const padding = resolvedLayout.dataOffset - 16 - resolvedLayout.jsonLength
    if (padding < 0) throw new PatchError('header 填充长度为负')
    prefix = readPrefix(asarPath)
    if (prefix.readUInt32LE(4) !== resolvedLayout.pickleSize) throw new PatchError('pickle 大小与解析结果不一致')
    if (prefix.readUInt32LE(12) !== resolvedLayout.jsonLength) throw new PatchError('JSON 长度与解析结果不一致')
    if (prefix.readUInt32LE(8) !== resolvedLayout.pickleSize - 4) throw new PatchError('pickle 载荷长度与解析结果不一致')
    headerBody = json.length === resolvedLayout.jsonLength
      ? json
      : Buffer.concat([json, Buffer.alloc(resolvedLayout.jsonLength - json.length, 0x20)])
    paddingBytes = padding > 0 ? Buffer.alloc(padding) : null
    targetDataOffset = resolvedLayout.dataOffset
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
    const finalFileSize = targetDataOffset + copyLength + newMain.length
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
        fs.ftruncateSync(dest, finalFileSize)
        fs.fsyncSync(dest)
      } finally {
        fs.closeSync(dest)
      }
    })
    return { stagingDigest: null, cloned: true, dataOffset: targetDataOffset, headerSpan: null, jsonLength: resolvedLayout.jsonLength, fileSize: finalFileSize }
  }

  assertFreeSpace(path.dirname(destPath), resolvedLayout.fileSize + 64 * 1024 * 1024)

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
        readExactSync(source, chunk, 0, size, resolvedLayout.dataOffset + done)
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

  return {
    stagingDigest: destHash.digest('hex'),
    cloned: false,
    dataOffset: targetDataOffset,
    headerSpan: null,
    jsonLength: json.length,
    fileSize: targetDataOffset + copyLength + newMain.length,
  }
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
function verifyArchive(patchedPath, pristinePath, expectedMain, pristineLayout, options = {}) {
  if (options.cloned === true && options.identicalHeader === true) {
    const leftPrefix = readPrefix(pristinePath)
    const rightPrefix = readPrefix(patchedPath)
    if (!leftPrefix.equals(rightPrefix)) {
      throw new PatchError('还原后的 header 封装与备份不一致', 'archive_mismatch')
    }
    const jsonLength = leftPrefix.readUInt32LE(12)
    if (!rawHeadersEqualExcept(pristinePath, patchedPath, null, jsonLength)) {
      throw new PatchError('还原后的 header 内容与备份不一致', 'archive_mismatch')
    }
    const main = readEntriesFast(patchedPath, [MAIN_PATH]).get(MAIN_PATH)
    if (!main || !main.equals(expectedMain)) {
      throw new PatchError('写入后的 lib/main.js 与预期不一致', 'archive_mismatch')
    }
    return
  }

  if (options.cloned === true && options.headerSpan && typeof options.jsonLength === 'number') {
    const leftPrefix = readPrefix(pristinePath)
    const rightPrefix = readPrefix(patchedPath)
    if (!leftPrefix.equals(rightPrefix)) {
      throw new PatchError('数据区基址或 pickle 封装发生变化')
    }
    if (!rawHeadersEqualExcept(pristinePath, patchedPath, options.headerSpan, options.jsonLength)) {
      throw new PatchError('除 lib/main.js 外的 header 条目发生了变化')
    }
    const main = readEntriesFast(patchedPath, [MAIN_PATH]).get(MAIN_PATH)
    if (!main || !main.equals(expectedMain)) {
      throw new PatchError('写入后的 lib/main.js 与预期不一致', 'archive_mismatch')
    }
    return
  }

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
function verifyWithElectronReader(archivePath, expectedMain) {
  if (process.versions.electron === undefined) {
    const layout = readAsarHeader(archivePath)
    if (!readEntryFrom(archivePath, layout, MAIN_PATH).equals(expectedMain)) {
      throw new PatchError('读取到的 lib/main.js 与预期不一致')
    }
    if (readJsonFrom(archivePath, layout, '/package.json') === undefined) {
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
const TOP_LEVEL_IMPORT_RE = /^import\s+(?:(\*\s+as\s+[A-Za-z0-9_$]+)|([A-Za-z0-9_$]+)(?:\s*,\s*\{([^}]*)\})?|\{([^}]*)\})\s+from\s+(["'])[^"']+\5\s*;?$/gm
const SIDE_EFFECT_IMPORT_RE = /^import\s+(["'])[^"']+\1\s*;?$/gm
const EMPTY_EXPORT_RE = /^export\s+\{[^}]*\}\s*;?$/gm

function checkSyntaxInProcess(source) {
  const transformed = source
    .replace(TOP_LEVEL_IMPORT_RE, (_match, ns, def, defNamed, named) => {
      const names = []
      if (ns) names.push(ns.replace(/^\*\s+as\s+/, '').trim())
      if (def) names.push(def.trim())
      const rawNamed = defNamed ?? named
      if (rawNamed) {
        for (const item of rawNamed.split(',')) {
          const t = item.trim()
          if (!t) continue
          const asIdx = t.indexOf(' as ')
          names.push(asIdx >= 0 ? t.slice(asIdx + 4).trim() : t)
        }
      }
      return names.length > 0 ? `const { ${names.join(', ')} } = {};` : ';'
    })
    .replace(SIDE_EFFECT_IMPORT_RE, ';')
    .replace(EMPTY_EXPORT_RE, ';')
    .replace(/\bimport\.meta\b/g, '__import_meta__')
  new vm.Script(transformed, { filename: 'main.js' })
}

/**
 * Parse-check a `lib/main.js` text using in-process V8 `vm.Script` fast path,
 * falling back to spawning the running Electron executable (`--check`) on any
 * error so diagnostics stay exact and exotic ESM syntax is never misclassified.
 * @param {string} source - patched module text.
 * @param {string} tempDirectory - directory for the temporary module file.
 * @returns {{ ok: boolean, output: string }} syntax outcome.
 */
export function checkSyntax(source, tempDirectory) {
  try {
    checkSyntaxInProcess(source)
    return { ok: true, output: '' }
  } catch {
    // Fall back to the exact Node/Electron module parser for diagnostics and
    // any ESM constructs outside the fast-path lowering (e.g. export default).
  }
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
    const { cloned } = cloneOrCopySync(backupPath, rollbackStaging)
    withPlainFs(() => {
      if (!cloned) {
        const fd = fs.openSync(rollbackStaging, 'r+')
        try {
          fs.fsyncSync(fd)
        } finally {
          fs.closeSync(fd)
        }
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
 * @returns {{ patchedBytes: number, originalBytes: number, fileSize: number, liveFingerprint: string, backupFingerprint: string | null }}
 */
function writePatchedArchive({ sourceAsarPath, targetAsarPath, backupPath, tempDirectory, forceCopy = false }) {
  const current = readEntriesFast(sourceAsarPath, [MAIN_PATH]).get(MAIN_PATH).toString('utf8')
  if (current.includes(MARKER)) throw new PatchError('当前应用已经带有窗口记忆补丁', 'already_patched')
  const patched = patchSource(current)
  const patchedBytes = Buffer.from(patched, 'utf8')
  const syntax = checkSyntax(patched, tempDirectory)
  if (!syntax.ok) {
    throw new PatchError(`打补丁后的 main.js 语法检查失败：${syntax.output}`, 'syntax_failed', { output: syntax.output })
  }

  const sourceSize = withPlainFs(() => fs.statSync(sourceAsarPath).size)
  assertWritable(path.dirname(targetAsarPath))
  assertFreeSpace(path.dirname(targetAsarPath), forceCopy ? sourceSize + 64 * 1024 * 1024 : 64 * 1024 * 1024)
  const staging = stagingPathFor(targetAsarPath)
  let finalFileSize = sourceSize
  try {
    const { stagingDigest, cloned, headerSpan, jsonLength, fileSize } = repack(sourceAsarPath, staging, patchedBytes, undefined, { forceCopy })
    verifyArchive(staging, sourceAsarPath, patchedBytes, undefined, {
      cloned,
      expectedStagingDigest: stagingDigest,
      allowHeaderGrowth: headerSpan === null,
      headerSpan,
      jsonLength,
    })
    verifyWithElectronReader(staging, patchedBytes)
    const stagingStat = withPlainFs(() => fs.statSync(staging))
    finalFileSize = fileSize ?? stagingStat.size
    withPlainFs(() => fs.renameSync(staging, targetAsarPath))
    const liveStat = withPlainFs(() => fs.statSync(targetAsarPath))
    const sameFile = liveStat.ino === stagingStat.ino && liveStat.dev === stagingStat.dev && liveStat.size === stagingStat.size
    const mainMatches = sameFile ? true : readEntriesFast(targetAsarPath, [MAIN_PATH]).get(MAIN_PATH).equals(patchedBytes)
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
    finalFileSize = liveStat.size
  } catch (error) {
    try { withPlainFs(() => fs.rmSync(staging, { force: true })) } catch {}
    throw error
  }
  const hasBackup = typeof backupPath === 'string' && backupPath !== '' && withPlainFs(() => fs.existsSync(backupPath))
  return {
    patchedBytes: patchedBytes.length,
    originalBytes: Buffer.byteLength(current, 'utf8'),
    fileSize: finalFileSize,
    liveFingerprint: fileStatFingerprint(targetAsarPath),
    backupFingerprint: hasBackup ? fileStatFingerprint(backupPath) : null,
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
export function upgradeArchive({ asarPath, backupPath, tempDirectory, forceCopy = false, baselineReceipt = null }) {
  if (!withPlainFs(() => fs.existsSync(backupPath))) {
    throw new PatchError('没有可用的官方备份，无法直接升级补丁', 'no_backup')
  }
  if (!isBaselineFor(backupPath, asarPath, { receipt: baselineReceipt })) {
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
  const backupBytes = readEntriesFast(backupPath, [MAIN_PATH]).get(MAIN_PATH)
  const backupMain = backupBytes.toString('utf8')
  if (backupMain.includes(MARKER)) {
    throw new PatchError('备份里已经含有补丁，不能作为还原基线', 'backup_has_patch')
  }

  assertWritable(path.dirname(asarPath))
  const backupStat = withPlainFs(() => fs.statSync(backupPath))
  assertFreeSpace(path.dirname(asarPath), forceCopy ? backupStat.size + 64 * 1024 * 1024 : 64 * 1024 * 1024)
  const staging = stagingPathFor(asarPath)
  try {
    const { cloned } = cloneOrCopySync(backupPath, staging, { forceCopy, fallbackCopy: false })
    if (cloned) {
      const stagingStat = withPlainFs(() => fs.statSync(staging))
      if (stagingStat.size !== backupStat.size) {
        throw new PatchError('暂存归档大小与备份不一致', 'archive_mismatch')
      }
      verifyArchive(staging, backupPath, backupBytes, undefined, { cloned: true, identicalHeader: true })
      verifyWithElectronReader(staging, backupBytes)
      withPlainFs(() => fs.renameSync(staging, asarPath))
      const liveStat = withPlainFs(() => fs.statSync(asarPath))
      if (liveStat.ino !== stagingStat.ino || liveStat.dev !== stagingStat.dev || liveStat.size !== backupStat.size) {
        throw new PatchError('还原后文件与备份不一致', 'revert_mismatch')
      }
    } else {
      assertFreeSpace(path.dirname(asarPath), backupStat.size + 64 * 1024 * 1024)
      const backupDigest = copyFileHashed(backupPath, staging)
      verifyArchive(staging, backupPath, backupBytes, undefined, { expectedStagingDigest: backupDigest })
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
 *
 * When a matching kernel-stat `receipt` is provided and the raw header bytes
 * outside `/lib/main.js` match exactly, skips re-reading ~476 MB of payloads.
 * Any external modification invalidates the stat receipt and falls back to the
 * full byte-for-byte comparison.
 * @param {string} backupPath - candidate backup.
 * @param {string} asarPath - live archive.
 * @param {object} [options] - optional `{ receipt }`.
 * @returns {boolean} whether restoring the backup only changes `lib/main.js`.
 */
export function isBaselineFor(backupPath, asarPath, options = {}) {
  try {
    const fastBackup = findEntrySpanFast(backupPath, MAIN_PATH)
    const fastLive = findEntrySpanFast(asarPath, MAIN_PATH)
    let headerMatched = false
    if (fastBackup !== null && fastLive !== null
      && fastBackup.jsonLength === fastLive.jsonLength
      && fastBackup.dataOffset === fastLive.dataOffset
      && fastBackup.span.start === fastLive.span.start) {
      const cmpSpan = fastBackup.span.end === fastLive.span.end
        ? fastBackup.span
        : { start: fastBackup.span.start, leftEnd: fastBackup.span.end, rightEnd: fastLive.span.end }
      const rawEq = rawHeadersEqualExcept(backupPath, asarPath, cmpSpan, fastBackup.jsonLength)
      if (rawEq === false) {
        return false
      }
      if (rawEq === true) headerMatched = true
    }

    const receipt = options?.receipt
    if (headerMatched && receipt && typeof receipt.backup === 'string' && typeof receipt.live === 'string') {
      if (fileStatFingerprint(backupPath) === receipt.backup && fileStatFingerprint(asarPath) === receipt.live) {
        return true
      }
    }

    const pristine = readAsarHeader(backupPath)
    const live = readAsarHeader(asarPath)
    if (!headerMatched && !headersEqualExcept(pristine.header, live.header, MAIN_PATH)) return false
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
