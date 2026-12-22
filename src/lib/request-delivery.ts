/**
 * Sends a list of files to a file request, one by one, and counts what happened
 * to each of them in the loop itself.
 *
 * The upload route makes a new file on every call, so sending a file again after
 * its answer got lost can leave the recipient with two copies. The public
 * counters of the request settle that: they are read after a lost answer and
 * compared with what they were before that file was sent.
 */
import { ApiError } from './api'
import { secondsFrom } from './server-busy-retry'

/** The public counters of a file request. */
export interface RequestCounts {
  files_received: number
  total_bytes_received: number
}

export interface RequestLimits {
  max_files: number
  max_total_bytes: number | null
}

export interface DeliveryTask {
  id: string
  file: File
  /** The counters before an earlier attempt whose answer never came. */
  before?: RequestCounts
}

export type DeliveryState =
  | { status: 'encrypting' | 'uploading'; progress: number }
  | { status: 'done' }
  /** `before` is set while the file can still turn out to have arrived. */
  | { status: 'error'; error: string; before?: RequestCounts }
  /** Cannot be told from the counters; never sent again by itself. */
  | { status: 'unsure'; error: string }

export interface DeliveryPorts {
  /** Encrypt and seal one file; `onProgress` runs from 0 to 1. */
  prepare: (file: File, onProgress: (fraction: number) => void) => Promise<FormData>
  send: (form: FormData) => Promise<RequestCounts>
  counts: () => Promise<RequestCounts>
  wait: (ms: number) => Promise<void>
}

export interface DeliveryOutcome {
  delivered: number
  failed: number
  /** The failed files that trying again can help. */
  retryable: number
  unsure: number
  /** The latest counters, or null when they could not be read at all. */
  counts: RequestCounts | null
}

export const DELIVERY_TEXT = {
  empty: 'This file is empty.',
  full: 'This request is full.',
  noRoom: 'This file is larger than what this request can still take.',
  tooLarge: 'This file is too large to send here, or the recipient is out of space.',
  closed: 'This request is closed or has expired.',
  rate: 'Too many uploads right now. Try again in a minute.',
  refused: "This request can't take this file right now.",
  unreadable: 'This file could not be read. Remove it and add it again.',
  server: 'Something went wrong on our side. Try again.',
  network: "The upload didn't finish. Check your connection and try again.",
  notSent: 'Not sent yet. Check your connection and try again.',
  unconfirmed: "The connection dropped before we could confirm this file. Try again to check if it arrived.",
  unsure: "We couldn't confirm this file arrived. Ask the recipient before you send it again.",
  other: "This file wasn't sent. Try again.",
} as const

const RETRYABLE: ReadonlySet<string> = new Set([
  DELIVERY_TEXT.rate,
  DELIVERY_TEXT.refused,
  DELIVERY_TEXT.server,
  DELIVERY_TEXT.network,
  DELIVERY_TEXT.notSent,
  DELIVERY_TEXT.other,
])

/** The server takes 500 MiB per upload; the difference is room for what encryption and the form add. */
export const MAX_FILE_BYTES = 500 * 1024 * 1024 - 256 * 1024

/** The longest rate limit that is waited out during a run, and how often in a row. */
const RATE_WAIT_MAX_SECONDS = 60
const RATE_WAITS_MAX = 5

/** Waits between a lost answer and each look at the counters. */
export const SETTLE_WAITS_MS: readonly number[] = [1000, 3000]

/** Whether a file of `size` bytes is part of what the request received since `before`. */
export function arrivedSince(
  before: RequestCounts,
  after: RequestCounts,
  size: number,
): 'arrived' | 'missing' | 'unsure' {
  const files = after.files_received - before.files_received
  const bytes = after.total_bytes_received - before.total_bytes_received
  if (files <= 0) return 'missing'
  if (files === 1) return bytes === size ? 'arrived' : 'missing'
  // Somebody else sent files too. The others hold at least one byte each.
  return bytes - size >= files - 1 ? 'unsure' : 'missing'
}

function limitReason(counts: RequestCounts, limits: RequestLimits, size: number): string | null {
  if (counts.files_received >= limits.max_files) return DELIVERY_TEXT.full
  if (limits.max_total_bytes !== null && counts.total_bytes_received + size > limits.max_total_bytes) {
    return DELIVERY_TEXT.noRoom
  }
  return null
}

function refusalReason(status: number): string {
  if (status === 404) return DELIVERY_TEXT.closed
  if (status === 413) return DELIVERY_TEXT.tooLarge
  if (status === 429) return DELIVERY_TEXT.rate
  return DELIVERY_TEXT.refused
}

/** A clear "no" from the server. Anything else (no answer, a 5xx) says nothing about what was stored. */
function isRefusal(err: unknown): err is ApiError {
  return err instanceof ApiError && err.status >= 400 && err.status < 500
}

/** Why nothing (more) can be sent, from a failed read of the counters. */
function unreachableReason(err: unknown): string {
  if (isRefusal(err)) return refusalReason(err.status)
  return err instanceof ApiError && err.status >= 500 ? DELIVERY_TEXT.server : DELIVERY_TEXT.notSent
}

function prepareReason(err: unknown): string {
  const name = (err as { name?: string } | null)?.name
  return name === 'NotReadableError' || name === 'NotFoundError' ? DELIVERY_TEXT.unreadable : DELIVERY_TEXT.other
}

/** Runs a request again once the server's rate limit has passed; a long limit is thrown like any refusal. */
async function patiently<T>(send: () => Promise<T>, wait: DeliveryPorts['wait']): Promise<T> {
  for (let waits = 0; ; waits++) {
    try {
      return await send()
    } catch (err) {
      if (!(err instanceof ApiError) || err.status !== 429 || waits >= RATE_WAITS_MAX) throw err
      const seconds = secondsFrom(err.details?.retry_after) ?? RATE_WAIT_MAX_SECONDS
      if (seconds > RATE_WAIT_MAX_SECONDS) throw err
      await wait(Math.max(1, seconds) * 1000)
    }
  }
}

export async function deliverFiles(args: {
  tasks: DeliveryTask[]
  limits: RequestLimits
  ports: DeliveryPorts
  onState: (id: string, state: DeliveryState) => void
}): Promise<DeliveryOutcome> {
  const { limits, ports } = args
  const readCounts = () => patiently(ports.counts, ports.wait)

  /** How each file ended; the last word counts. */
  const settled = new Map<string, DeliveryState>()
  const settle = (id: string, state: DeliveryState) => {
    settled.set(id, state)
    args.onState(id, state)
  }

  /** Files whose answer never came. One can still land after it was judged missing, so it stays open. */
  const open = new Map<string, { size: number; before: RequestCounts }>()
  for (const { id, file, before } of args.tasks) if (before) open.set(id, { size: file.size, before })

  let known: RequestCounts | null = null
  /** Set once nothing more can get through; the rest is not tried. */
  let halted: string | null = null

  /** Take in new counters, and see which open files they show. */
  const look = (now: RequestCounts) => {
    known = now
    const seen = [...open].map(([id, q]) => ({ id, size: q.size, verdict: arrivedSince(q.before, now, q.size) }))
    for (const { id, size, verdict } of seen) {
      if (verdict === 'missing') {
        // What came in so far is not this file; only what comes next can be.
        open.set(id, { size, before: now })
        continue
      }
      // Two open files of one size cannot be told apart.
      const alone = !seen.some((o) => o.id !== id && o.size === size && o.verdict !== 'missing')
      open.delete(id)
      settle(id, verdict === 'arrived' && alone
        ? { status: 'done' }
        : { status: 'unsure', error: DELIVERY_TEXT.unsure })
    }
  }

  const finish = (): DeliveryOutcome => {
    for (const [id, { before }] of open) {
      const state = settled.get(id)
      // A closed request never shows its counters again, so the question cannot be answered later.
      if (halted === DELIVERY_TEXT.closed) settle(id, { status: 'unsure', error: DELIVERY_TEXT.unsure })
      else if (state?.status === 'error') settle(id, { ...state, before })
    }
    const outcome: DeliveryOutcome = { delivered: 0, failed: 0, retryable: 0, unsure: 0, counts: known }
    for (const state of settled.values()) {
      if (state.status === 'done') outcome.delivered++
      else if (state.status === 'unsure') outcome.unsure++
      else if (state.status === 'error') {
        outcome.failed++
        if (RETRYABLE.has(state.error)) outcome.retryable++
      }
    }
    return outcome
  }

  // Open questions of an earlier run come first: sending anything else moves the counters.
  try {
    look(await readCounts())
  } catch (err) {
    halted = unreachableReason(err)
    for (const { id } of args.tasks) {
      settle(id, { status: 'error', error: open.has(id) ? DELIVERY_TEXT.unconfirmed : halted })
    }
    return finish()
  }

  // One at a time: bounds memory, respects the public rate limit, and keeps the
  // counters readable after a lost answer.
  for (const { id, file } of args.tasks) {
    // Answered by a look at the counters.
    if (settled.has(id)) continue
    if (halted) {
      settle(id, { status: 'error', error: halted })
      continue
    }
    const blocked = file.size === 0 ? DELIVERY_TEXT.empty
      : file.size > MAX_FILE_BYTES ? DELIVERY_TEXT.tooLarge
      : limitReason(known!, limits, file.size)
    if (blocked) {
      settle(id, { status: 'error', error: blocked })
      continue
    }

    args.onState(id, { status: 'encrypting', progress: 0 })
    let form: FormData
    try {
      form = await ports.prepare(file, (fraction) =>
        args.onState(id, { status: 'encrypting', progress: Math.round(fraction * 60) }),
      )
    } catch (err) {
      settle(id, { status: 'error', error: prepareReason(err) })
      continue
    }

    args.onState(id, { status: 'uploading', progress: 75 })
    try {
      const now = await patiently(() => ports.send(form), ports.wait)
      open.delete(id)
      settle(id, { status: 'done' })
      // This file is in the new counters; what else is new may be an open one.
      for (const [other, q] of open) {
        open.set(other, {
          size: q.size,
          before: {
            files_received: q.before.files_received + 1,
            total_bytes_received: q.before.total_bytes_received + file.size,
          },
        })
      }
      look(now)
      continue
    } catch (err) {
      if (isRefusal(err)) {
        // A plain refusal: nothing was stored.
        let error = refusalReason(err.status)
        if (err.status === 400) {
          try {
            look(await readCounts())
            error = limitReason(known!, limits, file.size) ?? error
          } catch (e) {
            if (e instanceof ApiError && e.status === 404) halted = error = DELIVERY_TEXT.closed
          }
          // An earlier attempt at this file turned out to have arrived.
          if (settled.has(id)) continue
        } else if (err.status !== 413) {
          halted = error
        }
        settle(id, { status: 'error', error })
        continue
      }

      // No clear answer: the file may have arrived all the same.
      open.set(id, { size: file.size, before: known! })
      let readError: unknown = null
      for (const ms of SETTLE_WAITS_MS) {
        await ports.wait(ms)
        try {
          look(await readCounts())
          readError = null
          if (!open.has(id)) break
        } catch (e) {
          readError = e
        }
      }
      if (!open.has(id)) continue
      // The last look decides; without it the question stays open and the run stops.
      if (readError) {
        settle(id, { status: 'error', error: DELIVERY_TEXT.unconfirmed })
        halted = unreachableReason(readError)
      } else {
        settle(id, { status: 'error', error: err instanceof ApiError ? DELIVERY_TEXT.server : DELIVERY_TEXT.network })
      }
    }
  }

  return finish()
}
