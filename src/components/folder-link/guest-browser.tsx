// The guest folder-link browser: breadcrumb plus grid/list of entries.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { BBButton } from '@beebeeb/shared'
import { Breadcrumb } from '../breadcrumb'
import { EncryptionStatus } from '../encryption-status'
import { FILE_STATUS_BAR } from '../file-browser-row'
import { Icon } from '../icons'
import { FOLDER_LINK_MAX_LIMIT } from '../../lib/folder-link-public'
import { decryptFileMetadata } from '../../lib/crypto'
import { openChildKey } from '../../lib/folder-share-crypto'
import type { FolderAccessLevel, Proof, PublicFolderPage } from '../../lib/folder-link-types'
import { GuestGrid } from './guest-grid'
import { GuestPreview } from './guest-preview'
import { GuestList } from './guest-list'
import { collectGuestZipEntries, downloadGuestZip } from '../../lib/guest-zip'
import { userFriendlyError } from '../../lib/user-friendly-error'
import { isSearchTerm } from '../../lib/guest-search'
import { SEARCH_INDEX_MAX_ENTRIES } from '../../lib/shared-folder-index'
import { GuestSearch, GuestSearchNoResults } from './guest-search'
import { useGuestThumbnails } from './use-guest-thumbnails'
import {
  GUEST_SORT_OPTIONS,
  isNodeClickable,
  popCrumb,
  pushCrumb,
  readGuestSort,
  readGuestView,
  sortGuestNodes,
  useGuestListing,
  writeGuestSort,
  writeGuestView,
  type Crumb,
  type GuestNode,
  type GuestSortKey,
  type GuestViewMode,
} from './use-guest-listing'

/**
 * Task 2237b — the guest browser.
 *
 * Breadcrumbs come from a local stack so navigating back never re-reads the
 * root name; the listing hook refetches only when the folder changes.
 */
export function GuestBrowser(props: {
  token: string
  folderKey: Uint8Array
  /** The shared folder's id: every wrap the guest opens is bound to it (L7). */
  rootId: string
  level: FolderAccessLevel
  proof: Proof | null
  /** Ciphertext of the folder's own name, as returned by the root route. */
  rootName?: string
  /** The root's own name key wrapped under the folder key (see PublicFolderRoot). */
  rootWrappedKey?: string | null
  /** The root's first page, when it was asked for together with the link. */
  firstPage?: Promise<PublicFolderPage | null> | null
  onOpenFile: (node: GuestNode) => void
  onPreview: (node: GuestNode) => void
  refreshKey?: number
  onNames?: (parentId: string | null, names: string[]) => void
  /** The decrypted name of the shared folder itself, once known (page title). */
  onRootName?: (name: string) => void
  /** The folder the guest is looking at (uploads land here). */
  onLocationChange?: (parentId: string | null) => void
}) {
  const [stack, setStack] = useState<Crumb[]>([{ id: null, name: 'Shared folder' }])
  const parentId = stack[stack.length - 1]?.id ?? null
  const listing = useGuestListing({
    token: props.token,
    folderKey: props.folderKey,
    rootId: props.rootId,
    parentId,
    proof: props.proof,
    firstPage: props.firstPage,
    refreshKey: props.refreshKey,
    onNames: props.onNames,
  })
  const [view, setView] = useState<GuestViewMode>(readGuestView)
  const [sort, setSort] = useState<GuestSortKey>(readGuestSort)
  const [previewId, setPreviewId] = useState<string | null>(null)
  const [zipBusy, setZipBusy] = useState(false)
  const [zipMessage, setZipMessage] = useState<string | null>(null)
  const [term, setTerm] = useState('')
  const zipController = useRef<AbortController | null>(null)

  // Leaving the folder's page stops a download that is still collecting.
  useEffect(() => () => {
    zipController.current?.abort()
  }, [])

  useEffect(() => {
    let live = true
    if (!props.rootName) return
    const rootName = props.rootName
    const rootWrappedKey = props.rootWrappedKey
    // The root's own name key, published by the owner under the folder key
    // (random folder key, decision L1) as an L7 wrap bound to (root, root,
    // folder). Without it the page keeps the generic title.
    if (!rootWrappedKey) return
    void (async () => {
      const nameKey = await openChildKey(
        props.folderKey,
        { rootId: props.rootId, itemId: props.rootId, isFolder: true },
        rootWrappedKey,
      )
      try {
        return await decryptFileMetadata(nameKey, rootName)
      } finally {
        nameKey.fill(0)
      }
    })()
      .then((meta) => {
        // Only the root crumb is renamed; deeper crumbs keep their own names.
        if (!live) return
        setStack((current) => [{ id: null, name: meta.name }, ...current.slice(1)])
        props.onRootName?.(meta.name)
      })
      .catch(() => undefined)
    return () => {
      live = false
    }
  }, [props.rootName, props.rootWrappedKey, props.folderKey, props.rootId])

  const sorted = useMemo(() => sortGuestNodes(listing.nodes, sort), [listing.nodes, sort])
  const { thumbnails, watch } = useGuestThumbnails({
    token: props.token,
    proof: props.proof,
    parentId,
    nodes: listing.nodes,
  })

  const onLocationChange = props.onLocationChange
  useEffect(() => {
    onLocationChange?.(parentId)
  }, [parentId, onLocationChange])

  // A term looks through every name of this folder. The names are already open
  // in this browser; pages that are not here yet come in while the guest looks.
  const searching = isSearchTerm(term)
  const { hasMore, loadMore } = listing
  const beyondSearch = hasMore && listing.nodes.length >= SEARCH_INDEX_MAX_ENTRIES
  const reading = listing.loading || listing.loadingMore
  const searchOn = searching && hasMore && !beyondSearch && !listing.error
  useEffect(() => {
    if (searchOn && !reading) loadMore(FOLDER_LINK_MAX_LIMIT)
  }, [searchOn, reading, loadMore])
  const searchBusy = searching && (listing.loading || searchOn)

  const visible = useMemo(() => {
    const needle = term.trim().toLowerCase()
    return needle === '' ? sorted : sorted.filter((node) => node.name?.toLowerCase().includes(needle))
  }, [sorted, term])

  const changeView = (next: GuestViewMode) => {
    setView(next)
    writeGuestView(next)
  }

  // The search box is of one folder: another one starts with an empty box.
  const openFolder = useCallback((id: string, name: string | null) => {
    setStack((current) => pushCrumb(current, { id, name: name ?? 'Folder' }))
    setTerm('')
  }, [])

  const navigate = (index: number) => {
    setStack((current) => popCrumb(current, index))
    setTerm('')
  }

  const onPreview = props.onPreview
  const openPreview = useCallback((node: GuestNode) => {
    setPreviewId(node.item.id)
    onPreview(node)
  }, [onPreview])

  // Previous and next walk over the files, also while the list around them changes.
  const viewable = useMemo(() => visible.filter((node) => !node.item.is_folder && isNodeClickable(node)), [visible])
  const previewAt = previewId === null ? -1 : viewable.findIndex((node) => node.item.id === previewId)
  const previewNode = viewable[previewAt] ?? null
  const showFile = (at: number) => setPreviewId(viewable[at]?.item.id ?? previewId)

  const empty = !listing.loading && listing.nodes.length === 0 && !listing.error
  const hasFiles = listing.nodes.length > 0

  const downloadAll = async () => {
    if (zipBusy) return
    const rootName = stack[0]?.name ?? 'Shared folder'
    const controller = new AbortController()
    zipController.current = controller
    setZipBusy(true)
    setZipMessage(null)
    try {
      const { files, errorCount, emptyFolders } = await collectGuestZipEntries({
        token: props.token,
        folderKey: props.folderKey,
        rootId: props.rootId,
        proof: props.proof,
        rootPath: rootName,
        signal: controller.signal,
      })
      const result =
        files.length > 0 || emptyFolders.length > 0
          ? await downloadGuestZip(files, `${rootName}.zip`, {
              signal: controller.signal,
              emptyFolders,
            })
          : null
      const failures = errorCount + (result?.errorCount ?? 0)
      if (failures > 0) setZipMessage(`${failures} item${failures === 1 ? '' : 's'} could not be downloaded. Try downloading them individually.`)
    } catch (error) {
      if ((error as { name?: string })?.name === 'AbortError') return
      setZipMessage(userFriendlyError(error))
    } finally {
      if (zipController.current === controller) zipController.current = null
      setZipBusy(false)
    }
  }

  const itemCount = listing.nodes.length
  const viewButton = (mode: GuestViewMode, label: string, first: boolean) => (
    <button
      type="button"
      aria-pressed={view === mode}
      onClick={() => changeView(mode)}
      className={`min-h-11 min-w-11 px-2.5 text-[12px] transition-colors md:min-h-8 ${first ? '' : 'border-l border-line'} ${view === mode ? 'bg-paper-2 font-medium text-ink' : 'text-ink-3 hover:text-ink'}`}
    >
      {label}
    </button>
  )

  return (
    <div className="flex flex-col gap-3">
      {zipMessage ? (
        <p role="alert" className="rounded-md border border-line bg-paper-2 px-3 py-2 text-[13px] text-ink-2">
          {zipMessage}
        </p>
      ) : null}

      <section className="overflow-hidden rounded-lg border border-line bg-paper">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-line px-3 py-2 md:px-5">
          <div className="min-w-0 flex-1 basis-full overflow-x-auto md:basis-auto">
            <Breadcrumb items={stack} onNavigate={navigate} />
          </div>
          <div className="min-w-0 flex-1 basis-full md:max-w-[260px] md:basis-[220px]">
            <GuestSearch
              key={parentId ?? 'root'}
              onQuery={setTerm}
              partial={searching && beyondSearch}
              busy={searchBusy}
            />
          </div>
          <div className="flex items-center gap-2">
            <select
              aria-label="Sort"
              value={sort}
              onChange={(event) => {
                const next = event.target.value as GuestSortKey
                setSort(next)
                writeGuestSort(next)
              }}
              className="min-h-11 rounded-md border border-line bg-paper px-2 text-[12px] text-ink-2 md:min-h-8"
            >
              {GUEST_SORT_OPTIONS.map((option) => (
                <option key={option.key} value={option.key}>
                  {option.label}
                </option>
              ))}
            </select>
            <div role="group" aria-label="View" className="flex overflow-hidden rounded-md border border-line">
              {viewButton('grid', 'Grid', true)}
              {viewButton('list', 'List', false)}
            </div>
            {hasFiles ? (
              <>
                <BBButton
                  size="sm"
                  onClick={() => void downloadAll()}
                  disabled={zipBusy}
                  className="min-h-11 gap-1.5 text-[12px] disabled:opacity-60 md:min-h-8"
                >
                  <Icon name="download" size={12} />
                  {zipBusy ? 'Preparing zip…' : 'Download all'}
                </BBButton>
                {zipBusy ? (
                  <BBButton
                    size="sm"
                    variant="ghost"
                    onClick={() => zipController.current?.abort()}
                    className="min-h-11 text-[12px] md:min-h-8"
                  >
                    Cancel
                  </BBButton>
                ) : null}
              </>
            ) : null}
          </div>
        </div>

        {listing.error && itemCount === 0 ? (
          <p role="alert" className="px-5 py-10 text-center text-[13px] text-ink-3">
            {listing.error}
          </p>
        ) : empty ? (
          <GuestEmpty level={props.level} />
        ) : searching && !searchBusy && visible.length === 0 ? (
          <GuestSearchNoResults term={term} />
        ) : listing.loading && listing.nodes.length === 0 ? (
          <p role="status" className="px-5 py-10 text-center text-[13px] text-ink-3">
            Decrypting folder…
          </p>
        ) : view === 'grid' ? (
          <GuestGrid nodes={visible} onOpenFolder={openFolder} onPreview={openPreview} thumbnails={thumbnails} watch={watch} />
        ) : (
          <GuestList nodes={visible} onOpenFolder={openFolder} onPreview={openPreview} thumbnails={thumbnails} watch={watch} />
        )}

        {listing.error && itemCount > 0 ? (
          <p role="alert" className="border-t border-line px-5 pt-3 text-center text-[13px] text-ink-3">
            {listing.error}
          </p>
        ) : null}

        {hasMore ? (
          <div className="border-t border-line px-3 py-3 text-center">
            <BBButton size="sm" onClick={() => loadMore()} className="min-h-11 md:min-h-8">
              Load more
            </BBButton>
          </div>
        ) : null}

        <div className={FILE_STATUS_BAR}>
          <span className="font-mono">
            {itemCount} item{itemCount === 1 ? '' : 's'}
            {hasMore ? '+' : ''}
          </span>
          <span>·</span>
          <EncryptionStatus />
        </div>
      </section>

      {previewNode ? (
        // Over the window itself: the list behind it can be scrolled a long way down.
        <div className="fixed inset-0 z-30">
          <GuestPreview
            token={props.token}
            node={previewNode}
            proof={props.proof}
            onClose={() => setPreviewId(null)}
            onPrev={() => showFile(previewAt - 1)}
            onNext={() => showFile(previewAt + 1)}
            hasPrev={previewAt > 0}
            hasNext={previewAt < viewable.length - 1}
          />
        </div>
      ) : null}
    </div>
  )
}

/** The empty state, exported so its copy can be asserted without a DOM. */
export function GuestEmpty(props: { level: FolderAccessLevel }) {
  const canAdd = props.level === 'add' || props.level === 'edit'
  return (
    <div className="flex flex-col items-center justify-center px-5 py-14 text-center">
      <div
        className="mb-4 flex h-14 w-14 items-center justify-center rounded-2xl"
        style={{ background: 'var(--color-paper-2)', border: '1.5px dashed var(--color-line-2)' }}
      >
        <Icon name="folder" size={24} className="text-ink-3" />
      </div>
      <h2 className="mb-1.5 text-[15px] font-semibold text-ink">This folder is empty.</h2>
      <p className="max-w-[340px] text-[13px] leading-relaxed text-ink-3">
        {canAdd
          ? 'Drop files here, or use Upload.'
          : 'Nothing has been added yet. Check back later, or ask the person who shared it.'}
      </p>
    </div>
  )
}
