/**
 * The hint above an open shared folder: how many of its items the others can't
 * open yet. It counts the open folder only and says nothing about keys. What
 * can be shared is decided in the Share window, which proves every item before
 * the owner confirms (share-missing-items.ts).
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { getSentInvites, listFolderLinks, listSharedFolderKeys, type DriveFile } from './api'
import { activeFolderInvites } from './folder-share-crypto'
import { sharedRootFor } from './owner-adoption'
import { runningUploads } from './running-uploads'
import { isSealedName } from './sealed-name'
import { sharedFoldersEnabled } from './use-feature-flag'

export interface ClosedForOthers {
  /** The shared folder that the open folder is, or is in. */
  rootId: string
  count: number
}

/** How long after an upload the folder is counted again. */
export const RECOUNT_AFTER_UPLOAD_MS = 2_000

/** Does anybody besides the owner have access? A folder keeps its record after the last share ended. */
async function othersHaveAccess(rootId: string): Promise<boolean> {
  const [invites, links] = await Promise.all([getSentInvites(), listFolderLinks(rootId)])
  return activeFolderInvites(invites, rootId).length > 0 || links.some((link) => link.revoked_at === null)
}

/** The ids that have an entry in the shared folder, or null when it has no list for this account. */
async function idsWithEntry(rootId: string): Promise<Set<string> | null> {
  const ids = new Set<string>()
  let cursor: string | undefined
  try {
    do {
      const page = await listSharedFolderKeys(rootId, { limit: 500, cursor })
      for (const row of page.keys) ids.add(row.file_id)
      cursor = page.next_cursor ?? undefined
    } while (cursor)
  } catch (err) {
    const status = (err as { status?: unknown } | null | undefined)?.status
    if (status === 404 || status === 403) return null
    throw err
  }
  return ids
}

/**
 * How many of `rows`, the listing of `folderId`, the others can't open yet.
 * Null when there is nothing to say. Rows in the trash, received through a file
 * request, still uploading or without a sealed name are left out: the Share
 * window can't share those. Throws when a lookup fails.
 */
export async function closedForOthers(folderId: string, rows: DriveFile[]): Promise<ClosedForOthers | null> {
  const listed = rows.filter((row) => !row.is_trashed && !row.file_request_id && isSealedName(row.name_encrypted))
  if (listed.length === 0 || !(await sharedFoldersEnabled())) return null
  const rootId = await sharedRootFor(folderId, folderId)
  if (!rootId || !(await othersHaveAccess(rootId))) return null
  const ids = await idsWithEntry(rootId)
  if (!ids) return null
  const uploading = await runningUploads()
  const count = listed.filter((row) => !ids.has(row.id) && !uploading.has(row.id)).length
  return count > 0 ? { rootId, count } : null
}

/** Shared folders whose hint was answered with "Not now", until the tab is closed. */
const notNow = new Set<string>()

/**
 * The hint for the folder that is open, counted when its listing is there and
 * again after an upload or when shared folders were made ready. `folderId` is null where there is nothing to count.
 */
export function useClosedForOthers(folderId: string | null, rows: DriveFile[], loading: boolean): {
  closed: ClosedForOthers | null
  recount: () => void
  dismiss: () => void
} {
  const [found, setFound] = useState<(ClosedForOthers & { folderId: string }) | null>(null)
  const rowsRef = useRef(rows)
  rowsRef.current = rows
  // Only the last count that was started may answer: not one of a folder that was open before.
  const lastRun = useRef(0)

  const recount = useCallback(() => {
    const run = ++lastRun.current
    if (!folderId) return
    closedForOthers(folderId, rowsRef.current.filter((row) => row.parent_id === folderId)).then(
      (answer) => {
        if (run === lastRun.current) setFound(answer && { ...answer, folderId })
      },
      // It is a hint: without an answer nothing is claimed, and the next count asks again.
      () => {
        if (run === lastRun.current) setFound(null)
      },
    )
  }, [folderId])

  // Right after a click the rows can still be those of the folder before.
  const listed = !loading && !!folderId && rows.some((row) => row.parent_id === folderId)
  useEffect(() => {
    if (listed) recount()
    return () => { lastRun.current++ }
  }, [listed, recount])

  useEffect(() => {
    if (!folderId) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const onUploaded = () => {
      clearTimeout(timer)
      timer = setTimeout(recount, RECOUNT_AFTER_UPLOAD_MS)
    }
    window.addEventListener('beebeeb:file-uploaded', onUploaded)
    // A folder that just got its record has a list to count with.
    window.addEventListener('beebeeb:shared-folders-ready', recount)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('beebeeb:file-uploaded', onUploaded)
      window.removeEventListener('beebeeb:shared-folders-ready', recount)
    }
  }, [folderId, recount])

  const dismiss = useCallback(() => {
    if (found) notNow.add(found.rootId)
    setFound(null)
  }, [found])

  const closed = found && listed && found.folderId === folderId && !notNow.has(found.rootId) ? found : null
  return { closed, recount, dismiss }
}
