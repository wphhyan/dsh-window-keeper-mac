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

/**
 * Read the archive header.
 * @param {string} asarPath - absolute path of the .asar file.
 * @returns {{ header: object, dataOffset: number, pickleSize: number, jsonLength: number, fileSize: number }} layout facts.
 */
export function readAsarHeader(asarPath) {
  return withPlainFs(() => {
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
      return {
        header: JSON.parse(json.toString('utf8')),
        dataOffset: 8 + pickleSize,
        pickleSize,
        jsonLength,
        fileSize,
      }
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
 * Remove one entry from a parsed header.
 * @param {object} header - parsed archive header.
 * @param {string} entryPath - path to remove.
 * @returns {boolean} whether an entry was removed.
 */
export function removeEntry(header, entryPath) {
  const segments = String(entryPath).split('/').filter(Boolean)
  if (segments.length === 0) return false
  let node = header
  for (const segment of segments.slice(0, -1)) {
    if (node === undefined || typeof node !== 'object' || node.files === undefined) return false
    node = node.files[segment]
  }
  const leaf = segments[segments.length - 1]
  if (node?.files === undefined || node.files[leaf] === undefined) return false
  delete node.files[leaf]
  return true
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
