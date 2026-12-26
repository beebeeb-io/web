/**
 * What the account's pages already read in this tab: in memory only, for one sign-in.
 *
 * A page opens with what is known and reads it again behind that. Two pages that need the same
 * answer share one request, and an answer from a moment ago is not asked for again. A lock and a
 * sign-out empty it (`useForgetKnownAtLock`, and the login stamp); a request that began before
 * that cannot put its answer back.
 */
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import { getAuthStamp, isCurrentAuthStamp, type AuthStamp } from '@beebeeb/shared'

/** An answer younger than this is not asked for again when a page opens. */
const FRESH_MS = 30_000

interface Entry {
  /** Undefined until the first answer. An answer may be null: "nothing stored" is known too. */
  value: unknown
  at: number
  reading: Promise<unknown> | null
}

let entries = new Map<string, Entry>()
let stamp: AuthStamp = getAuthStamp()
const listeners = new Set<() => void>()

/** The entries of the current sign-in; another one starts empty. */
function current(): Map<string, Entry> {
  if (!isCurrentAuthStamp(stamp)) {
    entries = new Map()
    stamp = getAuthStamp()
  }
  return entries
}

function changed(): void {
  for (const l of listeners) l()
}

function subscribe(l: () => void): () => void {
  listeners.add(l)
  return () => {
    listeners.delete(l)
  }
}

/** The last answer for `key`, or undefined while there is none. */
export function known<T>(key: string): T | undefined {
  return current().get(key)?.value as T | undefined
}

/** Take this before a request whose answer goes to `remember`. */
export function knownEpoch(): unknown {
  return current()
}

/**
 * Take this when somebody asks for a change that may wait before it is sent (another save first, or
 * what is stored has to be read). False once another account is signed in in this tab: sent then,
 * the change would land there.
 */
export function sameAccount(): () => boolean {
  const { userId } = getAuthStamp()
  return () => getAuthStamp().userId === userId
}

/**
 * Keeps `value` as the answer (a change made here); an older request still on its way no longer
 * counts. Does nothing when the memory was emptied since `startedIn` was taken.
 */
export function remember<T>(startedIn: unknown, key: string, value: T): void {
  if (startedIn !== current()) return
  current().set(key, { value, at: Date.now(), reading: null })
  changed()
}

/** Changes a known answer in place (a live event). A request on its way still replaces it. */
export function amendKnown<T>(key: string, change: (value: T) => T): void {
  const entry = current().get(key)
  if (entry === undefined || entry.value === undefined) return
  entry.value = change(entry.value as T)
  changed()
}

/** Empties the memory: all of it, or one answer. */
export function forgetKnown(key?: string): void {
  if (key === undefined) entries = new Map()
  else current().delete(key)
  changed()
}

/**
 * Reads `key`: shares a request that is already on its way, and keeps the last answer when it is
 * younger than `freshMs`. With `freshMs` 0 it always asks anew (after a change).
 */
export function readKnown<T>(key: string, read: () => Promise<T>, freshMs = FRESH_MS): Promise<T> {
  const mine = current()
  const before = mine.get(key)
  if (before && freshMs > 0) {
    if (before.reading) return before.reading as Promise<T>
    if (before.value !== undefined && Date.now() - before.at < freshMs) return Promise.resolve(before.value as T)
  }
  const entry: Entry = { value: before?.value, at: before?.at ?? 0, reading: null }
  mine.set(key, entry)
  const reading = read().then(
    (value) => {
      if (current().get(key) === entry) {
        entry.value = value
        entry.at = Date.now()
        entry.reading = null
        changed()
      }
      return value
    },
    (err) => {
      entry.reading = null
      throw err
    },
  )
  entry.reading = reading
  return reading
}

export interface Known<T> {
  /** The last answer; undefined while nothing is known yet. */
  value: T | undefined
  /** Nothing is known and the first answer is still on its way. */
  loading: boolean
  /** Why the last request failed; null after an answer. */
  error: unknown
  /** Asks anew. Resolves when that is settled, also when it failed. */
  reload: () => Promise<void>
}

/** `read` must be the same function at every render (a function of the module). */
export function useKnown<T>(key: string, read: () => Promise<T>): Known<T> {
  const value = useSyncExternalStore(subscribe, () => known<T>(key), () => undefined)
  const missing = value === undefined
  const [error, setError] = useState<unknown>(null)

  const ask = useCallback(
    async (freshMs?: number) => {
      try {
        await readKnown(key, read, freshMs)
        setError(null)
      } catch (err) {
        setError(err ?? new Error('Request failed'))
      }
    },
    [key, read],
  )

  // When the page opens, and again when the memory was emptied under an open page.
  useEffect(() => {
    void ask()
  }, [ask, missing])

  // A request that failed is asked again once the connection is back.
  const failed = error !== null
  useEffect(() => {
    if (!failed) return
    const again = () => void ask()
    window.addEventListener('online', again)
    return () => window.removeEventListener('online', again)
  }, [ask, failed])

  const reload = useCallback(() => ask(0), [ask])
  return { value, loading: missing && error === null, error, reload }
}

/**
 * Empties the memory when the vault locks; work that began before it cannot fill it again. Also when
 * the component goes: a sign-out can take the account and the vault away in the same step.
 */
export function useForgetKnownAtLock(unlocked: boolean): void {
  useEffect(() => {
    if (unlocked) return () => forgetKnown()
    forgetKnown()
  }, [unlocked])
}
