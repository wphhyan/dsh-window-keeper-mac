/**
 * Window-memory patch engine: text edits on the Electron main process, and the
 * archive rewrite that installs them.
 *
 * The edits are anchored by patterns rather than line numbers or a build hash,
 * so the same engine works across DSH releases:
 *   1. the `import { ... } from "electron";` statement (adds `screen`);
 *   2. the `new BrowserWindow({ ... })` literal inside `createWindow`;
 *   3. a self-contained `window-state` region inserted above `createWindow`.
 *
 * The archive rewrite never moves any other existing entry: it appends the new
 * `lib/main.js` at the end of the payload (or overwrites in place when
 * `lib/main.js` is already the tail entry) and repoints only that entry.
 */

import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { EPILOGUE, MARKER, PROLOGUE, REGION } from './region.js'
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

/** The bundle does not match the shape this engine can edit; nothing was written. */
export class PatchError extends Error {
  constructor(message, code = null, params = null) {
    super(message)
    this.code = code
    this.params = params
  }
}

export const BACKUP_SUFFIX = '.window-keeper.bak'
const MAIN_PATH = '/lib/main.js'
const ELECTRON_IMPORT_RE = /import\s*\{([^}]*)\}\s*from\s*(["'])electron\2\s*(;?)/g
const CREATE_WINDOW_RE = /function\s+createWindow\s*\(/
const BROWSER_WINDOW_RE = /new\s+BrowserWindow\s*\(\s*\{/
const RETURN_WINDOW_RE = /\breturn\s+window\s*;/g

const REGEX_PREFIX_KEYWORDS = new Set([
  'return', 'case', 'throw', 'in', 'of', 'typeof', 'void',
  'delete', 'new', 'else', 'do', 'yield', 'await',
])
const REGEX_PREFIX_CHARS = new Set([
  '=', '(', '[', '{', ',', ';', ':', '?', '!', '~', '&', '|', '^', '<', '>', '*', '%',
])

/**
 * Build a staging archive path Electron's reader can open.
 *
 * Electron caches archives by path, so a name must never be reused within one
 * process: a cached reader would answer for the previous bytes and turn a good
 * install into a false failure.
 * @param {string} asarPath - live archive path.
 * @returns {string} unique sibling staging path ending in `.asar`.
 */
function stagingPathFor(asarPath) {
  const unique = `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  return path.join(path.dirname(asarPath), `.window-keeper-staging-${unique}.asar`)
}

/**
 * SHA-256 of a whole file, read in bounded chunks.
 * @param {string} file - absolute path.
 * @returns {string} hex digest.
 */
function fileDigest(file) {
  return withPlainFs(() => {
    const hash = createHash('sha256')
    const fd = fs.openSync(file, 'r')
    try {
      const size = fs.fstatSync(fd).size
      const chunk = Buffer.alloc(8 * 1024 * 1024)
      let done = 0
      while (done < size) {
        const read = Math.min(chunk.length, size - done)
        readExactSync(fd, chunk, 0, read, done)
        hash.update(chunk.subarray(0, read))
        done += read
      }
    } finally {
      fs.closeSync(fd)
    }
    return hash.digest('hex')
  })
}

/**
 * Locate the electron import statement that carries BrowserWindow.
 * @param {string} source - `lib/main.js` text.
 * @returns {{ start: number, end: number, names: string[], commaSpace: boolean, quote: string, semi: string }} statement facts.
 */
function findElectronImport(source) {
  ELECTRON_IMPORT_RE.lastIndex = 0
  let match
  while ((match = ELECTRON_IMPORT_RE.exec(source)) !== null) {
    const names = match[1].split(',').map(name => name.trim()).filter(Boolean)
    if (names.some(entry => entry === 'BrowserWindow' || entry.startsWith('BrowserWindow '))) {
      return {
        start: match.index,
        end: match.index + match[0].length,
        names,
        commaSpace: match[1].includes(', '),
        quote: match[2],
        semi: match[3] || ';',
      }
    }
  }
  throw new PatchError('未找到带 BrowserWindow 的 `import { … } from "electron";`')
}

/**
 * Heuristic check whether `/` at `slashIndex` starts a regex literal rather than division.
 * @param {string} source - JS source text.
 * @param {number} slashIndex - index of `/`.
 * @returns {boolean} true when `/` begins a regex literal.
 */
function isRegexStart(source, slashIndex) {
  let j = slashIndex - 1
  while (j >= 0 && /\s/.test(source[j])) j -= 1
  if (j < 0) return true
  const prev = source[j]
  if (prev === '+' || prev === '-') {
    return j === 0 || source[j - 1] !== prev
  }
  if (REGEX_PREFIX_CHARS.has(prev)) return true
  if (/[a-zA-Z0-9_$]/.test(prev)) {
    let start = j
    while (start > 0 && /[a-zA-Z0-9_$]/.test(source[start - 1])) start -= 1
    return REGEX_PREFIX_KEYWORDS.has(source.slice(start, j + 1))
  }
  return false
}

/**
 * Skip a regex literal starting at `slashIndex`.
 * @param {string} source - JS source text.
 * @param {number} slashIndex - index of opening `/`.
 * @returns {number} index just past the closing `/` (and any flags).
 */
function skipRegex(source, slashIndex) {
  let i = slashIndex + 1
  let inClass = false
  while (i < source.length) {
    const ch = source[i]
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === '[') inClass = true
    else if (ch === ']' && inClass) inClass = false
    else if (ch === '/' && !inClass) {
      i += 1
      while (i < source.length && /[a-z]/i.test(source[i])) i += 1
      return i
    } else if (ch === '\n' || ch === '\r') {
      return slashIndex + 1
    }
    i += 1
  }
  return source.length
}

/**
 * Skip a template literal starting at `tickIndex`, handling nested `${ ... }`.
 * @param {string} source - JS source text.
 * @param {number} tickIndex - index of opening `` ` ``.
 * @returns {number} index just past the closing `` ` ``.
 */
function skipTemplate(source, tickIndex) {
  let i = tickIndex + 1
  while (i < source.length) {
    const ch = source[i]
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === '`') return i + 1
    if (ch === '$' && source[i + 1] === '{') {
      i = matchBrace(source, i + 1)
      continue
    }
    i += 1
  }
  return source.length
}

/**
 * Return the index just past the brace closing `source[openIndex]`, skipping
 * string, template, regex, and comment content.
 * @param {string} source - text to scan.
 * @param {number} openIndex - index of `{`, `(` or `[`.
 * @returns {number} index just past the matching closer.
 */
function matchBrace(source, openIndex) {
  const pairs = { '{': '}', '(': ')', '[': ']' }
  const stack = []
  let i = openIndex
  while (i < source.length) {
    const ch = source[i]
    if (ch === '"' || ch === "'") {
      const quote = ch
      i += 1
      while (i < source.length) {
        if (source[i] === '\\') {
          i += 2
          continue
        }
        if (source[i] === quote) break
        i += 1
      }
      i += 1
      continue
    }
    if (ch === '`') {
      i = skipTemplate(source, i)
      continue
    }
    if (ch === '/' && source[i + 1] === '/') {
      const newline = source.indexOf('\n', i)
      if (newline < 0) break
      i = newline + 1
      continue
    }
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2)
      i = end < 0 ? source.length : end + 2
      continue
    }
    if (ch === '/' && isRegexStart(source, i)) {
      i = skipRegex(source, i)
      continue
    }
    if (pairs[ch] !== undefined) stack.push(pairs[ch])
    else if (ch === '}' || ch === ')' || ch === ']') {
      if (stack.length === 0 || stack[stack.length - 1] !== ch) {
        throw new PatchError(`花括号不平衡：遇到 ${JSON.stringify(ch)}`)
      }
      stack.pop()
      if (stack.length === 0) return i + 1
    }
    i += 1
  }
  throw new PatchError('花括号没有闭合')
}

/**
 * Return the inner span of the createWindow function body.
 * @param {string} source - `lib/main.js` text.
 * @returns {{ bodyStart: number, bodyEnd: number }} offsets excluding the braces.
 */
function findCreateWindowBody(source) {
  const match = CREATE_WINDOW_RE.exec(source)
  if (match === null) throw new PatchError('未找到 `function createWindow(`')
  const paren = source.indexOf('(', match.index)
  const parenEnd = matchBrace(source, paren)
  const brace = source.indexOf('{', parenEnd)
  if (brace < 0) throw new PatchError('createWindow 没有函数体')
  return { bodyStart: brace + 1, bodyEnd: matchBrace(source, brace) - 1 }
}

/**
 * Locate top-level `width: <digits>` and `height: <digits>` properties inside
 * a `BrowserWindow({ ... })` options literal (excluding outer braces),
 * independently of property order, comments, or intervening properties.
 * @param {string} optionsInner - text inside `{ ... }` of BrowserWindow options.
 * @returns {{ width: { start: number, end: number, value: string }, height: { start: number, end: number, value: string } } | null} matched properties.
 */
function findTopLevelDimensions(optionsInner) {
  const pairs = { '{': '}', '(': ')', '[': ']' }
  const stack = []
  let i = 0
  let atPropStart = true
  let foundWidth = null
  let foundHeight = null

  while (i < optionsInner.length) {
    const ch = optionsInner[i]
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i += 1
      continue
    }
    if (ch === '/' && optionsInner[i + 1] === '/') {
      const newline = optionsInner.indexOf('\n', i)
      if (newline < 0) break
      i = newline + 1
      continue
    }
    if (ch === '/' && optionsInner[i + 1] === '*') {
      const end = optionsInner.indexOf('*/', i + 2)
      i = end < 0 ? optionsInner.length : end + 2
      continue
    }
    if (ch === '"' || ch === "'") {
      if (stack.length === 0) atPropStart = false
      const quote = ch
      i += 1
      while (i < optionsInner.length) {
        if (optionsInner[i] === '\\') {
          i += 2
          continue
        }
        if (optionsInner[i] === quote) break
        i += 1
      }
      i += 1
      continue
    }
    if (ch === '`') {
      if (stack.length === 0) atPropStart = false
      i = skipTemplate(optionsInner, i)
      continue
    }
    if (ch === '/' && isRegexStart(optionsInner, i)) {
      if (stack.length === 0) atPropStart = false
      i = skipRegex(optionsInner, i)
      continue
    }
    if (pairs[ch] !== undefined) {
      if (stack.length === 0) atPropStart = false
      stack.push(pairs[ch])
      i += 1
      continue
    }
    if (ch === '}' || ch === ')' || ch === ']') {
      if (stack.length > 0 && stack[stack.length - 1] === ch) stack.pop()
      if (stack.length === 0) atPropStart = false
      i += 1
      continue
    }
    if (stack.length === 0 && ch === ',') {
      atPropStart = true
      i += 1
      continue
    }
    if (stack.length === 0 && atPropStart) {
      const key = optionsInner.startsWith('width', i)
        ? 'width'
        : optionsInner.startsWith('height', i)
          ? 'height'
          : null
      if (key !== null) {
        const afterKey = i + key.length
        const nextAfterKey = optionsInner[afterKey]
        if (nextAfterKey === undefined || !/[A-Za-z0-9_$]/.test(nextAfterKey)) {
          let cursor = afterKey
          while (cursor < optionsInner.length && /\s/.test(optionsInner[cursor])) cursor += 1
          if (optionsInner[cursor] === ':') {
            cursor += 1
            while (cursor < optionsInner.length && /\s/.test(optionsInner[cursor])) cursor += 1
            const digitsMatch = /^(\d+)/.exec(optionsInner.slice(cursor))
            if (digitsMatch !== null) {
              const digitsEnd = cursor + digitsMatch[1].length
              let tail = digitsEnd
              while (tail < optionsInner.length && /\s/.test(optionsInner[tail])) tail += 1
              const boundary = optionsInner[tail]
              const validBoundary = boundary === undefined
                || boundary === ','
                || (boundary === '/' && (optionsInner[tail + 1] === '/' || optionsInner[tail + 1] === '*'))
              if (validBoundary) {
                const entry = { start: i, end: digitsEnd, value: digitsMatch[1] }
                if (key === 'width' && foundWidth === null) foundWidth = entry
                if (key === 'height' && foundHeight === null) foundHeight = entry
                if (foundWidth !== null && foundHeight !== null) {
                  return { width: foundWidth, height: foundHeight }
                }
              }
            }
          }
        }
      }
      atPropStart = false
    }
    if (stack.length === 0 && /[A-Za-z0-9_$]/.test(ch)) {
      while (i < optionsInner.length && /[A-Za-z0-9_$]/.test(optionsInner[i])) i += 1
      continue
    }
    if (stack.length === 0) atPropStart = false
    i += 1
  }
  return null
}

/**
 * Inspect whether `source` satisfies every anchor required by `patchSource()`.
 * @param {string} source - `lib/main.js` text.
 * @returns {{ ok: boolean, missing: string[] }} patchability diagnosis.
 */
export function diagnosePatchability(source) {
  const missing = []
  try {
    findElectronImport(source)
  } catch {
    missing.push('electronImport')
  }
  let body = ''
  try {
    const { bodyStart, bodyEnd } = findCreateWindowBody(source)
    body = source.slice(bodyStart, bodyEnd)
  } catch {
    missing.push('createWindow')
  }
  if (body !== '') {
    const call = BROWSER_WINDOW_RE.exec(body)
    if (call === null) {
      missing.push('browserWindow')
    } else {
      try {
        const optionsOpen = body.indexOf('{', call.index)
        const options = body.slice(optionsOpen, matchBrace(body, optionsOpen) - 1)
        if (source.includes(MARKER)) {
          if (!/const WINDOW_STATE_DEFAULT_WIDTH = \d+;/.test(source)
            || !/const WINDOW_STATE_DEFAULT_HEIGHT = \d+;/.test(source)
            || !body.includes('windowStatePath')) {
            missing.push('dimensions')
          }
        } else if (findTopLevelDimensions(options.slice(1)) === null) {
          missing.push('dimensions')
        }
      } catch {
        missing.push('browserWindow')
      }
    }
    RETURN_WINDOW_RE.lastIndex = 0
    if (RETURN_WINDOW_RE.exec(body) === null) missing.push('returnWindow')
  }
  return { ok: missing.length === 0, missing }
}

/**
 * Recover the width/height the bundle falls back to.
 * @param {string} source - pristine or already patched `lib/main.js` text.
 * @returns {{ width: string, height: string }} decimal literals.
 */
export function detectDefaults(source) {
  if (source.includes(MARKER)) {
    const width = /const WINDOW_STATE_DEFAULT_WIDTH = (\d+);/.exec(source)
    const height = /const WINDOW_STATE_DEFAULT_HEIGHT = (\d+);/.exec(source)
    if (width === null || height === null) {
      throw new PatchError('已存在注入区，但默认宽高常量缺失')
    }
    return { width: width[1], height: height[1] }
  }
  const { bodyStart, bodyEnd } = findCreateWindowBody(source)
  const body = source.slice(bodyStart, bodyEnd)
  const call = BROWSER_WINDOW_RE.exec(body)
  if (call === null) throw new PatchError('createWindow 里没有 BrowserWindow 字面量参数')
  const optionsOpen = body.indexOf('{', call.index)
  const options = body.slice(optionsOpen, matchBrace(body, optionsOpen) - 1)
  const dims = findTopLevelDimensions(options.slice(1))
  if (dims === null) throw new PatchError('BrowserWindow 参数里没有 `width: N` 与 `height: N` 字面量')
  return { width: dims.width.value, height: dims.height.value }
}

/**
 * Apply the three edits to a pristine `lib/main.js`.
 * @param {string} source - pristine text.
 * @returns {string} patched text.
 */
export function patchSource(source) {
  let text = source

  const statement = findElectronImport(text)
  let names = statement.names
  if (!names.includes('screen')) {
    const sep = statement.commaSpace ? ', ' : ','
    names = [...names, 'screen']
    text = `${text.slice(0, statement.start)}import { ${names.join(sep)} } from ${statement.quote}electron${statement.quote}${statement.semi}${text.slice(statement.end)}`
  }

  const { bodyStart, bodyEnd } = findCreateWindowBody(text)
  let body = text.slice(bodyStart, bodyEnd)
  if (body.includes('windowStatePath')) throw new PatchError('createWindow 已带有 window-state 前置代码')

  const call = BROWSER_WINDOW_RE.exec(body)
  if (call === null) throw new PatchError('createWindow 里没有 BrowserWindow 字面量参数')
  const optionsOpen = body.indexOf('{', call.index)
  const optionsClose = matchBrace(body, optionsOpen) - 1
  const options = body.slice(optionsOpen, optionsClose)
  const optionsInner = options.slice(1)
  const dims = findTopLevelDimensions(optionsInner)
  if (dims === null) throw new PatchError('BrowserWindow 参数里没有 `width: N` 与 `height: N` 字面量')
  const defaults = { width: dims.width.value, height: dims.height.value }

  const positionSpread = ',\n\t\t...(restoredWindowState?.x === void 0 ? {} : {\n'
    + '\t\t\tx: restoredWindowState.x,\n'
    + '\t\t\ty: restoredWindowState.y\n'
    + '\t\t})'
  const widthRepl = 'width: restoredWindowState?.width ?? WINDOW_STATE_DEFAULT_WIDTH'
  const heightRepl = 'height: restoredWindowState?.height ?? WINDOW_STATE_DEFAULT_HEIGHT'
  const widthFirst = dims.width.start < dims.height.start
  const edits = widthFirst
    ? [
      { ...dims.height, text: `${heightRepl}${positionSpread}` },
      { ...dims.width, text: widthRepl },
    ]
    : [
      { ...dims.width, text: `${widthRepl}${positionSpread}` },
      { ...dims.height, text: heightRepl },
    ]
  let updatedInner = optionsInner
  for (const edit of edits) {
    updatedInner = updatedInner.slice(0, edit.start) + edit.text + updatedInner.slice(edit.end)
  }

  body = body.slice(0, optionsOpen) + '{' + updatedInner + body.slice(optionsClose)

  const leading = body.length - body.replace(/^\s+/, '').length
  body = body.slice(0, leading) + PROLOGUE + body.slice(leading)

  const returns = [...body.matchAll(RETURN_WINDOW_RE)]
  if (returns.length === 0) throw new PatchError('createWindow 里没有 `return window;`')
  const last = returns[returns.length - 1]
  body = body.slice(0, last.index) + EPILOGUE + body.slice(last.index)

  text = text.slice(0, bodyStart) + body + text.slice(bodyEnd)

  if (text.includes(MARKER)) throw new PatchError('注入区已经存在')
  const anchor = CREATE_WINDOW_RE.exec(text)
  const regionText = REGION
    .replace('const WINDOW_STATE_DEFAULT_WIDTH = 1280;', `const WINDOW_STATE_DEFAULT_WIDTH = ${defaults.width};`)
    .replace('const WINDOW_STATE_DEFAULT_HEIGHT = 820;', `const WINDOW_STATE_DEFAULT_HEIGHT = ${defaults.height};`)
  return text.slice(0, anchor.index) + regionText + text.slice(anchor.index)
}

/**
 * Read the 16-byte pickle envelope of an archive.
 * @param {string} asarPath - archive path.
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
 * @param {object} [options] - verification options (`expectedStagingDigest`, `allowHeaderGrowth`).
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
 *
 * This is the check that matters: the application crashed at launch while the
 * header envelope was malformed, even though this plugin's own parser accepted
 * it. The reader is only reachable through the un-patched `node:fs`, and its
 * archive path must end at an `.asar` segment.
 * @param {string} archivePath - archive whose name ends with `.asar`.
 * @param {Buffer} expectedMain - exact `lib/main.js` bytes it must expose.
 */
export function verifyWithElectronReader(archivePath, expectedMain) {
  if (process.versions.electron === undefined) {
    // No Electron reader in this process (tests, plain Node): fall back to the
    // plugin's own parser. The Host always runs under Electron, where the real
    // reader below is the one that matters.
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
      // A missing preload file is not a reason to refuse an otherwise readable
      // archive; future releases may rename it.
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
 * Install the patch into an archive, deriving the pristine text from the live
 * bundle when it is unpatched.
 * @param {object} options - install inputs.
 * @param {string} options.asarPath - live application archive.
 * @param {string} [options.backupPath] - pristine backup for post-rename emergency rollback.
 * @param {string} options.tempDirectory - scratch directory for syntax checks.
 * @returns {{ patchedBytes: number, originalBytes: number }} size facts.
 */
export function installIntoArchive({ asarPath, backupPath, tempDirectory, forceCopy = false }) {
  const layout = readAsarHeader(asarPath)
  const current = readEntryFrom(asarPath, layout, MAIN_PATH).toString('utf8')
  if (current.includes(MARKER)) throw new PatchError('当前应用已经带有窗口记忆补丁', 'already_patched')
  const patched = patchSource(current)
  const patchedBytes = Buffer.from(patched, 'utf8')
  const syntax = checkSyntax(patched, tempDirectory)
  if (!syntax.ok) {
    throw new PatchError(`打补丁后的 main.js 语法检查失败：${syntax.output}`, 'syntax_failed', { output: syntax.output })
  }

  assertWritable(path.dirname(asarPath))
  assertFreeSpace(path.dirname(asarPath), forceCopy ? layout.fileSize + 64 * 1024 * 1024 : 64 * 1024 * 1024)
  const staging = stagingPathFor(asarPath)
  try {
    const { stagingDigest, cloned, dataOffset } = repack(asarPath, staging, patchedBytes, layout, { forceCopy })
    verifyArchive(staging, asarPath, patchedBytes, layout, {
      cloned,
      expectedStagingDigest: stagingDigest,
      allowHeaderGrowth: dataOffset !== layout.dataOffset,
    })
    verifyWithElectronReader(staging, patchedBytes)
    const stagingStat = withPlainFs(() => fs.statSync(staging))
    withPlainFs(() => fs.renameSync(staging, asarPath))
    const liveStat = withPlainFs(() => fs.statSync(asarPath))
    const sameFile = liveStat.ino === stagingStat.ino && liveStat.dev === stagingStat.dev && liveStat.size === stagingStat.size
    const mainMatches = readAsarEntry(asarPath, MAIN_PATH).equals(patchedBytes)
    const digestMatches = sameFile || stagingDigest === null ? true : fileDigest(asarPath) === stagingDigest
    if (!sameFile || !mainMatches || !digestMatches) {
      const rolledBack = _tryRollbackFromBackup(asarPath, backupPath)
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
  return { patchedBytes: patchedBytes.length, originalBytes: Buffer.byteLength(current, 'utf8') }
}

/**
 * Replace the live archive with a pristine backup.
 * @param {object} options - revert inputs.
 * @param {string} options.asarPath - live application archive.
 * @param {string} options.backupPath - pristine archive to restore.
 * @param {string} [options.tempDirectory] - unused, kept for caller compatibility.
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

    // Rotated copies are only useful until the next one; keeping every version
    // would leave one ~245 MB file per DSH release.
    const prefix = `${path.basename(backupPath)}.v`
    for (const name of fs.readdirSync(path.dirname(backupPath))) {
      if (!name.startsWith(prefix)) continue
      const candidate = path.join(path.dirname(backupPath), name)
      if (candidate === rotatedTo) continue
      try {
        fs.rmSync(candidate, { force: true })
      } catch {}
    }
    return { created: true, rotatedTo }
  })
}
