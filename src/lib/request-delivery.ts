/**
 * Sends a list of files to a file request, one by one, and counts what happened
 * to each of them in the loop itself.
 *
 * Every file carries an id of its own, the same on every try. When its answer
 * gets lost, the public counters of the request say whether it can have arrived;
 * only the server's answer about that id says that it did. A server that does
 * not know these ids never confirms one, so the file is then not called
 * delivered, and not sent again by itself either: it could be a second copy.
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

/** An attempt whose answer never came. */
export interface OpenAttempt {
  /** What the counters were when it had not arrived yet. */
  before: RequestCounts
  /** The upload's metadata without its chunks: asks whether the file with this id arrived. */
  question: FormData
}

export interface DeliveryTask {
  /** A UUIDv4 made once for this file; it becomes the file's id on the server. */
  id: string
  file: File
  open?: OpenAttempt
}

export type DeliveryState =
  | { status: 'encrypting' | 'uploading'; progress: number; /** For the rate limit to pass. */ waiting?: boolean }
  | { status: 'done' }
  /** `open` is set while the file can still turn out to have arrived. */
  | { status: 'error'; error: string; open?: OpenAttempt }
  /** It may have arrived and the server does not confirm it; never sent again by itself. */
  | { status: 'unsure'; error: string }

export interface DeliveryPorts {
  /** Encrypt and seal one file under its id, `metadata` first; `onProgress` runs from 0 to 1. */
  prepare: (id: string, file: File, onProgress: (fraction: number) => void) => Promise<FormData>
  send: (form: FormData) => Promise<RequestCounts & { file_id?: string }>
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

/** Whether a file of `size` bytes can be part of what the request received since `before`. */
export function canHaveArrived(before: RequestCounts, after: RequestCounts, size: number): boolean {
  const files = after.files_received - before.files_received
  const bytes = after.total_bytes_received - before.total_bytes_received
  if (files <= 0) return false
  if (files === 1) return bytes === size
  // Somebody else sent files too. The others hold at least one byte each.
  return bytes - size >= files - 1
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

  /** How each file ended; the last word counts. */
  const settled = new Map<string, DeliveryState>()
  const settle = (id: string, state: DeliveryState) => {
    settled.set(id, state)
    args.onState(id, state)
  }

  /** The file being worked on, so that a wait for the rate limit shows on it. */
  let current = { id: args.tasks[0]?.id, progress: 0 }
  const waitOut = async (ms: number) => {
    const { id, progress } = current
    const show = id !== undefined && !settled.has(id)
    if (show) args.onState(id, { status: 'uploading', progress, waiting: true })
    await ports.wait(ms)
    if (show) args.onState(id, { status: 'uploading', progress })
  }
  const readCounts = () => patiently(ports.counts, waitOut)

  /** Files whose answer never came. One can still land after it was judged missing, so it stays open. */
  const open = new Map<string, OpenAttempt & { size: number }>()
  for (const { id, file, open: attempt } of args.tasks) if (attempt) open.set(id, { ...attempt, size: file.size })

  let known: RequestCounts | null = null
  /** Set once the server has shown that it keeps the ids: its "no" then means that nothing arrived. */
  let keepsIds = false
  /** Set once nothing more can get through; the rest is not tried. */
  let halted: string | null = null

  /** Whether the file with this id arrived; `error` when the server gave no answer to that. */
  const ask = async (question: FormData): Promise<{ arrived: boolean; error?: unknown }> => {
    try {
      await patiently(() => ports.send(question), waitOut)
      keepsIds = true
      return { arrived: true }
    } catch (error) {
      return isRefusal(error) && error.status !== 429 ? { arrived: false } : { arrived: false, error }
    }
  }

  /** Take in new counters, and ask about the open files they can hold. Returns why one got no answer. */
  const look = async (now: RequestCounts): Promise<unknown> => {
    known = now
    const answers: { id: string; attempt: OpenAttempt & { size: number }; arrived: boolean; error?: unknown }[] = []
    for (const [id, attempt] of [...open]) {
      if (canHaveArrived(attempt.before, now, attempt.size)) answers.push({ id, attempt, ...(await ask(attempt.question)) })
      // What came in so far is not this file; only what comes next can be.
      else open.set(id, { ...attempt, before: now })
    }
    let unanswered: unknown = null
    for (const { id, attempt, arrived, error } of answers) {
      if (error !== undefined) {
        unanswered ??= error
        settle(id, { status: 'error', error: DELIVERY_TEXT.unconfirmed })
      } else if (arrived) {
        open.delete(id)
        settle(id, { status: 'done' })
      } else if (keepsIds) {
        open.set(id, { ...attempt, before: now })
      } else {
        open.delete(id)
        settle(id, { status: 'unsure', error: DELIVERY_TEXT.unsure })
      }
    }
    return unanswered
  }

  const finish = async (): Promise<DeliveryOutcome> => {
    for (const [id, { before, question }] of [...open]) {
      const state = settled.get(id)
      if (halted === DELIVERY_TEXT.closed) {
        // A closed request shows no counters any more; it can still answer for this file.
        const { arrived, error } = await ask(question)
        if (arrived) settle(id, { status: 'done' })
        else if (error !== undefined) settle(id, { status: 'error', error: DELIVERY_TEXT.unconfirmed, open: { before, question } })
        else if (keepsIds) settle(id, { status: 'error', error: DELIVERY_TEXT.closed })
        else settle(id, { status: 'unsure', error: DELIVERY_TEXT.unsure })
      } else if (state?.status === 'error') settle(id, { ...state, open: { before, question } })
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
    await look(await readCounts())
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
    // Answered, or left open, by a look at the counters.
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

    current = { id, progress: 0 }
    args.onState(id, { status: 'encrypting', progress: 0 })
    let form: FormData
    try {
      form = await ports.prepare(id, file, (fraction) =>
        args.onState(id, { status: 'encrypting', progress: Math.round(fraction * 60) }),
      )
    } catch (err) {
      settle(id, { status: 'error', error: prepareReason(err) })
      continue
    }

    current = { id, progress: 75 }
    args.onState(id, { status: 'uploading', progress: 75 })
    try {
      const now = await patiently(() => ports.send(form), waitOut)
      if (now.file_id === id) keepsIds = true
      open.delete(id)
      settle(id, { status: 'done' })
      // This file is in the new counters; what else is new may be an open one.
      for (const [other, q] of open) {
        open.set(other, {
          ...q,
          before: {
            files_received: q.before.files_received + 1,
            total_bytes_received: q.before.total_bytes_received + file.size,
          },
        })
      }
      await look(now)
      continue
    } catch (err) {
      if (isRefusal(err)) {
        // A plain refusal: nothing was stored.
        let error = refusalReason(err.status)
        if (err.status === 400) {
          try {
            await look(await readCounts())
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
      const question = new FormData()
      question.append('metadata', form.get('metadata') ?? '')
      open.set(id, { size: file.size, before: known!, question })
      let readError: unknown = null
      for (const ms of SETTLE_WAITS_MS) {
        await ports.wait(ms)
        try {
          readError = await look(await readCounts())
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
