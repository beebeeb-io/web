/**
 * Files from older apps get their day in the sealed record, beside the name, where `readNames` finds it.
 *
 * The server lists the files that still need it, a page at a time. A file that is done is not listed again, so a run
 * that stops halfway goes on with the rest at the next start. The day goes to the server only inside the sealed name.
 *
 * Nobody waits for this and nobody is told: nothing on the screen, and nothing in the console.
 */
import { ApiError, getFile, type DriveFile, type SyncNode } from './api'
import { getClientDates, moveClientDates, type ClientDateMove, type ClientDateRow } from './api-library'
import { addNameDay } from './crypto'
import { isSupportSession } from './impersonation-context'
import { nameCacheEpoch, type ReadName } from './name-cache'
import { isOwnerRepairReadOnly } from './owner-repair'
import { readNames } from './read-names'
import { isRequestContentSource, type ContentKey } from './request-row'

const START_AFTER_MS = 30_000
const BETWEEN_PAGES_MS = 5_000
const AFTER_FAILURE_MS = 60_000
/** How often a failed call is made again before the run ends. */
const MAX_AGAIN = 5
const ONE_TAB_LOCK = 'beebeeb-photo-dates'

type Row = DriveFile | SyncNode

/** What needs the open vault and the list of files. */
export interface VaultDeps {
  /** The row in the sync tree. A file in Trash is not in it. */
  getNode(id: string): SyncNode | undefined
  keyFor(row: Row): Promise<ContentKey>
  /** False after a lock, a sign-out, or when another account is here. */
  stillOpen(): boolean
}

export interface PhotoDatesDeps extends VaultDeps {
  getClientDates(after?: string): Promise<ClientDateRow[]>
  moveClientDates(rows: ClientDateMove[]): Promise<unknown>
  getFile(id: string): Promise<DriveFile>
  /** The record with the day in it. The same text: it has a day already, or it can't take one. */
  addNameDay(fileKey: Uint8Array, nameEncrypted: string, takenMs: number): Promise<string>
  readNames(rows: Row[], keyFor: (row: Row) => Promise<ContentKey>): Promise<Map<string, ReadName>>
  sleep(ms: number): Promise<void>
}

/** One page after another, until an empty one. */
export async function movePhotoDates(deps: PhotoDatesDeps): Promise<void> {
  let after: string | undefined
  for (;;) {
    const page = await answerOf(() => deps.getClientDates(after), deps)
    if (!page?.length) return
    const moves = await answerOf(() => movesOf(page, deps), deps)
    if (!moves) return
    // The server refuses an empty list.
    if (moves.length > 0 && (await answerOf(() => deps.moveClientDates(moves), deps)) === null) return
    after = page[page.length - 1].id
    await deps.sleep(BETWEEN_PAGES_MS)
  }
}

/** The answer of one call, asked again after a minute when it fails. Null: no more, this run is over. */
async function answerOf<T>(call: () => Promise<T>, deps: PhotoDatesDeps): Promise<T | null> {
  for (let again = 0; deps.stillOpen(); again++) {
    // Without a connection `request()` says so on the screen, and nobody asked for this call.
    if (typeof navigator === 'undefined' || navigator.onLine !== false) {
      try {
        return await call()
      } catch (err) {
        if (isRefusal(err)) return null
      }
    }
    if (again === MAX_AGAIN) return null
    await deps.sleep(AFTER_FAILURE_MS)
  }
  return null
}

/** An answer that a minute does not change: a server without this list (400, 404, 405), or an account that may not. */
function isRefusal(err: unknown): boolean {
  return err instanceof ApiError && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429
}

/** What goes to the server for one page. A file that can't be done now is left out, and the server lists it again. */
async function movesOf(page: ClientDateRow[], deps: PhotoDatesDeps): Promise<ClientDateMove[]> {
  const sealed = new Map<string, string>()
  const same: Row[] = []
  for (const dated of page) {
    if (!deps.stillOpen()) return []
    const row = await rowOf(dated, deps)
    const key = row && (await deps.keyFor(row).catch(() => null))
    // A file request gives a reader, not a key to seal with. `keyFor` marks a file that is read-only here.
    if (!row || !key || isRequestContentSource(key) || isOwnerRepairReadOnly(row.id)) continue
    const text = await deps.addNameDay(key, dated.name_encrypted, Date.parse(dated.created_at))
    if (text === dated.name_encrypted) same.push(row)
    else sealed.set(row.id, text)
  }

  const read = await deps.readNames(same, deps.keyFor)
  const moves: ClientDateMove[] = []
  for (const { id, name_encrypted } of page) {
    const text = sealed.get(id)
    // The same text came back: only a record that has a day already is done.
    if (text === undefined && typeof read.get(id)?.takenMs !== 'number') continue
    const was = await sha256Hex(name_encrypted)
    moves.push(text === undefined ? { id, was } : { id, was, name_encrypted: text })
  }
  return moves
}

/** The whole row, with the sealed name the server has now. Null: the server doesn't give it. */
async function rowOf(dated: ClientDateRow, deps: PhotoDatesDeps): Promise<Row | null> {
  let row: Row | undefined = deps.getNode(dated.id)
  if (!row) {
    try {
      row = await deps.getFile(dated.id)
    } catch (err) {
      // No connection: the page is done again later, instead of one failing call for each of its rows.
      if (err instanceof ApiError && err.status === 0) throw err
      return null
    }
  }
  return { ...row, name_encrypted: dated.name_encrypted }
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

/** The account of the last start, and the vault session it was in: `nameCacheEpoch` counts the locks. */
let startedFor: string | null = null
let startedIn = -1

/**
 * Starts once per account and vault session, half a minute after this call and in a tab that is in sight. A second call
 * does nothing, so the layout may call this at every page. A lock ends the run, and the next call starts a new one.
 */
export function startPhotoDatesMove(userId: string, deps: VaultDeps & Partial<PhotoDatesDeps>): void {
  const session = nameCacheEpoch()
  if (startedIn !== session) startedFor = null
  if (startedFor === userId || isSupportSession()) return
  startedFor = userId
  startedIn = session
  const all: PhotoDatesDeps = {
    getClientDates,
    moveClientDates,
    getFile,
    addNameDay,
    readNames,
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
    ...deps,
    stillOpen: () => nameCacheEpoch() === session && !isSupportSession() && deps.stillOpen(),
  }
  run(all).catch(() => {})
}

async function run(deps: PhotoDatesDeps): Promise<void> {
  await deps.sleep(START_AFTER_MS)
  await tabInSight()
  if (!deps.stillOpen()) return
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks
  // Two tabs at once do no harm: the server skips a file whose name is another one by now.
  if (!locks) return movePhotoDates(deps)
  await locks.request(ONE_TAB_LOCK, { ifAvailable: true }, async (lock) => {
    if (lock) await movePhotoDates(deps)
  })
}

/** At once in a tab that is in sight, else when it comes into sight. */
async function tabInSight(): Promise<void> {
  if (typeof document === 'undefined' || document.visibilityState !== 'hidden') return
  await new Promise<void>((done) => {
    const look = () => {
      if (document.visibilityState === 'hidden') return
      document.removeEventListener('visibilitychange', look)
      done()
    }
    document.addEventListener('visibilitychange', look)
  })
}
