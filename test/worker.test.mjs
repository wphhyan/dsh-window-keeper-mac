/**
 * Worker Thread offloading tests for `lib/patch-async.js` and `lib/patch-worker.js`.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildArchive, PRISTINE_MAIN } from './synthetic-asar.mjs'
import { applyBundleAsync, isBaselineForAsync, revertBundleAsync, shutdownWorker, upgradeBundleAsync } from '../lib/patch-async.js'
import { PatchError, detectInstalledPatchVersion } from '../lib/patch.js'
import { readAsarEntry, withPlainFs } from '../lib/asar.js'
import { MARKER, PATCH_VERSION } from '../lib/region.js'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'window-keeper-worker-test-'))
const scratch = path.join(root, 'scratch')
const packageJson = JSON.stringify({ name: '@test/worker-fixture', version: '0.3.0-rc.1' })

let checks = 0
function pass() { checks += 1 }

try {
  // 1. applyBundleAsync + isBaselineForAsync + revertBundleAsync via real Worker Thread
  const asar = path.join(root, 'app.asar')
  const backup = `${asar}.window-keeper.bak`
  buildArchive(asar, {
    '/package.json': packageJson,
    '/lib/main.js': PRISTINE_MAIN,
    '/lib/preload-app.cjs': '// preload\n',
  })

  let timerTicks = 0
  const ticker = setInterval(() => { timerTicks += 1 }, 10)
  const applyRes = await applyBundleAsync({
    asarPath: asar,
    backupPath: backup,
    version: '0.3.0-rc.1',
    previousVersion: null,
    tempDirectory: scratch,
  })
  clearInterval(ticker)
  assert.ok(applyRes.patchedBytes > applyRes.originalBytes)
  assert.ok(applyRes.fileSize > 0)
  assert.ok(timerTicks > 0, 'event loop ticks continued while worker executed')
  assert.equal(readAsarEntry(asar, '/lib/main.js').toString('utf8').split(MARKER).length - 1, 1)
  assert.equal(await isBaselineForAsync(backup, asar), true)

  const revertRes = await revertBundleAsync({ asarPath: asar, backupPath: backup })
  assert.equal(revertRes.baselineOk, true)
  assert.equal(
    withPlainFs(() => fs.readFileSync(asar)).equals(withPlainFs(() => fs.readFileSync(backup))),
    true,
    'worker revert restores exact backup bytes',
  )
  pass()

  // 2. PatchError code & params survive serialization across Worker boundary
  await applyBundleAsync({
    asarPath: asar,
    backupPath: backup,
    version: '0.3.0-rc.1',
    previousVersion: '0.3.0-rc.1',
    tempDirectory: scratch,
  })
  let caughtAlready = null
  try {
    await applyBundleAsync({
      asarPath: asar,
      backupPath: backup,
      version: '0.3.0-rc.1',
      previousVersion: '0.3.0-rc.1',
      tempDirectory: scratch,
    })
  } catch (err) {
    caughtAlready = err
  }
  assert.ok(caughtAlready instanceof PatchError && caughtAlready.code === 'already_patched')
  pass()

  // 3. revertBundleAsync returns baselineOk: false when another entry differs
  const alteredBackup = path.join(root, 'altered.bak')
  buildArchive(alteredBackup, {
    '/package.json': JSON.stringify({ name: '@test/other', version: '0.3.0-rc.1' }),
    '/lib/main.js': PRISTINE_MAIN,
    '/lib/preload-app.cjs': '// preload\n',
  })
  const mismatch = await revertBundleAsync({ asarPath: asar, backupPath: alteredBackup })
  assert.equal(mismatch.baselineOk, false)
  pass()

  // 4. upgradeBundleAsync smoothly upgrades an already-patched archive from backup in Worker Thread
  const upgRes = await upgradeBundleAsync({ asarPath: asar, backupPath: backup, tempDirectory: scratch })
  assert.ok(upgRes.patchedBytes > upgRes.originalBytes)
  assert.equal(detectInstalledPatchVersion(readAsarEntry(asar, '/lib/main.js').toString('utf8')), PATCH_VERSION)
  pass()

  // Deliberately leave warm worker unref'd (no shutdownWorker needed for clean exit)
  void shutdownWorker

  console.log(`ok: ${checks} worker checks passed (${process.versions.electron === undefined ? 'node reader' : 'electron reader'})`)
} finally {
  fs.rmSync(root, { recursive: true, force: true })
}
