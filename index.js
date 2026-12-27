/**
 * Window memory keeper — Host half.
 *
 * The window geometry itself is saved and restored by the Electron main process;
 * a plugin runs in the desktop host child process and cannot reach a BrowserWindow.
 * This plugin owns everything around that patch: it reports whether the patch is
 * still in place after a DSH upgrade, applies it again when the user turns the
 * settings switch on, and keeps a pristine backup for a one-step revert.
 */

import { createRequire } from 'node:module'
import { REPORT_FIELDS, createHostController, renderReport } from './lib/controller.js'
import { shutdownWorker } from './lib/patch-async.js'

export const name = 'window-keeper-mac'

export const inject = ['tools', 'configEditor']

/**
 * Load the schema factory.
 *
 * A linked development bundle resolves its imports from its own directory, which
 * need not sit under the profile's `node_modules`; fall back to the schema copy
 * that ships with the running dsh installation.
 * @returns {Promise<object>} schemastery factory.
 */
async function loadSchema() {
  try {
    return (await import('@deepseek-ai/schemastery')).default
  } catch {}
  const require = createRequire(import.meta.url)
  const anchor = process.env.DSH_INSTALL_DIR ?? ''
  const resolved = require.resolve('@deepseek-ai/schemastery', { paths: [anchor] })
  const loaded = require(resolved)
  return loaded.default ?? loaded
}

const z = await loadSchema()

export const Config = z.object({
  appPath: z.string().default('').volatile()
    .description('应用包路径；留空则从运行中的可执行文件自动定位。'),
  autoReapply: z.boolean().default(false).volatile()
    .description('检测到补丁缺失或有新版补丁可升级时自动应用；仍需 ⌘Q 重启才生效。'),
  reapplyNow: z.boolean().default(false).volatile()
    .description('「重新启用」开关：打开后立即打补丁，完成或失败后自动关闭。'),
  revertNow: z.boolean().default(false).volatile()
    .description('「还原」开关：打开后立即还原本插件保存的官方 app.asar，完成或失败后自动关闭。'),
  resetGeometryNow: z.boolean().default(false).volatile()
    .description('「清除记忆尺寸」开关：打开后立即清除已保存的窗口尺寸存档，完成后自动关闭。'),
  refreshNow: z.boolean().default(false).volatile()
    .description('「刷新」开关：打开后立即重新检测应用包与窗口尺寸存档状态，完成后自动关闭。'),
  status: z.string().default('').volatile()
    .description('只读（由插件写回，手改会被下一次刷新覆盖）：最近一次检查或操作的结果。'),
  details: z.string().default('').volatile()
    .description('只读（由插件写回，手改会被下一次刷新覆盖）：存档尺寸、最近一次恢复时间与可回滚备份。'),
  statusData: z.string().default('').volatile()
    .description('只读（由插件写回）：结构化状态数据，供设置页按界面语言渲染。'),
})

/**
 * @param {object} ctx - plugin context.
 * @param {object} config - live plugin configuration (volatile fields expose `get()`).
 */
export function apply(ctx, config) {
  let timer

  const hmr = () => {
    try {
      return ctx.get('hmr')
    } catch {
      return undefined
    }
  }

  /**
   * Run configuration work outside an inherited HMR transaction.
   * @param {() => Promise<unknown>} operation - work to run.
   * @returns {Promise<unknown>} operation result.
   */
  const outsideHmr = operation => {
    const storage = hmr()?.executing
    if (storage !== undefined && typeof storage.exit === 'function') return storage.exit(operation)
    return operation()
  }

  const readConfig = field => {
    const value = config?.[field]
    return typeof value?.get === 'function' ? value.get() : value
  }

  let ownWriteUntil = 0
  const isOwnWriteEvent = () => Date.now() <= ownWriteUntil

  const writeConfig = async patch => {
    const entry = ctx.fiber?.entry
    const editor = ctx.get('configEditor')
    if (entry === undefined || editor === undefined) return false
    ownWriteUntil = Date.now() + 300
    try {
      await outsideHmr(() => editor.edit(entry, current => ({ ...current, ...patch })))
      ownWriteUntil = Date.now() + 200
      return true
    } catch {
      ownWriteUntil = 0
      return false
    }
  }

  const schedule = reason => {
    if (timer !== undefined) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      void controller.refresh(reason)
    }, 120)
  }

  const scheduleRetry = attempt => {
    if (attempt > 3) return
    if (timer !== undefined) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      void controller.refresh(`retry${attempt}`, attempt)
    }, 1500 * attempt)
  }

  const controller = createHostController({
    readConfig,
    writeConfig,
    scheduleRetry,
    scheduleRefresh: schedule,
  })

  ctx.effect(() => () => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
    shutdownWorker()
  })

  // Writes made by this controller itself (status/details/switch reset) would
  // otherwise fire the same events and schedule a redundant second refresh.
  ctx.on('loader/volatile-update', () => {
    if (isOwnWriteEvent()) return
    schedule('switch')
  })
  ctx.on('settings/document-updated', id => {
    const ownId = ctx.fiber?.entry?.options?.id ?? name
    if (id !== undefined && id !== ownId) return
    if (isOwnWriteEvent()) return
    schedule('settings')
  })

  const initial = setTimeout(() => {
    void controller.refresh('activate')
  }, 50)
  ctx.effect(() => () => clearTimeout(initial))

  const definition = {
    name: 'window_keeper',
    description:
      'Check, apply, or revert DeepSeek Harness Desktop window-size memory. The geometry is saved and restored by '
      + 'an Electron main-process patch inside app.asar; a DSH upgrade replaces that file and silently disables it. '
      + '`status` reports the current state and the saved geometry, `apply` re-installs or upgrades the patch (a restart '
      + 'is needed afterwards), `revert` restores the pristine application archive this plugin backed up, and '
      + '`reset_geometry` clears the saved window geometry and display profiles.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'apply', 'revert', 'reset_geometry'],
          description: 'status reads the state; apply installs or upgrades the patch; revert restores the official bundle; reset_geometry clears saved window geometry.',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          state: { type: 'string', enum: ['enabled', 'absent', 'unpatchable', 'not-found'] },
          summary: { type: 'string' },
          appVersion: { type: 'string' },
          appPath: { type: 'string' },
          regionCount: { type: 'integer' },
          pendingRestart: { type: 'boolean' },
          savedBounds: { type: 'string' },
          savedMaximized: { type: 'string' },
          savedAt: { type: 'string' },
          lastRestore: { type: 'string' },
          backup: { type: 'string' },
          notes: { type: 'string' },
          action: { type: 'string', enum: ['status', 'apply', 'revert', 'reset_geometry'] },
          message: { type: 'string' },
        },
        required: REPORT_FIELDS,
        additionalProperties: false,
      },
      render(_args, value) {
        return renderReport(value)
      },
    },
    async execute(args, exec) {
      exec.signal?.throwIfAborted()
      const requested = typeof args?.action === 'string' ? args.action : 'status'
      return controller.executeToolAction(requested, exec.signal)
    },
  }

  ctx.effect(() => ctx.tools.register(definition))
}
