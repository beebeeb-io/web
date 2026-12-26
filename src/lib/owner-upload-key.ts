/**
 * Task 2237b — an owner upload into an already-shared folder.
 *
 * Members and guests open a file through its wrap in `shared_folder_keys`
 * (file key sealed under the shared root's folder key). Files that existed when
 * the folder was shared got theirs at share time; a file the owner adds later
 * needs one too, including in a folder shared only through links, which has no
 * invite to hang it on (`POST /shared-folders/:id/keys`, owner only,
 * insert-only).
 */
import { getAuthStamp } from '@beebeeb/shared'
import { ApiError, createFolder, getFile, listSharedFolderKeys, publishSharedFolderKeys, updateFile, type DriveFile } from './api'
import type { FolderKeyWithCreate } from './api-files'
import { runEach, type BulkOutcome } from './bulk-outcome'
import { collectAllChildItems, sealChildKey } from './folder-share-crypto'
import { adoptForeignTreeBeforeMove, assertNoSeenCustodyAbove, folderKeyForRoot, needsOwnership, sharedRootFor } from './owner-adoption'
import { fromBase64, zeroize } from './crypto'
import { isSealedName } from './sealed-name'
import { makeSharedFolderReady } from './shared-folder-ready'
import { ownedItem, PROVEN_ORIGINS } from './owned-item'
import { sharedFoldersEnabled, sharedFoldersEnabledForWrite } from './use-feature-flag'
import { withNetworkRetry } from './net-retry'
import {
  type DeferredPublish,
  type DropAnchor,
  deferPublish,
  dropAnchor,
  dropDeferredForItems,
  localStorageQueue,
  readDeferredPublishes,
} from './publish-anchor'

/** The root and folder key an L14 destination proof already established. */
export interface ProvenRoot {
  rootId: string
  folderKey: Uint8Array
}

/**
 * Publish the wrap of an item the owner just added under its shared root: a
 * file's content key, or a new folder's own name key. No-op outside a shared
 * folder, and for a folder without a custody record (L7b: a flag-off
 * invite-only share, whose route answers 404 anyway). With custody the wrap is
 * L7, bound to (root, this item, file or folder).
 *
 * `proven` is the root the caller's L14 proof named, with the folder key it
 * unwrapped, and it is required: the seal uses it and does NOT walk the
 * server's parent chain. That walk can name another root (a concurrent move,
 * the 10 s parent cache, a server-paced inventory page) and the wrap would be
 * sealed and published where nothing proved it belongs. Every caller reaches
 * here through publishOrDeferOwnerUpload()'s proof, or with the root it pinned
 * at enqueue (the flush), so there is no walk to fall back to.
 */
export async function publishOwnerUploadKey(
  parentId: string,
  fileId: string,
  fileKey: Uint8Array,
  isFolder = false,
  proven: ProvenRoot,
): Promise<void> {
  // rv-web198c P2-1: with the flag off there is nothing to publish to, and the
  // seal below must not run (or fail) after an upload already committed.
  // rv-web198d N2: except under a folder this client has seen with custody,
  // where "off" must fail loudly, never skip. This runs AFTER the write
  // committed, so an unanswered flag read reads as off here (final review P2:
  // a committed upload must not be reported failed for it); the strict read
  // is for the decisions made before a write (invite build, approval).
  if (!(await sharedFoldersEnabled())) {
    await assertNoSeenCustodyAbove(parentId)
    return
  }
  const root = proven.rootId
  const folderKey = proven.folderKey
  await publishSharedFolderKeys(root, [{
    file_id: fileId,
    encrypted_file_key: await sealChildKey(folderKey, { rootId: root, itemId: fileId, isFolder }, fileKey),
  }])
}

/**
 * Create a folder the owner names, and publish its name-key wrap when it lands
 * inside a shared folder. Without that wrap a guest or member cannot read the
 * new folder's name (its name is sealed under its own key, derived from the
 * owner's master key). `nameKey` is that key; without it nothing is published.
 * `nameEncrypted` is always the sealed name: no site sends a plain one (a
 * folder named in the UI goes through new-folder.ts, which refuses while the
 * vault is locked).
 */
export async function createOwnerFolder(args: {
  nameEncrypted: string
  parentId?: string
  folderId: string
  nameKey?: Uint8Array
  masterKey?: Uint8Array
  /** The core-minted id this folder was named under, with its tag (L13/F9). */
  newItemId?: { idText: string; tag: Uint8Array }
  /** Set for a folder inside a dropped one. */
  anchor?: DropAnchor
  /** Called when the people in the shared folder can't read the new folder's name yet. */
  say?: (notice: UnpublishedNotice) => void
  /** The folder is made in somebody else's folder, and its name key goes to the owner (member-write.ts). */
  sharedWrite?: boolean
  /**
   * With `sharedWrite`: that key, sent in the same call. The answer has
   * `key_stored: true` only when it was stored; without it (an older server,
   * or a folder an earlier attempt made) the caller sends the key itself.
   */
  folderKey?: FolderKeyWithCreate
}): Promise<DriveFile & { key_stored?: boolean }> {
  // F9: a caller that mints through core keeps the tag, so a retried create
  // proves the same id instead of a JS v4 with no provenance. `resume` checks
  // the tag opens this id before anything is sent.
  if (args.newItemId) {
    if (args.newItemId.idText !== args.folderId) {
      throw new Error('new-item id mismatch: the folder writes an id it did not mint')
    }
    if (!args.masterKey) throw new Error('a core-minted folder id needs the master key')
    await ownedItem.resume(args.masterKey, args.newItemId.idText, args.newItemId.tag)
  }
  // L13 (contract 2275, SF-0001): the folder's name is sealed under the key
  // derived from the id THIS client chose. createFolder throws on an answer
  // with any other id — before a wrap is published here, and before the
  // caller indexes, moves items into, or navigates to the answer.
  // A dropped connection is retried under the SAME id (SF-0001 round 3): it
  // was minted for this folder, so no other client holds it. The changed-id
  // abort and every HTTP error are not retried.
  let created: DriveFile & { key_stored?: boolean }
  try {
    created = await withNetworkRetry(() => createFolder(args.nameEncrypted, args.parentId, args.folderId, args.sharedWrite, args.folderKey))
  } catch (err) {
    // POST /files/folder is a plain INSERT: a create whose earlier attempt
    // (in this call, or in an earlier call with the same minted id, as the
    // import makes) DID commit answers 500 or 409 on the primary key, and a
    // connection that stayed down leaves it unknown. On any such failure the
    // row under this client-minted id is looked up (SF-0001 rounds 4-5): if it
    // is exactly the folder this client sent (`folderThatLanded`: the same
    // sealed name byte for byte, a live folder, the same parent), it IS this
    // folder, and the create goes on below, the name-key wrap included.
    // Otherwise the error stands.
    const maybeLanded = err instanceof ApiError && (err.status === 0 || err.status === 409 || err.status >= 500)
    const landed = maybeLanded ? await folderThatLanded(args) : null
    if (!landed) throw err
    created = landed
  }
  if (args.parentId && args.nameKey && args.masterKey) {
    // Review F2: same L15 (b)3 rule as an owner upload. Only this tab's own
    // click trail may publish the name-key wrap; a create from a site that did
    // not show R (an import) is owner-only — nothing is sent, and
    // nothing is queued. Only an ANCHORED create whose destination is not yet
    // proven is deferred.
    const anchor = args.anchor ?? dropAnchor(args.parentId)
    const outcome = await publishOrDeferOwnerUpload({
      masterKey: args.masterKey,
      parentId: args.parentId,
      fileId: created.id,
      fileKey: args.nameKey,
      isFolder: true,
      anchor,
    })
    if (args.say) sayUnpublished(outcome, anchor, args.say)
  }
  return created
}

/**
 * The folder this client's earlier attempt created under `args.folderId`, if
 * the row there is EXACTLY what it sent (SF-0001 round 5): byte for byte the
 * sealed name it sent (core seals with a fresh nonce, so nobody else holds
 * that string; a plaintext legacy name, or any other sealing, is not it), a
 * live folder, under the parent it asked for. Needs no key. Null for
 * anything else, including a lookup that fails: the create's own error is
 * what the caller then surfaces.
 */
async function folderThatLanded(args: {
  nameEncrypted: string
  parentId?: string
  folderId: string
}): Promise<DriveFile | null> {
  let row: DriveFile
  try {
    row = await getFile(args.folderId)
  } catch {
    return null
  }
  if (row.id !== args.folderId || !row.is_folder || row.is_trashed) return null
  if ((row.parent_id ?? undefined) !== args.parentId) return null
  if (row.name_encrypted !== args.nameEncrypted) return null
  return row
}

/** The server takes at most this many key rows per publish call. */
const PUBLISH_BATCH = 1000

/** Said after the move itself succeeded, when its wraps could not be published. */
export const MOVED_BUT_UNPUBLISHED = "Moved, but it isn't readable in the shared folder yet. Try moving it again."

/** Which items moved, and whether a shared folder's members cannot open them yet. */
export interface MoveOutcome extends BulkOutcome {
  unpublished: boolean
  /** Set when something was moved into a shared folder without its key: a move there publishes only from the move dialog. */
  notOpenable?: 'not_published' | 'cannot_convert'
}

/** A moved row: enough to know its kind, who added it, and its sealed name. */
export type MovableRow = Pick<DriveFile, 'id'> &
  Partial<
    Pick<
      DriveFile,
      'is_folder' | 'uploaded_by' | 'acted_via_share_id' | 'name_encrypted' | 'owner_wrapped_file_key'
    >
  >

/**
 * rv-web198c P2-5: move items (the drive's "copy" is a move too) and, when the
 * destination is inside a custody folder, publish the wrap of every moved item
 * and everything under it, as an upload or a folder create does. Without it a
 * moved-in item stayed unreadable to the folder's guests and members.
 *
 * Only rows the resolver proves are sealed: an O row's derived key must
 * authenticate its name, and an F row is sealed with its own key, from the
 * owner's copy of it, never with a derived key. The one route that
 * moves a row in the web client: a guard test pins it.
 *
 * L15 (2275): a move is a share-time event only when the move picker answered
 * that it showed the shared root `R` for the chosen destination;
 * `pickerRootId` carries that answer. No answer (undefined or null) means no
 * publish: a local custody record for R does not say the user saw R there.
 *
 * One item that cannot be moved does not stop the others: what did move is
 * published and reported in `done`. It throws only when nothing was moved.
 */
export async function moveOwnerItems(args: {
  ids: string[]
  destinationId: string | null
  /** The listed rows by id, for their kind, uploader and sealed name. */
  rows?: ReadonlyMap<string, MovableRow> | MovableRow[]
  masterKey?: Uint8Array
  viewerId?: string | null
  /** The shared root the picker showed for the destination, or null. */
  pickerRootId?: string | null
}): Promise<MoveOutcome> {
  // L12 (2275): moving out of a shared root adopts every F item it takes along
  // FIRST, and a failed adoption refuses the move entirely (before any update).
  const stayed = args.masterKey ? await adoptBeforeLeavingRoot(args) : new Set<string>()
  const { done, failed } = await runEach(args.ids, async (id) => {
    try {
      await updateFile(id, { parent_id: args.destinationId })
    } catch (err) {
      if (!(await movedAfterAll(id, args.destinationId, err))) throw err
    }
  })
  // L15: a deferred publish belongs to a site, and an item the owner just moved
  // on this client is not that site any more. Drop it here, for every move
  // caller, before any publish decision below.
  const queue = localStorageQueue()
  if (queue) dropDeferredForItems(queue, done)
  if (done.length === 0 || !args.destinationId || !args.masterKey) return { done, failed, unpublished: false }
  try {
    const outcome = await publishMovedItems({
      masterKey: args.masterKey,
      destinationId: args.destinationId,
      ids: done,
      rows: args.rows,
      viewerId: args.viewerId ?? null,
      pickerRootId: args.pickerRootId,
      stayed,
    })
    // What was in this shared folder already keeps the key it has there.
    const notOpenable = outcome !== 'published' && done.some((id) => !stayed.has(id)) ? outcome : null
    return { done, failed, unpublished: false, ...(notOpenable ? { notOpenable } : {}) }
  } catch (error) {
    console.warn('[move] shared-folder keys not published after a move', {
      status: error instanceof ApiError ? error.status : undefined,
    })
    return { done, failed, unpublished: true }
  }
}

/** A move without a clear answer (no connection, 5xx) may have landed: the row says where it is. */
async function movedAfterAll(id: string, destinationId: string | null, err: unknown): Promise<boolean> {
  if (!(err instanceof ApiError) || (err.status !== 0 && err.status < 500)) return false
  const row = await getFile(id).catch(() => null)
  return row !== null && row.id === id && (row.parent_id ?? null) === destinationId
}

/**
 * Adopts what leaves its shared root, when the move crosses a root boundary.
 * Returns the items that stay inside the shared root they are in.
 */
async function adoptBeforeLeavingRoot(args: {
  ids: string[]
  destinationId: string | null
  rows?: ReadonlyMap<string, MovableRow> | MovableRow[]
  masterKey?: Uint8Array
}): Promise<Set<string>> {
  const stayed = new Set<string>()
  if (!args.masterKey) return stayed
  // Only with the flag reading ON: an unanswered read must not add requests
  // (rv-web198e P3), and with it off there is no custody to adopt out of.
  if (!(await sharedFoldersEnabled())) return stayed
  const destinationRoot = args.destinationId ? await sharedRootFor(args.destinationId, args.destinationId) : null
  const byId: ReadonlyMap<string, MovableRow> = Array.isArray(args.rows)
    ? new Map(args.rows.map((row) => [row.id, row]))
    : (args.rows ?? new Map())
  for (const id of args.ids) {
    const source = await sharedRootFor(null, id)
    if (source && source === destinationRoot) stayed.add(id)
    if (!source || source === destinationRoot) continue
    const row = byId.get(id)
    await adoptForeignTreeBeforeMove({
      masterKey: args.masterKey,
      rootId: source,
      itemIds: [id],
      // F4: the row's kind decides whether its descendants are walked.
      items: row ? [{ id, is_folder: !!row.is_folder }] : undefined,
    })
  }
  return stayed
}

/**
 * - `published`: the people in the shared folder can open the item.
 * - `deferred`: not yet; it is tried again (`flushDeferredOwnerPublishes`).
 * - `not_published`: it is in a shared folder, and only the owner can open it.
 * - `cannot_convert`: the same, in a folder that was shared in an older way and
 *   can't be converted (`makeSharedFolderReady`).
 * - `not_shared`: the item is not in a shared folder.
 * - `unchecked`: whether the folder is shared could not be looked up; it is
 *   looked at again with the deferred ones.
 * - `unknown`: the same, and nothing looks again.
 */
export type OwnerPublishOutcome =
  | 'published' | 'deferred' | 'not_published' | 'cannot_convert' | 'not_shared' | 'unchecked' | 'unknown'

/**
 * L15 (2275) publish-or-defer for an anchored create. The destination must
 * have a proven custody root and an L7 format; only this tab's own click trail
 * may publish. Otherwise the (item, parent, root) is deferred for 7 days and
 * nothing is sent now. The item is on the server already, so a failure here is
 * an outcome, never an error of the upload.
 */
export async function publishOrDeferOwnerUpload(args: {
  masterKey: Uint8Array
  parentId: string
  fileId: string
  fileKey: Uint8Array
  isFolder?: boolean
  /** Where the user was when they added it; where they are now when left out. */
  anchor?: DropAnchor
}): Promise<OwnerPublishOutcome> {
  const { masterKey, parentId, fileId, fileKey, isFolder = false, anchor = dropAnchor(parentId) } = args
  let root: string | null
  try {
    if (!(await sharedFoldersEnabledForWrite())) return 'not_shared'
    root = await sharedRootFor(parentId, parentId, true)
  } catch {
    return deferUnchecked(fileId, parentId, anchor)
  }
  if (!root) return 'not_shared'
  // L15 publish table: an owner create the user did not see R for is
  // owner-only. It is NOT deferred: deferral is only for an anchored create
  // whose destination is still unproven (a pinned folder), and a queued row is
  // published later without the user ever having seen R.
  if (!anchor.trail.includes(root)) return whyUnpublished(root, parentId, masterKey).catch(() => 'not_published' as const)
  let folderKey: Uint8Array | null = null
  try {
    if ((await makeSharedFolderReady(root, parentId, masterKey)) !== 'l7') return 'cannot_convert'
    // L15 (b)2: the root is the one this client can PROVE it holds — the custody
    // key unwrapped with the master key — never merely the id the server's parent
    // walk named. Without that proof there is nothing to prove the destination
    // against and nothing to seal under.
    folderKey = await folderKeyForRoot(masterKey, root)
    if (!folderKey) return 'not_published'
    const place = `${root}/${parentId}`
    if (!anchor.proven.has(place) && !(await destinationProven(masterKey, parentId, root, folderKey))) {
      return deferOwnerCreate({ id: fileId, parentId, rootId: root })
    }
    anchor.proven.add(place)
    await publishOwnerUploadKey(parentId, fileId, fileKey, isFolder, { rootId: root, folderKey })
    return 'published'
  } catch (error) {
    console.warn('[upload] shared-folder key not published yet', {
      status: error instanceof ApiError ? error.status : undefined,
    })
    return deferOwnerCreate({ id: fileId, parentId, rootId: root })
  } finally {
    if (folderKey) zeroize(folderKey)
  }
}

/**
 * Why the people in `root` can't open an item that was not published. With the
 * master key an older folder is converted first, so that sharing the item in
 * Share works; the item itself is not published here.
 */
async function whyUnpublished(
  root: string,
  parentId: string,
  masterKey?: Uint8Array,
): Promise<'not_published' | 'cannot_convert'> {
  if (!masterKey) return 'not_published'
  return (await makeSharedFolderReady(root, parentId, masterKey)) === 'l7' ? 'not_published' : 'cannot_convert'
}

/** Said when the people in a shared folder can't open what the owner just added. */
export interface UnpublishedNotice {
  icon: 'lock'
  title: string
  description: string
}

/** What the person reads for an outcome; null when there is nothing to say. */
export function unpublishedNotice(outcome: OwnerPublishOutcome): UnpublishedNotice | null {
  const title = "Others can't open it yet"
  const cannotOpen = "The people in this shared folder can't open what you added yet."
  switch (outcome) {
    case 'deferred':
      return { icon: 'lock', title, description: `${cannotOpen} Beebeeb tries again when you open a folder.` }
    case 'not_published':
      return { icon: 'lock', title, description: `${cannotOpen} Open Share on the shared folder and share it there.` }
    case 'cannot_convert':
      return {
        icon: 'lock',
        title,
        description: `${cannotOpen} This folder was shared in an older way and can't be updated. Make a new folder, share that one, and move your files into it.`,
      }
    case 'unknown':
      return {
        icon: 'lock',
        title: 'Others may not be able to open it',
        description: "We couldn't check whether this folder is shared. If it is, open Share on it to let the others open what you added.",
      }
    default:
      return null
  }
}

/** Says it once per drop. */
function sayUnpublished(outcome: OwnerPublishOutcome, anchor: DropAnchor, say: (notice: UnpublishedNotice) => void): void {
  const notice = unpublishedNotice(outcome)
  if (!notice || anchor.told) return
  anchor.told = true
  say(notice)
}

/**
 * After a file landed: publish its key for the people in the shared folder it
 * is in, and say so once per drop when they can't open it. Never throws: the
 * file is in, and must not be sent again for what goes wrong here.
 */
export async function publishForMembers(args: {
  parentId: string
  fileId: string
  /** The keys as they are now; the vault can have been locked during the upload. */
  keys: () => Promise<{ masterKey: Uint8Array; fileKey: Uint8Array }>
  anchor: DropAnchor
  say: (notice: UnpublishedNotice) => void
}): Promise<void> {
  const { parentId, fileId, anchor } = args
  let outcome: OwnerPublishOutcome
  try {
    outcome = await publishOrDeferOwnerUpload({ ...(await args.keys()), parentId, fileId, anchor })
  } catch {
    outcome = deferUnchecked(fileId, parentId, anchor)
  }
  sayUnpublished(outcome, anchor, args.say)
}

/**
 * "Keep both" in an editor makes a new file next to the old one. Its key is
 * never published from there; this says so when `parentId` is in a shared folder.
 */
export async function sayCopyUnpublished(
  parentId: string | null | undefined,
  say: (notice: UnpublishedNotice) => void,
): Promise<void> {
  if (!parentId) return
  let outcome: OwnerPublishOutcome = 'not_shared'
  try {
    if (!(await sharedFoldersEnabledForWrite())) return
    const root = await sharedRootFor(parentId, parentId, true)
    if (root) outcome = await whyUnpublished(root, parentId)
  } catch {
    outcome = 'unknown'
  }
  const notice = unpublishedNotice(outcome)
  if (notice) say(notice)
}

/**
 * L15 (b) / A14: send the wraps that were deferred, for every row whose pinned
 * (parent, root) the tab's trail now anchors. Runs from the drive's own wiring
 * (src/lib/drive-anchors.ts) after a folder click lands.
 *
 * Every row was anchored when it was enqueued (an unanchored create is never
 * queued). At fire time nothing walks the parent chain again: the row's PINNED
 * root is the one that is checked, and L15 (b)2 is re-run against it — an L7
 * format (an older folder is converted first), still proven by L14. The anchor
 * is not re-checked. The key is re-resolved through core (the queue stores ids
 * only). A row whose item is gone is dropped; any other failure keeps the
 * deferral for a later site.
 */
export async function flushDeferredOwnerPublishes(masterKey: Uint8Array): Promise<number> {
  const store = localStorageQueue()
  if (!store) return 0
  if (!(await sharedFoldersEnabled())) return 0
  const rows = readDeferredPublishes(store)
  if (rows.length === 0) return 0
  const done: string[] = []
  const { userId } = getAuthStamp()
  for (const row of rows) {
    // Another account in this browser: its folders cannot be looked up from here.
    if (row.userId && row.userId !== userId) continue
    try {
      // The row's root is pinned. Nothing walks the parent chain again: only
      // (b)2 re-runs, against this root, and the seal uses the same key. A row
      // whose root could not be looked up at the drop gets that lookup now,
      // with the rule of the drop: R must be on its click path.
      const root = row.rootId || (await sharedRootFor(row.parentId, row.parentId, true))
      if (!root || (!row.rootId && !row.trail?.includes(root))) {
        done.push(row.id)
        continue
      }
      if ((await makeSharedFolderReady(root, row.parentId, masterKey)) !== 'l7') continue
      const folderKey = await folderKeyForRoot(masterKey, root)
      if (!folderKey) continue
      try {
        if (!(await destinationProven(masterKey, row.parentId, root, folderKey))) continue
        const file = await getFile(row.id).catch((err: unknown) => {
          if (err instanceof ApiError && err.status === 404) return null
          throw err
        })
        if (!file) {
          done.push(row.id)
          continue
        }
        const resolved = await ownedItem.resolve({
          masterKey,
          itemId: row.id,
          kind: file.is_folder ? 2 : 1,
          nameEncrypted: file.name_encrypted,
        })
        try {
          await publishOwnerUploadKey(row.parentId, row.id, resolved.key, !!file.is_folder, {
            rootId: root,
            folderKey,
          })
        } finally {
          zeroize(resolved.key)
          if (resolved.contentKey) zeroize(resolved.contentKey)
        }
        done.push(row.id)
      } finally {
        zeroize(folderKey)
      }
    } catch {
      // Keep the deferral: a later click may still fire it.
    }
  }
  if (done.length > 0) dropDeferredForItems(store, done)
  return done.length
}

/** Pin a deferral for (item, parent, root); 7 days, dropped with the item. */
function deferOwnerCreate(row: Omit<DeferredPublish, 'at' | 'own' | 'userId'>): 'deferred' | 'not_published' {
  const store = localStorageQueue()
  if (!store) return 'not_published'
  try {
    deferPublish(store, { ...row, at: Date.now(), own: true, userId: getAuthStamp().userId ?? undefined })
    return 'deferred'
  } catch {
    // The browser's storage is full or closed: nothing will try again.
    return 'not_published'
  }
}

/** The shared root could not be looked up: an anchored create is looked at again, against the same path. */
function deferUnchecked(fileId: string, parentId: string, anchor: DropAnchor): 'unchecked' | 'unknown' {
  const queued = anchor.trail.length > 0 && deferOwnerCreate({ id: fileId, parentId, rootId: '', trail: anchor.trail }) === 'deferred'
  return queued ? 'unchecked' : 'unknown'
}

/**
 * L15(b)2 / A26 / A17: the destination must be proven by L14 against R's own
 * inventory. `R` itself is proven by its custody key (the caller holds it).
 * Any other folder needs all four checks: R's inventory holds an L7 wrap for
 * (R, D, folder), that wrap opens under R's custody key, the opened key equals
 * the key core's resolve_owned_key returns for D, and D's name authenticates.
 * A plaintext name never passes, and neither does a wrap kept from before the
 * folder left R: its key is not the row's key any more.
 */
async function destinationProven(
  masterKey: Uint8Array,
  parentId: string,
  root: string,
  folderKey: Uint8Array,
): Promise<boolean> {
  if (parentId === root) return true
  try {
    const row = await getFile(parentId)
    // Core's own rule (resolve_owned_key): a sealed name is a `{` envelope; a
    // plaintext name has no owner key convention to prove it with.
    if (!row.is_folder || !isSealedName(row.name_encrypted)) return false
    let wrapped: string | undefined
    let cursor: string | null = null
    do {
      const page = await listSharedFolderKeys(root, { cursor })
      for (const entry of page.keys) if (entry.file_id === parentId) wrapped = entry.encrypted_file_key
      cursor = page.next_cursor
    } while (cursor && !wrapped)
    if (!wrapped) return false
    const resolved = await ownedItem.resolve({
      masterKey,
      itemId: parentId,
      kind: 2,
      nameEncrypted: row.name_encrypted,
      sharedFolderId: root,
      folderKey,
      // The key of a folder a guest or member made is not derived: core opens one of these and proves it on the name.
      ownerWrap: row.owner_wrapped_file_key ? fromBase64(row.owner_wrapped_file_key) : null,
      folderWrap: fromBase64(wrapped),
    })
    try {
      if (!PROVEN_ORIGINS.has(resolved.origin)) return false
      return await ownedItem.childWrapMatches(folderKey, root, parentId, 2, fromBase64(wrapped), resolved.key)
    } finally {
      zeroize(resolved.key)
      if (resolved.contentKey) zeroize(resolved.contentKey)
    }
  } catch {
    return false
  }
}

/** `published` also when there was nothing to publish; `not_published` when an item somebody else added was left out. */
async function publishMovedItems(args: {
  masterKey: Uint8Array
  destinationId: string
  ids: string[]
  rows: ReadonlyMap<string, MovableRow> | MovableRow[] | undefined
  viewerId: string | null
  pickerRootId: string | null | undefined
  /** The items that were in this shared folder already: they have an entry there. */
  stayed: ReadonlySet<string>
}): Promise<'published' | 'not_published' | 'cannot_convert'> {
  const { masterKey, destinationId, ids, rows, viewerId } = args
  if (!(await sharedFoldersEnabled())) {
    // rv-web198d N2, as for an upload (after the move committed): skip, but
    // never silently under a folder seen with custody.
    await assertNoSeenCustodyAbove(destinationId)
    return 'published'
  }
  const root = await sharedRootFor(destinationId, destinationId)
  if (!root) return 'published'
  if ((await makeSharedFolderReady(root, destinationId, masterKey)) !== 'l7') return 'cannot_convert'
  // L15 (b)3: only a destination the move picker showed inside R. Its answer
  // is the only proof that the user saw R for this destination: a local custody
  // record says no more than that R was seen before, and the root above comes
  // from the server's parent walk. No answer (undefined or null) means the
  // destination was not shown inside a known root, so nothing is published.
  if (args.pickerRootId !== root) return 'not_published'
  const byId: ReadonlyMap<string, MovableRow> = Array.isArray(rows)
    ? new Map(rows.map((row) => [row.id, row]))
    : (rows ?? new Map())

  // The moved rows, then every descendant of a moved folder.
  const items: { id: string; isFolder: boolean; foreign: boolean; stayed: boolean; nameEncrypted?: string; ownerWrap: string | null }[] = []
  for (const id of ids) {
    const listed = byId.get(id)
    // A row the caller did not list is treated as someone else's.
    const foreign = !listed || needsOwnership(listed, viewerId)
    // Read again: the owner's copy of its key was made just before the move.
    const row = foreign ? await getFile(id).catch(() => null) : listed
    const isFolder = !!(row ?? listed)?.is_folder
    const stayed = args.stayed.has(id)
    items.push({ id, isFolder, foreign, stayed, nameEncrypted: row?.name_encrypted, ownerWrap: row?.owner_wrapped_file_key ?? null })
    if (isFolder) {
      for (const child of await collectAllChildItems(id)) {
        items.push({
          id: child.id,
          isFolder: child.isFolder,
          foreign: needsOwnership({ id: child.id, acted_via_share_id: child.actedViaShareId, uploaded_by: child.uploadedBy }, viewerId),
          stayed,
          nameEncrypted: child.nameEncrypted,
          ownerWrap: child.ownerWrap ?? null,
        })
      }
    }
  }

  const folderKey = await folderKeyForRoot(masterKey, root)
  if (!folderKey) throw new Error('The shared folder key is not available on this device.')
  try {
    const entries: { file_id: string; encrypted_file_key: string }[] = []
    let left = false
    for (const item of items) {
      const newHere = item.foreign && !item.stayed
      // A row whose sealed name we do not hold cannot be proven: skip it.
      if (!item.nameEncrypted) {
        if (newHere) left = true
        continue
      }
      let resolved
      try {
        resolved = await ownedItem.resolve({
          masterKey,
          itemId: item.id,
          kind: item.isFolder ? 2 : 1,
          ownerWrap: item.ownerWrap ? fromBase64(item.ownerWrap) : null,
          nameEncrypted: item.nameEncrypted,
          sharedFolderId: root,
          folderKey,
        })
      } catch {
        // Not a row this client can resolve: leave it for "Share N items".
        if (newHere) left = true
        continue
      }
      try {
        // Only a key the resolver proved against the row's own name is published:
        // a plaintext or binary-convention name is never sealed under a guess.
        if (!PROVEN_ORIGINS.has(resolved.origin)) {
          if (newHere) left = true
          continue
        }
        entries.push({
          file_id: item.id,
          encrypted_file_key: await sealChildKey(
            folderKey,
            { rootId: root, itemId: item.id, isFolder: item.isFolder },
            resolved.key,
          ),
        })
      } finally {
        zeroize(resolved.key)
        if (resolved.contentKey) zeroize(resolved.contentKey)
      }
    }
    for (let start = 0; start < entries.length; start += PUBLISH_BATCH) {
      await publishSharedFolderKeys(root, entries.slice(start, start + PUBLISH_BATCH))
    }
    return left ? 'not_published' : 'published'
  } finally {
    zeroize(folderKey)
  }
}
