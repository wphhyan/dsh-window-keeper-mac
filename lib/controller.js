/**
 * Host controller for `dsh-window-keeper-mac`.
 *
 * Separated from `index.js` (Cordis/schemastery entry point) so serialization,
 * bundle-guard checks, config-switch resets, and structured tool/UI outputs can
 * be tested deterministically in isolation.
 */

import fs from 'node:fs'
import path from 'node:path'
import { backupVersionFor, inspectWindowKeeper } from './status.js'
import {
  BACKUP_SUFFIX,
  PatchError,
} from './patch.js'
import {
  applyBundleAsync,
  isBaselineForAsync,
  revertBundleAsync,
  upgradeBundleAsync,
} from './patch-async.js'
import { PATCH_VERSION, RESET_MARKER_SUFFIX } from './region.js'
import { pluginDataDirectory, readState, writeState } from './state.js'
import { readAsarHeader, withPlainFs } from './asar.js'

/** One report field list shared by the tool schema and the renderer. */
export const REPORT_FIELDS = [
  'state',
  'summary',
  'appVersion',
  'appPath',
  'regionCount',
  'pendingRestart',
  'savedBounds',
  'savedMaximized',
  'savedAt',
  'lastRestore',
  'backup',
  'notes',
  'action',
  'message',
]

/**
 * Render one report as the model-visible content.
 * @param {object} value - validated report.
 * @returns {Array<{ type: 'text', text: string }>} content blocks.
 */
export function renderReport(value) {
  const lines = [
    value.summary,
    `应用：${value.appVersion || '未知版本'}（${value.appPath || '未定位'}）`,
    `补丁注入区：${value.regionCount} 处${value.pendingRestart ? ' · 待重启' : ''}`,
    `上次保存：${value.savedBounds}（最大化：${value.savedMaximized}）${value.savedAt === '无' ? '' : ` · ${value.savedAt}`}`,
    `最近恢复：${value.lastRestore}`,
    `可回滚备份：${value.backup}`,
  ]
  if (value.message !== '') lines.push(`本次操作：${value.message}`)
  if (value.notes !== '') lines.push(`备注：${value.notes}`)
  return [{ type: 'text', text: lines.join('\n') }]
}

/**
 * Create the host-side controller managing patches, state, and serialized refreshes.
 * @param {object} deps - runtime or test dependencies.
 */
export function createHostController(deps) {
  const {
    execPath = process.execPath ?? '',
    readConfig,
    writeConfig,
    scheduleRetry = () => {},
    scheduleRefresh = () => {},
    dataDir = pluginDataDirectory(),
    inspect = inspectWindowKeeper,
    backupVersion: readBackupVersion = backupVersionFor,
    patchOps = {
      applyBundle: applyBundleAsync,
      upgradeBundle: upgradeBundleAsync,
      revertBundle: revertBundleAsync,
      isBaselineFor: isBaselineForAsync,
    },
    stateOps = { readState, writeState },
    readHeader = readAsarHeader,
    fileExists = p => withPlainFs(() => fs.existsSync(p)),
    resolveRealPath = p => fs.realpathSync(p),
  } = deps

  const scratch = path.join(dataDir, 'tmp')
  const MESSAGE_TTL_MS = 10 * 60 * 1000

  /** Real bundle path of the running desktop app; undefined outside an app bundle. */
  const ownBundle = (() => {
    if (!execPath.includes('.app/Contents/MacOS/')) return undefined
    try {
      return resolveRealPath(path.resolve(execPath, '../../..'))
    } catch {
      return undefined
    }
  })()

  /**
   * Refuse to touch any bundle other than the one this Host runs from.
   * @param {string} bundle - bundle path from the report.
   * @returns {string | undefined} refusal message, or undefined when allowed.
   */
  const bundleGuard = bundle => {
    const resolved = (() => {
      try {
        return resolveRealPath(path.resolve(bundle))
      } catch {
        return path.resolve(bundle)
      }
    })()
    if (ownBundle === undefined) return '拒绝：当前进程不在桌面应用包内，无法安全改写归档'
    if (resolved !== ownBundle) return `拒绝：只能操作运行中的桌面应用（${ownBundle}）`
    return undefined
  }

  let busy = false
  let pendingReason
  let opQueue = Promise.resolve()

  /** Serialize every refresh and tool operation on one async chain. */
  const serialized = work => {
    const next = opQueue.then(work, work)
    opQueue = next.catch(() => {})
    return next
  }

  /** Append one diagnostic line beside the plugin state (bounded at 64 KB with .1 rotation). */
  const trace = message => {
    try {
      fs.mkdirSync(dataDir, { recursive: true })
      const file = path.join(dataDir, 'debug.log')
      const stat = fs.existsSync(file) ? fs.statSync(file) : undefined
      if (stat !== undefined && stat.size > 64 * 1024) {
        try {
          fs.renameSync(file, `${file}.1`)
        } catch {
          fs.rmSync(file, { force: true })
        }
      }
      fs.appendFileSync(file, `${new Date().toISOString()} ${message}\n`)
    } catch {}
  }

  const persistState = patch => stateOps.writeState(patch, {
    onError: error => trace(`state write failed: ${error?.message ?? String(error)}`),
  })

  const report = () => inspect({
    appPath: readConfig('appPath'),
    execPath,
    state: stateOps.readState(),
  })

  /**
   * Adopt a patch that exists on disk but has no state entry.
   * @param {object} current - inspection report.
   * @returns {{ adopted: boolean, version?: string }} adoption outcome.
   */
  const adoptExistingPatch = async current => {
    if (current.state !== 'enabled' || current.appPath === '') return { adopted: false }
    const state = stateOps.readState()
    if (typeof state.backupVersion === 'string' && state.backupVersion !== '') return { adopted: false }
    const asarPath = path.join(current.appPath, 'Contents', 'Resources', 'app.asar')
    const backupPath = `${asarPath}${BACKUP_SUFFIX}`
    if (!fileExists(backupPath)) return { adopted: false }
    const version = readBackupVersion(backupPath, current.appVersion)
    if (version === undefined) return { adopted: false }
    if (!(await patchOps.isBaselineFor(backupPath, asarPath))) return { adopted: false }
    persistState({ backupPath, backupVersion: version, lastResult: 'adopted' })
    trace(`adopted existing patch: ${version}`)
    return { adopted: true, version }
  }

  /**
   * Apply the main-process patch to the live application bundle.
   * @param {string} reason - what asked for the patch.
   * @param {AbortSignal} [signal] - optional abort signal.
   * @returns {Promise<{ ok: boolean, message: string, action: { code: string, params?: object } }>} outcome.
   */
  const patchNow = async (reason, signal) => {
    const current = report()
    if (current.appPath === '') {
      return {
        ok: false,
        message: '未找到桌面应用包，无法打补丁',
        action: { code: 'apply_not_found' },
      }
    }
    if (current.state === 'enabled') {
      const adoption = await adoptExistingPatch(current)
      if (current.structured?.patchOutdated !== true) {
        return {
          ok: true,
          message: adoption.adopted
            ? `补丁已在位（${current.appVersion}），已接管现有备份信息`
            : `补丁已在位（${current.appVersion}），无需重打`,
          action: {
            code: adoption.adopted ? 'apply_already_adopted' : 'apply_already',
            params: { version: current.appVersion },
          },
        }
      }
      const refusal = bundleGuard(current.appPath)
      if (refusal !== undefined) {
        return {
          ok: false,
          message: refusal,
          action: {
            code: ownBundle === undefined ? 'guard_outside_bundle' : 'guard_wrong_bundle',
            params: { bundle: ownBundle ?? '' },
          },
        }
      }
      const asarPath = path.join(current.appPath, 'Contents', 'Resources', 'app.asar')
      const state = stateOps.readState()
      const backupPath = state.backupPath ?? `${asarPath}${BACKUP_SUFFIX}`
      let backupVersion = state.backupVersion
      if (backupVersion === null || backupVersion === undefined) {
        backupVersion = adoption.version ?? backupVersion
      }
      if (backupVersion !== current.appVersion) {
        return {
          ok: false,
          message: `备份属于 ${backupVersion ?? '未知版本'}，与当前 ${current.appVersion} 不一致，无法平滑升级补丁`,
          action: {
            code: 'revert_version_mismatch',
            params: { backupVersion: backupVersion ?? null, appVersion: current.appVersion },
          },
        }
      }
      const fromVersion = current.structured?.installedPatchVersion ?? 1
      try {
        let sizes
        let fileSize
        if (typeof patchOps.upgradeBundle === 'function') {
          const result = await patchOps.upgradeBundle({
            asarPath,
            backupPath,
            tempDirectory: scratch,
          }, { signal })
          sizes = { originalBytes: result.originalBytes, patchedBytes: result.patchedBytes }
          fileSize = result.fileSize
        } else {
          await patchOps.revertFromBackup({ asarPath, backupPath, tempDirectory: scratch })
          sizes = await patchOps.installIntoArchive({ asarPath, backupPath, tempDirectory: scratch })
          fileSize = readHeader(asarPath).fileSize
        }
        persistState({
          appliedAt: new Date().toISOString(),
          appliedVersion: current.appVersion,
          asarSize: fileSize,
          backupPath,
          backupVersion: current.appVersion,
          lastResult: `upgraded:${reason}:v${fromVersion}->v${PATCH_VERSION}`,
        })
        return {
          ok: true,
          message: `已将 ${current.appVersion} 补丁从 v${fromVersion} 升级至 v${PATCH_VERSION}，⌘Q 重启后生效`,
          action: {
            code: 'upgrade_ok',
            params: {
              version: current.appVersion,
              fromVersion,
              toVersion: PATCH_VERSION,
              originalBytes: sizes.originalBytes,
              patchedBytes: sizes.patchedBytes,
            },
          },
        }
      } catch (error) {
        const message = error instanceof PatchError ? error.message : `升级补丁失败：${error?.message ?? String(error)}`
        persistState({ lastResult: `upgrade-failed:${reason}` })
        return {
          ok: false,
          message,
          action: {
            code: 'apply_failed',
            params: {
              error: message,
              errorCode: error instanceof PatchError ? error.code : null,
              errorParams: error instanceof PatchError ? error.params : null,
            },
          },
        }
      }
    }
    if (current.state === 'unpatchable') {
      return {
        ok: false,
        message: `无法适配：${current.notes}`,
        action: {
          code: 'apply_unpatchable',
          params: {
            notes: current.notes,
            missingAnchorKeys: current.structured?.missingAnchorKeys ?? [],
            regionCount: current.regionCount,
            mainHash: current.structured?.mainHash ?? '',
          },
        },
      }
    }
    const refusal = bundleGuard(current.appPath)
    if (refusal !== undefined) {
      return {
        ok: false,
        message: refusal,
        action: {
          code: ownBundle === undefined ? 'guard_outside_bundle' : 'guard_wrong_bundle',
          params: { bundle: ownBundle ?? '' },
        },
      }
    }
    const asarPath = path.join(current.appPath, 'Contents', 'Resources', 'app.asar')
    const backupPath = `${asarPath}${BACKUP_SUFFIX}`
    const state = stateOps.readState()
    try {
      let sizes
      let fileSize
      if (typeof patchOps.applyBundle === 'function') {
        const result = await patchOps.applyBundle({
          asarPath,
          backupPath,
          version: current.appVersion,
          previousVersion: state.backupVersion,
          tempDirectory: scratch,
        }, { signal })
        sizes = { originalBytes: result.originalBytes, patchedBytes: result.patchedBytes }
        fileSize = result.fileSize
      } else {
        await patchOps.prepareBackup({
          asarPath,
          backupPath,
          version: current.appVersion,
          previousVersion: state.backupVersion,
        })
        sizes = await patchOps.installIntoArchive({ asarPath, backupPath, tempDirectory: scratch })
        fileSize = readHeader(asarPath).fileSize
      }
      persistState({
        appliedAt: new Date().toISOString(),
        appliedVersion: current.appVersion,
        asarSize: fileSize,
        backupPath,
        backupVersion: current.appVersion,
        lastResult: `applied:${reason}`,
      })
      return {
        ok: true,
        message: `已为 ${current.appVersion} 打补丁（main.js ${sizes.originalBytes}→${sizes.patchedBytes} 字节），⌘Q 重启后生效`,
        action: {
          code: 'apply_ok',
          params: {
            version: current.appVersion,
            originalBytes: sizes.originalBytes,
            patchedBytes: sizes.patchedBytes,
          },
        },
      }
    } catch (error) {
      const message = error instanceof PatchError ? error.message : `打补丁失败：${error?.message ?? String(error)}`
      persistState({ lastResult: `apply-failed:${reason}` })
      return {
        ok: false,
        message,
        action: {
          code: 'apply_failed',
          params: {
            error: message,
            errorCode: error instanceof PatchError ? error.code : null,
            errorParams: error instanceof PatchError ? error.params : null,
          },
        },
      }
    }
  }

  /**
   * Restore the pristine archive this plugin saved.
   * @param {AbortSignal} [signal] - optional abort signal.
   * @returns {Promise<{ ok: boolean, message: string, action: { code: string, params?: object } }>} outcome.
   */
  const revertPatch = async signal => {
    const current = report()
    if (current.appPath === '') {
      return { ok: false, message: '未找到桌面应用包', action: { code: 'revert_not_found' } }
    }
    if (current.state === 'absent') {
      return {
        ok: true,
        message: '当前就是官方版本，没有需要还原的补丁',
        action: { code: 'revert_already_official' },
      }
    }
    const refusal = bundleGuard(current.appPath)
    if (refusal !== undefined) {
      return {
        ok: false,
        message: refusal,
        action: {
          code: ownBundle === undefined ? 'guard_outside_bundle' : 'guard_wrong_bundle',
          params: { bundle: ownBundle ?? '' },
        },
      }
    }
    const asarPath = path.join(current.appPath, 'Contents', 'Resources', 'app.asar')
    const state = stateOps.readState()
    const backupPath = state.backupPath ?? `${asarPath}${BACKUP_SUFFIX}`
    let backupVersion = state.backupVersion
    if (backupVersion === null || backupVersion === undefined) {
      backupVersion = (await adoptExistingPatch(current)).version ?? backupVersion
    }
    if (backupVersion !== current.appVersion) {
      return {
        ok: false,
        message: `备份属于 ${backupVersion ?? '未知版本'}，与当前 ${current.appVersion} 不一致，拒绝还原`,
        action: {
          code: 'revert_version_mismatch',
          params: { backupVersion: backupVersion ?? null, appVersion: current.appVersion },
        },
      }
    }
    try {
      if (typeof patchOps.revertBundle === 'function') {
        const result = await patchOps.revertBundle({ asarPath, backupPath }, { signal })
        if (!result.baselineOk) {
          return {
            ok: false,
            message: '备份与当前应用包的其他条目不一致，拒绝还原',
            action: { code: 'revert_baseline_mismatch' },
          }
        }
      } else {
        if (!(await patchOps.isBaselineFor(backupPath, asarPath))) {
          return {
            ok: false,
            message: '备份与当前应用包的其他条目不一致，拒绝还原',
            action: { code: 'revert_baseline_mismatch' },
          }
        }
        await patchOps.revertFromBackup({ asarPath, backupPath, tempDirectory: scratch })
      }
      persistState({ appliedAt: null, appliedVersion: null, asarSize: null, lastResult: 'reverted' })
      return {
        ok: true,
        message: `已还原官方 ${current.appVersion} 的 app.asar，⌘Q 重启后窗口恢复默认行为`,
        action: { code: 'revert_ok', params: { version: current.appVersion } },
      }
    } catch (error) {
      const message = error instanceof PatchError ? error.message : `还原失败：${error?.message ?? String(error)}`
      return {
        ok: false,
        message,
        action: {
          code: 'revert_failed',
          params: {
            error: message,
            errorCode: error instanceof PatchError ? error.code : null,
            errorParams: error instanceof PatchError ? error.params : null,
          },
        },
      }
    }
  }

  /**
   * Clear saved window geometry (`window-state.json` and any sibling temp files)
   * without touching `app.asar`.
   * @returns {{ ok: boolean, message: string, action: { code: string, params?: object } }} outcome.
   */
  const resetGeometry = () => {
    const current = report()
    const stateFile = current.structured?.stateFilePath
    if (typeof stateFile !== 'string' || stateFile === '') {
      return {
        ok: false,
        message: '未定位到窗口尺寸存档路径',
        action: { code: 'reset_geometry_empty' },
      }
    }
    try {
      const existed = fs.existsSync(stateFile)
      if (existed) fs.rmSync(stateFile, { force: true })
      const dir = path.dirname(stateFile)
      const base = path.basename(stateFile)
      if (fs.existsSync(dir)) {
        for (const name of fs.readdirSync(dir)) {
          if (name.startsWith(`${base}.`) && name.endsWith('.tmp')) {
            try { fs.rmSync(path.join(dir, name), { force: true }) } catch {}
          }
        }
      }
      if (!existed) {
        return {
          ok: true,
          message: '当前没有已保存的窗口尺寸存档',
          action: { code: 'reset_geometry_empty' },
        }
      }
      const markerFile = `${stateFile}${RESET_MARKER_SUFFIX}`
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
      fs.writeFileSync(markerFile, `${new Date().toISOString()}\n`, { mode: 0o600 })
      trace(`reset geometry: removed ${stateFile} and wrote ${markerFile}`)
      return {
        ok: true,
        message: '已清除保存的窗口尺寸与多屏配置，下次启动将使用默认尺寸',
        action: { code: 'reset_geometry_ok' },
      }
    } catch (error) {
      const detail = error?.message ?? String(error)
      return {
        ok: false,
        message: `清除窗口尺寸存档失败：${detail}`,
        action: { code: 'reset_geometry_failed', params: { error: detail } },
      }
    }
  }

  const resolveOutcome = (current, message, action = null) => {
    if (message !== '') return { message, action }
    const stored = stateOps.readState()
    const at = typeof stored.lastMessageAt === 'string' ? Date.parse(stored.lastMessageAt) : Number.NaN
    if (typeof stored.lastMessage === 'string' && stored.lastMessage !== ''
      && stored.lastMessageState === current.state
      && Number.isFinite(at) && Date.now() - at < MESSAGE_TTL_MS) {
      return { message: stored.lastMessage, action: stored.lastAction ?? null }
    }
    return { message: '', action: null }
  }

  const line = (current, message) => {
    const head = current.appVersion === '' ? current.summary : `${current.summary}（${current.appVersion}）`
    const geometry = current.state === 'enabled' && current.savedBounds !== '暂无存档'
      ? `，存档 ${current.savedBounds.split(' @')[0]}`
      : ''
    const tail = resolveOutcome(current, message).message
    const text = `${head}${geometry}${tail === '' ? '' : ` · ${tail}`}`
    return text.length <= 240 ? text : `${text.slice(0, 239)}…`
  }

  const detailLine = current => {
    const parts = []
    if (current.savedBounds !== '暂无存档' && current.savedBounds !== '无') parts.push(`存档 ${current.savedBounds}`)
    if (current.savedMaximized === '是') parts.push('最大化')
    if (current.savedAt !== '无') parts.push(`保存于 ${current.savedAt}`)
    if (current.lastRestore !== '无') {
      const rawTs = String(current.lastRestore).split(' ')[0]
      const parsedMs = Date.parse(rawTs)
      const formattedTs = Number.isFinite(parsedMs) ? new Date(parsedMs).toLocaleString('zh-CN') : rawTs
      parts.push(`最近恢复 ${formattedTs}`)
    }
    parts.push(`补丁 ${current.regionCount} 处`)
    parts.push(`备份 ${current.backup}`)
    return parts.join(' · ').slice(0, 300)
  }

  const buildStatusData = (current, message, action = null) => {
    const resolved = resolveOutcome(current, message, action)
    return JSON.stringify({
      ...current.structured,
      action: resolved.action,
      message: resolved.message,
    })
  }

  const remember = (message, state, action = null) => {
    persistState({
      lastMessage: message,
      lastMessageAt: new Date().toISOString(),
      lastMessageState: state,
      lastAction: action,
    })
  }

  const persist = async (patch, attempt) => {
    const written = await writeConfig(patch)
    if (!written) scheduleRetry(attempt + 1)
    return written
  }

  /**
   * Recompute the status line and act on settings switches.
   * @param {string} reason - trigger that woke this pass.
   * @param {number} [attempt] - retry counter.
   */
  const refresh = async (reason, attempt = 0) => {
    if (busy) {
      pendingReason = reason
      return
    }
    busy = true
    try {
      await serialized(async () => {
        let current = report()
        if (current.state === 'enabled') await adoptExistingPatch(current)
        if (reason === 'activate') {
          persistState({ lastMessage: null, lastMessageAt: null, lastMessageState: null, lastAction: null })
        }
        const switchOn = readConfig('reapplyNow') === true
        const revertOn = readConfig('revertNow') === true
        const resetOn = readConfig('resetGeometryNow') === true
        const refreshOn = readConfig('refreshNow') === true
        trace(`refresh(${reason}) state=${current.state} switch=${switchOn} revert=${revertOn} reset=${resetOn} refresh=${refreshOn} auto=${readConfig('autoReapply') === true}`)
        if (resetOn) {
          const outcome = resetGeometry()
          current = report()
          remember(outcome.message, current.state, outcome.action)
          await persist({
            status: line(current, outcome.message),
            details: detailLine(current),
            statusData: buildStatusData(current, outcome.message, outcome.action),
            resetGeometryNow: false,
            ...(refreshOn ? { refreshNow: false } : {}),
          }, attempt)
          return
        }
        if (revertOn) {
          const outcome = await revertPatch()
          current = report()
          remember(outcome.message, current.state, outcome.action)
          await persist({
            status: line(current, outcome.message),
            details: detailLine(current),
            statusData: buildStatusData(current, outcome.message, outcome.action),
            revertNow: false,
            ...(switchOn ? { reapplyNow: false } : {}),
            ...(refreshOn ? { refreshNow: false } : {}),
          }, attempt)
          return
        }
        if (switchOn) {
          const outcome = await patchNow('switch')
          current = report()
          remember(outcome.message, current.state, outcome.action)
          await persist({
            status: line(current, outcome.message),
            details: detailLine(current),
            statusData: buildStatusData(current, outcome.message, outcome.action),
            reapplyNow: false,
            ...(refreshOn ? { refreshNow: false } : {}),
          }, attempt)
          return
        }
        if (current.state === 'absent' && readConfig('autoReapply') === true) {
          const outcome = await patchNow('auto')
          current = report()
          remember(outcome.message, current.state, outcome.action)
          await persist({
            status: line(current, outcome.message),
            details: detailLine(current),
            statusData: buildStatusData(current, outcome.message, outcome.action),
            ...(refreshOn ? { refreshNow: false } : {}),
          }, attempt)
          return
        }
        const patch = {}
        const nextStatus = line(current, '')
        const nextDetails = detailLine(current)
        const nextStatusData = buildStatusData(current, '')
        if (readConfig('status') !== nextStatus) patch.status = nextStatus
        if (readConfig('details') !== nextDetails) patch.details = nextDetails
        if (readConfig('statusData') !== nextStatusData) patch.statusData = nextStatusData
        if (refreshOn) patch.refreshNow = false
        if (Object.keys(patch).length > 0) await persist(patch, attempt)
      })
    } catch (error) {
      trace(`refresh(${reason}) failed: ${error?.stack ?? String(error)}`)
      const failPatch = {
        status: `窗口记忆检查失败：${error?.message ?? String(error)}`,
        statusData: '',
      }
      if (readConfig('reapplyNow') === true) failPatch.reapplyNow = false
      if (readConfig('revertNow') === true) failPatch.revertNow = false
      if (readConfig('resetGeometryNow') === true) failPatch.resetGeometryNow = false
      if (readConfig('refreshNow') === true) failPatch.refreshNow = false
      await writeConfig(failPatch)
      scheduleRetry(attempt + 1)
    } finally {
      busy = false
      if (pendingReason !== undefined) {
        const next = pendingReason
        pendingReason = undefined
        scheduleRefresh(next)
      }
    }
  }

  /**
   * Run one `window_keeper` tool action through the same serialized queue.
   * @param {'status' | 'apply' | 'revert'} requested - requested action.
   * @param {AbortSignal} [signal] - optional abort signal.
   * @returns {Promise<object>} strict schema-compliant tool output.
   */
  const executeToolAction = (requested, signal) => serialized(async () => {
    signal?.throwIfAborted?.()
    let outcome = null
    if (requested === 'apply') outcome = await patchNow('tool', signal)
    else if (requested === 'revert') outcome = await revertPatch(signal)
    else if (requested === 'reset_geometry') outcome = resetGeometry()
    const current = report()
    const message = outcome?.message ?? ''
    if (outcome !== null && message !== '') remember(message, current.state, outcome.action)
    if (requested !== 'status') {
      await writeConfig({
        status: line(current, message),
        details: detailLine(current),
        statusData: buildStatusData(current, message, outcome?.action ?? null),
      })
    }
    const { structured: _ignored, ...publicReport } = current
    return { ...publicReport, action: requested, message }
  })

  return {
    ownBundle,
    bundleGuard,
    refresh,
    executeToolAction,
    patchNow,
    revertPatch,
    resetGeometry,
    adoptExistingPatch,
  }
}
