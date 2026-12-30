/**
 * JavaScript lexical scanner and source-level patcher for Electron's `lib/main.js`.
 *
 * Pure string transformations with no filesystem or ASAR I/O, so it can be
 * tested and reasoned about independently of archive operations.
 */

import { EPILOGUE, MARKER, PROLOGUE, REGION } from './region.js'

const ELECTRON_IMPORT_RE = /import\s*\{([^}]*)\}\s*from\s*(["'])electron\2\s*(;?)/g
const CREATE_WINDOW_RE = /function\s+createWindow\s*\(/
const BROWSER_WINDOW_RE = /new\s+BrowserWindow\s*\(\s*\{/
const RETURN_WINDOW_RE = /\breturn\s+window\s*;/g
const PATCH_VERSION_RE = /\bWINDOW_STATE_PATCH_VERSION\s*=\s*(\d+)\s*;/

const REGEX_PREFIX_KEYWORDS = new Set([
  'return', 'case', 'throw', 'in', 'of', 'typeof', 'void',
  'delete', 'new', 'else', 'do', 'yield', 'await',
])
const REGEX_PREFIX_CHARS = new Set([
  '=', '(', '[', '{', ',', ';', ':', '?', '!', '~', '&', '|', '^', '<', '>', '*', '%',
])

export class PatchError extends Error {
  constructor(message, code = null, params = null) {
    super(message)
    this.code = code
    this.params = params
  }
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
 * Extract the `BrowserWindow({ ... })` options span and top-level width/height literals.
 * @param {string} body - `createWindow` function body text.
 * @returns {{ optionsOpen: number, optionsClose: number, optionsInner: string, dims: { width: object, height: object } | null } | null}
 */
function extractBrowserWindowDims(body) {
  const call = BROWSER_WINDOW_RE.exec(body)
  if (call === null) return null
  const optionsOpen = body.indexOf('{', call.index)
  const optionsClose = matchBrace(body, optionsOpen) - 1
  const optionsInner = body.slice(optionsOpen + 1, optionsClose)
  return {
    optionsOpen,
    optionsClose,
    optionsInner,
    dims: findTopLevelDimensions(optionsInner),
  }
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
    let extracted
    try {
      extracted = extractBrowserWindowDims(body)
    } catch {
      extracted = undefined
    }
    if (extracted === null || extracted === undefined) {
      missing.push('browserWindow')
    } else if (source.includes(MARKER)) {
      if (!/const WINDOW_STATE_DEFAULT_WIDTH = \d+;/.test(source)
        || !/const WINDOW_STATE_DEFAULT_HEIGHT = \d+;/.test(source)
        || !body.includes('windowStatePath')) {
        missing.push('dimensions')
      }
    } else if (extracted.dims === null) {
      missing.push('dimensions')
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
  const extracted = extractBrowserWindowDims(source.slice(bodyStart, bodyEnd))
  if (extracted === null) throw new PatchError('createWindow 里没有 BrowserWindow 字面量参数')
  if (extracted.dims === null) throw new PatchError('BrowserWindow 参数里没有 `width: N` 与 `height: N` 字面量')
  return { width: extracted.dims.width.value, height: extracted.dims.height.value }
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

  const extracted = extractBrowserWindowDims(body)
  if (extracted === null) throw new PatchError('createWindow 里没有 BrowserWindow 字面量参数')
  if (extracted.dims === null) throw new PatchError('BrowserWindow 参数里没有 `width: N` 与 `height: N` 字面量')
  const { optionsOpen, optionsClose, optionsInner, dims } = extracted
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
 * Detect the installed window-state patch version in `lib/main.js`.
 * @param {string} source - `lib/main.js` text.
 * @returns {number} `0` when unpatched, `1` for legacy v1 patches without a version constant, or the numeric patch version.
 */
export function detectInstalledPatchVersion(source) {
  if (typeof source !== 'string' || !source.includes(MARKER)) return 0
  const match = PATCH_VERSION_RE.exec(source)
  if (match === null) return 1
  const version = Number.parseInt(match[1], 10)
  return Number.isFinite(version) && version > 0 ? version : 1
}
