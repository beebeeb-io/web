// Undo after moving things to the Trash: puts the rows back, restores them
// a few at a time, and takes back the ones that did not come back.
import { getAuthStamp, isCurrentAuthStamp, type AuthStamp } from '@beebeeb/shared'
import { runEach } from '../../lib/bulk-outcome'
import { nameCacheEpoch } from '../../lib/name-cache'
import { backupsDepth, isBackupsRoot } from '../../lib/backups-root'
import type { Toast } from '../../components/toast'

/** How many restores run at the same time. */
export const UNDO_RESTORE_LANES = 4
/** The largest selection the Undo is offered for. */
export const UNDO_SELECTION_MAX = 500
/** Shown after the name of a shared folder that was moved to the Trash. */
export const SHARED_TRASH_SENTENCE = "People it is shared with can't open it while it is in the Trash."
/** The words after a restore that did not bring everything back. */
export const UNDO_PARTIAL_TITLE = 'Not everything could be restored'
export const UNDO_PARTIAL_DESCRIPTION = 'The rest is in the Trash.'
/** The words after a restore that brought everything back. */
export const UNDO_DONE_TITLE = 'Restored'

/** The description of `Moved to Trash` for one item. */
export function trashDescription(name: string, shared: boolean): string {
  return shared ? `${name}. ${SHARED_TRASH_SENTENCE}` : name
}

/** Adds the shared-folder sentence to a toast description. */
export function withSharedNotice(description: string, shared: boolean): string {
  if (!shared) return description
  const base = description.endsWith('.') ? description : `${description}.`
  return `${base} ${SHARED_TRASH_SENTENCE}`
}

// ─── Who may undo ────────────────────────────────────

export interface UndoIdentity {
  stamp: AuthStamp
  epoch: number
  residentUserId: string | null
}

/** Taken before the request goes out: the account and the unlocking that go with it. */
export function captureUndoIdentity(residentUserId: string | null): UndoIdentity {
  return { stamp: getAuthStamp(), epoch: nameCacheEpoch(), residentUserId }
}

/**
 * True while it is still the same account, signed in the same way, with the
 * same vault open. Another sign-in, a lock or a sign-out makes it false.
 */
export function isUndoIdentityCurrent(
  identity: UndoIdentity,
  isUnlockedFor: (userId: string) => boolean,
): boolean {
  if (!identity.residentUserId) return false
  if (!isCurrentAuthStamp(identity.stamp)) return false
  if (nameCacheEpoch() !== identity.epoch) return false
  return isUnlockedFor(identity.residentUserId)
}

export function undoGuard(
  identity: UndoIdentity,
  isUnlockedFor: (userId: string) => boolean,
): () => boolean {
  return () => isUndoIdentityCurrent(identity, isUnlockedFor)
}

// ─── What may not be undone ──────────────────────────

/**
 * True for the BackupS folder and everything under it. The Undo is never
 * offered there: what has gone there is not brought back this way.
 */
export function isInBackups(
  id: string,
  row: { is_folder?: boolean; parent_id?: string | null; system_role?: string | null } | undefined,
  getNode: ((id: string) => { parent_id: string | null; system_role?: string | null } | undefined) | undefined,
  name?: string | null,
): boolean {
  if (row?.system_role === 'backups_root') return true
  if (row && isBackupsRoot({ is_folder: !!row.is_folder, parent_id: row.parent_id }, name)) return true
  if (getNode) {
    if (backupsDepth(id, getNode) !== null) return true
  }
  return false
}

// ─── Where the rows sat ──────────────────────────────

export interface IndexedRow<T> {
  row: T
  index: number
}

/** The rows with `ids`, each with the place it had in the list. */
export function capturePlaces<T extends { id: string }>(
  rows: readonly T[],
  ids: Iterable<string>,
): IndexedRow<T>[] {
  const want = new Set(ids)
  const places: IndexedRow<T>[] = []
  rows.forEach((row, index) => {
    if (want.has(row.id)) places.push({ row, index })
  })
  return places
}

/** Puts the rows back at the places they had, skipping ones already in the list. */
export function putRowsAt<T extends { id: string }>(
  current: readonly T[],
  places: readonly IndexedRow<T>[],
): T[] {
  const have = new Set(current.map((row) => row.id))
  const back = places.filter(({ row }) => !have.has(row.id)).sort((a, b) => a.index - b.index)
  if (back.length === 0) return current as T[]
  const next = [...current]
  for (const { row, index } of back) {
    next.splice(Math.min(Math.max(index, 0), next.length), 0, row)
  }
  return next
}

/**
 * The folders above these rows as they are now, and whether one of them is in
 * the Trash later. Taken before the rows leave: a fresh list of the account no
 * longer names what is in the Trash.
 */
export function placesInTree(
  rows: readonly { id: string; parent_id?: string | null }[],
  getNode: (id: string) => { parent_id: string | null; is_trashed?: boolean } | undefined,
): { parentOf: (id: string) => string | null; inTrash: (id: string) => boolean } {
  const parents = new Map<string, string | null>()
  const known = new Set<string>()
  for (const row of rows) {
    for (let at: string | null = row.id; at && !parents.has(at);) {
      const node = getNode(at)
      if (node) known.add(at)
      const parent: string | null = node ? node.parent_id : at === row.id ? row.parent_id ?? null : null
      parents.set(at, parent)
      at = parent
    }
  }
  return {
    parentOf: (id) => parents.get(id) ?? null,
    inTrash: (id) => known.has(id) && (getNode(id)?.is_trashed ?? true),
  }
}

// ─── Shared folders ──────────────────────────────────

function statusOf(err: unknown): number | null {
  if (typeof err !== 'object' || err === null) return null
  const status = (err as { status?: unknown }).status
  return typeof status === 'number' ? status : null
}

/** True when an active sent folder invite exists for any of these folders. */
export async function anySharedFolder(
  rows: readonly { id: string; is_folder?: boolean }[],
): Promise<boolean> {
  const folderIds = rows.filter((row) => row.is_folder).map((row) => row.id)
  if (folderIds.length === 0) return false
  try {
    const { getSentInvites } = await import('../../lib/api-shares')
    const { activeFolderInvites } = await import('../../lib/folder-share-crypto')
    const invites = await getSentInvites()
    return folderIds.some((id) => activeFolderInvites(invites, id).length > 0)
  } catch (err) {
    console.error('[undo-trash] could not read sent invites', err)
    return false
  }
}

// ─── The Undo itself ─────────────────────────────────

export interface UndoTrashPorts {
  /** Still the same account with the vault open. */
  isStillAllowed: () => boolean
  /** The folder a row lies in; null at the top or when it is not known. */
  parentOf?: (id: string) => string | null
  /** True when a folder that was there at the tap is in the Trash now. */
  inTrash?: (id: string) => boolean
  /** Puts the rows back at the tap. */
  putBack: (ids: readonly string[]) => void
  /** Takes the rows out again when their restore failed. */
  takeOut: (ids: readonly string[]) => void
  restore: (id: string) => Promise<unknown>
  showToast: (toast: Omit<Toast, 'id'>) => void
  /** Runs after every restore has an answer: refresh, reindex. */
  afterRestore?: (restored: readonly string[], failed: readonly string[]) => void
}

export interface UndoTrashResult {
  restored: string[]
  failed: string[]
  /** The Undo was not run: the account changed or the vault was locked. */
  skipped: boolean
}

/** Folders before what lies in them: a row whose folder is still in the Trash would come back at the top. */
export function restoreWaves(ids: readonly string[], parentOf: (id: string) => string | null): string[][] {
  const all = new Set(ids)
  const waves: string[][] = []
  for (const id of ids) {
    let depth = 0
    const seen = new Set([id])
    for (let at = parentOf(id); at && !seen.has(at); at = parentOf(at)) {
      seen.add(at)
      if (all.has(at)) depth += 1
    }
    ;(waves[depth] ??= []).push(id)
  }
  return waves.filter(Boolean)
}

function liesIn(id: string, folders: ReadonlySet<string>, parentOf: (id: string) => string | null): boolean {
  const seen = new Set([id])
  for (let at = parentOf(id); at && !seen.has(at); at = parentOf(at)) {
    if (folders.has(at)) return true
    seen.add(at)
  }
  return false
}

/** True when a folder above it is in the Trash and none above it comes back with this Undo. */
function staysInTrash(id: string, coming: ReadonlySet<string>, parentOf: (id: string) => string | null, inTrash: (id: string) => boolean): boolean {
  const seen = new Set([id])
  let blocked = false
  for (let at = parentOf(id); at && !seen.has(at); at = parentOf(at)) {
    if (coming.has(at)) return false
    if (inTrash(at)) blocked = true
    seen.add(at)
  }
  return blocked
}

/**
 * Puts the rows back at once, restores them at most `UNDO_RESTORE_LANES` at a
 * time, and counts a row that is already gone as restored. A large folder that
 * comes back in parts counts as restored too.
 */
export async function undoTrash(
  ids: readonly string[],
  ports: UndoTrashPorts,
): Promise<UndoTrashResult> {
  if (ids.length === 0 || !ports.isStillAllowed()) return { restored: [], failed: [], skipped: true }
  ports.putBack(ids)
  const restored: string[] = []
  const parentOf = ports.parentOf ?? (() => null)
  const inTrash = ports.inTrash ?? (() => false)
  const coming = new Set(ids)
  const failed: string[] = []
  for (const wave of restoreWaves(ids, parentOf)) {
    const stuck = new Set(failed)
    const { failed: failedItems } = await runEach(wave, async (id) => {
      if (!ports.isStillAllowed()) throw new Error('Undo is no longer available')
      // Its folder is still in the Trash: restored now, it would land at the top of Drive.
      if (liesIn(id, stuck, parentOf) || staysInTrash(id, coming, parentOf, inTrash)) throw new Error('Its folder did not come back')
      try {
        await ports.restore(id)
        restored.push(id)
      } catch (err) {
        // Somebody else restored or deleted it meanwhile: nothing to repair.
        if (statusOf(err) === 404) {
          restored.push(id)
          return
        }
        throw err
      }
    }, UNDO_RESTORE_LANES)
    failed.push(...failedItems.map((failure) => failure.item))
  }
  if (!ports.isStillAllowed()) return { restored, failed, skipped: true }
  if (failed.length > 0) {
    ports.takeOut(failed)
    ports.showToast({
      icon: 'x',
      title: UNDO_PARTIAL_TITLE,
      description: UNDO_PARTIAL_DESCRIPTION,
      danger: true,
    })
  } else {
    ports.showToast({ icon: 'check', title: UNDO_DONE_TITLE })
  }
  ports.afterRestore?.(restored, failed)
  return { restored, failed, skipped: false }
}

/** The handler for a toast's Undo: it runs once, and only while the account and vault match. */
export function createUndoTrash(ids: readonly string[], ports: UndoTrashPorts): () => void {
  let used = false
  return () => {
    if (used) return
    used = true
    void undoTrash(ids, ports)
  }
}
