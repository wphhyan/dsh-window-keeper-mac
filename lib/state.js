/**
 * Plugin-owned bookkeeping, kept outside the application bundle and outside the
 * profile's configuration so a reinstall or an upgrade cannot lose the backup
 * provenance.
 */

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

/** Current state document version. */
const STATE_VERSION = 1

/** Directory holding this plugin's own data. */
const DATA_DIRECTORY = 'dsh-window-keeper-mac'

/**
 * Resolve the plugin data directory inside the running profile.
 * @returns {string} absolute directory path.
 */
export function pluginDataDirectory() {
  const fromEnvironment = process.env.DSH_PROFILE_DIR
  if (typeof fromEnvironment === 'string' && fromEnvironment !== '') {
    return path.join(fromEnvironment, 'plugin-data', DATA_DIRECTORY)
  }
  // The desktop host child receives no profile variable; its working directory
  // is the profile root, so prefer it when it carries profile markers.
  const cwd = process.cwd()
  const looksLikeProfile = fs.existsSync(path.join(cwd, 'cordis.patch.yml'))
    || fs.existsSync(path.join(cwd, 'cordis.yml'))
  const base = looksLikeProfile ? cwd : path.join(os.homedir(), '.dsh')
  return path.join(base, 'plugin-data', DATA_DIRECTORY)
}

/**
 * @returns {string} absolute state document path.
 */
export function statePath() {
  return path.join(pluginDataDirectory(), 'state.json')
}

/**
 * Read the state document, tolerating absence and corruption.
 * Cached by file stat fingerprint so repeated calls within one refresh stay free.
 * @returns {object} state with defaults filled in.
 */
let cachedPath = null
let cachedStatKey = null
let cachedState = null

function statKeyFor(filePath) {
  const stat = fs.statSync(filePath, { bigint: true })
  return `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.ino}:${stat.dev}`
}

export function readState() {
  const empty = {
    version: STATE_VERSION,
    appliedAt: null,
    appliedVersion: null,
    backupPath: null,
    backupVersion: null,
    baselineReceipt: null,
    lastMessage: null,
    lastMessageAt: null,
    lastMessageState: null,
    lastAction: null,
  }
  const target = statePath()
  try {
    const key = statKeyFor(target)
    if (cachedPath === target && cachedStatKey === key && cachedState !== null) {
      return { ...cachedState }
    }
    const parsed = JSON.parse(fs.readFileSync(target, 'utf8'))
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      cachedPath = null
      cachedStatKey = null
      cachedState = null
      return empty
    }
    const state = { ...empty }
    for (const key of Object.keys(empty)) {
      if (key in parsed) state[key] = parsed[key]
    }
    cachedPath = target
    cachedStatKey = key
    cachedState = state
    return { ...state }
  } catch {
    cachedPath = null
    cachedStatKey = null
    cachedState = null
    return empty
  }
}

/**
 * Persist a state patch atomically.
 * @param {object} patch - fields to merge.
 * @param {object} [options] - persistence options (`onError`).
 * @returns {object} the stored state.
 */
export function writeState(patch, options = {}) {
  const next = { ...readState(), ...patch, version: STATE_VERSION }
  const target = statePath()
  const temporary = `${target}.${process.pid}.${Date.now().toString(36)}.tmp`
  try {
    fs.mkdirSync(pluginDataDirectory(), { recursive: true })
    fs.writeFileSync(temporary, `${JSON.stringify(next, undefined, 2)}\n`)
    fs.renameSync(temporary, target)
    cachedPath = target
    cachedStatKey = statKeyFor(target)
    cachedState = next
  } catch (error) {
    try { fs.rmSync(temporary, { force: true }) } catch {}
    cachedPath = null
    cachedStatKey = null
    cachedState = null
    options.onError?.(error)
  }
  return { ...next }
}
