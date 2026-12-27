/**
 * Read-only inspection of the desktop window-memory patch and its saved geometry.
 *
 * The patch lives in the Electron main process (`lib/main.js` inside
 * `app.asar`), because only the main process creates a BrowserWindow. This module
 * never writes to the application bundle; it reports what is installed so the
 * plugin row, the settings switch, and the agent can tell whether the next launch
 * will restore the window size.
 */

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { readAsarHeader, readJsonFrom, readMultipleEntriesFrom, withPlainFs } from './asar.js'
import { MARKER, PATCH_VERSION } from './region.js'
import { BACKUP_SUFFIX, detectInstalledPatchVersion, diagnosePatchability } from './patch.js'

/** Default install location of the desktop application bundle. */
const DEFAULT_APP_PATH = '/Applications/DeepSeek Harness.app'

/** Monotonic anchor for when this host module loaded (avoids sleep/wake uptime drift). */
const HOST_STARTED_AT = Date.now()

const PLUGIN_VERSION = (() => {
  try {
    const require = createRequire(import.meta.url)
    const pkg = require('../package.json')
    return typeof pkg?.version === 'string' ? pkg.version : ''
  } catch {
    return ''
  }
})()

const ANCHOR_LABELS = {
  electronImport: 'electron 导入',
  createWindow: 'createWindow 函数',
  browserWindow: 'BrowserWindow 构造',
  dimensions: '默认宽高字面量',
  returnWindow: 'return window 语句',
}

/**
 * @param {string} file - Info.plist path.
 * @param {string} key - string key to read.
 * @returns {string | undefined} value, when the plist is XML and carries the key.
 */
function readPlistString(file, key) {
  try {
    const xml = fs.readFileSync(file, 'utf8')
    const match = xml.match(new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`))
    return match?.[1]
  } catch {
    return undefined
  }
}

/**
 * Resolve the desktop application bundle and its archive.
 * @param {string | undefined} configured - configured bundle path, when the user set one.
 * @param {string} execPath - `process.execPath` of the Host process.
 * @returns {{ bundle: string, asar: string, infoPlist: string } | undefined} located bundle.
 */
function locateAppBundle(configured, execPath, defaultPath = DEFAULT_APP_PATH) {
  const candidates = []
  if (typeof configured === 'string' && configured.trim() !== '') candidates.push(configured.trim())
  if (typeof execPath === 'string' && execPath.includes('.app/Contents/MacOS/')) {
    candidates.push(path.resolve(execPath, '../../..'))
  }
  if (typeof defaultPath === 'string' && defaultPath !== '') candidates.push(defaultPath)
  const seen = new Set()
  for (const bundle of candidates) {
    if (seen.has(bundle)) continue
    seen.add(bundle)
    const asar = path.join(bundle, 'Contents', 'Resources', 'app.asar')
    try {
      if (!withPlainFs(() => fs.statSync(asar).isFile())) continue
      return { bundle, asar, infoPlist: path.join(bundle, 'Contents', 'Info.plist') }
    } catch {}
  }
  return undefined
}

/**
 * @param {number} value - candidate dimension.
 * @returns {number | undefined} rounded integer, for finite numbers only.
 */
function dimension(value) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : undefined
}

/**
 * Read the geometry the patch saved on the last quit.
 * @param {string} userData - Electron userData directory.
 * @returns {{ saved: object | undefined, file: string, log: string, lastRestore: string | undefined }} saved facts and paths.
 */
function readSavedGeometry(userData) {
  const directory = path.join(userData, 'desktop')
  const file = path.join(directory, 'window-state.json')
  const log = path.join(directory, 'window-state.log')
  let saved
  let profiles = []
  try {
    const stat = fs.statSync(file)
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (doc?.profiles && typeof doc.profiles === 'object' && !Array.isArray(doc.profiles)) {
      for (const [key, entry] of Object.entries(doc.profiles)) {
        if (key === '' || !entry || typeof entry !== 'object') continue
        const pw = dimension(entry?.bounds?.width)
        const ph = dimension(entry?.bounds?.height)
        if (pw === undefined || ph === undefined) continue
        profiles.push({
          key,
          width: pw,
          height: ph,
          x: dimension(entry?.bounds?.x) ?? null,
          y: dimension(entry?.bounds?.y) ?? null,
          maximized: entry?.maximized === true,
          updatedAt: typeof entry?.updatedAt === 'number' && Number.isFinite(entry.updatedAt) ? entry.updatedAt : null,
        })
      }
      profiles.sort((a, b) => {
        if (a.updatedAt === b.updatedAt) return 0
        if (a.updatedAt === null) return 1
        if (b.updatedAt === null) return -1
        return b.updatedAt - a.updatedAt
      })
      profiles = profiles.slice(0, 8)
    }
    const width = dimension(doc?.bounds?.width)
    const height = dimension(doc?.bounds?.height)
    if (width !== undefined && height !== undefined) {
      saved = {
        width,
        height,
        x: dimension(doc?.bounds?.x),
        y: dimension(doc?.bounds?.y),
        maximized: doc?.maximized === true,
        atMs: Math.round(stat.mtimeMs),
        at: new Date(stat.mtimeMs).toLocaleString('zh-CN'),
      }
    }
  } catch {}
  const profileCount = profiles.length
  let lastRestore
  try {
    const stat = fs.statSync(log)
    const length = Math.min(stat.size, 8192)
    const fd = fs.openSync(log, 'r')
    try {
      const buffer = Buffer.alloc(length)
      fs.readSync(fd, buffer, 0, length, Math.max(0, stat.size - length))
      const lines = buffer.toString('utf8').split('\n').filter(line => line.includes('restore:'))
      lastRestore = lines.at(-1)?.slice(0, 220)
    } finally {
      fs.closeSync(fd)
    }
  } catch {}
  return { saved, profileCount, profiles, file, log, lastRestore }
}

const MAX_CACHE_ENTRIES = 16
/** Combined archive inspection results, keyed by path and invalidated by stat. */
const archiveInspectCache = new Map()
/** Cached package versions read from backup archives, invalidated by stat. */
const backupVersionCache = new Map()

function cacheSet(map, key, value) {
  if (map.size >= MAX_CACHE_ENTRIES && !map.has(key)) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
  map.set(key, value)
}

function archiveCacheKey(stat) {
  return `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.ino}:${stat.dev}`
}

/**
 * Parse and inspect one archive once per size/mtime/ctime/inode tuple: extracts
 * both the Electron `userData` directory and the main-process patch facts from
 * a single header parse.
 * @param {string} asarPath - application archive.
 * @returns {{ userData: string | undefined, regionCount: number, missingAnchors: string[], missingAnchorKeys: string[], mainHash: string, asarMtimeMs: number }} facts.
 */
function inspectArchive(asarPath) {
  const stat = withPlainFs(() => fs.statSync(asarPath, { bigint: true }))
  const cacheKey = archiveCacheKey(stat)
  const cached = archiveInspectCache.get(asarPath)
  if (cached !== undefined && cached.key === cacheKey) return cached.value

  const layout = readAsarHeader(asarPath)
  const entries = readMultipleEntriesFrom(asarPath, layout, ['/package.json', '/lib/main.js'])
  let pkgName
  try {
    pkgName = JSON.parse(entries.get('/package.json').toString('utf8'))?.name
  } catch {}
  const userData = typeof pkgName === 'string' && pkgName !== ''
    ? path.join(os.homedir(), 'Library', 'Application Support', pkgName)
    : undefined

  const text = entries.get('/lib/main.js').toString('utf8')
  const regionCount = text.split(MARKER).length - 1
  const installedPatchVersion = detectInstalledPatchVersion(text)
  const diagnosis = diagnosePatchability(text)
  const missingAnchorKeys = diagnosis.missingAnchorKeys ?? diagnosis.missing ?? []
  const missingAnchors = missingAnchorKeys.map(key => ANCHOR_LABELS[key] ?? key)

  const value = {
    userData,
    regionCount,
    installedPatchVersion,
    missingAnchors,
    missingAnchorKeys,
    mainHash: createHash('sha256').update(text).digest('hex'),
    asarMtimeMs: Number(stat.mtimeMs),
  }
  cacheSet(archiveInspectCache, asarPath, { key: cacheKey, value })
  return value
}

/**
 * Read the package version inside a backup archive, cached by stat.
 * @param {string} backupPath - backup archive path.
 * @returns {string | undefined} bundled version string.
 */
function readBackupPackageVersion(backupPath) {
  try {
    const stat = withPlainFs(() => fs.statSync(backupPath, { bigint: true }))
    if (!stat.isFile()) return undefined
    const key = archiveCacheKey(stat)
    const cached = backupVersionCache.get(backupPath)
    if (cached !== undefined && cached.key === key) return cached.version
    const pkg = readJsonFrom(backupPath, readAsarHeader(backupPath), '/package.json')
    const version = typeof pkg?.version === 'string' && pkg.version !== '' ? pkg.version : undefined
    cacheSet(backupVersionCache, backupPath, { key, version })
    return version
  } catch {
    return undefined
  }
}

/**
 * @param {number} regionCount - patch region occurrences in `lib/main.js`.
 * @param {string[]} missingAnchorKeys - anchors the patch needs that are absent.
 * @returns {'enabled' | 'absent' | 'unpatchable'} state.
 */
function classify(regionCount, missingAnchorKeys) {
  if (regionCount === 1 && missingAnchorKeys.length === 0) return 'enabled'
  if (regionCount === 0 && missingAnchorKeys.length === 0) return 'absent'
  return 'unpatchable'
}

/**
 * Read the version recorded inside a backup archive, when it matches the
 * running app version.
 * @param {string} backupPath - `app.asar.window-keeper.bak` path.
 * @param {string} appVersion - version of the running application.
 * @returns {string | undefined} matching version, or undefined.
 */
export function backupVersionFor(backupPath, appVersion) {
  const version = readBackupPackageVersion(backupPath)
  return version === appVersion ? version : undefined
}

/**
 * Summarize the backup this plugin owns, when it still belongs to this release.
 * @param {object} state - persisted plugin state.
 * @param {string} version - running application version.
 * @param {string} asarPath - live archive path.
 * @returns {{ text: string, structured: { kind: 'none' | 'current' | 'old' | 'unknown', version: string | null } }} description.
 */
function describeBackup(state, version, asarPath) {
  const candidate = typeof state.backupPath === 'string' && state.backupPath !== ''
    ? state.backupPath
    : `${asarPath}${BACKUP_SUFFIX}`
  const exists = withPlainFs(() => {
    try {
      return fs.statSync(candidate).isFile()
    } catch {
      return false
    }
  })
  if (!exists) return { text: '无', structured: { kind: 'none', version: null } }
  // The state file can be lost (new profile, renamed package); the backup itself
  // still knows which release it came from through its bundled package.json.
  const backupVersion = state.backupVersion ?? readBackupPackageVersion(candidate) ?? undefined
  if (backupVersion === undefined) return { text: '官方备份', structured: { kind: 'unknown', version: null } }
  if (backupVersion === version) {
    return { text: `官方备份 · ${version}`, structured: { kind: 'current', version } }
  }
  return { text: `旧版本备份 · ${backupVersion}`, structured: { kind: 'old', version: backupVersion } }
}

/**
 * Read the complete window-memory status.
 * @param {object} options - inspection inputs.
 * @param {string | undefined} options.appPath - configured bundle path.
 * @param {string} options.execPath - `process.execPath` of the Host process.
 * @param {object} options.state - persisted plugin state.
 * @param {number} [options.hostStartedAt] - override start epoch (for tests).
 * @returns {object} status report (plus `structured` metadata for client localization).
 */
export function inspectWindowKeeper({
  appPath,
  execPath,
  state,
  hostStartedAt = HOST_STARTED_AT,
  defaultAppPath = DEFAULT_APP_PATH,
}) {
  const located = locateAppBundle(appPath, execPath, defaultAppPath)
  if (located === undefined) {
    return {
      state: 'not-found',
      summary: '未找到 DeepSeek Harness 桌面应用包，当前环境可能是 Web 或源码运行。',
      appVersion: '',
      appPath: '',
      regionCount: 0,
      pendingRestart: false,
      savedBounds: '无',
      savedMaximized: '未知',
      savedAt: '无',
      lastRestore: '无',
      backup: '无',
      notes: '仅在 DeepSeek Harness 桌面版（Electron）中可用。',
      structured: {
        state: 'not-found',
        pluginVersion: PLUGIN_VERSION,
        appVersion: '',
        pendingRestart: false,
        covered: false,
        appliedVersion: null,
        regionCount: 0,
        installedPatchVersion: 0,
        latestPatchVersion: PATCH_VERSION,
        patchOutdated: false,
        profileCount: 0,
        profiles: [],
        stateFilePath: null,
        missingAnchorKeys: [],
        saved: null,
        lastRestore: null,
        backup: { kind: 'none', version: null },
        mainHash: '',
      },
    }
  }
  const version = readPlistString(located.infoPlist, 'CFBundleShortVersionString') ?? ''
  const { userData, regionCount, installedPatchVersion, missingAnchors, missingAnchorKeys, mainHash, asarMtimeMs } = inspectArchive(located.asar)
  const geometry = userData === undefined
    ? { saved: undefined, profileCount: 0, profiles: [], file: '', log: '', lastRestore: undefined }
    : readSavedGeometry(userData)
  const base = classify(regionCount, missingAnchorKeys)
  const patchOutdated = base === 'enabled' && installedPatchVersion < PATCH_VERSION
  const appliedAtMs = Date.parse(typeof state.appliedAt === 'string' ? state.appliedAt : '')
  // A recorded apply that happened after this process started is the honest
  // signal; the archive mtime only covers state written by another profile.
  const pendingRestart = base === 'enabled' && (Number.isFinite(appliedAtMs)
    ? appliedAtMs > hostStartedAt + 1500
    : asarMtimeMs > hostStartedAt + 1500)
  const saved = geometry.saved
  const covered = base === 'absent' && typeof state.appliedAt === 'string' && state.appliedAt !== ''

  let savedBounds = '暂无存档'
  if (saved !== undefined) {
    const position = saved.x === undefined || saved.y === undefined ? '' : ` @ (${saved.x}, ${saved.y})`
    savedBounds = `${saved.width}×${saved.height}${position}`
  }

  let summary
  let notes
  if (base === 'enabled') {
    summary = pendingRestart
      ? '已启用，需重启生效：补丁刚写入应用包，当前进程仍在用旧代码。'
      : patchOutdated
        ? `已启用（有新版补丁 v${PATCH_VERSION} 可升级）：当前为 v${installedPatchVersion}，点击「更新补丁」即可平滑升级。`
        : '已启用：下次启动会恢复上次关闭时的窗口大小。'
    notes = saved === undefined ? '补丁已就位，但还没有存档；正常退出一次后会生成。' : ''
  } else if (base === 'absent') {
    summary = covered
      ? state.appliedVersion === version
        ? `未启用：当前 ${version} 的 app.asar 没有补丁（上次应用于同一版本，可能被手工还原）。`
        : `未启用：当前 ${version} 覆盖了补丁（上次应用于 ${state.appliedVersion}）。`
      : '未启用：补丁尚未安装到当前应用版本。'
    notes = '打开「重新启用」开关即可打补丁；应用后需要 ⌘Q 重启。'
  } else {
    summary = '无法自动适配：主进程结构不符合补丁锚点，需要人工核对。'
    notes = missingAnchors.length > 0
      ? `缺少锚点：${missingAnchors.join('、')}。`
      : `注入区出现 ${regionCount} 处（应为 1 处），可能重复打补丁。`
  }
  notes = notes !== '' ? `${notes} main.js 指纹 ${mainHash.slice(0, 12)}…` : `main.js 指纹 ${mainHash.slice(0, 12)}…`

  const backupInfo = describeBackup(state, version, located.asar)

  return {
    state: base,
    summary,
    appVersion: version,
    appPath: located.bundle,
    regionCount,
    pendingRestart,
    savedBounds,
    savedMaximized: saved === undefined ? '未知' : saved.maximized ? '是' : '否',
    savedAt: saved?.at ?? '无',
    lastRestore: geometry.lastRestore ?? '无',
    backup: backupInfo.text,
    notes,
    structured: {
      state: base,
      pluginVersion: PLUGIN_VERSION,
      appVersion: version,
      pendingRestart,
      covered,
      appliedVersion: typeof state.appliedVersion === 'string' && state.appliedVersion !== '' ? state.appliedVersion : null,
      regionCount,
      installedPatchVersion,
      latestPatchVersion: PATCH_VERSION,
      patchOutdated,
      profileCount: geometry.profileCount ?? 0,
      profiles: geometry.profiles ?? [],
      stateFilePath: geometry.file !== '' ? geometry.file : null,
      missingAnchorKeys,
      saved: saved === undefined
        ? null
        : {
          width: saved.width,
          height: saved.height,
          x: saved.x ?? null,
          y: saved.y ?? null,
          maximized: saved.maximized,
          atMs: saved.atMs,
        },
      lastRestore: geometry.lastRestore ?? null,
      backup: backupInfo.structured,
      mainHash: mainHash.slice(0, 12),
    },
  }
}
