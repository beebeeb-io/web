/**
 * LD-0001 PR-C review item 12 — the preview re-renders at most once per
 * 150 ms while a whole-file transfer runs, plus on every phase change and on
 * the final `done` event. The clock is injectable so the rule is testable
 * without bun's fake timers.
 */
import type { TransferProgress } from './encrypted-download'

export const TRANSFER_UI_THROTTLE_MS = 150

type Timer = ReturnType<typeof setTimeout>

export interface TransferThrottle {
  /** Feed one progress event. */
  push(p: TransferProgress): void
  /** Emit the most recent deferred event now (if any). */
  flush(): void
  /** Drop a deferred event and its timer (effect cleanup). */
  cancel(): void
  /**
   * Forget everything (C7): the next event is treated as the first of a new
   * transfer and emits at once. Call it when a retry attempt starts.
   */
  reset(): void
}

export function createTransferThrottle(
  onUpdate: (p: TransferProgress) => void,
  now: () => number = () => Date.now(),
  schedule: (fn: () => void, ms: number) => Timer = (fn, ms) => setTimeout(fn, ms),
  cancelTimer: (t: Timer) => void = (t) => clearTimeout(t),
): TransferThrottle {
  let lastEmit = Number.NEGATIVE_INFINITY
  let lastPhase: TransferProgress['phase'] | null = null
  let pending: TransferProgress | null = null
  let timer: Timer | null = null

  const emit = (p: TransferProgress) => {
    pending = null
    lastEmit = now()
    lastPhase = p.phase
    onUpdate(p)
  }

  const clear = () => {
    if (timer !== null) {
      cancelTimer(timer)
      timer = null
    }
  }

  return {
    push(p) {
      const immediate =
        p.phase !== lastPhase || p.phase === 'done' || now() - lastEmit >= TRANSFER_UI_THROTTLE_MS
      if (immediate) {
        clear()
        emit(p)
        return
      }
      pending = p
      if (timer === null) {
        timer = schedule(() => {
          timer = null
          if (pending) emit(pending)
        }, TRANSFER_UI_THROTTLE_MS)
      }
    },
    flush() {
      clear()
      if (pending) emit(pending)
    },
    cancel() {
      clear()
      pending = null
    },
    reset() {
      clear()
      pending = null
      lastEmit = Number.NEGATIVE_INFINITY
      lastPhase = null
    },
  }
}

/**
 * Runs `run` at once, and while more calls come in again at most every `ms`.
 * The last call always gets a run after it, so nothing stays behind.
 */
export function atMostEvery(run: () => void, ms: number): () => void {
  let timer: Timer | null = null
  let again = false
  const go = () => {
    again = false
    timer = setTimeout(() => {
      timer = null
      if (again) go()
    }, ms)
    run()
  }
  return () => {
    if (timer === null) go()
    else again = true
  }
}

/** How long progress of upload cards is gathered before it is shown in one go. */
const CARD_PROGRESS_MS = 100

export interface CardProgress<T> {
  /** The newest progress of one card. */
  push(id: string, progress: T): void
  /** Forget what is not shown yet: the card got another state. */
  drop(id: string): void
}

/** Progress of many cards at once: `show` gets the newest of each, ten times a second at most. */
export function createCardProgress<T>(show: (newest: ReadonlyMap<string, T>) => void): CardProgress<T> {
  let newest = new Map<string, T>()
  let timer: Timer | null = null
  return {
    push(id, progress) {
      newest.set(id, progress)
      timer ??= setTimeout(() => {
        timer = null
        const ready = newest
        newest = new Map()
        if (ready.size > 0) show(ready)
      }, CARD_PROGRESS_MS)
    },
    drop(id) { newest.delete(id) },
  }
}
