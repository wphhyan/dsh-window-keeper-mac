/**
 * Unit tests for lib/state.js and lib/status.js.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildArchive, PRISTINE_MAIN, UNPATCHABLE_MAIN } from './synthetic-asar.mjs'
import { installIntoArchive, prepareBackup } from '../lib/patch.js'
import { pluginDataDirectory, readState, statePath, writeState } from '../lib/state.js'
import { inspectWindowKeeper } from '../lib/status.js'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'window-keeper-status-test-'))
const prevProfileDir = process.env.DSH_PROFILE_DIR
const prevHome = process.env.HOME
const fakeHome = path.join(root, 'home')
const fakeProfile = path.join(root, 'profile')
fs.mkdirSync(fakeHome, { recursive: true })
fs.mkdirSync(fakeProfile, { recursive: true })
process.env.DSH_PROFILE_DIR = fakeProfile
process.env.HOME = fakeHome

let checks = 0
function pass() {
  checks += 1
}

function makeFakeBundle(name, mainSource, version = '0.3.0-rc.1', appPkgName = '@test/dsh-status-fixture') {
  const bundle = path.join(root, `${name}.app`)
  const contents = path.join(bundle, 'Contents')
  const resources = path.join(contents, 'Resources')
  const macos = path.join(contents, 'MacOS')
  fs.mkdirSync(resources, { recursive: true })
  fs.mkdirSync(macos, { recursive: true })
  const infoPlist = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>CFBundleShortVersionString</key><string>${version}</string>
</dict></plist>`
  fs.writeFileSync(path.join(contents, 'Info.plist'), infoPlist)
  const asar = path.join(resources, 'app.asar')
  buildArchive(asar, {
    '/package.json': JSON.stringify({ name: appPkgName, version }),
    '/lib/main.js': mainSource,
    '/lib/preload-app.cjs': '// preload\n',
  })
  return { bundle, asar, execPath: path.join(macos, 'DeepSeek Harness'), appPkgName }
}

try {
  // 1. readState / writeState round-trip & corrupt JSON recovery
  assert.equal(pluginDataDirectory(), path.join(fakeProfile, 'plugin-data', 'dsh-window-keeper-mac'))
  const initial = readState()
  assert.equal(initial.version, 1)
  assert.equal(initial.lastAction, null)

  writeState({
    appliedVersion: '0.3.0-rc.1',
    baselineReceipt: { backup: '100:1:1:1:1', live: '120:2:2:2:1' },
    lastAction: { code: 'apply_ok', params: { version: '0.3.0-rc.1' } },
  })
  const loaded = readState()
  assert.equal(loaded.appliedVersion, '0.3.0-rc.1')
  assert.deepEqual(loaded.baselineReceipt, { backup: '100:1:1:1:1', live: '120:2:2:2:1' })
  assert.deepEqual(loaded.lastAction, { code: 'apply_ok', params: { version: '0.3.0-rc.1' } })

  // External rewrite invalidates stat-keyed cache
  fs.writeFileSync(statePath(), JSON.stringify({ version: 1, appliedVersion: '0.4.0-rc.2' }))
  assert.equal(readState().appliedVersion, '0.4.0-rc.2', 'external write invalidates readState cache')

  fs.writeFileSync(statePath(), '{corrupt json')
  assert.equal(readState().appliedVersion, null, 'corrupt state.json falls back cleanly')

  let sawError = null
  const blockedDir = path.join(fakeProfile, 'plugin-data')
  fs.rmSync(blockedDir, { recursive: true, force: true })
  fs.writeFileSync(blockedDir, 'not-a-dir')
  writeState({ appliedVersion: 'x' }, { onError: err => { sawError = err } })
  assert.ok(sawError instanceof Error, 'writeState surfaces write errors through onError')
  fs.rmSync(blockedDir, { force: true })
  pass()

  // 2. inspectWindowKeeper: not-found
  const notFound = inspectWindowKeeper({
    appPath: path.join(root, 'missing.app'),
    execPath: '/usr/local/bin/node',
    state: readState(),
    defaultAppPath: path.join(root, 'missing-default.app'),
  })
  assert.equal(notFound.state, 'not-found')
  assert.equal(notFound.structured.state, 'not-found')
  pass()

  // 3. inspectWindowKeeper: absent (fresh + upgrade-covered + same-version-covered)
  const absentApp = makeFakeBundle('absent', PRISTINE_MAIN, '0.3.0-rc.1')
  const fresh = inspectWindowKeeper({
    appPath: absentApp.bundle,
    execPath: absentApp.execPath,
    state: { appliedAt: null, appliedVersion: null },
  })
  assert.equal(fresh.state, 'absent')
  assert.equal(fresh.structured.covered, false)
  assert.match(fresh.summary, /尚未安装/)

  const upgraded = inspectWindowKeeper({
    appPath: absentApp.bundle,
    execPath: absentApp.execPath,
    state: { appliedAt: new Date().toISOString(), appliedVersion: '0.2.2-rc.5' },
  })
  assert.equal(upgraded.state, 'absent')
  assert.equal(upgraded.structured.covered, true)
  assert.match(upgraded.summary, /覆盖了补丁/)

  const revertedManually = inspectWindowKeeper({
    appPath: absentApp.bundle,
    execPath: absentApp.execPath,
    state: { appliedAt: new Date().toISOString(), appliedVersion: '0.3.0-rc.1' },
  })
  assert.match(revertedManually.summary, /可能被手工还原/)
  pass()

  // 4. inspectWindowKeeper: enabled + pendingRestart + saved geometry + backup
  const enabledApp = makeFakeBundle('enabled', PRISTINE_MAIN, '0.3.0-rc.1', '@test/dsh-enabled-geom')
  const backupPath = `${enabledApp.asar}.window-keeper.bak`
  prepareBackup({ asarPath: enabledApp.asar, backupPath, version: '0.3.0-rc.1', previousVersion: null })
  installIntoArchive({ asarPath: enabledApp.asar, backupPath, tempDirectory: path.join(root, 'tmp') })

  const desktopDir = path.join(fakeHome, 'Library', 'Application Support', enabledApp.appPkgName, 'desktop')
  fs.mkdirSync(desktopDir, { recursive: true })
  fs.writeFileSync(
    path.join(desktopDir, 'window-state.json'),
    JSON.stringify({ version: 1, bounds: { x: 100, y: 120, width: 1600, height: 1000 }, maximized: false }),
  )
  fs.writeFileSync(
    path.join(desktopDir, 'window-state.log'),
    '2026-12-13T06:00:00.000Z restore: {"x":100,"y":120,"width":1600,"height":1000,"maximized":false}\n',
  )

  const now = Date.now()
  const enabledPending = inspectWindowKeeper({
    appPath: enabledApp.bundle,
    execPath: enabledApp.execPath,
    state: { appliedAt: new Date(now + 5000).toISOString(), appliedVersion: '0.3.0-rc.1', backupPath, backupVersion: '0.3.0-rc.1' },
    hostStartedAt: now,
  })
  assert.equal(enabledPending.state, 'enabled')
  assert.equal(enabledPending.pendingRestart, true)
  assert.equal(enabledPending.savedBounds, '1600×1000 @ (100, 120)')
  assert.equal(enabledPending.backup, '官方备份 · 0.3.0-rc.1')
  assert.equal(enabledPending.structured.saved.width, 1600)
  assert.equal(enabledPending.structured.backup.kind, 'current')

  const enabledActive = inspectWindowKeeper({
    appPath: enabledApp.bundle,
    execPath: enabledApp.execPath,
    state: { appliedAt: new Date(now - 60_000).toISOString(), appliedVersion: '0.3.0-rc.1', backupPath, backupVersion: '0.3.0-rc.1' },
    hostStartedAt: now,
  })
  assert.equal(enabledActive.pendingRestart, false)
  pass()

  // 5. inspectWindowKeeper: unpatchable (missing anchors)
  const unpatchableApp = makeFakeBundle('unpatchable', UNPATCHABLE_MAIN, '0.4.0')
  const bad = inspectWindowKeeper({
    appPath: unpatchableApp.bundle,
    execPath: unpatchableApp.execPath,
    state: {},
  })
  assert.equal(bad.structured.pluginVersion, JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version)
  assert.equal(bad.state, 'unpatchable')
  assert.equal(bad.structured.missingAnchorKeys.includes('createWindow'), true)
  assert.match(bad.notes, /缺少锚点/)
  pass()

  // 6. inspectWindowKeeper exposes sorted multi-display profiles list
  const multiApp = makeFakeBundle('multiprofile', PRISTINE_MAIN, '0.4.0-rc.1', '@test/dsh-multiprofile')
  const multiDesktopDir = path.join(fakeHome, 'Library', 'Application Support', multiApp.appPkgName, 'desktop')
  fs.mkdirSync(multiDesktopDir, { recursive: true })
  fs.writeFileSync(
    path.join(multiDesktopDir, 'window-state.json'),
    JSON.stringify({
      version: 4,
      bounds: { x: 10, y: 20, width: 1440, height: 900 },
      maximized: false,
      profiles: {
        '1512x982@0,0': { bounds: { x: 10, y: 20, width: 1200, height: 800 }, maximized: false, updatedAt: 1000 },
        '1512x982@0,0+3840x2160@1512,0': { bounds: { x: 1700, y: 120, width: 2200, height: 1400 }, maximized: true, updatedAt: 2000 },
      },
    }),
  )
  const multiReport = inspectWindowKeeper({
    appPath: multiApp.bundle,
    execPath: multiApp.execPath,
    state: {},
  })
  assert.equal(multiReport.structured.profileCount, 2)
  assert.deepEqual(
    multiReport.structured.profiles.map(p => ({ key: p.key, width: p.width, height: p.height, maximized: p.maximized })),
    [
      { key: '1512x982@0,0+3840x2160@1512,0', width: 2200, height: 1400, maximized: true },
      { key: '1512x982@0,0', width: 1200, height: 800, maximized: false },
    ],
    'profiles are sorted newest-first by updatedAt',
  )
  pass()

  console.log(`ok: ${checks} status/state checks passed`)
} finally {
  if (prevProfileDir === undefined) delete process.env.DSH_PROFILE_DIR
  else process.env.DSH_PROFILE_DIR = prevProfileDir
  if (prevHome === undefined) delete process.env.HOME
  else process.env.HOME = prevHome
  fs.rmSync(root, { recursive: true, force: true })
}
