/**
 * The readable names of many rows: one worker trip per batch instead of one per
 * row, and none for a name that is already open (`name-cache.ts`).
 */
import type { DriveFile, SyncNode } from './api'
import { decryptManyNames } from './crypto'
import { cachedName, nameCacheEpoch, rememberName, type ReadName } from './name-cache'
import { isRequestContentSource, isRequestUpload, type ContentKey } from './request-row'
import { isSealedName } from './sealed-name'

const BATCH_SIZE = 100
/** Names per trip of the account's own rows: a few hundredths of a second in the worker. */
const OWN_BATCH_SIZE = 250

type NamedRow = DriveFile | SyncNode
/** Reads what it can of these rows in one worker trip. A row it leaves out goes by its own key. */
type OwnNameReader = (rows: NamedRow[]) => Promise<Array<ReadName & { id: string }>>

let ownNameReader: OwnNameReader | null = null

/** The key provider hands in the reader that holds the account's key; without one every row goes by its own key. */
export function setOwnNameReader(reader: OwnNameReader | null): void {
  ownNameReader = reader
}

/**
 * The names of the account's own sealed rows, without a trip for the key of
 * each row. Rows that need another way (a request, somebody else's row, an
 * older key, a name that does not open) are not in the answer.
 */
export async function readOwnNames(
  rows: NamedRow[],
  epoch: number,
  stopped: () => boolean = () => false,
): Promise<Map<string, ReadName>> {
  const names = new Map<string, ReadName>()
  const sealed = rows.filter((row) => !isRequestUpload(row) && isSealedName(row.name_encrypted))
  for (let start = 0; start < sealed.length; start += OWN_BATCH_SIZE) {
    if (!ownNameReader || stopped() || nameCacheEpoch() !== epoch) break
    const batch = sealed.slice(start, start + OWN_BATCH_SIZE)
    const sealedById = new Map(batch.map((row) => [row.id, row.name_encrypted]))
    // A trip that fails leaves out its rows, like a row that fails.
    for (const { id, name, mimeType, takenMs } of await ownNameReader(batch).catch(() => [])) {
      const text = sealedById.get(id)
      if (text === undefined) continue
      const read = { name, mimeType, takenMs }
      names.set(id, read)
      rememberName(epoch, id, text, read)
    }
  }
  return names
}

/**
 * A row whose name cannot be read now is left out of the answer and is not
 * remembered, so the caller can ask for it again. Stops early when the vault is
 * locked meanwhile.
 */
export async function readNames<Row extends DriveFile | SyncNode>(
  rows: Row[],
  keyFor: (row: Row) => Promise<ContentKey>,
): Promise<Map<string, ReadName>> {
  const epoch = nameCacheEpoch()
  const names = new Map<string, ReadName>()
  let unread: Row[] = []
  for (const row of rows) {
    const known = cachedName(row.id, row.name_encrypted)
    if (known) names.set(row.id, known)
    else unread.push(row)
  }
  for (const [id, read] of await readOwnNames(unread, epoch)) names.set(id, read)
  unread = unread.filter((row) => !names.has(row.id))

  for (let start = 0; start < unread.length && nameCacheEpoch() === epoch; start += BATCH_SIZE) {
    await readBatch(unread.slice(start, start + BATCH_SIZE), keyFor, epoch, names)
    // The open folder uses the same worker: let it have its turn.
    await new Promise((r) => setTimeout(r, 0))
  }
  return names
}

async function readBatch<Row extends DriveFile | SyncNode>(
  rows: Row[],
  keyFor: (row: Row) => Promise<ContentKey>,
  epoch: number,
  names: Map<string, ReadName>,
): Promise<void> {
  const needKey: Row[] = []
  for (const row of rows) {
    // Core decides about the name of a request row, also when it is not sealed.
    // Any other plain name, from before names were sealed, is itself.
    if (isRequestUpload(row) || isSealedName(row.name_encrypted)) needKey.push(row)
    else names.set(row.id, { name: row.name_encrypted, mimeType: null, takenMs: null })
  }

  // A row without a key now is left out; it does not stop the others.
  const keys = await Promise.all(needKey.map((row) => keyFor(row).catch(() => null)))

  const sealedById = new Map<string, string>()
  const items: Array<{ id: string; fileKey: Uint8Array; nameEncrypted: string }> = []
  needKey.forEach((row, i) => {
    const key = keys[i]
    if (!key) return
    if (isRequestContentSource(key)) {
      if (key.name === null) return
      const read = { name: key.name, mimeType: key.mimeType, takenMs: key.takenMs }
      names.set(row.id, read)
      rememberName(epoch, row.id, row.name_encrypted, read)
      return
    }
    sealedById.set(row.id, row.name_encrypted)
    items.push({ id: row.id, fileKey: key, nameEncrypted: row.name_encrypted })
  })

  // A trip that fails as a whole leaves out its rows, like a row that fails.
  const results = await decryptManyNames(items).catch(() => [])
  for (const result of results) {
    const sealed = sealedById.get(result.id)
    if (sealed === undefined || result.error !== undefined || typeof result.name !== 'string') continue
    const read = { name: result.name, mimeType: result.mimeType ?? null, takenMs: result.takenMs ?? null }
    names.set(result.id, read)
    rememberName(epoch, result.id, sealed, read)
  }
}
