// Retries a network call with backoff only for transport errors.
import { ApiError } from './api'
import { secondsFrom, sleepAbortable } from './server-busy-retry'

/** Seconds between the tries. */
const SHORT_WAITS = [1, 2, 4]
/** For what has something to lose: about two minutes. */
const PATIENT_WAITS = [1, 2, 4, 8, 15, 30, 30, 30]
const JITTER = 0.2
/** The longest pause before a next try while the browser says it is offline. The server keeps an upload open for an hour. */
const OFFLINE_WAIT_MS = 5 * 60_000
/** The longest pause a busy server is given; one that asks for more has refused. */
const BUSY_WAIT_SECONDS = 60
/** The server, or what stands before it, could not take the request now. */
const BUSY = new Set([408, 429, 502, 503, 504])

/** No line, or a busy server: the same request can work a moment later. */
export const mayPass = (err: unknown): boolean => err instanceof ApiError && (err.status === 0 || BUSY.has(err.status))

export interface NetworkRetryOptions {
  /**
   * An upload that goes on after a dropped line: more tries, and while the
   * browser says it is offline the next one waits until the line is back.
   */
  patient?: boolean
  /** Also wait for a busy server. Only for a request that is harmless to send twice. */
  busy?: boolean
  /** Told when the call is waiting before another try, and when the wait is over. */
  onWait?: (waiting: boolean) => void
}

const isOffline = () => typeof window !== 'undefined' && typeof navigator !== 'undefined' && navigator.onLine === false

/** Waits until the browser is online again, at most `OFFLINE_WAIT_MS`. */
async function untilOnline(signal?: AbortSignal): Promise<void> {
  const wait = new AbortController()
  const stop = () => wait.abort()
  window.addEventListener('online', stop)
  signal?.addEventListener('abort', stop)
  try {
    if (!signal?.aborted) await sleepAbortable(OFFLINE_WAIT_MS, wait.signal).catch(() => {})
  } finally {
    window.removeEventListener('online', stop)
    signal?.removeEventListener('abort', stop)
  }
  if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError')
}

/** Seconds a busy server asks for (0 when it does not say), or null when `err` is another answer. */
function busySeconds(err: unknown): number | null {
  if (!(err instanceof ApiError) || !BUSY.has(err.status)) return null
  const asked = secondsFrom(err.details?.retry_after) ?? 0
  return asked <= BUSY_WAIT_SECONDS ? asked : null
}

/**
 * Wrap a network call so a network-class failure (`ApiError(_, status === 0)`,
 * i.e. `fetch` itself threw before getting any response) is retried with
 * exponential backoff. HTTP errors (4xx/5xx) bubble immediately — those are
 * deterministic, not transient — except a busy server's with `busy`.
 *
 * Honours an optional AbortSignal: if the caller cancels during a delay window
 * we throw an AbortError instead of retrying.
 *
 * Shared by uploads (`encrypted-upload.ts`) and share downloads (`share-view`).
 */
export async function withNetworkRetry<T>(
  fn: () => Promise<T>,
  signal?: AbortSignal,
  { patient = false, busy = false, onWait }: NetworkRetryOptions = {},
): Promise<T> {
  const waits = patient ? PATIENT_WAITS : SHORT_WAITS
  let waiting = false
  const setWait = (value: boolean) => {
    if (waiting === value) return
    waiting = value
    onWait?.(value)
  }
  for (let attempt = 0; ; attempt++) {
    try {
      const result = await fn()
      setWait(false)
      return result
    } catch (err) {
      const asked = err instanceof ApiError && err.status === 0 ? 0 : busy ? busySeconds(err) : null
      if (asked === null || signal?.aborted || attempt >= waits.length) {
        setWait(false)
        throw err
      }
      if (patient && isOffline()) {
        setWait(true)
        try {
          await untilOnline(signal)
        } catch (waitErr) {
          setWait(false)
          throw waitErr
        }
        continue
      }
      const seconds = Math.max(asked, waits[attempt] * (1 + (Math.random() * 2 - 1) * JITTER))
      setWait(true)
      try {
        await sleepAbortable(Math.round(seconds * 1000), signal)
      } catch (waitErr) {
        setWait(false)
        throw waitErr
      }
    }
  }
}
