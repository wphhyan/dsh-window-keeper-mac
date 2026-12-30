/**
 * Runtime behavior tests for the injected main-process snippet (`lib/region.js`).
 */

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { PATCH_VERSION, REGION, RESET_MARKER_SUFFIX } from '../lib/region.js'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'window-keeper-region-test-'))
const moduleFile = path.join(root, 'region-harness.mjs')

const harnessSource = `
const { screen, app } = globalThis.__wkRegionMocks;
${REGION}
export {
  restoreWindowBounds,
  readWindowState,
  writeWindowState,
  observeWindowState,
  logWindowState,
};
`

fs.writeFileSync(moduleFile, harnessSource, 'utf8')

let displayCalls = 0
let displays = [
  { bounds: { x: 0, y: 0, width: 2560, height: 1440 }, workArea: { x: 0, y: 37, width: 2560, height: 1403 } },
]
const mockApp = new EventEmitter()
globalThis.__wkRegionMocks = {
  screen: {
    getAllDisplays: () => {
      displayCalls += 1
      return displays
    },
  },
  app: mockApp,
}

const {
  restoreWindowBounds,
  readWindowState,
  writeWindowState,
  observeWindowState,
  logWindowState,
} = await import(pathToFileURL(moduleFile).href)

class MockWindow extends EventEmitter {
  constructor(bounds, options = {}) {
    super()
    this._bounds = bounds
    this._maximized = options.maximized === true
    this._fullscreen = options.fullscreen === true
    this._visible = options.visible !== false
    this._destroyed = false
    this.maximizeCalls = 0
  }
  isDestroyed() { return this._destroyed }
  isFullScreen() { return this._fullscreen }
  isVisible() { return this._visible }
  isMaximized() { return this._maximized }
  getNormalBounds() { return { ...this._bounds } }
  getBounds() { return { ...this._bounds } }
  maximize() {
    this.maximizeCalls += 1
    this._maximized = true
  }
}

let checks = 0
function pass() { checks += 1 }

try {
  // 1. restoreWindowBounds: valid, menu-bar clamping, below-min rejection, off-screen fallback
  assert.deepEqual(
    restoreWindowBounds({ x: 100, y: 80, width: 1400, height: 900 }),
    { x: 100, y: 80, width: 1400, height: 900 },
  )
  // Auto-hide menu bar toggled off -> y: 0 gets clamped to workArea.y (37) instead of discarding (x, y)
  assert.deepEqual(
    restoreWindowBounds({ x: 100, y: 0, width: 1400, height: 900 }),
    { x: 100, y: 37, width: 1400, height: 900 },
  )
  assert.equal(restoreWindowBounds({ x: 100, y: 100, width: 400, height: 700 }), undefined)
  // Completely off-screen -> falls back to size-only (platform centers it)
  assert.deepEqual(
    restoreWindowBounds({ x: 5000, y: 100, width: 1200, height: 800 }),
    { width: 1200, height: 800 },
  )
  pass()

  // 2. writeWindowState & readWindowState atomic round-trip + error recovery
  const userData = path.join(root, 'userData')
  const stateFile = path.join(userData, 'desktop', 'window-state.json')
  assert.equal(readWindowState(stateFile), undefined)
  writeWindowState(stateFile, {
    version: 1,
    bounds: { x: 200, y: 120, width: 1600, height: 1000 },
    maximized: true,
  })
  assert.deepEqual(readWindowState(stateFile), {
    x: 200,
    y: 120,
    width: 1600,
    height: 1000,
    maximized: true,
  })
  fs.writeFileSync(stateFile, '{bad-json')
  assert.equal(readWindowState(stateFile), undefined)
  pass()

  // 3. observeWindowState: fullscreen guard, leave-full-screen schedule, hidden show-deferred maximize
  const winFile = path.join(userData, 'desktop', 'observe-state.json')
  const hiddenWin = new MockWindow({ x: 150, y: 150, width: 1500, height: 950 }, { visible: false })
  observeWindowState(hiddenWin, winFile, { x: 150, y: 150, width: 1500, height: 950, maximized: true })
  assert.equal(hiddenWin.maximizeCalls, 0, 'hidden window is not maximized before show')
  hiddenWin._visible = true
  hiddenWin.emit('show')
  assert.equal(hiddenWin.maximizeCalls, 1, 'maximized once shown')

  // Fullscreen resize/close must NOT overwrite normal bounds
  hiddenWin._maximized = false
  hiddenWin._bounds = { x: 150, y: 150, width: 1500, height: 950 }
  hiddenWin.emit('close')
  assert.equal(JSON.parse(fs.readFileSync(winFile, 'utf8')).bounds.width, 1500)

  hiddenWin._fullscreen = true
  hiddenWin._bounds = { x: 0, y: 0, width: 2560, height: 1440 }
  hiddenWin.emit('close')
  assert.equal(JSON.parse(fs.readFileSync(winFile, 'utf8')).bounds.width, 1500, 'fullscreen did not clobber normal width')

  hiddenWin._fullscreen = false
  hiddenWin._bounds = { x: 160, y: 160, width: 1700, height: 1020 }
  hiddenWin.emit('leave-full-screen')
  await new Promise(resolve => setTimeout(resolve, 480))
  assert.equal(JSON.parse(fs.readFileSync(winFile, 'utf8')).bounds.width, 1700, 'leave-full-screen saves normal bounds')
  hiddenWin.emit('closed')
  pass()

  // 4. logWindowState rotates to .1 when > 64 KB
  const logTarget = path.join(userData, 'desktop', 'rotate-state.json')
  const logPath = path.join(userData, 'desktop', 'window-state.log')
  fs.writeFileSync(logPath, 'x'.repeat(65 * 1024))
  logWindowState(logTarget, 'restore: rotated')
  assert.equal(fs.existsSync(`${logPath}.1`), true, 'oversized log rotates to window-state.log.1')
  assert.match(fs.readFileSync(logPath, 'utf8'), /restore: rotated/)
  pass()

  // 5. Multi-display topology profiles stay independent + v1 fallback works
  const multiFile = path.join(userData, 'desktop', 'multi-state.json')
  const laptopOnly = [{ bounds: { x: 0, y: 0, width: 1512, height: 982 }, workArea: { x: 0, y: 25, width: 1512, height: 957 } }]
  const docked4k = [
    { bounds: { x: 0, y: 0, width: 1512, height: 982 }, workArea: { x: 0, y: 25, width: 1512, height: 957 } },
    { bounds: { x: 1512, y: 0, width: 3840, height: 2160 }, workArea: { x: 1512, y: 25, width: 3840, height: 2135 } },
  ]
  displays = laptopOnly
  writeWindowState(multiFile, { bounds: { x: 100, y: 80, width: 1200, height: 800 }, maximized: false })
  displays = docked4k
  writeWindowState(multiFile, { bounds: { x: 1700, y: 120, width: 2200, height: 1400 }, maximized: true })
  // Switch back to laptop-only: should restore 1200x800, not 2200x1400
  displays = laptopOnly
  const restoredLaptop = readWindowState(multiFile)
  assert.deepEqual(restoredLaptop, { x: 100, y: 80, width: 1200, height: 800, maximized: false })
  // Switch back to docked4k: should restore 2200x1400 maximized
  displays = docked4k
  const restoredDocked = readWindowState(multiFile)
  assert.deepEqual(restoredDocked, { x: 1700, y: 120, width: 2200, height: 1400, maximized: true })
  const savedDoc = JSON.parse(fs.readFileSync(multiFile, 'utf8'))
  assert.equal(savedDoc.version, PATCH_VERSION, 'saves current PATCH_VERSION schema')
  assert.equal(Object.keys(savedDoc.profiles).length, 2, 'preserves both display profiles')
  // Legacy v1 file without profiles still restores cleanly
  const legacyFile = path.join(userData, 'desktop', 'legacy-v1.json')
  fs.writeFileSync(legacyFile, JSON.stringify({ version: 1, bounds: { x: 50, y: 50, width: 1100, height: 750 }, maximized: false }))
  displays = laptopOnly
  assert.deepEqual(readWindowState(legacyFile), { x: 50, y: 50, width: 1100, height: 750, maximized: false })
  pass()

  // 6. Reset sentinel blocks close/before-quit/resize saves and is consumed on next readWindowState
  const resetFile = path.join(userData, 'desktop', 'reset-state.json')
  const resetMarker = `${resetFile}${RESET_MARKER_SUFFIX}`
  const resetWin = new MockWindow({ x: 300, y: 200, width: 1440, height: 900 })
  observeWindowState(resetWin, resetFile, undefined)
  resetWin.emit('close')
  assert.equal(fs.existsSync(resetFile), true, 'close writes geometry before reset')
  fs.rmSync(resetFile, { force: true })
  fs.writeFileSync(resetMarker, '2026-12-18T00:00:00.000Z\n')
  resetWin.emit('close')
  mockApp.emit('before-quit')
  assert.equal(fs.existsSync(resetFile), false, 'reset marker blocks close/before-quit re-save')
  assert.equal(fs.existsSync(resetMarker), true, 'reset marker persists until next launch')
  assert.equal(readWindowState(resetFile), undefined, 'next launch skips restore when reset marker exists')
  assert.equal(fs.existsSync(resetMarker), false, 'readWindowState consumes reset marker')
  resetWin.emit('close')
  assert.equal(fs.existsSync(resetFile), true, 'saves resume normally once reset marker is consumed')
  resetWin.emit('closed')
  pass()

  // 7. Patch v5 clamps oversized restored bounds to target display workArea (big -> small display switch)
  assert.equal(PATCH_VERSION, 5, 'PATCH_VERSION bumped to 5')
  const smallLaptop = [{ bounds: { x: 0, y: 0, width: 1440, height: 900 }, workArea: { x: 0, y: 25, width: 1440, height: 875 } }]
  displays = smallLaptop
  assert.deepEqual(
    restoreWindowBounds({ x: 1700, y: 120, width: 2200, height: 1400 }),
    { width: 1440, height: 875 },
    'off-screen 4K bounds fall back to size clamped to small laptop workArea',
  )
  assert.deepEqual(
    restoreWindowBounds({ x: 100, y: 50, width: 2200, height: 1400 }),
    { x: 0, y: 25, width: 1440, height: 875 },
    'overlapping oversized bounds clamp width/height and origin into target workArea',
  )
  assert.deepEqual(
    restoreWindowBounds({ x: 100, y: 50, width: 1200, height: 800 }),
    { x: 100, y: 50, width: 1200, height: 800 },
    'bounds that already fit inside target workArea are preserved verbatim',
  )
  pass()

  // 8. Patch v5 avoids duplicate restoreWindowBounds call & caches profiles across writes
  const perfFile = path.join(userData, 'desktop', 'perf-v5-state.json')
  displays = laptopOnly
  writeWindowState(perfFile, { bounds: { x: 100, y: 80, width: 1200, height: 800 }, maximized: false })
  displayCalls = 0
  const perfRestored = readWindowState(perfFile)
  assert.deepEqual(perfRestored, { x: 100, y: 80, width: 1200, height: 800, maximized: false })
  // 1 call for windowStateDisplayKey() + 1 call for restoreWindowBounds(profile.bounds) = 2 total (was 3 in v4!)
  assert.equal(displayCalls, 2, 'readWindowState invokes getAllDisplays only once for bounds restoration')

  // Overwrite file externally; profilesCache should keep previous known profile on subsequent write until reset
  displays = docked4k
  writeWindowState(perfFile, { bounds: { x: 1700, y: 120, width: 2200, height: 1400 }, maximized: true })
  const perfDoc = JSON.parse(fs.readFileSync(perfFile, 'utf8'))
  assert.equal(Object.keys(perfDoc.profiles).length, 2, 'profilesCache preserved prior profile without re-reading disk')

  // Reset clears profilesCache cleanly
  fs.writeFileSync(`${perfFile}${RESET_MARKER_SUFFIX}`, '2026-12-30T00:00:00.000Z\n')
  assert.equal(readWindowState(perfFile), undefined)
  displays = laptopOnly
  writeWindowState(perfFile, { bounds: { x: 50, y: 50, width: 1100, height: 700 }, maximized: false })
  const postResetDoc = JSON.parse(fs.readFileSync(perfFile, 'utf8'))
  assert.equal(Object.keys(postResetDoc.profiles).length, 1, 'reset invalidated profilesCache cleanly')
  pass()

  console.log(`ok: ${checks} region behavior checks passed`)
} finally {
  delete globalThis.__wkRegionMocks
  fs.rmSync(root, { recursive: true, force: true })
}
