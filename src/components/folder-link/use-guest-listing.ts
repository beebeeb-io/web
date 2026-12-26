/**
 * Task 2237b — listing state and the small pure helpers the guest browser
 * needs. Kept out of the component so paging, sorting and persistence can be
 * asserted without a DOM.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError } from '../../lib/api'
import { FOLDER_LINK_MAX_LIMIT, listFolderItems } from '../../lib/folder-link-public'
import type { Proof, PublicFolderItem, PublicFolderPage } from '../../lib/folder-link-types'
import { openChildKey } from '../../lib/folder-share-crypto'
import { decryptFileMetadata } from '../../lib/crypto'
import { withNetworkRetry } from '../../lib/net-retry'
import { userFriendlyError } from '../../lib/user-friendly-error'

export interface GuestNode {
  item: PublicFolderItem
  name: string | null
  fileKey: Uint8Array | null
  mimeType: string | null
}

export interface GuestListing {
  nodes: GuestNode[]
  loading: boolean
  loadingMore: boolean
  /** Why the last read failed, as a sentence. The rows on screen stay, unless the folder is gone. */
  error: string | null
  hasMore: boolean
  loadMore: (limit?: number) => void
}

/** The folder, or the link itself, is not there any more. */
export const GUEST_NOT_AVAILABLE = "This link isn't available."

/** A 404 is an answer about the folder; anything else is about this one request. */
export function guestListError(err: unknown): string {
  return err instanceof ApiError && err.status === 404 ? GUEST_NOT_AVAILABLE : userFriendlyError(err)
}

export const GUEST_VIEW_KEY = 'beebeeb.folderLink.view'
export const GUEST_SORT_KEY = 'beebeeb.folderLink.sort'

export type GuestViewMode = 'grid' | 'list'

export function readGuestView(): GuestViewMode {
  try {
    return localStorage.getItem(GUEST_VIEW_KEY) === 'list' ? 'list' : 'grid'
  } catch {
    return 'grid'
  }
}

export function writeGuestView(mode: GuestViewMode): void {
  try {
    localStorage.setItem(GUEST_VIEW_KEY, mode)
  } catch {
    // ignore
  }
}

export type GuestSortKey = 'name-asc' | 'name-desc' | 'modified-desc' | 'size-desc'

export const GUEST_SORT_OPTIONS: { key: GuestSortKey; label: string }[] = [
  { key: 'name-asc', label: 'Name (A–Z)' },
  { key: 'name-desc', label: 'Name (Z–A)' },
  { key: 'modified-desc', label: 'Newest first' },
  { key: 'size-desc', label: 'Largest first' },
]

export function readGuestSort(): GuestSortKey {
  try {
    const stored = localStorage.getItem(GUEST_SORT_KEY)
    return GUEST_SORT_OPTIONS.some((option) => option.key === stored)
      ? (stored as GuestSortKey)
      : 'name-asc'
  } catch {
    return 'name-asc'
  }
}

export function writeGuestSort(key: GuestSortKey): void {
  try {
    localStorage.setItem(GUEST_SORT_KEY, key)
  } catch {
    // ignore
  }
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

/** Folders first, then the chosen key. Unnamed rows sort last but stay clickable. */
export function sortGuestNodes(nodes: GuestNode[], key: GuestSortKey): GuestNode[] {
  const compare = (a: GuestNode, b: GuestNode): number => {
    const folderDelta = Number(b.item.is_folder) - Number(a.item.is_folder)
    if (folderDelta !== 0) return folderDelta
    switch (key) {
      case 'name-desc':
        return collator.compare(b.name ?? '', a.name ?? '')
      case 'modified-desc':
        return b.item.updated_at.localeCompare(a.item.updated_at)
      case 'size-desc':
        return b.item.size_bytes - a.item.size_bytes
      default:
        return collator.compare(a.name ?? '', b.name ?? '')
    }
  }
  return [...nodes].sort(compare)
}

/**
 * Decrypt one listing row; a missing or failed unwrap leaves it visible but
 * inert. L7: the wrap opens only for THIS row (shared root `rootId`, the row's
 * id, file or folder), so a wrap moved from another row is refused.
 */
export async function describeGuestItem(
  item: PublicFolderItem,
  folderKey: Uint8Array,
  rootId: string,
): Promise<GuestNode> {
  // Every item's name is sealed under its OWN key — a child folder included,
  // so a guest needs the wrap the owner published for it just like a file.
  if (!item.wrapped_file_key) return { item, name: null, fileKey: null, mimeType: null }
  let fileKey: Uint8Array | null = null
  try {
    fileKey = await openChildKey(folderKey, { rootId, itemId: item.id, isFolder: item.is_folder }, item.wrapped_file_key)
    const meta = await decryptFileMetadata(fileKey, item.name_encrypted)
    return { item, name: meta.name, fileKey, mimeType: meta.mimeType }
  } catch {
    fileKey?.fill(0)
    return { item, name: null, fileKey: null, mimeType: null }
  }
}

function sameRow(a: PublicFolderItem, b: PublicFolderItem): boolean {
  return (
    a.name_encrypted === b.name_encrypted &&
    a.wrapped_file_key === b.wrapped_file_key &&
    a.version_number === b.version_number &&
    a.has_thumbnail === b.has_thumbnail &&
    a.size_bytes === b.size_bytes &&
    a.updated_at === b.updated_at
  )
}

export interface Crumb {
  id: string | null
  name: string
}

/**
 * One page, decrypted. Extracted from the hook so cursor paging and the
 * parent_id/limit a folder click sends can be asserted without a DOM.
 */
export async function fetchGuestPage(args: {
  token: string
  folderKey: Uint8Array
  /** The shared folder's id (the L7 binding of every row's wrap). */
  rootId: string
  parentId: string | null
  cursor?: string | null
  limit: number
  proof: Proof | null
  /** This very page, when it was already asked for. */
  early?: Promise<PublicFolderPage | null> | null
  /** Rows of an earlier read: one that did not change is not opened again. */
  known?: ReadonlyMap<string, GuestNode>
}): Promise<{ nodes: GuestNode[]; nextCursor: string | null }> {
  const page = (await args.early) ?? (await listFolderItems(
    args.token,
    { parentId: args.parentId, cursor: args.cursor, limit: args.limit },
    args.proof,
  ))
  const nodes = await Promise.all(
    page.items.map((item) => {
      const before = args.known?.get(item.id)
      return before && sameRow(before.item, item) ? before : describeGuestItem(item, args.folderKey, args.rootId)
    }),
  )
  return { nodes, nextCursor: page.next_cursor }
}

/** Appending is the whole "Load more" contract; the caller keeps the old rows on failure. */
export function appendGuestNodes(current: GuestNode[], incoming: GuestNode[]): GuestNode[] {
  return [...current, ...incoming]
}

/** A folder click pushes one crumb; the root crumb is never rebuilt. */
export function pushCrumb(stack: Crumb[], crumb: Crumb): Crumb[] {
  return [...stack, crumb]
}

export function popCrumb(stack: Crumb[], index: number): Crumb[] {
  return stack.slice(0, Math.max(1, index + 1))
}

/** The rows on screen and the folder they are of. */
interface Rows {
  place: string
  nodes: GuestNode[]
  cursor: string | null
}

const NO_ROWS: GuestNode[] = []

export function useGuestListing(args: {
  token: string
  folderKey: Uint8Array
  rootId: string
  parentId: string | null
  proof: Proof | null
  pageSize?: number
  /** The root's first page, when the page asked for it together with the link. */
  firstPage?: Promise<PublicFolderPage | null> | null
  /** Bumped by the page after an upload to read the list again. */
  refreshKey?: number
  /**
   * Reports the names visible in the current folder so the upload engine can
   * apply the owner-style " (2)" suffix instead of creating a duplicate name.
   */
  onNames?: (parentId: string | null, names: string[]) => void
}): GuestListing {
  const pageSize = args.pageSize ?? 200
  const place = `${args.token}/${args.parentId ?? ''}`
  const [rows, setRows] = useState<Rows>({ place: '', nodes: NO_ROWS, cursor: null })
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** Moves on with every folder and every re-read: an answer for an older one is dropped. */
  const run = useRef(0)
  const firstPage = useRef(args.firstPage ?? null)
  const onScreen = useRef(rows)
  onScreen.current = rows

  // Rows of another folder never show under this one.
  const here = rows.place === place
  const nodes = here ? rows.nodes : NO_ROWS
  const cursor = here ? rows.cursor : null

  // A failed read keeps the rows, unless the folder itself is gone.
  const fail = useCallback((err: unknown) => {
    const reason = guestListError(err)
    setRows((current) =>
      current.place === place && reason !== GUEST_NOT_AVAILABLE ? current : { place, nodes: NO_ROWS, cursor: null },
    )
    setError(reason)
  }, [place])

  useEffect(() => {
    const mine = ++run.current
    // The same folder read again (after an upload) keeps its rows until the new
    // ones are here, and reads as far as the guest had it open.
    const before = onScreen.current.place === place ? onScreen.current : null
    const known = new Map(before?.nodes.map((node) => [node.item.id, node] as const))
    const asFarAs = known.size > 0 && before?.cursor === null ? Infinity : known.size
    const early = args.parentId === null ? firstPage.current : null
    firstPage.current = null
    const read = {
      token: args.token,
      folderKey: args.folderKey,
      rootId: args.rootId,
      parentId: args.parentId,
      limit: Math.min(FOLDER_LINK_MAX_LIMIT, Math.max(pageSize, known.size)),
      proof: args.proof,
      known,
    }
    setError(null)
    setLoading(true)
    setLoadingMore(false)
    void (async () => {
      try {
        let page = await withNetworkRetry(() => fetchGuestPage({ ...read, early }))
        let all = page.nodes
        while (page.nextCursor && all.length < asFarAs && run.current === mine) {
          const next = page.nextCursor
          page = await withNetworkRetry(() => fetchGuestPage({ ...read, cursor: next }))
          all = appendGuestNodes(all, page.nodes)
        }
        if (run.current === mine) setRows({ place, nodes: all, cursor: page.nextCursor })
      } catch (err) {
        if (run.current === mine) fail(err)
      } finally {
        if (run.current === mine) setLoading(false)
      }
    })()
  }, [place, args.token, args.folderKey, args.rootId, args.parentId, args.proof?.proof, pageSize, args.refreshKey, fail])

  // A list that is gone takes no more answers.
  useEffect(() => () => { run.current += 1 }, [])

  useEffect(() => {
    if (!args.onNames || nodes.length === 0) return
    const names = nodes.map((node) => node.name).filter((name): name is string => name !== null)
    args.onNames(args.parentId, names)
  }, [nodes, args.parentId, args.onNames])

  const loadMore = useCallback((limit: number = pageSize) => {
    if (!cursor || loading || loadingMore) return
    const mine = run.current
    setLoadingMore(true)
    setError(null)
    void withNetworkRetry(() => fetchGuestPage({
      token: args.token,
      folderKey: args.folderKey,
      rootId: args.rootId,
      parentId: args.parentId,
      cursor,
      limit,
      proof: args.proof,
    }))
      .then((page) => {
        if (run.current !== mine) return
        setRows((current) => ({ place, nodes: appendGuestNodes(current.nodes, page.nodes), cursor: page.nextCursor }))
      })
      .catch((err) => {
        if (run.current === mine) fail(err)
      })
      .finally(() => {
        if (run.current === mine) setLoadingMore(false)
      })
  }, [place, args.token, args.folderKey, args.rootId, args.parentId, args.proof, cursor, loading, loadingMore, pageSize, fail])

  return {
    nodes,
    loading: loading || !here,
    loadingMore,
    error: here ? error : null,
    hasMore: cursor !== null,
    loadMore,
  }
}

/** A row whose name could not be decrypted stays visible but cannot be opened. */
export function isNodeClickable(node: GuestNode): boolean {
  return node.name !== null
}
