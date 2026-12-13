/**
 * Async Worker Thread wrappers around `lib/patch.js` heavy disk operations.
 */

import { Worker } from 'node:worker_threads'
import { PatchError } from './patch.js'

const WORKER_URL = new URL('./patch-worker.js', import.meta.url)

/**
 * Run one heavy archive operation in a dedicated one-shot Worker Thread.
 * @param {'applyBundle' | 'revertBundle' | 'isBaselineFor'} op - operation name.
 * @param {object} args - serializable arguments.
 * @param {object} [options] - timeout and AbortSignal controls.
 * @returns {Promise<unknown>} worker operation result.
 */
function runWorker(op, args, { timeoutMs = 90_000, signal } = {}) {
  signal?.throwIfAborted?.()
  return new Promise((resolve, reject) => {
    const worker = new Worker(WORKER_URL, { workerData: { op, args }, execArgv: [] })
    let settled = false
    let timer

    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer)
      if (signal && onAbort) signal.removeEventListener('abort', onAbort)
    }
    const settleResolve = value => {
      if (settled) return
      settled = true
      cleanup()
      resolve(value)
    }
    const settleReject = err => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    }
    const onAbort = () => {
      void worker.terminate()
      settleReject(signal.reason ?? new Error('Operation aborted'))
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })

    timer = setTimeout(() => {
      void worker.terminate()
      settleReject(new PatchError(`归档后台任务超时（${Math.round(timeoutMs / 1000)} 秒）`))
    }, timeoutMs)

    worker.once('message', msg => {
      if (msg?.ok) {
        settleResolve(msg.result)
        return
      }
      const err = msg?.isPatchError
        ? new PatchError(msg.message, msg.code ?? null, msg.params ?? null)
        : new Error(msg?.message ?? 'Worker failed')
      settleReject(err)
    })
    worker.once('error', error => settleReject(error))
    worker.once('exit', code => {
      if (!settled) {
        settleReject(new Error(`Patch worker exited unexpectedly with code ${code}`))
      }
    })
  })
}

/**
 * Prepare backup, install patch, and verify inside a Worker Thread.
 * @param {object} args - `{ asarPath, backupPath, version, previousVersion, tempDirectory }`.
 * @param {object} [options] - `{ timeoutMs, signal }`.
 * @returns {Promise<{ originalBytes: number, patchedBytes: number, fileSize: number }>} size facts.
 */
export function applyBundleAsync(args, options) {
  return runWorker('applyBundle', args, options)
}

/**
 * Verify baseline and restore official archive inside a Worker Thread.
 * @param {object} args - `{ asarPath, backupPath }`.
 * @param {object} [options] - `{ timeoutMs, signal }`.
 * @returns {Promise<{ baselineOk: boolean }>} revert outcome.
 */
export function revertBundleAsync(args, options) {
  return runWorker('revertBundle', args, options)
}

/**
 * Check whether `backupPath` is a valid baseline for `asarPath` inside a Worker Thread.
 * @param {string} backupPath - candidate backup archive.
 * @param {string} asarPath - live archive.
 * @param {object} [options] - `{ timeoutMs, signal }`.
 * @returns {Promise<boolean>} baseline check result.
 */
export function isBaselineForAsync(backupPath, asarPath, options) {
  return runWorker('isBaselineFor', { backupPath, asarPath }, options)
}
