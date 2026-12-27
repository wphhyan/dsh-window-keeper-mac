/**
 * Behavior tests for `lib/controller.js` (host controller) and `client.js` (settings UI).
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { REPORT_FIELDS, createHostController } from '../lib/controller.js'
import { PatchError } from '../lib/patch.js'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'window-keeper-cc-test-'))
let checks = 0
function pass() { checks += 1 }

function makeStateStore(initial = {}) {
  let state = {
    version: 1,
    appliedAt: null,
    appliedVersion: null,
    backupPath: null,
    backupVersion: null,
    lastMessage: null,
    lastMessageAt: null,
    lastMessageState: null,
    lastAction: null,
    ...initial,
  }
  return {
    readState: () => ({ ...state }),
    writeState: patch => {
      state = { ...state, ...patch }
      return { ...state }
    },
  }
}

function baseReport(overrides = {}) {
  return {
    state: 'absent',
    summary: '未启用：补丁尚未安装到当前应用版本。',
    appVersion: '0.3.0-rc.1',
    appPath: '/Applications/DeepSeek Harness.app',
    regionCount: 0,
    pendingRestart: false,
    savedBounds: '暂无存档',
    savedMaximized: '未知',
    savedAt: '无',
    lastRestore: '无',
    backup: '官方备份 · 0.3.0-rc.1',
    notes: 'main.js 指纹 abcdef123456…',
    structured: {
      state: 'absent',
      appVersion: '0.3.0-rc.1',
      pendingRestart: false,
      covered: false,
      appliedVersion: null,
      regionCount: 0,
      missingAnchorKeys: [],
      saved: null,
      lastRestore: null,
      backup: { kind: 'current', version: '0.3.0-rc.1' },
      mainHash: 'abcdef123456',
    },
    ...overrides,
  }
}

try {
  // 1. bundleGuard & strict REPORT_FIELDS on executeToolAction
  const cfg1 = { appPath: '', autoReapply: false, reapplyNow: false, revertNow: false, status: '', details: '', statusData: '' }
  const outsideController = createHostController({
    execPath: '/usr/local/bin/node',
    readConfig: k => cfg1[k],
    writeConfig: async patch => { Object.assign(cfg1, patch); return true },
    dataDir: path.join(root, 'outside'),
    inspect: () => baseReport(),
    stateOps: makeStateStore(),
    resolveRealPath: p => p,
  })
  assert.match(outsideController.bundleGuard('/Applications/DeepSeek Harness.app'), /不在桌面应用包内/)

  const insideController = createHostController({
    execPath: '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
    readConfig: k => cfg1[k],
    writeConfig: async patch => { Object.assign(cfg1, patch); return true },
    dataDir: path.join(root, 'inside'),
    inspect: () => baseReport(),
    stateOps: makeStateStore(),
    resolveRealPath: p => p,
  })
  assert.equal(insideController.bundleGuard('/Applications/DeepSeek Harness.app'), undefined)
  assert.match(insideController.bundleGuard('/Applications/Other Electron.app'), /只能操作运行中的桌面应用/)

  const toolResult = await insideController.executeToolAction('status')
  assert.deepEqual(Object.keys(toolResult).sort(), [...REPORT_FIELDS].sort(), 'tool output must strictly match REPORT_FIELDS')
  assert.equal('structured' in toolResult, false, 'structured must not leak into tool output')
  pass()

  // 2. revertNow && reapplyNow simultaneous reset, plus busy -> pendingRefresh
  const cfg2 = { appPath: '', autoReapply: false, reapplyNow: true, revertNow: true, status: '', details: '', statusData: '' }
  const calls = []
  const scheduledReasons = []
  let slowInspectResolve
  let inspectCount = 0
  const controller2 = createHostController({
    execPath: '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
    readConfig: k => cfg2[k],
    writeConfig: async patch => { Object.assign(cfg2, patch); return true },
    scheduleRefresh: r => scheduledReasons.push(r),
    dataDir: path.join(root, 'c2'),
    inspect: () => {
      inspectCount += 1
      return baseReport({ state: 'enabled', regionCount: 1 })
    },
    stateOps: makeStateStore({ backupVersion: '0.3.0-rc.1' }),
    patchOps: {
      isBaselineFor: async () => true,
      applyBundle: async () => { calls.push('applyBundle'); return { originalBytes: 100, patchedBytes: 200, fileSize: 1000 } },
      upgradeBundle: async () => { calls.push('upgradeBundle'); return { originalBytes: 100, patchedBytes: 200, fileSize: 1000 } },
      revertBundle: async () => { calls.push('revertBundle'); return { baselineOk: true } },
    },
    resolveRealPath: p => p,
  })
  await controller2.refresh('switch')
  assert.deepEqual(calls, ['revertBundle'], 'revert wins and never immediately re-applies')
  assert.equal(cfg2.revertNow, false)
  assert.equal(cfg2.reapplyNow, false, 'both switches reset to false')

  // Busy queue: refresh called while writeConfig is in flight schedules pendingReason instead of dropping
  const cfg3 = { appPath: '', autoReapply: false, reapplyNow: false, revertNow: false, status: '', details: '', statusData: '' }
  const controller3 = createHostController({
    execPath: '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
    readConfig: k => cfg3[k],
    writeConfig: async patch => {
      Object.assign(cfg3, patch)
      await new Promise(resolve => { slowInspectResolve = resolve })
      return true
    },
    scheduleRefresh: r => scheduledReasons.push(r),
    dataDir: path.join(root, 'c3'),
    inspect: () => baseReport(),
    stateOps: makeStateStore(),
    resolveRealPath: p => p,
  })
  const firstRefresh = controller3.refresh('activate')
  await new Promise(resolve => setTimeout(resolve, 10))
  await controller3.refresh('switch')
  slowInspectResolve()
  await firstRefresh
  assert.deepEqual(scheduledReasons, ['switch'], 'refresh while busy queues pendingReason')
  pass()

  // 3. refresh catch block resets active switches & clears statusData, plus PatchError code propagation
  const cfg4 = {
    appPath: '',
    autoReapply: false,
    reapplyNow: true,
    revertNow: false,
    status: 'old',
    details: 'old',
    statusData: '{"state":"enabled"}',
  }
  let retried = 0
  const controller4 = createHostController({
    execPath: '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
    readConfig: k => cfg4[k],
    writeConfig: async patch => { Object.assign(cfg4, patch); return true },
    scheduleRetry: n => { retried = n },
    dataDir: path.join(root, 'c4'),
    inspect: () => { throw new Error('disk vanished') },
    stateOps: makeStateStore(),
    resolveRealPath: p => p,
  })
  await controller4.refresh('switch')
  assert.equal(cfg4.reapplyNow, false, 'catch resets active reapplyNow')
  assert.equal(cfg4.statusData, '', 'catch clears stale statusData')
  assert.match(cfg4.status, /disk vanished/)
  assert.equal(retried, 1)

  const cfg5 = { appPath: '', autoReapply: false, reapplyNow: true, revertNow: false, status: '', details: '', statusData: '' }
  const controller5 = createHostController({
    execPath: '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
    readConfig: k => cfg5[k],
    writeConfig: async patch => { Object.assign(cfg5, patch); return true },
    dataDir: path.join(root, 'c5'),
    inspect: () => baseReport({ state: 'absent' }),
    stateOps: makeStateStore(),
    patchOps: {
      applyBundle: async () => {
        throw new PatchError('磁盘空间不足：需要约 500 MB，该目录可用 100 MB', 'no_disk_space', { requiredMb: 500, availableMb: 100 })
      },
      upgradeBundle: async () => {},
      revertBundle: async () => ({ baselineOk: true }),
      isBaselineFor: async () => true,
    },
    resolveRealPath: p => p,
  })
  await controller5.refresh('switch')
  const parsed5 = JSON.parse(cfg5.statusData)
  assert.equal(parsed5.action.code, 'apply_failed')
  assert.equal(parsed5.action.params.errorCode, 'no_disk_space')
  pass()

  // 4. client.js VM harness: zh & en rendering, activeOp loading label, unpatchable/PatchError i18n, malformed fallback
  let loadedModule = null
  const clientCode = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')

  function renderClient(localeKey, namespaceValue, activeOpState = null) {
    let idx = 0
    const states = [{ ns: 'window-keeper-mac', value: namespaceValue }, null, activeOpState]
    const ReactStub = {
      createElement(type, props, ...children) {
        return { type, props: props ?? {}, children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false) }
      },
      useState(init) {
        const currentIdx = idx
        idx += 1
        if (!(currentIdx in states)) states[currentIdx] = init
        return [states[currentIdx], val => { states[currentIdx] = val }]
      },
      useRef(init) { return { current: init } },
      useEffect() {},
      useCallback(fn) { return fn },
    }
    const context = {
      window: {
        __ModuleLoader__: {
          load(mod) { loadedModule = mod },
        },
      },
    }
    vm.runInNewContext(clientCode, context)
    const factoryMod = loadedModule.factory(id => {
      if (id === 'react') return ReactStub
      throw new Error(`unexpected require: ${id}`)
    })
    const registeredSlots = []
    const registeredLocales = {}
    const ctxStub = {
      remote: { settings: { describe: async () => ({ namespaces: [states[0]] }), update: async () => {} } },
      get(service) {
        if (service === 'locale') {
          return {
            register(ns, dict) { registeredLocales[ns] = dict },
            bind(ns) { return key => registeredLocales[ns][localeKey][key] ?? key },
          }
        }
        return undefined
      },
      slots: {
        inject(_name, factory) { registeredSlots.push(factory()) },
        register(meta, component) { return { meta, component } },
      },
    }
    assert.equal(Array.isArray(factoryMod.inject) && factoryMod.inject.includes('slots') && factoryMod.inject.includes('remote') && factoryMod.inject.includes('remote.settings'), true, 'client plugin declares slots, remote, and remote.settings in inject')
    factoryMod.apply(ctxStub)
    assert.equal(registeredSlots.length, 4, 'registers settings.section, plugins.bundle.config, settings.plugins.tab, and settings.section.icon')
    assert.equal(registeredSlots[3].meta.name, 'settings.section.icon')
    assert.equal(registeredSlots[3].meta.id, 'window-keeper-mac')
    const iconEl = registeredSlots[3].component({ size: 16 })
    assert.equal(iconEl.type, 'svg', 'section icon renders an inline svg')
    const sectionComp = registeredSlots[0].component
    const bundleComp = registeredSlots[1].component
    idx = 0
    const pageTree = sectionComp().type(sectionComp().props)
    idx = 0
    const summaryTree = bundleComp({ view: 'summary' }).type(bundleComp({ view: 'summary' }).props)
    return { pageTree, summaryTree }
  }

  function collectText(node) {
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (!node || typeof node !== 'object') return ''
    return (node.children ?? []).map(collectText).join(' | ')
  }

  function collectButtons(node, out = []) {
    if (!node || typeof node !== 'object') return out
    if (node.type === 'button') out.push(collectText(node))
    for (const child of node.children ?? []) collectButtons(child, out)
    return out
  }

  // English unpatchable + PatchError + activeOp === 'revert'
  const enUnpatchable = renderClient('en', {
    status: '中文兜底',
    details: '中文详情',
    statusData: JSON.stringify({
      state: 'unpatchable',
      appVersion: '0.4.0',
      pendingRestart: false,
      covered: false,
      appliedVersion: null,
      regionCount: 0,
      missingAnchorKeys: ['createWindow', 'dimensions'],
      saved: null,
      lastRestore: null,
      backup: { kind: 'none', version: null },
      mainHash: '123456abcdef',
      action: {
        code: 'apply_failed',
        params: {
          error: '中文错误',
          errorCode: 'no_disk_space',
          errorParams: { requiredMb: 500, availableMb: 120 },
        },
      },
      message: '中文消息',
    }),
  }, 'revert')
  const enText = collectText(enUnpatchable.pageTree)
  assert.match(enText, /Incompatible: main process structure does not match expected anchors\. \(0\.4\.0\) \| Patch failed: insufficient disk space \(need ~500 MB, 120 MB available\)/)
  assert.equal(/[\u4e00-\u9fff]/.test(enText.split('Raw namespace values')[0]), false, 'zero Chinese characters leak into English UI')

  const enButtons = collectButtons(enUnpatchable.pageTree)
  assert.deepEqual(
    enButtons,
    ['Re-enable', 'Working…', 'Clear saved size', 'Refresh', 'Copy diagnostics'],
    'only revert button shows Working… when activeOp=revert',
  )

  // Outdated patch shows "Update patch" button & yellow badge
  const enOutdated = renderClient('en', {
    status: '兜底',
    details: '',
    statusData: JSON.stringify({
      state: 'enabled',
      appVersion: '0.3.0-rc.1',
      pendingRestart: false,
      covered: false,
      appliedVersion: '0.3.0-rc.1',
      regionCount: 1,
      installedPatchVersion: 1,
      latestPatchVersion: 2,
      patchOutdated: true,
      profileCount: 2,
      missingAnchorKeys: [],
      saved: { width: 1440, height: 900, x: 20, y: 40, maximized: false, atMs: Date.now() },
      lastRestore: null,
      backup: { kind: 'current', version: '0.3.0-rc.1' },
      mainHash: 'abcdef123456',
      action: null,
      message: '',
    }),
  })
  const outdatedButtons = collectButtons(enOutdated.pageTree)
  assert.equal(outdatedButtons[0], 'Update patch', 'primary button switches to Update patch when patchOutdated')
  const outdatedText = collectText(enOutdated.pageTree)
  assert.match(outdatedText, /Update available/)
  assert.match(outdatedText, /2 layout\(s\)/)
  assert.match(outdatedText, /v1 \(latest v2\)/)

  // Chinese enabled summary + malformed statusData fallback
  const zhFallback = renderClient('zh', {
    status: '兜底中文状态',
    details: '兜底详情',
    statusData: '{broken',
  })
  assert.equal(collectText(zhFallback.summaryTree), '兜底中文状态')
  pass()

  // 4b. DSH 0.3 gateway RemoteResult envelope for settings.describe/update
  function createResultEnvelopeHarness({ describe, update, clipboard }) {
    let loaded = null
    const hookState = []
    let hookIndex = 0
    let pendingEffects = []
    const ReactStub = {
      createElement(type, props, ...children) {
        return { type, props: props ?? {}, children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false) }
      },
      useState(init) {
        const i = hookIndex
        hookIndex += 1
        if (!(i in hookState)) hookState[i] = init
        return [hookState[i], value => { hookState[i] = typeof value === 'function' ? value(hookState[i]) : value }]
      },
      useRef(init) { return { current: init } },
      useEffect(fn) { pendingEffects.push(fn) },
      useCallback(fn) { return fn },
    }
    const context = {
      window: { __ModuleLoader__: { load(mod) { loaded = mod } } },
      navigator: clipboard === undefined ? undefined : { clipboard },
      setTimeout,
      clearTimeout,
    }
    vm.runInNewContext(clientCode, context)
    const factoryMod = loaded.factory(id => {
      if (id === 'react') return ReactStub
      throw new Error(`unexpected require: ${id}`)
    })
    const dicts = {}
    const registeredSlots = []
    factoryMod.apply({
      remote: { settings: { describe, update } },
      get(service) {
        if (service === 'locale') {
          return {
            register(ns, dict) { dicts[ns] = dict },
            bind(ns) { return key => dicts[ns]?.zh?.[key] ?? key },
          }
        }
        return undefined
      },
      slots: {
        inject(_name, factory) { registeredSlots.push(factory()) },
        register(meta, component) { return { meta, component } },
      },
    })
    const Section = registeredSlots[0].component
    const render = () => {
      hookIndex = 0
      const element = Section()
      return element.type(element.props)
    }
    const flushEffects = async () => {
      const batch = pendingEffects
      pendingEffects = []
      for (const effect of batch) effect()
      await new Promise(resolve => setTimeout(resolve, 0))
    }
    const Bundle = registeredSlots[1].component
    const renderBundle = (view = 'full') => {
      hookIndex = 0
      const element = Bundle({ view })
      return element.type(element.props)
    }
    return { render, renderBundle, flushEffects }
  }

  function findButton(node, label, out = []) {
    if (!node || typeof node !== 'object') return out
    if (node.type === 'button' && collectText(node) === label) out.push(node)
    for (const child of node.children ?? []) findButton(child, label, out)
    return out
  }

  const resultEnvelopeView = {
    ns: 'window-keeper-mac',
    value: {
      reapplyNow: false,
      status: '已启用',
      details: '',
      statusData: JSON.stringify({
        state: 'enabled',
        appVersion: '0.3.0-rc.3',
        pendingRestart: false,
        regionCount: 0,
        backup: { kind: 'none', version: null },
      }),
    },
  }
  const envelopeDescribe = async () => ({
    ok: true,
    value: { writable: true, hasDocument: true, namespaces: [resultEnvelopeView] },
  })

  // describe() success envelope unwraps to the namespace view.
  const envelopeHarness = createResultEnvelopeHarness({
    describe: envelopeDescribe,
    update: async () => ({ ok: true, value: resultEnvelopeView }),
  })
  envelopeHarness.render()
  await envelopeHarness.flushEffects()
  const envelopePage = envelopeHarness.render()
  const envelopeText = collectText(envelopePage)
  assert.match(envelopeText, /已启用：下次启动会恢复上次关闭时的窗口大小/)
  assert.doesNotMatch(envelopeText, /设置里没有/, 'RemoteResult envelope is unwrapped before finding the namespace')

  // update() success envelope resolves the volatile switch and refreshes the view.
  let updateArgs = null
  const updateHarness = createResultEnvelopeHarness({
    describe: envelopeDescribe,
    update: async (...args) => {
      updateArgs = args
      return { ok: true, value: resultEnvelopeView }
    },
  })
  updateHarness.render()
  await updateHarness.flushEffects()
  const beforeUpdate = updateHarness.render()
  findButton(beforeUpdate, '重新启用')[0].props.onClick()
  await new Promise(resolve => setTimeout(resolve, 450))
  assert.equal(updateArgs?.length, 3, 'settings.update still receives expectedRevision as the 3rd argument')
  assert.equal(updateArgs?.[1]?.reapplyNow, true)
  assert.doesNotMatch(collectText(updateHarness.render()), /操作失败/, 'successful update envelope is not treated as an error')

  // update() failure envelope surfaces the remote error instead of silently succeeding.
  const failHarness = createResultEnvelopeHarness({
    describe: envelopeDescribe,
    update: async () => ({ ok: false, error: { code: 'settings/conflict', message: 'settings/conflict: stale revision' } }),
  })
  failHarness.render()
  await failHarness.flushEffects()
  findButton(failHarness.render(), '重新启用')[0].props.onClick()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.match(collectText(failHarness.render()), /操作失败：settings\/conflict: stale revision/)

  // describe() failure envelope becomes a readable error.
  const describeFailHarness = createResultEnvelopeHarness({
    describe: async () => ({ ok: false, error: { code: 'gateway/carrier-lost', message: 'gateway/carrier-lost: offline' } }),
    update: async () => ({ ok: true, value: resultEnvelopeView }),
  })
  describeFailHarness.render()
  await describeFailHarness.flushEffects()
  assert.match(collectText(describeFailHarness.render()), /读取状态失败：gateway\/carrier-lost: offline/)
  pass()

  // 5. resetGeometry & reset_geometry tool action
  const resetBundle = path.join(root, 'Reset.app')
  const stateFile = path.join(root, 'userData', 'desktop', 'window-state.json')
  fs.mkdirSync(path.dirname(stateFile), { recursive: true })
  fs.writeFileSync(stateFile, JSON.stringify({ version: 2, bounds: { x: 0, y: 0, width: 1200, height: 800 }, maximized: false }))
  const resetCtrl = createHostController({
    execPath: path.join(resetBundle, 'Contents', 'MacOS', 'DeepSeek Harness'),
    readConfig: () => undefined,
    writeConfig: async () => true,
    dataDir: path.join(root, 'reset-data'),
    inspect: () => ({
      state: 'enabled',
      summary: '已启用',
      appVersion: '0.3.0-rc.1',
      appPath: resetBundle,
      regionCount: 1,
      pendingRestart: false,
      savedBounds: '1200×800',
      savedMaximized: '否',
      savedAt: 'now',
      lastRestore: '无',
      backup: '官方备份 · 0.3.0-rc.1',
      notes: '',
      structured: { state: 'enabled', stateFilePath: stateFile },
    }),
    stateOps: { readState: () => ({}), writeState: () => {} },
  })
  const resetOut = await resetCtrl.executeToolAction('reset_geometry')
  assert.deepEqual(Object.keys(resetOut).sort(), [...REPORT_FIELDS].sort(), 'reset_geometry output strictly matches REPORT_FIELDS')
  assert.equal(fs.existsSync(stateFile), false, 'window-state.json removed by reset_geometry')
  assert.equal(fs.existsSync(`${stateFile}.reset`), true, 'reset_geometry writes .reset sentinel marker')
  pass()

  // 6. refreshNow switch reset, client refresh button, local time, saved-at row, copyDiagnostics redaction & error
  const cfgRefresh = { appPath: '', autoReapply: false, reapplyNow: false, revertNow: false, resetGeometryNow: false, refreshNow: true, status: '', details: '', statusData: '' }
  const refreshCtrl = createHostController({
    execPath: path.join(resetBundle, 'Contents', 'MacOS', 'DeepSeek Harness'),
    readConfig: k => cfgRefresh[k],
    writeConfig: async patch => { Object.assign(cfgRefresh, patch); return true },
    dataDir: path.join(root, 'refresh-data'),
    inspect: () => ({
      state: 'enabled',
      summary: '已启用',
      appVersion: '0.3.0-rc.4',
      appPath: resetBundle,
      regionCount: 1,
      pendingRestart: false,
      savedBounds: '1200×800',
      savedMaximized: '否',
      savedAt: 'now',
      lastRestore: '2026-12-18T12:00:00.000Z restore: {}',
      backup: '官方备份 · 0.3.0-rc.4',
      notes: '',
      structured: { state: 'enabled', pluginVersion: '1.0.8', appVersion: '0.3.0-rc.4', regionCount: 1, backup: { kind: 'current', version: '0.3.0-rc.4' } },
    }),
    stateOps: { readState: () => ({}), writeState: () => {} },
  })
  await refreshCtrl.refresh('switch')
  assert.equal(cfgRefresh.refreshNow, false, 'refreshNow resets to false after host refresh')
  cfgRefresh.refreshNow = true
  await refreshCtrl.refresh('switch')
  assert.equal(cfgRefresh.refreshNow, false, 'refreshNow resets even when status/details are unchanged')

  const richView = {
    ns: 'window-keeper-mac',
    value: {
      refreshNow: false,
      status: '已启用',
      details: '',
      statusData: JSON.stringify({
        state: 'enabled',
        pluginVersion: '1.0.8',
        appVersion: '0.3.0-rc.4',
        pendingRestart: false,
        regionCount: 1,
        installedPatchVersion: 3,
        latestPatchVersion: 3,
        stateFilePath: '/Users/alice/Library/Application Support/@deepseek-ai/dsh-desktop/desktop/window-state.json',
        saved: { width: 1200, height: 800, x: 10, y: 20, maximized: false, atMs: 1797594447389 },
        lastRestore: '2026-12-18T12:00:00.000Z restore: {}',
        backup: { kind: 'current', version: '0.3.0-rc.4' },
        action: { code: 'apply_already', params: { version: '0.3.0-rc.4' } },
        message: '',
      }),
    },
  }
  let copiedText = ''
  let refreshUpdatePatch = null
  const richHarness = createResultEnvelopeHarness({
    describe: async () => ({ ok: true, value: { writable: true, hasDocument: true, namespaces: [richView] } }),
    update: async (_ns, patch) => {
      refreshUpdatePatch = patch
      return { ok: true, value: richView }
    },
    clipboard: { writeText: async text => { copiedText = text } },
  })
  richHarness.render()
  await richHarness.flushEffects()
  const richPage = richHarness.render()
  const richText = collectText(richPage)
  assert.equal(richPage.props.style.maxWidth, '760px', 'settings section keeps 760px maxWidth')
  assert.equal(richHarness.renderBundle().props.style.maxWidth, '100%', 'plugin detail config expands to 100% width')
  const richVisible = richText.split('命名空间原始值')[0]
  assert.match(richVisible, /保存时间/, 'structured card shows saved-at row')
  assert.doesNotMatch(richVisible, /2026-12-18T12:00:00\.000Z/, 'lastRestore is formatted instead of raw UTC ISO')
  assert.match(richVisible, /\| 备份 \| 官方备份 · 0\.3\.0-rc\.4 \|/, 'backup label and value do not repeat 官方备份')
  assert.match(richText, /补丁已在位（0\.3\.0-rc\.4），无需重打/, 'outcome is rendered')
  findButton(richPage, '刷新')[0].props.onClick()
  await new Promise(resolve => setTimeout(resolve, 400))
  assert.equal(refreshUpdatePatch?.refreshNow, true, 'Refresh button triggers host via refreshNow: true')
  await findButton(richHarness.render(), '复制诊断')[0].props.onClick()
  const parsedDiag = JSON.parse(copiedText)
  assert.equal(parsedDiag.pluginVersion, '1.0.8', 'diagnostics include pluginVersion')
  assert.equal(
    parsedDiag.values.statusData.stateFilePath,
    '~/Library/Application Support/@deepseek-ai/dsh-desktop/desktop/window-state.json',
    'diagnostics redact /Users/<name> to ~',
  )
  const noClipHarness = createResultEnvelopeHarness({
    describe: async () => ({ ok: true, value: { writable: true, hasDocument: true, namespaces: [richView] } }),
    update: async () => ({ ok: true, value: richView }),
  })
  noClipHarness.render()
  await noClipHarness.flushEffects()
  await findButton(noClipHarness.render(), '复制诊断')[0].props.onClick()
  assert.match(collectText(noClipHarness.render()), /不支持自动复制到剪贴板/, 'missing clipboard shows readable error')
  pass()

  // 8. engines.dsh range covers DSH 0.4.x and client inject remains compatible with both 0.3.x and Cordis 4.3 (0.4.x)
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.engines?.dsh, '>=0.2.2-rc.1 <0.5.0', 'engines.dsh allows DSH 0.4.x while keeping 0.2.2-rc.1 floor')
  const clientSource = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  let compatLoaded = null
  vm.runInNewContext(clientSource, {
    window: { __ModuleLoader__: { load(mod) { compatLoaded = mod } } },
  })
  const compatMod = compatLoaded.factory(id => {
    if (id === 'react') {
      return {
        createElement: () => null,
        useCallback: fn => fn,
        useEffect: () => {},
        useRef: v => ({ current: v }),
        useState: v => [v, () => {}],
      }
    }
    throw new Error(`unexpected require: ${id}`)
  })
  assert.ok(Array.isArray(compatMod.inject), 'client exports inject array')
  for (const svc of ['slots', 'remote', 'remote.settings']) {
    assert.ok(compatMod.inject.includes(svc), `client inject includes ${svc}`)
  }
  const normalizedInject = compatMod.inject.map(name => name.replaceAll('.', ':'))
  assert.ok(normalizedInject.includes('remote:settings'), 'Cordis 4.3 normalization maps remote.settings to remote:settings')
  pass()

  // 9. English i18n coverage for backup_version_mismatch / worker_timeout & realtime settings/document-updated push
  for (const [errorCode, errorParams, expected] of [
    ['backup_version_mismatch', {}, /official backup does not match the running app version/],
    ['worker_timeout', { seconds: 90 }, /archive worker timed out after 90s/],
  ]) {
    const rendered = renderClient('en', {
      status: '中文兜底',
      details: '中文详情',
      statusData: JSON.stringify({
        state: 'enabled',
        appVersion: '0.4.0-rc.1',
        pendingRestart: false,
        regionCount: 1,
        installedPatchVersion: 3,
        latestPatchVersion: 3,
        backup: { kind: 'current', version: '0.4.0-rc.1' },
        action: {
          code: 'apply_failed',
          params: { error: '中文错误', errorCode, errorParams },
        },
        message: '中文消息',
      }),
    })
    const text = collectText(rendered.pageTree).split('Raw namespace values')[0]
    assert.match(text, expected, `English UI renders ${errorCode}`)
    assert.equal(/[\u4e00-\u9fff]/.test(text), false, `zero Chinese leaks for ${errorCode}`)
  }

  let describeCount = 0
  let listener = null
  let disposed = false
  const pushHookState = []
  const pushRefState = []
  let pushHookIdx = 0
  let pushRefIdx = 0
  let pushEffects = []
  let pushCleanups = []
  let pushLoaded = null
  const pushReact = {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false) }
    },
    useState(init) {
      const i = pushHookIdx++
      if (!(i in pushHookState)) pushHookState[i] = init
      return [pushHookState[i], value => { pushHookState[i] = typeof value === 'function' ? value(pushHookState[i]) : value }]
    },
    useRef(init) {
      const i = pushRefIdx++
      if (!(i in pushRefState)) pushRefState[i] = { current: init }
      return pushRefState[i]
    },
    useEffect(fn) { pushEffects.push(fn) },
    useCallback(fn) { return fn },
  }
  vm.runInNewContext(clientSource, {
    window: { __ModuleLoader__: { load(mod) { pushLoaded = mod } } },
    setTimeout,
    clearTimeout,
  })
  const pushSlots = []
  const pushDicts = {}
  pushLoaded.factory(id => {
    if (id === 'react') return pushReact
    throw new Error(`unexpected require: ${id}`)
  }).apply({
    remote: {
      $on(event, cb) {
        if (event === 'settings/document-updated') listener = cb
        return () => { disposed = true }
      },
      settings: {
        describe: async () => {
          describeCount += 1
          return { ok: true, value: { writable: true, hasDocument: true, namespaces: [{ ns: 'window-keeper-mac', value: { status: 'ok', statusData: '' } }] } }
        },
        update: async () => ({ ok: true, value: {} }),
      },
    },
    get(service) {
      if (service === 'locale') {
        return {
          register(ns, dict) { pushDicts[ns] = dict },
          bind(ns) { return key => pushDicts[ns]?.zh?.[key] ?? key },
        }
      }
      return undefined
    },
    slots: {
      inject(_name, factory) { pushSlots.push(factory()) },
      register(meta, component) { return { meta, component } },
    },
  })
  const PushSection = pushSlots[0].component
  pushHookIdx = 0
  pushRefIdx = 0
  const el = PushSection()
  el.type(el.props)
  for (const fx of pushEffects.splice(0)) {
    const cleanup = fx()
    if (typeof cleanup === 'function') pushCleanups.push(cleanup)
  }
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(describeCount, 1, 'initial mount loads settings once')
  assert.equal(typeof listener, 'function', 'subscribes to settings/document-updated')
  listener()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(describeCount, 2, 'settings/document-updated triggers immediate reload')
  for (const fn of pushCleanups) fn()
  assert.equal(disposed, true, 'unmount disposes settings/document-updated subscription')
  pass()

  // 10. resetGeometry writes sentinel even without state file, autoReapply upgrades outdated patches with current backup, and UI renders profile breakdown
  const emptyStateFile = path.join(root, 'empty-userdata', 'desktop', 'window-state.json')
  const emptyResetCtrl = createHostController({
    execPath: path.join(resetBundle, 'Contents', 'MacOS', 'DeepSeek Harness'),
    readConfig: () => undefined,
    writeConfig: async () => true,
    dataDir: path.join(root, 'empty-reset-data'),
    inspect: () => ({
      state: 'enabled',
      summary: '已启用',
      appVersion: '0.4.0-rc.1',
      appPath: resetBundle,
      regionCount: 1,
      pendingRestart: false,
      savedBounds: '暂无存档',
      savedMaximized: '未知',
      savedAt: '无',
      lastRestore: '无',
      backup: '官方备份 · 0.4.0-rc.1',
      notes: '',
      structured: { state: 'enabled', stateFilePath: emptyStateFile },
    }),
    stateOps: { readState: () => ({}), writeState: () => {} },
  })
  const emptyResetOut = emptyResetCtrl.resetGeometry()
  assert.equal(emptyResetOut.action.code, 'reset_geometry_empty')
  assert.equal(fs.existsSync(`${emptyStateFile}.reset`), true, 'writes .reset marker even when window-state.json does not exist yet')

  const autoBundle = path.join(root, 'AutoUpgrade.app')
  fs.mkdirSync(path.join(autoBundle, 'Contents', 'Resources'), { recursive: true })
  fs.mkdirSync(path.join(autoBundle, 'Contents', 'MacOS'), { recursive: true })
  let upgradeCalls = 0
  let backupKind = 'current'
  const autoCfg = { appPath: autoBundle, autoReapply: true, reapplyNow: false, revertNow: false, resetGeometryNow: false, refreshNow: false, status: '', details: '', statusData: '' }
  const autoCtrl = createHostController({
    execPath: path.join(autoBundle, 'Contents', 'MacOS', 'DeepSeek Harness'),
    readConfig: k => autoCfg[k],
    writeConfig: async patch => { Object.assign(autoCfg, patch); return true },
    dataDir: path.join(root, 'auto-upg-data'),
    inspect: () => ({
      state: 'enabled',
      summary: '已启用',
      appVersion: '0.4.0-rc.1',
      appPath: autoBundle,
      regionCount: 1,
      pendingRestart: false,
      savedBounds: '暂无存档',
      savedMaximized: '未知',
      savedAt: '无',
      lastRestore: '无',
      backup: backupKind === 'current' ? '官方备份 · 0.4.0-rc.1' : '旧版本备份 · 0.3.0-rc.5',
      notes: '',
      structured: {
        state: 'enabled',
        appVersion: '0.4.0-rc.1',
        installedPatchVersion: 3,
        latestPatchVersion: 4,
        patchOutdated: true,
        backup: { kind: backupKind, version: backupKind === 'current' ? '0.4.0-rc.1' : '0.3.0-rc.5' },
      },
    }),
    patchOps: {
      applyBundle: async () => { throw new Error('should not call applyBundle') },
      upgradeBundle: async () => {
        upgradeCalls += 1
        return { originalBytes: 100, patchedBytes: 120, fileSize: 1000 }
      },
      revertBundle: async () => ({ baselineOk: true }),
      isBaselineFor: async () => true,
    },
    stateOps: makeStateStore({ backupVersion: '0.4.0-rc.1' }),
    fileExists: () => true,
  })
  backupKind = 'old'
  await autoCtrl.refresh('activate')
  assert.equal(upgradeCalls, 0, 'does not auto-upgrade when backup belongs to an older version')
  backupKind = 'current'
  await autoCtrl.refresh('activate')
  assert.equal(upgradeCalls, 1, 'autoReapply smoothly upgrades outdated patch when current backup exists')

  const profileStatusData = JSON.stringify({
    state: 'enabled',
    appVersion: '0.4.0-rc.1',
    pendingRestart: false,
    regionCount: 1,
    installedPatchVersion: 4,
    latestPatchVersion: 4,
    profileCount: 2,
    profiles: [
      { key: '1512x982@0,0+3840x2160@1512,0', width: 2200, height: 1400, maximized: true, updatedAt: 2000 },
      { key: '1512x982@0,0', width: 1200, height: 800, maximized: false, updatedAt: 1000 },
    ],
    backup: { kind: 'current', version: '0.4.0-rc.1' },
    action: null,
    message: '',
  })
  const enProfilesText = collectText(renderClient('en', { status: '', details: '', statusData: profileStatusData }).pageTree).split('Raw namespace values')[0]
  assert.match(enProfilesText, /1512×982 \+ 3840×2160 → 2200×1400 \(Maximized\)/, 'English UI renders multi-display profile breakdown')
  assert.match(enProfilesText, /1512×982 → 1200×800/, 'English UI renders single display profile breakdown')
  assert.equal(/[\u4e00-\u9fff]/.test(enProfilesText), false, 'zero Chinese leaks in English profile breakdown')
  const zhProfilesText = collectText(renderClient('zh', { status: '', details: '', statusData: profileStatusData }).pageTree).split('命名空间原始值')[0]
  assert.match(zhProfilesText, /1512×982 \+ 3840×2160 → 2200×1400 \(最大化\)/, 'Chinese UI renders multi-display profile breakdown')
  pass()

  console.log(`ok: ${checks} controller/client checks passed`)
} finally {
  fs.rmSync(root, { recursive: true, force: true })
}
