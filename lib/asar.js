/**
 * Minimal asar reader for the DeepSeek Harness desktop bundle.
 *
 * Electron patches `node:fs` with an asar-aware layer inside its runtime, so a
 * direct open() of the archive itself gets rewritten; every read here runs with
 * `process.noAsar` switched off for exactly the duration of the call.
 *
 * The archive layout is: [4 bytes magic][4 bytes pickle size][pickle:
 * 4 bytes JSON length + JSON + padding]. File offsets are decimal strings
 * relative to the start of the data section at `8 + pickleSize`.
 */

import fs from 'node:fs'
import { spawnSync } from 'node:child_process'

const MAGIC = 4
const MAX_HEADER_BYTES = 64 * 1024 * 1024

/** Run one filesystem operation without Electron's asar interception. */
export function withPlainFs(operation) {
  const previous = process.noAsar
  process.noAsar = true
  try {
    return operation()
  } finally {
    process.noAsar = previous
  }
}

/**
 * Read exactly `length` bytes from `fd` starting at `position`, retrying short reads.
 * @param {number} fd - open file descriptor.
 * @param {Buffer} buffer - destination buffer.
 * @param {number} offset - start offset inside `buffer`.
 * @param {number} length - byte count to read.
 * @param {number | null} position - file offset, or null for current position.
 */
export function readExactSync(fd, buffer, offset, length, position) {
  let done = 0
  while (done < length) {
    const pos = position === null ? null : position + done
    const n = fs.readSync(fd, buffer, offset + done, length - done, pos)
    if (n <= 0) {
      throw new Error(`unexpected EOF after ${done} of ${length} bytes`)
    }
    done += n
  }
}

/**
 * Write exactly `length` bytes to `fd` starting at `position`, retrying short writes.
 * @param {number} fd - open file descriptor.
 * @param {Buffer} buffer - source buffer.
 * @param {number} offset - start offset inside `buffer`.
 * @param {number} length - byte count to write.
 * @param {number | null} position - file offset, or null for current position.
 */
export function writeExactSync(fd, buffer, offset, length, position) {
  let done = 0
  while (done < length) {
    const pos = position === null ? null : position + done
    const n = fs.writeSync(fd, buffer, offset + done, length - done, pos)
    if (n <= 0) {
      throw new Error(`short write after ${done} of ${length} bytes`)
    }
    done += n
  }
}

const HEADER_CACHE_LIMIT = 16
const headerCache = new Map()

function cacheHeaderLayout(asarPath, key, layout) {
  if (headerCache.size >= HEADER_CACHE_LIMIT && !headerCache.has(asarPath)) {
    const oldest = headerCache.keys().next().value
    if (oldest !== undefined) headerCache.delete(oldest)
  }
  headerCache.set(asarPath, { key, layout })
}

/**
 * Read the archive header, cached per path and invalidated by the file's
 * size, nanosecond mtime/ctime, and inode so repeated inspection or multi-step
 * patch operations parse the ~6 MB JSON header only once per version.
 * @param {string} asarPath - absolute path of the .asar file.
 * @returns {{ header: object, dataOffset: number, pickleSize: number, jsonLength: number, fileSize: number }} layout facts.
 */
export function readAsarHeader(asarPath) {
  return withPlainFs(() => {
    const stat = fs.statSync(asarPath, { bigint: true })
    const cacheKey = `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.ino}:${stat.dev}`
    const cached = headerCache.get(asarPath)
    if (cached !== undefined && cached.key === cacheKey) return cached.layout
    const fd = fs.openSync(asarPath, 'r')
    try {
      const fileSize = fs.fstatSync(fd).size
      if (fileSize < 16) throw new Error('not an asar archive: truncated header')
      const head = Buffer.alloc(16)
      readExactSync(fd, head, 0, 16, 0)
      if (head.readUInt32LE(0) !== MAGIC) throw new Error('not an asar archive: bad magic')
      const pickleSize = head.readUInt32LE(4)
      const payloadSize = head.readUInt32LE(8)
      const jsonLength = head.readUInt32LE(12)
      if (pickleSize < 8 || payloadSize !== pickleSize - 4) {
        throw new Error('corrupt asar archive: invalid pickle envelope')
      }
      if (jsonLength > pickleSize - 8 || jsonLength > MAX_HEADER_BYTES) {
        throw new Error('corrupt asar archive: invalid header JSON length')
      }
      if (8 + pickleSize > fileSize) {
        throw new Error('corrupt asar archive: header exceeds file size')
      }
      const json = Buffer.alloc(jsonLength)
      readExactSync(fd, json, 0, jsonLength, 16)
      const layout = {
        header: JSON.parse(json.toString('utf8')),
        dataOffset: 8 + pickleSize,
        pickleSize,
        jsonLength,
        fileSize,
      }
      cacheHeaderLayout(asarPath, cacheKey, layout)
      return layout
    } finally {
      fs.closeSync(fd)
    }
  })
}

/**
 * Resolve one entry by its archive path.
 * @param {object} header - parsed archive header.
 * @param {string} entryPath - path such as `/lib/main.js`.
 * @returns {{ size: number, offset: number, unpacked?: boolean, link?: string } | undefined} entry, when present.
 */
export function findEntry(header, entryPath) {
  const segments = String(entryPath).split('/').filter(Boolean)
  let node = header
  for (const segment of segments) {
    if (node === undefined || typeof node !== 'object' || node.files === undefined) return undefined
    node = node.files[segment]
  }
  if (node === undefined || node.files !== undefined) return undefined
  if (typeof node.link === 'string') {
    return { size: 0, offset: 0, link: node.link }
  }
  const size = Number(node.size)
  if (node.unpacked === true) {
    return Number.isSafeInteger(size) && size >= 0 ? { size, offset: 0, unpacked: true } : undefined
  }
  const offset = Number(node.offset)
  if (!Number.isSafeInteger(size) || size < 0 || !Number.isSafeInteger(offset) || offset < 0) {
    return undefined
  }
  return { size, offset }
}

/**
 * Resolve one entry's node inside a parsed header, for in-place editing.
 * @param {object} header - parsed archive header.
 * @param {string} entryPath - path such as `/lib/main.js`.
 * @returns {object | undefined} the live header node.
 */
export function findEntryNode(header, entryPath) {
  const segments = String(entryPath).split('/').filter(Boolean)
  let node = header
  for (const segment of segments) {
    if (node === undefined || typeof node !== 'object' || node.files === undefined) return undefined
    node = node.files[segment]
  }
  if (node === undefined || node.files !== undefined) return undefined
  return node
}

/**
 * Read one entry's bytes.
 * @param {string} asarPath - absolute path of the .asar file.
 * @param {string} entryPath - archive path of the entry.
 * @returns {Buffer} entry contents.
 */
export function readAsarEntry(asarPath, entryPath) {
  return readEntryFrom(asarPath, readAsarHeader(asarPath), entryPath)
}

/**
 * Clone `srcPath` to `destPath` using APFS copy-on-write (`cp -c`) on macOS
 * when available, falling back cleanly to a full byte copy on non-APFS volumes
 * or other platforms.
 * @param {string} srcPath - existing source file.
 * @param {string} destPath - destination file path (replaced if present).
 * @param {object} [options] - `{ forceCopy }` to bypass `cp -c` in fallback tests.
 * @returns {{ cloned: boolean }} whether APFS CoW cloning succeeded.
 */
export function cloneOrCopySync(srcPath, destPath, { forceCopy = false, fallbackCopy = true } = {}) {
  return withPlainFs(() => {
    try {
      fs.rmSync(destPath, { force: true })
    } catch {}
    if (process.platform === 'darwin' && !forceCopy) {
      const res = spawnSync('/bin/cp', ['-c', srcPath, destPath], { stdio: 'ignore' })
      if (res.status === 0) return { cloned: true }
      try {
        fs.rmSync(destPath, { force: true })
      } catch {}
    }
    if (!fallbackCopy) return { cloned: false }
    fs.copyFileSync(srcPath, destPath)
    return { cloned: false }
  })
}

/**
 * Shallow-clone only the header path leading to `entryPath` (structural sharing),
 * avoiding a ~50,000-object `structuredClone` when mutating a single entry.
 * @param {object} header - parsed archive header.
 * @param {string} entryPath - archive entry path such as `/lib/main.js`.
 * @returns {object} cloned header root safe for editing `entryPath`'s node.
 */
export function cloneHeaderPath(header, entryPath) {
  if (header === null || typeof header !== 'object') return header
  const segments = String(entryPath).split('/').filter(Boolean)
  const root = { ...header }
  if (segments.length === 0) return root
  let src = header
  let dst = root
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]
    if (src?.files === undefined || src.files[seg] === undefined) return root
    dst.files = { ...src.files }
    const child = src.files[seg]
    const clonedChild = child !== null && typeof child === 'object' ? { ...child } : child
    dst.files[seg] = clonedChild
    src = child
    dst = clonedChild
  }
  return root
}

function nodesEqual(a, b, skipSegments, segIndex, inFilesMap) {
  if (a === b) return true
  if (a === null || b === null || typeof a !== typeof b) return false
  if (typeof a !== 'object') return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i += 1) {
      if (!nodesEqual(a[i], b[i], null, 0, false)) return false
    }
    return true
  }
  const skipLeaf = inFilesMap && skipSegments !== null && segIndex === skipSegments.length - 1
    ? skipSegments[segIndex]
    : null
  const branchKey = inFilesMap && skipSegments !== null && segIndex < skipSegments.length - 1
    ? skipSegments[segIndex]
    : null

  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  let countA = 0
  for (const k of keysA) {
    if (k === skipLeaf) continue
    countA += 1
    if (!Object.hasOwn(b, k)) return false
    let nextSegs = null
    let nextIndex = 0
    let nextInFiles = false
    if (skipSegments !== null) {
      if (!inFilesMap && k === 'files') {
        nextSegs = skipSegments
        nextIndex = segIndex
        nextInFiles = true
      } else if (k === branchKey) {
        nextSegs = skipSegments
        nextIndex = segIndex + 1
        nextInFiles = false
      }
    }
    if (!nodesEqual(a[k], b[k], nextSegs, nextIndex, nextInFiles)) return false
  }
  let countB = 0
  for (const k of keysB) {
    if (k !== skipLeaf) countB += 1
  }
  return countA === countB
}

/**
 * Compare two parsed ASAR headers structurally while skipping a single entry
 * path (e.g. `/lib/main.js`), without cloning or JSON-serializing 50,000 nodes.
 * @param {object} left - first header object.
 * @param {object} right - second header object.
 * @param {string} excludedPath - entry path to ignore.
 * @returns {boolean} whether all other header entries match.
 */
export function headersEqualExcept(left, right, excludedPath) {
  const segments = String(excludedPath).split('/').filter(Boolean)
  return nodesEqual(left, right, segments.length > 0 ? segments : null, 0, false)
}

/**
 * Read multiple entries from an archive using a single open file descriptor.
 * @param {string} asarPath - absolute path of the .asar file.
 * @param {object} layout - result of {@link readAsarHeader}.
 * @param {string[]} entryPaths - archive entry paths to read.
 * @returns {Map<string, Buffer>} map from entry path to bytes.
 */
export function readMultipleEntriesFrom(asarPath, layout, entryPaths) {
  const { header, dataOffset, fileSize } = layout
  const resolved = []
  for (const entryPath of entryPaths) {
    const entry = findEntry(header, entryPath)
    if (entry === undefined) throw new Error(`${entryPath} is not in ${asarPath}`)
    if (typeof entry.link === 'string') throw new Error(`${entryPath} is a symlink (${entry.link}); not supported`)
    if (entry.unpacked === true) throw new Error(`${entryPath} is stored unpacked; not supported`)
    if (typeof fileSize === 'number' && dataOffset + entry.offset + entry.size > fileSize) {
      throw new Error(`${entryPath} exceeds archive size`)
    }
    resolved.push({ entryPath, entry })
  }
  return withPlainFs(() => {
    const fd = fs.openSync(asarPath, 'r')
    const out = new Map()
    try {
      for (const { entryPath, entry } of resolved) {
        const buffer = Buffer.alloc(entry.size)
        readExactSync(fd, buffer, 0, entry.size, dataOffset + entry.offset)
        out.set(entryPath, buffer)
      }
      return out
    } finally {
      fs.closeSync(fd)
    }
  })
}

/**
 * Read one entry with an already parsed layout, so callers inspecting several
 * entries pay for the header parse once.
 * @param {string} asarPath - absolute path of the .asar file.
 * @param {object} layout - result of {@link readAsarHeader}.
 * @param {string} entryPath - archive path of the entry.
 * @returns {Buffer} entry contents.
 */
export function readEntryFrom(asarPath, layout, entryPath) {
  const { header, dataOffset, fileSize } = layout
  const entry = findEntry(header, entryPath)
  if (entry === undefined) throw new Error(`${entryPath} is not in ${asarPath}`)
  if (typeof entry.link === 'string') throw new Error(`${entryPath} is a symlink (${entry.link}); not supported`)
  if (entry.unpacked === true) throw new Error(`${entryPath} is stored unpacked; not supported`)
  if (typeof fileSize === 'number' && dataOffset + entry.offset + entry.size > fileSize) {
    throw new Error(`${entryPath} exceeds archive size`)
  }
  return withPlainFs(() => {
    const fd = fs.openSync(asarPath, 'r')
    try {
      const buffer = Buffer.alloc(entry.size)
      readExactSync(fd, buffer, 0, entry.size, dataOffset + entry.offset)
      return buffer
    } finally {
      fs.closeSync(fd)
    }
  })
}

/**
 * Read and parse one JSON entry.
 * @param {string} asarPath - absolute path of the .asar file.
 * @param {string} entryPath - archive path of the entry.
 * @returns {object | undefined} parsed value, or undefined when absent or invalid.
 */
export function readAsarJson(asarPath, entryPath) {
  return readJsonFrom(asarPath, readAsarHeader(asarPath), entryPath)
}

/**
 * Parse a JSON entry using an already parsed layout.
 * @param {string} asarPath - absolute path of the .asar file.
 * @param {object} layout - result of {@link readAsarHeader}.
 * @param {string} entryPath - archive path of the entry.
 * @returns {object | undefined} parsed value, or undefined when absent or invalid.
 */
export function readJsonFrom(asarPath, layout, entryPath) {
  try {
    return JSON.parse(readEntryFrom(asarPath, layout, entryPath).toString('utf8'))
  } catch {
    return undefined
  }
}
