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
  /** `before` is set while it is still open whether the file arrived. */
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

export async function deliverFiles(args: {
  tasks: DeliveryTask[]
  limits: RequestLimits
  ports: DeliveryPorts
  onState: (id: string, state: DeliveryState) => void
}): Promise<DeliveryOutcome> {
  const { limits, ports } = args
  const outcome: DeliveryOutcome = { delivered: 0, failed: 0, unsure: 0, counts: null }

  const settle = (id: string, state: DeliveryState) => {
    if (state.status === 'done') outcome.delivered++
    else if (state.status === 'error') outcome.failed++
    else if (state.status === 'unsure') outcome.unsure++
    args.onState(id, state)
  }

  let known: RequestCounts
  try {
    known = await ports.counts()
  } catch (err) {
    const error = unreachableReason(err)
    for (const task of args.tasks) {
      settle(task.id, task.before
        ? { status: 'error', error: DELIVERY_TEXT.unconfirmed, before: task.before }
        : { status: 'error', error })
    }
    return outcome
  }

  // Open questions of an earlier run come first: sending anything else moves the counters.
  const toSend: DeliveryTask[] = []
  for (const task of args.tasks) {
    const verdict = task.before ? arrivedSince(task.before, known, task.file.size) : 'missing'
    if (verdict === 'arrived') settle(task.id, { status: 'done' })
    else if (verdict === 'unsure') settle(task.id, { status: 'unsure', error: DELIVERY_TEXT.unsure })
    else toSend.push(task)
  }

  /** Set once nothing more can get through; the rest is not tried. */
  let halted: string | null = null

  // One at a time: bounds memory, respects the public rate limit, and keeps the
  // counters readable after a lost answer.
  for (const { id, file } of toSend) {
    if (halted) {
      settle(id, { status: 'error', error: halted })
      continue
    }
    const blocked = file.size === 0 ? DELIVERY_TEXT.empty : limitReason(known, limits, file.size)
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
      known = await ports.send(form)
      settle(id, { status: 'done' })
      continue
    } catch (err) {
      if (isRefusal(err)) {
        // A plain refusal: nothing was stored.
        let error = refusalReason(err.status)
        if (err.status === 400) {
          known = await ports.counts().catch(() => known)
          error = limitReason(known, limits, file.size) ?? error
        } else if (err.status !== 413) {
          halted = error
        }
        settle(id, { status: 'error', error })
        continue
      }

      // No clear answer: the file may have arrived all the same.
      const before = known
      let after: RequestCounts | null = null
      let readError: unknown = null
      let verdict: ReturnType<typeof arrivedSince> = 'missing'
      for (const ms of SETTLE_WAITS_MS) {
        await ports.wait(ms)
        try {
          after = await ports.counts()
          verdict = arrivedSince(before, after, file.size)
          readError = null
          if (verdict !== 'missing') break
        } catch (e) {
          readError = e
        }
      }
      // The last look decides; without it the question stays open and the run stops.
      if (!after || readError) {
        settle(id, { status: 'error', error: DELIVERY_TEXT.unconfirmed, before })
        halted = unreachableReason(readError)
        continue
      }
      known = after
      if (verdict === 'arrived') settle(id, { status: 'done' })
      else if (verdict === 'unsure') settle(id, { status: 'unsure', error: DELIVERY_TEXT.unsure })
      else settle(id, { status: 'error', error: err instanceof ApiError && err.status >= 500 ? DELIVERY_TEXT.server : DELIVERY_TEXT.network })
    }
  }

  outcome.counts = known
  return outcome
}
