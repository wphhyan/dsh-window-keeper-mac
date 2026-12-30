/**
 * Async Worker Thread wrappers around `lib/patch.js` heavy disk operations,
 * backed by a lazy idle-TTL warm Worker to avoid repeated Electron worker spawns.
 */

import { Worker } from 'node:worker_threads'
import { PatchError } from './patch.js'

const WORKER_URL = new URL('./patch-worker.js', import.meta.url)
const IDLE_TTL_MS = 30_000

let sharedWorker = null
let idleTimer = null
let nextId = 1
const pending = new Map()

function clearIdleTimer() {
  if (idleTimer !== null) {
    clearTimeout(idleTimer)
    idleTimer = null
  }
}

function scheduleIdleShutdown() {
  clearIdleTimer()
  if (sharedWorker === null || pending.size > 0) return
  sharedWorker.unref()
  idleTimer = setTimeout(() => {
    idleTimer = null
    terminateSharedWorker()
  }, IDLE_TTL_MS)
  idleTimer.unref?.()
}

function terminateSharedWorker(reasonError) {
  clearIdleTimer()
  const worker = sharedWorker
  sharedWorker = null
  if (worker !== null) {
    try {
      void worker.terminate()
    } catch {}
  }
  if (reasonError !== undefined && pending.size > 0) {
    for (const [id, entry] of pending) {
      pending.delete(id)
      entry.cleanup()
      entry.reject(reasonError)
    }
  }
}

function ensureWorker() {
  if (sharedWorker !== null) return sharedWorker
  const worker = new Worker(WORKER_URL, { execArgv: [] })
  worker.on('message', msg => {
    const entry = pending.get(msg?.id)
    if (entry === undefined) return
    pending.delete(msg.id)
    entry.cleanup()
    scheduleIdleShutdown()
    if (msg?.ok) {
      entry.resolve(msg.result)
      return
    }
    const err = msg?.isPatchError
      ? new PatchError(msg.message, msg.code ?? null, msg.params ?? null)
      : new Error(msg?.message ?? 'Worker failed')
    entry.reject(err)
  })
  worker.on('error', error => {
    if (sharedWorker === worker) terminateSharedWorker(error)
  })
  worker.on('exit', code => {
    if (sharedWorker === worker) {
      sharedWorker = null
      terminateSharedWorker(new Error(`Patch worker exited unexpectedly with code ${code}`))
    }
  })
  sharedWorker = worker
  return worker
}

/**
 * Run one heavy archive operation in the warm Worker Thread.
 * @param {'applyBundle' | 'upgradeBundle' | 'revertBundle' | 'isBaselineFor'} op - operation name.
 * @param {object} args - serializable arguments.
 * @param {object} [options] - timeout and AbortSignal controls.
 * @returns {Promise<unknown>} worker operation result.
 */
function runWorker(op, args, { timeoutMs = 90_000, signal } = {}) {
  signal?.throwIfAborted?.()
  return new Promise((resolve, reject) => {
    const worker = ensureWorker()
    clearIdleTimer()
    worker.ref()
    const id = nextId
    nextId += 1

    let timer = null
    let onAbort = null
    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      if (signal && onAbort !== null) {
        signal.removeEventListener('abort', onAbort)
        onAbort = null
      }
    }

    if (signal) {
      onAbort = () => {
        if (!pending.has(id)) return
        terminateSharedWorker(signal.reason ?? new Error('Operation aborted'))
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }

    timer = setTimeout(() => {
      if (!pending.has(id)) return
      const seconds = Math.round(timeoutMs / 1000)
      terminateSharedWorker(new PatchError(`归档后台任务超时（${seconds} 秒）`, 'worker_timeout', { seconds }))
    }, timeoutMs)

    pending.set(id, { resolve, reject, cleanup })
    worker.postMessage({ id, op, args })
  })
}

/**
 * Explicitly terminate any warm background Worker Thread.
 */
export function shutdownWorker() {
  terminateSharedWorker(pending.size > 0 ? new Error('Worker shut down') : undefined)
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
 * Smoothly upgrade an already-patched archive from its pristine backup inside a Worker Thread.
 * @param {object} args - `{ asarPath, backupPath, tempDirectory }`.
 * @param {object} [options] - `{ timeoutMs, signal }`.
 * @returns {Promise<{ originalBytes: number, patchedBytes: number, fileSize: number }>} size facts.
 */
export function upgradeBundleAsync(args, options) {
  return runWorker('upgradeBundle', args, options)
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
  return runWorker('isBaselineFor', {
    backupPath,
    asarPath,
    baselineReceipt: options?.receipt ?? null,
  }, options)
}
