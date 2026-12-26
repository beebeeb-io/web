// ─── Crypto service ─────────────────────────────────
// Proxies all WASM crypto operations to a Web Worker via Comlink.
// Master key lives in memory on the main thread only.
//
// Memory-cap restart:
//   WebAssembly linear memory only grows — it never shrinks. After a long
//   session involving many large encrypt/decrypt ops the worker can hold
//   hundreds of MB. We periodically check the worker's reported memory
//   usage and, when it crosses MEMORY_THRESHOLD_BYTES, terminate it and
//   spawn a fresh worker. All consumer calls funnel through `withProxy`,
//   which gates new ops on `restartPromise` while a restart is in flight
//   and tracks `inFlight` so the swap waits for outstanding ops to drain.

import * as Comlink from 'comlink'
import type { CryptoWorker } from '../../workers/crypto.worker'

/** Soft cap on WASM linear-memory bytes before we recycle the worker. */
const MEMORY_THRESHOLD_BYTES = 256 * 1024 * 1024
/** Check memory every N completed ops (cheap: a single Comlink round-trip). */
const MEM_CHECK_INTERVAL = 16
/** How long a new worker may take to load; long enough for a slow connection. */
const WORKER_START_LIMIT_MS = 60_000
/** How long a password step waits for its own worker before it uses the shared one. */
const OWN_WORKER_START_MS = 10_000

let currentWorker: Worker | null = null
let workerProxy: Comlink.Remote<CryptoWorker> | null = null
let initPromise: Promise<void> | null = null

// ── Restart coordination state ──────────────────────────────────────────────
// `inFlight` counts ops that have grabbed `workerProxy` and not yet resolved.
// `restartPromise`, when set, blocks new ops at the gate inside `withProxy`.
// `idleNotifier`, when set, is resolved as soon as `inFlight` returns to 0.
let inFlight = 0
let restartPromise: Promise<void> | null = null
let opsSinceMemCheck = 0
let idleNotifier: (() => void) | null = null

/**
 * A worker with WASM ready. Fails when its script or the WASM does not load:
 * a script that never ran answers nothing, so only the worker's own error event
 * or the time limit tells. The next call then starts a new one.
 */
async function startWorker(limitMs = WORKER_START_LIMIT_MS): Promise<{ worker: Worker; proxy: Comlink.Remote<CryptoWorker> }> {
  const worker = new Worker(
    new URL('../../workers/crypto.worker.ts', import.meta.url),
    { type: 'module' },
  )
  let limit: ReturnType<typeof setTimeout> | undefined
  try {
    const proxy = Comlink.wrap<CryptoWorker>(worker)
    await Promise.race([
      proxy.init(),
      new Promise<never>((_, reject) => {
        const fail = () => reject(new Error('Encryption could not be loaded. Check your connection and reload the page.'))
        worker.onerror = fail
        worker.onmessageerror = fail
        limit = setTimeout(fail, limitMs)
      }),
    ])
    return { worker, proxy }
  } catch (err) {
    worker.terminate()
    throw err
  } finally {
    clearTimeout(limit)
    worker.onerror = null
    worker.onmessageerror = null
  }
}

/** Spawn the crypto worker and initialize WASM inside it (singleton). */
export async function initCrypto(): Promise<void> {
  if (workerProxy) return
  if (initPromise) return initPromise

  initPromise = (async () => {
    const { worker, proxy } = await startWorker()
    currentWorker = worker
    workerProxy = proxy
  })()

  try {
    await initPromise
  } finally {
    // Allow re-init after a terminate(): once `workerProxy` is null again
    // a later `initCrypto()` should run the spawn flow.
    initPromise = null
  }
}

function notifyIdleIfReached(): void {
  if (inFlight === 0 && idleNotifier) {
    const n = idleNotifier
    idleNotifier = null
    n()
  }
}

function waitForIdle(): Promise<void> {
  if (inFlight === 0) return Promise.resolve()
  return new Promise<void>((resolve) => {
    // Only one waiter ever — the restart driver. We don't have multiple
    // restart drivers because `restartPromise` itself gates concurrency.
    idleNotifier = resolve
  })
}

/**
 * Run `fn` against the current worker proxy with concurrency tracking.
 *
 * - Waits for any in-flight restart before grabbing the proxy
 * - Lazily initializes the worker on first call
 * - Increments `inFlight` for the duration of the call so a concurrent
 *   restart driver can wait for the op to settle before terminating
 * - After the call resolves, periodically polls memory usage and triggers
 *   a restart if the soft cap is exceeded
 */
/** @internal The worker-proxy gate, shared with the crypto/* modules. */
export async function withProxy<T>(
  fn: (proxy: Comlink.Remote<CryptoWorker>) => Promise<T>,
): Promise<T> {
  // Gate: block new ops while a restart is in flight.
  while (restartPromise) {
    await restartPromise
  }
  if (!workerProxy) {
    await initCrypto()
  }
  const proxy = workerProxy
  if (!proxy) {
    throw new Error('Crypto worker not initialized — call initCrypto() first')
  }

  inFlight++
  try {
    return await fn(proxy)
  } finally {
    inFlight--
    notifyIdleIfReached()
    opsSinceMemCheck++
    if (opsSinceMemCheck >= MEM_CHECK_INTERVAL && !restartPromise) {
      opsSinceMemCheck = 0
      // Fire and forget — restart runs in its own async context.
      void maybeRestart()
    }
  }
}

/**
 * Run an op that stretches a password or the 12 words (Argon2id) in a worker of
 * its own, which stops right after. The stretch needs 256 MiB for a moment and WASM memory
 * never shrinks: in the shared worker it stayed for the life of the page (the
 * search index lives there, so that worker cannot be recycled), and a phone
 * closes the page that holds the most. Only for ops that carry their whole
 * state in their arguments and result.
 *
 * If a second worker cannot start, the op runs in the shared one, as before.
 */
export async function withPasswordStep<T>(
  fn: (proxy: Comlink.Remote<CryptoWorker>) => Promise<T>,
): Promise<T> {
  let own: Awaited<ReturnType<typeof startWorker>>
  try {
    own = await startWorker(OWN_WORKER_START_MS)
  } catch (err) {
    console.warn('[crypto] no separate worker for the password step', err)
    return withProxy(fn)
  }
  try {
    return await fn(own.proxy)
  } finally {
    own.worker.terminate()
  }
}

/** Runs ops against one fixed worker: the shared one (`withProxy`) or an own one. */
export type WorkerRun = <T>(fn: (proxy: Comlink.Remote<CryptoWorker>) => Promise<T>) => Promise<T>

export interface OwnWorker {
  run: WorkerRun
  /** Ends the worker and gives its memory back. Safe to call more than once. */
  stop: () => void
}

/**
 * A worker of its own for state that lives across several calls, such as a
 * sign-up: the caller keeps it from begin to end and stops it when it is done.
 * For a single password op, use `withPasswordStep`.
 *
 * If a second worker cannot start, `run` uses the shared one and `stop` does nothing.
 */
export async function startOwnWorker(): Promise<OwnWorker> {
  let own: Awaited<ReturnType<typeof startWorker>>
  try {
    own = await startWorker(OWN_WORKER_START_MS)
  } catch (err) {
    console.warn('[crypto] no separate worker for the password step', err)
    return { run: withProxy, stop: () => {} }
  }
  // A terminated worker never answers, so every op also waits for this one.
  let stopped = false
  let rejectGone: (reason: Error) => void = () => {}
  const gone = new Promise<never>((_, reject) => {
    rejectGone = reject
  })
  // Stopping while no op runs is normal, not an unhandled rejection.
  gone.catch(() => {})
  return {
    run: (fn) => (stopped ? gone : Promise.race([fn(own.proxy), gone])),
    stop: () => {
      if (stopped) return
      stopped = true
      own.worker.terminate()
      rejectGone(new Error('The worker was stopped.'))
    },
  }
}

/**
 * True while the worker owns a stateful instance that a recycle would orphan:
 * each is a pointer into THIS worker's WASM memory, addressed from the main
 * thread by handle. A streaming encryptor (an upload; terminating mid-upload
 * would break finish()'s integrity guard), a content decryptor (a download,
 * task 1943), the search index (B4; long-lived, tiny) or a signup ceremony
 * (password, phrase and master key, task 1745). Direct proxy calls: they do
 * not count as in-flight ops.
 */
async function hasLiveWorkerInstances(proxy: Comlink.Remote<CryptoWorker>): Promise<boolean> {
  return (
    (await proxy.liveEncryptorCount()) > 0 ||
    (await proxy.liveDecryptorCount()) > 0 ||
    (await proxy.liveReaderCount()) > 0 ||
    (await proxy.liveWriteTargetCount()) > 0 ||
    (await proxy.liveSearchIndexCount()) > 0 ||
    (await proxy.liveCeremonyCount()) > 0
  )
}

/**
 * Check WASM memory usage; if above the threshold, terminate the worker
 * and spawn a fresh one. Safe to call concurrently — `restartPromise`
 * serializes the actual swap.
 */
async function maybeRestart(): Promise<void> {
  if (restartPromise || !workerProxy) return
  let bytes = 0
  try {
    // Direct call (not via withProxy) so the memory probe itself doesn't
    // bump `inFlight` and deadlock the drain step below.
    bytes = await workerProxy.getMemoryUsage()
  } catch (err) {
    // If the worker has gone away (terminate raced us) just bail; the next
    // op will lazily re-init.
    console.warn('[crypto] getMemoryUsage failed', err)
    return
  }
  // Nearly always the answer, so it is asked first.
  if (bytes <= MEMORY_THRESHOLD_BYTES) return
  // LIVE-INSTANCE GUARD (hasLiveWorkerInstances): never recycle the worker
  // while it owns an encryptor, a content decryptor, the search index or a
  // signup ceremony. Checked here, before taking the restart lock, and again
  // under the lock once in-flight ops have drained. The index is name-only
  // (tiny), so blocking the recycle while one is live costs nothing: the
  // memory cap is only ever hit by a large upload or download, which the
  // encryptor and decryptor guards cover.
  try {
    if (!workerProxy || (await hasLiveWorkerInstances(workerProxy))) return
  } catch (err) {
    // Worker went away (terminate raced us) — bail; the next op lazily re-inits.
    console.warn('[crypto] live-instance count failed', err)
    return
  }
  // Re-check the lock — another driver may have raced us past the entry
  // guard while we were awaiting the worker. The next assignment must
  // be synchronous so a parallel driver sees a non-null restartPromise.
  if (restartPromise) return

  // Take the restart lock. Any new `withProxy` call now blocks until we're
  // done. Existing in-flight ops continue against the old worker and we
  // wait for them to settle before terminating.
  restartPromise = (async () => {
    try {
      await waitForIdle()
      // Re-check under the lock (Codex P2 on web#170): an op admitted between
      // the check above and taking the lock (a download creating its
      // decryptor, an upload its encryptor) has now finished and may own a
      // live instance in this worker. Recycling now would orphan its handle.
      // New ops stay blocked until this promise settles.
      const current = workerProxy
      if (!current || (await hasLiveWorkerInstances(current))) return
      const oldWorker = currentWorker
      currentWorker = null
      workerProxy = null
      try {
        oldWorker?.terminate()
      } catch (err) {
        console.warn('[crypto] worker.terminate() failed', err)
      }
      const { worker, proxy } = await startWorker()
      currentWorker = worker
      workerProxy = proxy
      // Best-effort observability — useful when watching the manual test.
      console.info(
        `[crypto] worker recycled at ${(bytes / (1024 * 1024)).toFixed(1)} MB WASM memory`,
      )
    } catch (err) {
      console.error('[crypto] worker restart failed', err)
      // Leave workerProxy null — the next withProxy() will run initCrypto()
      // which spawns a fresh worker from scratch.
    }
  })()
  try {
    await restartPromise
  } finally {
    restartPromise = null
  }
}

/**
 * Test-only hook: reports the current memory threshold + state. Not part
 * of the public API. Kept un-exported in production builds.
 */
export const __cryptoRestartInternals = {
  getInFlight: () => inFlight,
  getMemoryThresholdBytes: () => MEMORY_THRESHOLD_BYTES,
  isRestarting: () => restartPromise !== null,
  /** Test-only: the memory check every 16th completed op triggers, run now. */
  checkMemoryNow: () => maybeRestart(),
  /** Test-only: forget a test's fake worker (terminates nothing). */
  forgetWorkerForTests: () => {
    currentWorker = null
    workerProxy = null
    initPromise = null
    restartPromise = null
    inFlight = 0
    opsSinceMemCheck = 0
  },
}
