/**
 * Engine tests on synthetic archives: no real DSH installation is touched.
 *
 * Run with plain Node (our reader is used as the fallback) or with
 * `ELECTRON_RUN_AS_NODE=1 <electron> test/patch.test.mjs` to exercise Electron's
 * own asar reader as well.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildArchive, PRISTINE_MAIN, UNPATCHABLE_MAIN } from './synthetic-asar.mjs'
import {
  _tryRollbackFromBackup,
  checkSyntax,
  detectInstalledPatchVersion,
  diagnosePatchability,
  installIntoArchive,
  isBaselineFor,
  PatchError,
  patchSource,
  prepareBackup,
  revertFromBackup,
  upgradeArchive,
} from '../lib/patch.js'
import { detectDefaults } from '../lib/source-patch.js'
import {
  cloneHeaderPath,
  fileStatFingerprint,
  findEntry,
  findEntrySpanFast,
  headersEqualExcept,
  rawHeadersEqualExcept,
  readAsarEntry,
  readAsarHeader,
  readEntriesFast,
  withPlainFs,
} from '../lib/asar.js'
import { backupVersionFor } from '../lib/status.js'
import { MARKER, PATCH_VERSION } from '../lib/region.js'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'window-keeper-test-'))
const scratch = path.join(root, 'scratch')

const packageJson = JSON.stringify({ name: '@test/fixture', version: '0.0.0' })

/**
 * Aim the engine at one freshly built archive.
 * @param {string} mainSource - `lib/main.js` contents.
 * @param {string} name - archive base name.
 * @param {object} [options] - archive layout options + optional file map override.
 * @returns {{ asar: string, backup: string, pristineMain: string }} fixture paths.
 */
function fixture(mainSource, name, options = {}) {
  const asar = path.join(root, `${name}.asar`)
  const backup = `${asar}.window-keeper.bak`
  const files = options.files ?? {
    '/package.json': packageJson,
    '/lib/main.js': mainSource,
    '/lib/preload-app.cjs': '// preload\n',
  }
  buildArchive(asar, files, options)
  return { asar, backup, pristineMain: mainSource }
}

let checks = 0
function pass(label) {
  checks += 1
  void label
}

try {
  // 1. apply → one region, exact engine output, other entries untouched
  const applied = fixture(PRISTINE_MAIN, 'apply')
  prepareBackup({
    asarPath: applied.asar,
    backupPath: applied.backup,
    version: '0.0.0',
    previousVersion: null,
  })
  assert.ok(withPlainFs(() => fs.existsSync(applied.backup)), 'backup was created')

  installIntoArchive({ asarPath: applied.asar, backupPath: applied.backup, tempDirectory: scratch })
  const patched = readAsarEntry(applied.asar, '/lib/main.js').toString('utf8')
  assert.equal(patched.split(MARKER).length - 1, 1, 'exactly one patch region')
  assert.equal(patched, patchSource(applied.pristineMain), 'engine output is stable')
  assert.equal(isBaselineFor(applied.backup, applied.asar), true, 'backup is valid baseline after apply')
  assert.equal(
    readAsarEntry(applied.asar, '/package.json').toString('utf8'),
    packageJson,
    'other entries are untouched',
  )
  pass('apply')

  // 2. revert → byte-identical to the pristine backup
  revertFromBackup({ asarPath: applied.asar, backupPath: applied.backup, tempDirectory: scratch })
  assert.equal(
    withPlainFs(() => fs.readFileSync(applied.asar)).equals(withPlainFs(() => fs.readFileSync(applied.backup))),
    true,
    'revert restores the pristine archive',
  )
  assert.equal(
    readAsarEntry(applied.asar, '/lib/main.js').toString('utf8').includes(MARKER),
    false,
    'revert removes the region',
  )
  pass('revert')

  // 3. an archive without createWindow is refused, and nothing is written
  const unpatchable = fixture(UNPATCHABLE_MAIN, 'unpatchable')
  const before = withPlainFs(() => fs.readFileSync(unpatchable.asar))
  assert.throws(
    () => installIntoArchive({ asarPath: unpatchable.asar, tempDirectory: scratch }),
    /BrowserWindow|createWindow/,
    'unpatchable bundles are refused',
  )
  assert.equal(withPlainFs(() => fs.readFileSync(unpatchable.asar)).equals(before), true, 'refusal leaves the archive intact')
  pass('unpatchable refused')

  // 4. installing into an already patched archive is refused
  const twice = fixture(PRISTINE_MAIN, 'twice')
  installIntoArchive({ asarPath: twice.asar, tempDirectory: scratch })
  assert.throws(
    () => installIntoArchive({ asarPath: twice.asar, tempDirectory: scratch }),
    /已经带有窗口记忆补丁/,
    'a patched archive is not patched twice',
  )
  pass('double patch refused')

  // 5. a backup only counts for the running version — the adoption path relies on it
  const versioned = fixture(PRISTINE_MAIN, 'versioned')
  assert.equal(backupVersionFor(versioned.asar, '0.0.0'), '0.0.0', 'matching backup version is accepted')
  assert.equal(backupVersionFor(versioned.asar, '9.9.9'), undefined, 'a different app version is rejected')
  pass('backup version check')

  // 6. lib/main.js at tail of archive (atTail === true): apply → isBaselineFor → revert
  const tail = fixture(PRISTINE_MAIN, 'tail', {
    files: {
      '/package.json': packageJson,
      '/lib/preload-app.cjs': '// preload before main\n',
      '/lib/main.js': PRISTINE_MAIN,
    },
  })
  prepareBackup({ asarPath: tail.asar, backupPath: tail.backup, version: '0.0.0', previousVersion: null })
  installIntoArchive({ asarPath: tail.asar, backupPath: tail.backup, tempDirectory: scratch })
  assert.equal(isBaselineFor(tail.backup, tail.asar), true, 'tail main.js keeps baseline valid')
  assert.equal(readAsarEntry(tail.asar, '/lib/preload-app.cjs').toString('utf8'), '// preload before main\n')
  revertFromBackup({ asarPath: tail.asar, backupPath: tail.backup })
  assert.equal(
    withPlainFs(() => fs.readFileSync(tail.asar)).equals(withPlainFs(() => fs.readFileSync(tail.backup))),
    true,
    'tail revert is byte-identical',
  )
  pass('atTail main.js apply/baseline/revert')

  // 7. 0-slack archive with integrity (fits verbatim 16-byte prefix) AND without integrity (header growth)
  const zeroSlackIntegrity = fixture(PRISTINE_MAIN, 'zero-slack-integrity', { slack: 0, integrity: true })
  prepareBackup({ asarPath: zeroSlackIntegrity.asar, backupPath: zeroSlackIntegrity.backup, version: '0.0.0', previousVersion: null })
  installIntoArchive({ asarPath: zeroSlackIntegrity.asar, backupPath: zeroSlackIntegrity.backup, tempDirectory: scratch })
  assert.equal(readAsarHeader(zeroSlackIntegrity.asar).dataOffset, readAsarHeader(zeroSlackIntegrity.backup).dataOffset)
  assert.equal(isBaselineFor(zeroSlackIntegrity.backup, zeroSlackIntegrity.asar), true)

  const zeroSlackNoIntegrity = fixture(PRISTINE_MAIN, 'zero-slack-grow', { slack: 0, integrity: false })
  prepareBackup({ asarPath: zeroSlackNoIntegrity.asar, backupPath: zeroSlackNoIntegrity.backup, version: '0.0.0', previousVersion: null })
  installIntoArchive({ asarPath: zeroSlackNoIntegrity.asar, backupPath: zeroSlackNoIntegrity.backup, tempDirectory: scratch })
  assert.equal(readAsarEntry(zeroSlackNoIntegrity.asar, '/lib/main.js').toString('utf8').split(MARKER).length - 1, 1)
  assert.equal(isBaselineFor(zeroSlackNoIntegrity.backup, zeroSlackNoIntegrity.asar), true)
  revertFromBackup({ asarPath: zeroSlackNoIntegrity.asar, backupPath: zeroSlackNoIntegrity.backup })
  assert.equal(
    withPlainFs(() => fs.readFileSync(zeroSlackNoIntegrity.asar)).equals(withPlainFs(() => fs.readFileSync(zeroSlackNoIntegrity.backup))),
    true,
    'zero-slack grown header reverts byte-identically',
  )
  pass('zero-slack with and without integrity')

  // 8. prepareBackup idempotency, version rotation, and .v* pruning
  const rotated = fixture(PRISTINE_MAIN, 'rotate')
  const firstBackup = prepareBackup({ asarPath: rotated.asar, backupPath: rotated.backup, version: '0.1.0', previousVersion: null })
  assert.equal(firstBackup.created, true)
  const idempotent = prepareBackup({ asarPath: rotated.asar, backupPath: rotated.backup, version: '0.1.0', previousVersion: '0.1.0' })
  assert.equal(idempotent.created, false, 'same baseline backup is reused')
  fs.writeFileSync(`${rotated.backup}.v0.0.1`, 'stale')
  const secondBackup = prepareBackup({ asarPath: rotated.asar, backupPath: rotated.backup, version: '0.2.0', previousVersion: '0.1.0' })
  assert.equal(secondBackup.created, true)
  assert.equal(secondBackup.rotatedTo, null)
  assert.equal(secondBackup.prunedCount, 2, 'removes both older and just-rotated .v* backups once new backup succeeds')
  assert.equal(fs.existsSync(`${rotated.backup}.v0.1.0`), false, 'just-rotated backup is cleaned up after replacement succeeds')
  assert.equal(fs.existsSync(`${rotated.backup}.v0.0.1`), false, 'older rotated backups are pruned')
  assert.equal(fs.existsSync(rotated.backup), true, 'new pristine backup remains in place')
  pass('prepareBackup rotation & pruning')

  // 9. patchSource & diagnosePatchability edge cases (regex, nested template, single quotes, custom dims, no trailing comma)
  const trickyMain = `import { BrowserWindow, screen } from 'electron'

function createWindow(preload, show = false, primary = false) {
	const pattern = /\\{["'\`]/g;
	const label = \`win-\${\`inner-\${pattern.source}\`}\`;
	const window = new BrowserWindow({
		show,
		title: label,
		width: 1440,
		height: 900
	});
	return window;
}

export { createWindow };
`
  assert.deepEqual(diagnosePatchability(trickyMain), { ok: true, missing: [] })
  assert.deepEqual(detectDefaults(trickyMain), { width: '1440', height: '900' })
  const patchedTricky = patchSource(trickyMain)
  assert.equal(patchedTricky.split(MARKER).length - 1, 1)
  assert.deepEqual(detectDefaults(patchedTricky), { width: '1440', height: '900' })
  assert.equal((patchedTricky.match(/\bscreen\b/g) || []).length > 0, true)
  assert.equal(patchedTricky.includes("import { BrowserWindow, screen } from 'electron'"), true)

  const missingReturn = `import { BrowserWindow } from "electron";
function createWindow() { new BrowserWindow({ width: 1280, height: 820 }); }
`
  assert.deepEqual(diagnosePatchability(missingReturn), { ok: false, missing: ['returnWindow'] })
  pass('patchSource & diagnosePatchability edge cases')

  // 10. asar header validation & symlink entry handling
  const symlinkArchive = fixture(PRISTINE_MAIN, 'symlink', {
    files: {
      '/package.json': packageJson,
      '/lib/main.js': PRISTINE_MAIN,
      '/lib/alias.js': { link: 'lib/main.js' },
    },
  })
  const symlinkLayout = readAsarHeader(symlinkArchive.asar)
  assert.deepEqual(findEntry(symlinkLayout.header, '/lib/alias.js'), { size: 0, offset: 0, link: 'lib/main.js' })
  assert.throws(() => readAsarEntry(symlinkArchive.asar, '/lib/alias.js'), /symlink/)

  const corrupt = path.join(root, 'corrupt.asar')
  const badBuf = Buffer.alloc(24)
  badBuf.writeUInt32LE(4, 0)
  badBuf.writeUInt32LE(999999, 4)
  badBuf.writeUInt32LE(999995, 8)
  badBuf.writeUInt32LE(100, 12)
  withPlainFs(() => fs.writeFileSync(corrupt, badBuf))
  assert.throws(() => readAsarHeader(corrupt), /corrupt asar archive/)
  pass('asar validation & symlinks')

  // 11. findElectronImport rejects substring false-positive BrowserWindowView; PatchError codes & _tryRollbackFromBackup
  const falsePositiveImport = `import { BrowserWindowView } from "electron";
function createWindow() { const window = new BrowserWindow({ width: 1280, height: 820 }); return window; }
`
  assert.deepEqual(diagnosePatchability(falsePositiveImport), { ok: false, missing: ['electronImport'] })

  let caughtAlready = null
  try {
    installIntoArchive({ asarPath: twice.asar, tempDirectory: scratch })
  } catch (err) {
    caughtAlready = err
  }
  assert.ok(caughtAlready instanceof PatchError && caughtAlready.code === 'already_patched')

  let caughtNoBackup = null
  try {
    revertFromBackup({ asarPath: applied.asar, backupPath: path.join(root, 'missing.bak') })
  } catch (err) {
    caughtNoBackup = err
  }
  assert.ok(caughtNoBackup instanceof PatchError && caughtNoBackup.code === 'no_backup')

  // Simulate post-rename corruption and verify _tryRollbackFromBackup restores backup cleanly
  const rollbackTarget = fixture(PRISTINE_MAIN, 'rollback-target')
  prepareBackup({ asarPath: rollbackTarget.asar, backupPath: rollbackTarget.backup, version: '0.0.0', previousVersion: null })
  withPlainFs(() => fs.writeFileSync(rollbackTarget.asar, Buffer.from('corrupted-bytes')))
  assert.equal(_tryRollbackFromBackup(rollbackTarget.asar, rollbackTarget.backup), true)
  assert.equal(
    withPlainFs(() => fs.readFileSync(rollbackTarget.asar)).equals(withPlainFs(() => fs.readFileSync(rollbackTarget.backup))),
    true,
    '_tryRollbackFromBackup restores exact backup bytes',
  )
  pass('import token precision, PatchError codes & emergency rollback')

  // 12. Independent top-level width/height matching (reversed order, intervening props, nested width/height)
  const reversedNoComma = `import { BrowserWindow } from "electron";
function createWindow() {
	const window = new BrowserWindow({
		height: 900,
		show: false,
		width: 1440
	});
	return window;
}
`
  const gappedWithComments = `import { BrowserWindow } from "electron";
function createWindow() {
	const window = new BrowserWindow({
		width: 1440, /* gap */
		minWidth: 520,
		height: 900,
		show: true
	});
	return window;
}
`
  const nestedWithDims = `import { BrowserWindow } from "electron";
function createWindow() {
	const window = new BrowserWindow({
		webPreferences: { width: 100, height: 200 },
		width: 1440,
		minWidth: 520,
		height: 900
	});
	return window;
}
`
  for (const variant of [reversedNoComma, gappedWithComments, nestedWithDims]) {
    assert.deepEqual(diagnosePatchability(variant), { ok: true, missing: [] })
    assert.deepEqual(detectDefaults(variant), { width: '1440', height: '900' })
    const out = patchSource(variant)
    assert.equal(out.split(MARKER).length - 1, 1)
    assert.deepEqual(detectDefaults(out), { width: '1440', height: '900' })
    assert.equal(checkSyntax(out, scratch).ok, true, 'patched variant must pass syntax check')
  }
  const patchedNested = patchSource(nestedWithDims)
  assert.equal(patchedNested.includes('webPreferences: { width: 100, height: 200 }'), true, 'nested dims stay untouched')
  pass('independent width/height matching')

  // 13. Structural-sharing cloneHeaderPath, zero-alloc headersEqualExcept, and forced non-CoW streaming fallback
  const origHeader = {
    files: {
      'package.json': { size: 10, offset: '0' },
      lib: {
        files: {
          'main.js': { size: 20, offset: '10', integrity: { algorithm: 'SHA256', blocks: ['aaa'] } },
          'other.js': { size: 5, offset: '30', integrity: { algorithm: 'SHA256', blocks: ['bbb'] } },
        },
      },
    },
  }
  const clonedHeader = cloneHeaderPath(origHeader, '/lib/main.js')
  assert.equal(JSON.stringify(clonedHeader), JSON.stringify(origHeader))
  delete clonedHeader.files.lib.files['main.js'].integrity
  clonedHeader.files.lib.files['main.js'].size = 999
  assert.equal(origHeader.files.lib.files['main.js'].size, 20, 'cloneHeaderPath keeps original header untouched')
  assert.equal(headersEqualExcept(origHeader, clonedHeader, '/lib/main.js'), true, 'headersEqualExcept ignores /lib/main.js')

  const diffOther = cloneHeaderPath(origHeader, '/lib/other.js')
  diffOther.files.lib.files['other.js'].integrity = { algorithm: 'SHA256', blocks: ['ccc'] }
  assert.equal(headersEqualExcept(origHeader, diffOther, '/lib/main.js'), false, 'headersEqualExcept detects nested block change')

  const fallbackApp = fixture(PRISTINE_MAIN, 'fallback-streaming', {
    files: {
      '/package.json': packageJson,
      '/lib/preload-app.cjs': '// preload before main\n',
      '/lib/main.js': PRISTINE_MAIN,
    },
  })
  prepareBackup({ asarPath: fallbackApp.asar, backupPath: fallbackApp.backup, version: '0.0.0', previousVersion: null, forceCopy: true })
  installIntoArchive({ asarPath: fallbackApp.asar, backupPath: fallbackApp.backup, tempDirectory: scratch, forceCopy: true })
  assert.equal(isBaselineFor(fallbackApp.backup, fallbackApp.asar), true)
  revertFromBackup({ asarPath: fallbackApp.asar, backupPath: fallbackApp.backup, forceCopy: true })
  assert.equal(
    withPlainFs(() => fs.readFileSync(fallbackApp.asar)).equals(withPlainFs(() => fs.readFileSync(fallbackApp.backup))),
    true,
    'forced non-CoW streaming fallback apply & revert match byte-for-byte',
  )
  pass('zero-alloc header helpers & forced streaming fallback')

  // 14. detectInstalledPatchVersion & one-step upgradeArchive from v1 patch
  assert.equal(detectInstalledPatchVersion(PRISTINE_MAIN), 0, 'unpatched returns 0')
  const patchedV2 = patchSource(PRISTINE_MAIN)
  assert.equal(detectInstalledPatchVersion(patchedV2), PATCH_VERSION, 'current patch returns PATCH_VERSION')
  const legacyV1 = patchedV2.replace(/const WINDOW_STATE_PATCH_VERSION = \d+;\n/, '')
  assert.equal(detectInstalledPatchVersion(legacyV1), 1, 'legacy patch without constant returns 1')

  const upgApp = fixture(PRISTINE_MAIN, 'upgrade-v1-to-v2', {
    files: {
      '/package.json': packageJson,
      '/lib/preload-app.cjs': '// preload\n',
      '/lib/main.js': PRISTINE_MAIN,
    },
  })
  prepareBackup({ asarPath: upgApp.asar, backupPath: upgApp.backup, version: '0.0.0', previousVersion: null })
  buildArchive(upgApp.asar, {
    '/package.json': packageJson,
    '/lib/preload-app.cjs': '// preload\n',
    '/lib/main.js': legacyV1,
  })
  assert.equal(detectInstalledPatchVersion(readAsarEntry(upgApp.asar, '/lib/main.js').toString('utf8')), 1)
  upgradeArchive({ asarPath: upgApp.asar, backupPath: upgApp.backup, tempDirectory: scratch })
  assert.equal(detectInstalledPatchVersion(readAsarEntry(upgApp.asar, '/lib/main.js').toString('utf8')), PATCH_VERSION)
  assert.equal(isBaselineFor(upgApp.backup, upgApp.asar), true)
  pass('detectInstalledPatchVersion & smooth upgradeArchive')

  // 15. readAsarHeader caches layouts per stable file and invalidates on rewrite
  const cachedPath = path.join(root, 'cached.asar')
  const cachedFiles = main => ({
    '/package.json': packageJson,
    '/lib/main.js': main,
    '/lib/aaa.js': 'aaaa',
  })
  buildArchive(cachedPath, cachedFiles(PRISTINE_MAIN))
  const firstLayout = readAsarHeader(cachedPath)
  assert.equal(readAsarHeader(cachedPath), firstLayout, 'unchanged archive reuses cached header layout')
  await new Promise(resolve => setTimeout(resolve, 10))
  buildArchive(cachedPath, {
    '/package.json': packageJson,
    '/lib/main.js': PRISTINE_MAIN,
    '/lib/bbb.js': 'bbbb',
  })
  const secondLayout = readAsarHeader(cachedPath)
  assert.notEqual(secondLayout, firstLayout, 'rewritten archive invalidates cached layout')
  assert.equal(findEntry(secondLayout.header, '/lib/bbb.js')?.size, 4, 'cached layout reflects new entries')
  assert.equal(findEntry(secondLayout.header, '/lib/aaa.js'), undefined, 'cached layout drops old entries')
  pass('header cache reuse & invalidation')

  // 16. readEntriesFast & findEntrySpanFast reject nested decoys and fall back outside tail 64 KB
  const decoyApp = fixture(PRISTINE_MAIN, 'decoy', {
    files: {
      '/node_modules/fake/package.json': JSON.stringify({ name: 'decoy', version: '9.9.9' }),
      '/node_modules/fake/lib/main.js': '// decoy main\n',
      '/package.json': packageJson,
      '/lib/main.js': PRISTINE_MAIN,
      '/lib/preload-app.cjs': '// preload\n',
    },
  })
  const decoyEntries = readEntriesFast(decoyApp.asar, ['/package.json', '/lib/main.js'])
  assert.equal(decoyEntries.get('/package.json').toString('utf8'), packageJson, 'decoy node_modules/fake/package.json ignored')
  assert.equal(decoyEntries.get('/lib/main.js').toString('utf8'), PRISTINE_MAIN, 'decoy node_modules/fake/lib/main.js ignored')
  const decoySpan = findEntrySpanFast(decoyApp.asar, '/lib/main.js')
  assert.ok(decoySpan !== null && decoySpan.node.size === Buffer.byteLength(PRISTINE_MAIN))

  // Build an archive whose header exceeds 70 KB with /lib/main.js BEFORE the trailing 64 KB
  const bigFiles = {
    '/package.json': packageJson,
    '/lib/main.js': PRISTINE_MAIN,
  }
  for (let i = 0; i < 1600; i += 1) {
    bigFiles[`/assets/filler-${String(i).padStart(4, '0')}.txt`] = 'x'
  }
  const bigAsar = path.join(root, 'big-header.asar')
  buildArchive(bigAsar, bigFiles)
  assert.ok(readAsarHeader(bigAsar).jsonLength > 70 * 1024, 'synthetic header exceeds 64 KB tail window')
  assert.equal(findEntrySpanFast(bigAsar, '/lib/main.js'), null, 'entry outside tail window returns null')
  const bigFallback = readEntriesFast(bigAsar, ['/package.json', '/lib/main.js'])
  assert.equal(bigFallback.get('/lib/main.js').toString('utf8'), PRISTINE_MAIN, 'readEntriesFast falls back cleanly')
  pass('readEntriesFast decoy safety & fallback')

  // 17. checkSyntax fast in-process path catches errors & falls back cleanly on export default/const
  assert.equal(checkSyntax('export default 1;\nexport const x = 2;\n', scratch).ok, true, 'fallback handles export default/const')
  assert.equal(checkSyntax('const a = 1; const a = 2;\n', scratch).ok, false, 'catches duplicate const')
  assert.equal(checkSyntax('function broken( { return 1; }\n', scratch).ok, false, 'catches bad token/brace')
  assert.equal(checkSyntax('import { a } from "x";\nconst a = 1;\n', scratch).ok, false, 'catches duplicate import binding')
  pass('checkSyntax fast path & ESM fallback')

  // 18. isBaselineFor receipt fast path & invalidation on external mutation
  const receiptApp = fixture(PRISTINE_MAIN, 'receipt', {
    integrity: true,
    files: {
      '/package.json': packageJson,
      '/lib/main.js': PRISTINE_MAIN,
      '/lib/preload-app.cjs': '// preload\n',
    },
  })
  prepareBackup({ asarPath: receiptApp.asar, backupPath: receiptApp.backup, version: '0.0.0', previousVersion: null })
  const receiptSizes = installIntoArchive({ asarPath: receiptApp.asar, backupPath: receiptApp.backup, tempDirectory: scratch })
  assert.equal(typeof receiptSizes.liveFingerprint, 'string')
  assert.equal(typeof receiptSizes.backupFingerprint, 'string')
  const receipt = { backup: receiptSizes.backupFingerprint, live: receiptSizes.liveFingerprint }
  assert.equal(isBaselineFor(receiptApp.backup, receiptApp.asar, { receipt }), true, 'matching receipt passes fast path')

  const rSpan = findEntrySpanFast(receiptApp.backup, '/lib/main.js')
  assert.ok(rSpan !== null)
  assert.equal(
    rawHeadersEqualExcept(receiptApp.backup, receiptApp.asar, rSpan.span, rSpan.jsonLength),
    true,
    'surgical patch preserves raw header outside /lib/main.js',
  )

  // Tamper one payload byte in preload-app.cjs inside live archive while passing stale receipt
  const tamperedLayout = readAsarHeader(receiptApp.asar)
  const preloadEntry = findEntry(tamperedLayout.header, '/lib/preload-app.cjs')
  withPlainFs(() => {
    const fd = fs.openSync(receiptApp.asar, 'r+')
    const buf = Buffer.from('X')
    fs.writeSync(fd, buf, 0, 1, tamperedLayout.dataOffset + preloadEntry.offset)
    fs.closeSync(fd)
  })
  assert.notEqual(fileStatFingerprint(receiptApp.asar), receipt.live, 'tampering invalidates stat fingerprint')
  assert.equal(isBaselineFor(receiptApp.backup, receiptApp.asar, { receipt }), false, 'stale receipt falls back and detects tamper')
  pass('surgical patch, raw header verify & receipt invalidation')

  console.log(`ok: ${checks} engine checks passed (${process.versions.electron === undefined ? 'node reader' : 'electron reader'})`)
} finally {
  fs.rmSync(root, { recursive: true, force: true })
}
