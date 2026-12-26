/**
 * 2275 T5.4 (L15 option A): "Share N items with this folder".
 *
 * From R's share panel the owner gets the items in R's tree that have no wrap
 * passing L14, listed by decrypted name and path. The owner confirms all or a
 * selection, and this module publishes exactly the deduplicated
 * (id, resolved key, name) tuples it showed — no re-list at confirm. Request
 * rows and plaintext-named items are listed as "can't be shared" and refused.
 *
 * The spec calls the list the server's, so a malicious server can add a private
 * item to it; the owner sees its name before confirming (R1 class, visible).
 * Paths are labelled as reported by the server.
 *
 * Spec: docs/superpowers/specs/2026-10-29-2275-owner-items-under-collusion-design.md
 *   L14: a wrap counts only when R's inventory has it, it opens under R's
 *        proven custody key, it equals the resolver key, and the name
 *        authenticates. The second and third checks are core's
 *        `childWrapMatches`.
 *   L15: "Share N items with this folder", at most 1,000 items per run.
 */
import { fromBase64, zeroize } from './crypto'
import { listFilesPage, publishSharedFolderKeys } from './api'
import { listSharedFolderKeys } from './api-folder-links'
import { sealChildKey } from './folder-share-crypto'
import { ownedItem, PROVEN_ORIGINS, type ResolvedOwnedItem } from './owned-item'
import { isRequestUpload } from './request-row'
import { fewAtOnce } from './share-few'

/** At most this many items are listed per run (L15). */
export const SHARE_LIST_LIMIT = 1000
const LIST_PAGE = 500
const PUBLISH_BATCH = 1000
/** Rows whose keys are worked on together: the worker always has a next one waiting. */
const ROWS_AT_ONCE = 32
/** Folders whose first page is asked for ahead of their turn. */
const FOLDERS_AHEAD = 4

export type ShareCandidateStatus = 'shareable' | 'already_shared' | 'request_row' | 'plaintext_name' | 'unresolvable'

/** One item the share panel shows the owner, by name and path. */
export interface ShareCandidate {
  id: string
  isFolder: boolean
  /** The decrypted name (every name is shown; never "+N more"). */
  name: string
  /** Root-relative path segments, from the server's listing. */
  path: string[]
  status: ShareCandidateStatus
  /** The resolver key to publish, when `status === 'shareable'`. */
  key?: Uint8Array
}

/** What the panel displays: "Share N items with this folder". */
export interface ShareCandidatesResult {
  candidates: ShareCandidate[]
  /** The shareable, deduplicated selection the owner may confirm. */
  shareable: ShareCandidate[]
  /** True when R's tree holds more than one run's list limit. */
  truncated: boolean
}

const EMPTY_NAME = '(no name)'
const PLAINTEXT_REASON = "can't be shared"

/** The line the panel shows for a row the owner cannot share. */
export function cannotShareReason(status: ShareCandidateStatus): string | null {
  if (status === 'request_row') return `${PLAINTEXT_REASON} (received through a file request)`
  if (status === 'plaintext_name') return `${PLAINTEXT_REASON} (its name is not sealed)`
  if (status === 'unresolvable') return PLAINTEXT_REASON
  return null
}

/**
 * The folder-snapshot rule (2238 + L15): a request row cannot be wrapped for a
 * link and is listed as "can't be shared", never a fatal scan error. Every
 * other row keeps its place in the snapshot.
 */
export function folderSkipReason(
  node: Parameters<typeof isRequestUpload>[0],
): string | null {
  return isRequestUpload(node) ? cannotShareReason('request_row') : null
}

/** Every wrap R's inventory holds, by item id. */
async function inventoryWraps(rootId: string): Promise<Map<string, Uint8Array>> {
  const wraps = new Map<string, Uint8Array>()
  let cursor: string | undefined
  do {
    const page = await listSharedFolderKeys(rootId, { limit: 500, cursor })
    for (const row of page.keys) {
      try {
        wraps.set(row.file_id, fromBase64(row.encrypted_file_key))
      } catch {
        // A row whose wrap is not base64 is simply not an L14 wrap.
      }
    }
    cursor = page.next_cursor ?? undefined
  } while (cursor)
  return wraps
}

interface ListedRow {
  id: string
  isFolder: boolean
  nameEncrypted: string
  isRequest: boolean
  ownerWrap: string | null
  /** The item's entry in R's list, when it has one. */
  folderWrap: Uint8Array | null
  viewerId: string | null
  uploadedBy: string | null
  actedViaShareId: string | null
  path: string[]
}

function rowFromListing(row: Record<string, unknown>, path: string[]): ListedRow {
  return {
    id: String(row.id),
    isFolder: !!row.is_folder,
    nameEncrypted: String(row.name_encrypted ?? ''),
    isRequest: !!row.file_request_id,
    ownerWrap: (row.owner_wrapped_file_key as string | null | undefined) ?? null,
    folderWrap: null,
    viewerId: null,
    uploadedBy: (row.uploaded_by as string | null | undefined) ?? null,
    actedViaShareId: (row.acted_via_share_id as string | null | undefined) ?? null,
    path,
  }
}

async function resolveRow(row: ListedRow, args: { masterKey: Uint8Array; rootId: string; folderKey: Uint8Array }): Promise<ResolvedOwnedItem | null> {
  if (!row.nameEncrypted) return null
  try {
    return await ownedItem.resolve({
      masterKey: args.masterKey,
      itemId: row.id,
      kind: row.isFolder ? 2 : 1,
      ownerWrap: row.ownerWrap ? fromBase64(row.ownerWrap) : null,
      nameEncrypted: row.nameEncrypted,
      sharedFolderId: args.rootId,
      folderKey: args.folderKey,
      folderWrap: row.folderWrap,
    })
  } catch {
    return null
  }
}

/** What one row of the listing is: shareable, already shared, or refused with a reason. */
async function classifyRow(
  row: ListedRow,
  args: { masterKey: Uint8Array; rootId: string; folderKey: Uint8Array },
): Promise<ShareCandidate> {
  const resolved = await resolveRow(row, args)
  const name = resolved?.name?.name ?? resolved?.name?.plaintext ?? EMPTY_NAME

  let status: ShareCandidateStatus
  if (row.isRequest) {
    status = 'request_row'
  } else if (!row.nameEncrypted.startsWith('{')) {
    // A plaintext name has no key this client can prove; never guessed.
    status = 'plaintext_name'
  } else if (!resolved) {
    status = 'unresolvable'
  } else if (!PROVEN_ORIGINS.has(resolved.origin)) {
    status = 'plaintext_name'
  } else {
    const wrapped = row.folderWrap
    const proven =
      !!wrapped &&
      (await ownedItem.childWrapMatches(args.folderKey, args.rootId, row.id, row.isFolder ? 2 : 1, wrapped, resolved.key))
    // An entry that is there is never replaced, so only an item without one can be shared.
    status = proven ? 'already_shared' : wrapped ? 'unresolvable' : 'shareable'
  }

  if (status !== 'shareable' && resolved) zeroize(resolved.key)
  return {
    id: row.id,
    isFolder: row.isFolder,
    name,
    path: row.path,
    status,
    key: status === 'shareable' && resolved ? resolved.key : undefined,
  }
}

/**
 * List R's tree and classify every row: shareable, already shared, or refused
 * with a reason. Reads only; publishes nothing. `signal` ends the walk when the
 * panel goes away: it then answers with nothing, and keeps no key.
 */
export async function collectShareCandidates(args: {
  rootId: string
  masterKey: Uint8Array
  folderKey: Uint8Array
  viewerId?: string | null
  signal?: AbortSignal
}): Promise<ShareCandidatesResult> {
  const { rootId, masterKey, folderKey, signal } = args
  const viewerId = args.viewerId ?? null
  const wraps = await inventoryWraps(rootId)
  const candidates: ShareCandidate[] = []
  let truncated = false

  const queue: { id: string; path: string[] }[] = [{ id: rootId, path: [] }]
  const firstPages = new Map<string, ReturnType<typeof listFilesPage>>()
  const firstPage = (parentId: string): ReturnType<typeof listFilesPage> => {
    let page = firstPages.get(parentId)
    if (!page) {
      page = listFilesPage({ parentId, limit: LIST_PAGE })
      // Its failure is reported when its turn comes.
      page.catch(() => {})
      firstPages.set(parentId, page)
    }
    return page
  }

  try {
    while (queue.length > 0 && !truncated && !signal?.aborted) {
      const parent = queue.shift()!
      for (const soon of queue.slice(0, FOLDERS_AHEAD)) void firstPage(soon.id)
      let page = await firstPage(parent.id)
      firstPages.delete(parent.id)
      for (;;) {
        const room = SHARE_LIST_LIMIT - candidates.length
        if (page.files.length > room) truncated = true
        const rows = page.files.slice(0, room).map((listed) => {
          const row = rowFromListing(listed as unknown as Record<string, unknown>, parent.path)
          row.viewerId = viewerId
          row.folderWrap = wraps.get(row.id) ?? null
          return row
        })
        const classified = await fewAtOnce(rows, ROWS_AT_ONCE, (row) =>
          classifyRow(row, { masterKey, rootId, folderKey }),
        )
        for (const candidate of classified) {
          candidates.push(candidate)
          if (candidate.isFolder) queue.push({ id: candidate.id, path: [...parent.path, candidate.name] })
        }
        if (!page.next_cursor || truncated || signal?.aborted) break
        page = await listFilesPage({ parentId: parent.id, limit: LIST_PAGE, cursor: page.next_cursor })
      }
    }
  } catch (error) {
    disposeShareCandidates(candidates)
    throw error
  }
  if (signal?.aborted) {
    disposeShareCandidates(candidates)
    return { candidates: [], shareable: [], truncated: false }
  }

  // The count is computed on the client; the confirm list is deduplicated by id.
  const seen = new Set<string>()
  const shareable = candidates.filter((candidate) => {
    if (candidate.status !== 'shareable' || seen.has(candidate.id)) return false
    seen.add(candidate.id)
    return true
  })
  return { candidates, shareable, truncated }
}

/**
 * Publish exactly the confirmed tuples: deduplicated by id, sealed under the
 * resolver keys collected above. No listing happens here, so the server cannot
 * change what the owner confirmed. `written` is what the server says it stored.
 */
export async function publishShareCandidates(args: {
  rootId: string
  folderKey: Uint8Array
  confirmed: ShareCandidate[]
}): Promise<{ written: number }> {
  const { rootId, folderKey, confirmed } = args
  const unique = new Map<string, ShareCandidate>()
  for (const candidate of confirmed) {
    if (candidate.status !== 'shareable' || !candidate.key) continue
    if (!unique.has(candidate.id)) unique.set(candidate.id, candidate)
  }
  const entries = await fewAtOnce([...unique.values()], ROWS_AT_ONCE, async (candidate) => ({
    file_id: candidate.id,
    encrypted_file_key: await sealChildKey(
      folderKey,
      { rootId, itemId: candidate.id, isFolder: candidate.isFolder },
      candidate.key!,
    ),
  }))
  let written = 0
  for (let start = 0; start < entries.length; start += PUBLISH_BATCH) {
    const answer = await publishSharedFolderKeys(rootId, entries.slice(start, start + PUBLISH_BATCH))
    written += answer.written
  }
  return { written }
}

/** Drop the resolver keys a panel collected but did not publish. */
export function disposeShareCandidates(candidates: ShareCandidate[]): void {
  for (const candidate of candidates) {
    if (candidate.key) {
      zeroize(candidate.key)
      candidate.key = undefined
    }
  }
}

/** Names the panel shows for a row's server-reported path (L15 display). */
export function sharePathLabel(candidate: ShareCandidate, rootLabel: string): string {
  return [rootLabel, ...candidate.path].join(' > ')
}
