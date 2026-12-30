// The move dialog: pick a destination folder for the selected items.
import { useState, useEffect, useCallback, useRef } from 'react'
import { useFocusTrap } from '../hooks/use-focus-trap'
import { BBButton } from '@beebeeb/shared'
import { BBChip } from '@beebeeb/shared'
import { Icon } from '@beebeeb/shared'
import { listAllFiles, type DriveFile, type SyncNode } from '../lib/api'
import { createNamedOwnerFolder, folderCreateFailureToast } from '../lib/new-folder'
import { foldersOf } from '../lib/move-dialog-folders'
import { useOptionalSync } from '../lib/sync-context'
import { useToast } from './toast'
import { useKeys } from '../lib/key-context'
import { encryptFilename } from '../lib/crypto'
import { cachedName } from '../lib/name-cache'
import { readNames } from '../lib/read-names'
import { sharedRootFor } from '../lib/owner-adoption'
import { isSharedRootById, pickerFolderLabel } from '../lib/display-markers'

interface MoveModalProps {
  open: boolean
  onClose: () => void
  items: { id: string; name: string; isFolder: boolean }[]
  mode?: 'move' | 'copy'
  /** `pickerRootId` is the shared root the picker showed for the destination
   * (or null when it showed none): L15 (b)3's answer, and the only thing that
   * lets the move publish wraps. */
  onConfirm: (destinationId: string | null, mode: 'move' | 'copy', pickerRootId: string | null) => void
}

interface FolderNode {
  id: string
  name: string
  row: DriveFile | SyncNode
  children: FolderNode[]
  loaded: boolean
  expanded: boolean
}

function toFolderNodes(rows: readonly (DriveFile | SyncNode)[]): FolderNode[] {
  return rows.map((row) => ({ id: row.id, name: row.name_encrypted, row, children: [], loaded: false, expanded: false }))
}

export function MoveModal({ open, onClose, items, mode: initialMode = 'move', onConfirm }: MoveModalProps) {
  const { getFileKey, getFileKeyForFile, getMasterKey, isUnlocked, cryptoReady } = useKeys()
  const { showToast } = useToast()
  const [folders, setFolders] = useState<FolderNode[]>([])
  const [decryptedNames, setDecryptedNames] = useState<Record<string, string>>({})
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [breadcrumbs, setBreadcrumbs] = useState<{ id: string | null; name: string }[]>([{ id: null, name: 'All files' }])
  const [search, setSearch] = useState('')
  const [loading, setLoading] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)
  const [creatingFolder, setCreatingFolder] = useState(false)
  const searchRef = useRef<HTMLInputElement>(null)
  const focusTrapRef = useFocusTrap<HTMLDivElement>(open)
  const sync = useOptionalSync()
  const syncRef = useRef(sync)
  syncRef.current = sync
  // The tree is read again whenever it is complete and moves; with ready only the server answers once.
  const treeKey = sync?.treeComplete ? sync.treeVersion : 0
  const wasOpenRef = useRef(false)

  /** The name of a folder; empty for the moment it is still being opened, never its sealed text. */
  function displayName(folder: FolderNode): string {
    return decryptedNames[folder.id] ?? cachedName(folder.id, folder.row.name_encrypted)?.name ?? ''
  }

  // Fetch folders for the current directory
  const listingRef = useRef(0)
  const fetchFolders = useCallback(async (parentId?: string) => {
    // Another folder can be opened before this answer comes: only the last one is shown.
    const listing = ++listingRef.current
    const current = syncRef.current
    const parent = parentId ?? null
    setLoadFailed(false)
    if (current?.treeComplete) {
      // The tree holds every folder: no request goes out.
      setFolders(toFolderNodes(foldersOf(current.allNodes(), parent)))
      setLoading(false)
      return
    }
    if (current?.ready) {
      // What the tree has shows at once; the server's list takes its place when it comes.
      setFolders(toFolderNodes(foldersOf(current.allNodes(), parent)))
      setLoading(false)
    } else {
      setLoading(true)
    }
    try {
      // Every page: a folder further down is a destination too.
      const files = await listAllFiles(parentId, { trashed: false })
      if (listing !== listingRef.current) return
      setFolders(toFolderNodes(files.filter((f) => f.is_folder)))
    } catch (err) {
      if (listing !== listingRef.current) return
      console.error('[MoveModal] Failed to load folders:', err)
      // Folders already shown stay; with nothing to show the list says so.
      setLoadFailed(true)
    } finally {
      if (listing === listingRef.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false
      return
    }
    const opening = !wasOpenRef.current
    wasOpenRef.current = true
    if (opening) {
      setSelectedId(null)
      setSearch('')
      if (breadcrumbs.length !== 1 || breadcrumbs[0]?.id !== null) {
        // The next run fetches All files.
        setBreadcrumbs([{ id: null, name: 'All files' }])
        return
      }
    }
    const currentParent = breadcrumbs[breadcrumbs.length - 1]?.id ?? undefined
    fetchFolders(currentParent)
  }, [open, breadcrumbs, fetchFolders, treeKey])

  // Decrypt folder names when folders or unlock state change
  useEffect(() => {
    if (!isUnlocked || folders.length === 0) return
    let cancelled = false
    async function decryptAll() {
      const names: Record<string, string> = {}
      const read = await readNames(folders.map((folder) => folder.row), (row) => getFileKeyForFile(row))
      for (const folder of folders) names[folder.id] = read.get(folder.id)?.name ?? 'Encrypted file'
      if (!cancelled) setDecryptedNames((prev) => ({ ...prev, ...names }))
    }
    decryptAll()
    return () => { cancelled = true }
  }, [folders, isUnlocked, getFileKeyForFile])

  // Escape empties the search first, then closes
  useEffect(() => {
    if (!open) return
    const handleKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (search) {
        setSearch('')
        return
      }
      onClose()
    }
    document.addEventListener('keydown', handleKey)
    return () => document.removeEventListener('keydown', handleKey)
  }, [open, onClose, search])

  const handleBreadcrumbNav = (index: number) => setBreadcrumbs((prev) => prev.slice(0, index + 1))

  const handleFolderOpen = (folder: FolderNode) => {
    setBreadcrumbs((prev) => [...prev, { id: folder.id, name: displayName(folder) }])
    setSelectedId(null)
  }

  const handleNewFolder = async () => {
    const name = search.trim() || 'Untitled folder'
    setCreatingFolder(true)
    try {
      const parentId = breadcrumbs[breadcrumbs.length - 1]?.id ?? undefined
      // The name is sealed under the key of an id minted for this folder
      // before anything is sent; with the vault locked nothing is sent
      // (src/lib/new-folder.ts). Inside a shared folder its name-key wrap is
      // published too.
      const mark = syncRef.current?.mark() ?? 0
      const created = await createNamedOwnerFolder({
        name,
        parentId,
        vaultReady: isUnlocked && cryptoReady,
        getFileKey: (id) => getFileKey(id),
        getMasterKey,
        seal: encryptFilename,
        say: showToast,
      })
      setDecryptedNames((prev) => ({ ...prev, [created.id]: name }))
      // In the tree at once, so that the list below has it.
      syncRef.current?.applyOwn([{ opType: 'folder_create', payload: { id: created.id, name_encrypted: created.name_encrypted, parent_id: parentId ?? null }, at: created.created_at }], mark)
      setSearch('')
      fetchFolders(parentId)
    } catch (err) {
      // Shown, as on every other create path: a failed create (the changed-id
      // abort included) must not look like nothing happened.
      showToast(folderCreateFailureToast(err))
      setSearch('')
    } finally {
      setCreatingFolder(false)
    }
  }

  const handleConfirm = async (actionMode: 'move' | 'copy') => {
    const destinationId = selectedId ?? breadcrumbs[breadcrumbs.length - 1]?.id ?? null
    // L15 (b)3: the shared root this picker actually showed for the chosen
    // destination — the selected row or any folder on the current breadcrumb
    // trail. Its absence is an answer too: nothing is sealed under a guess.
    const shown = [selectedId, ...breadcrumbs.map((crumb) => crumb.id).reverse()].filter(
      (id): id is string => !!id && isSharedRootById(id),
    )
    // Closed before the question below, so that a second press or Cancel can't cross it.
    onClose()
    // More than one: the one that is shared now, not one that only was.
    const now = destinationId && shown.length > 1
      ? await sharedRootFor(destinationId, destinationId).catch(() => null)
      : null
    onConfirm(destinationId, actionMode, now && shown.includes(now) ? now : (shown[0] ?? null))
  }

  const filteredFolders = search
    ? folders.filter((f) => displayName(f).toLowerCase().includes(search.toLowerCase()))
    : folders

  // Folders currently being moved cannot be a destination, nor can the user
  // navigate INTO them — doing so would let you move a folder into itself or
  // its own subtree (a cycle). Opening is the only way into a moved folder's
  // descendants in this UI (search only filters the current directory), so
  // blocking open is what prevents reaching the subtree.
  const movedFolderIds = new Set(items.filter((i) => i.isFolder).map((i) => i.id))

  if (!open) return null

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center"
      onClick={onClose}
    >
      {/* Backdrop */}
      <div className="absolute inset-0 bg-ink/20" />

      {/* Modal */}
      <div
        ref={focusTrapRef}
        role="dialog"
        aria-modal="true"
        aria-label={`${initialMode === 'move' ? 'Move' : 'Copy'} ${items.length} item${items.length !== 1 ? 's' : ''}`}
        onClick={(e) => e.stopPropagation()}
        className="relative w-full max-w-[520px] bg-paper border border-line-2 rounded-xl shadow-3 overflow-hidden"
      >
        {/* Header */}
        <div className="px-xl py-lg border-b border-line flex items-center gap-2.5">
          <Icon name="folder" size={14} className="text-amber-deep" />
          <div className="flex-1 min-w-0">
            <div className="text-sm font-semibold text-ink">
              {initialMode === 'move' ? 'Move' : 'Copy'} {items.length} item{items.length !== 1 ? 's' : ''}
            </div>
            <div className="text-[11px] text-ink-3">Destination will re-encrypt with the folder's key</div>
          </div>
          <button onClick={onClose} aria-label="Close" className="w-7 h-7 rounded-md bg-paper-2 flex items-center justify-center text-ink-3 hover:text-ink transition-colors">
            <Icon name="x" size={13} />
          </button>
        </div>

        {/* Selected items strip */}
        <div className="px-xl py-2.5 bg-paper-2 border-b border-line flex gap-1.5 flex-wrap">
          {items.map((item) => (
            <BBChip key={item.id}>
              <span className="flex items-center gap-1 text-[10.5px]">
                <Icon name={item.isFolder ? 'folder' : 'file'} size={10} />
                {item.name}
              </span>
            </BBChip>
          ))}
        </div>

        {/* Breadcrumb */}
        <div className="px-xl py-2.5 flex items-center gap-1.5 text-xs border-b border-line">
          {breadcrumbs.map((crumb, i) => {
            const isLast = i === breadcrumbs.length - 1
            const label = crumb.id ? pickerFolderLabel(crumb.id, crumb.name) : crumb.name
            return (
              <span key={i} className="flex items-center gap-1.5">
                {i > 0 && <Icon name="chevron-right" size={11} className="text-ink-4" />}
                {isLast ? (
                  <span className="font-semibold text-ink">{label}</span>
                ) : (
                  <button onClick={() => handleBreadcrumbNav(i)} className="text-amber-deep font-medium hover:underline cursor-pointer">
                    {label}
                  </button>
                )}
              </span>
            )
          })}
        </div>

        {/* Search */}
        <div className="px-lg py-2.5 border-b border-line">
          <div className="flex items-center gap-2 border rounded-md bg-paper px-3 py-2 border-line focus-within:ring-2 focus-within:ring-amber/30 focus-within:border-amber-deep">
            <Icon name="search" size={12} className="text-ink-3 shrink-0" />
            <input
              ref={searchRef}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search or type a new folder name..."
              className="flex-1 bg-transparent text-sm text-ink outline-none placeholder:text-ink-4"
            />
          </div>
        </div>

        {/* Folder list */}
        <div className="max-h-60 overflow-y-auto" role="listbox" aria-label="Folders">
          {loading ? (
            <div className="px-xl py-6 text-center text-sm text-ink-3">Loading...</div>
          ) : loadFailed && folders.length === 0 ? (
            <div className="px-xl py-6 text-center text-sm text-ink-3">
              <p>The folders could not be loaded.</p>
              <BBButton
                type="button"
                variant="default"
                size="sm"
                className="mt-2"
                onClick={() => void fetchFolders(breadcrumbs[breadcrumbs.length - 1]?.id ?? undefined)}
              >
                Try again
              </BBButton>
            </div>
          ) : filteredFolders.length === 0 ? (
            <div className="px-xl py-6 text-center text-sm text-ink-3">
              {search ? 'No folders found' : 'Empty folder'}
            </div>
          ) : (
            filteredFolders.map((folder) => {
              const isMoved = movedFolderIds.has(folder.id)
              const isSelected = !isMoved && selectedId === folder.id
              return (
                <div
                  key={folder.id}
                  className={`w-full flex items-center transition-colors ${isMoved ? 'cursor-not-allowed text-ink-4' : 'cursor-pointer'}`}
                  style={{
                    opacity: isMoved ? 0.5 : 1,
                    background: isSelected ? 'var(--color-amber-bg)' : 'transparent',
                    borderLeft: isSelected ? '3px solid var(--color-amber-deep)' : '3px solid transparent',
                  }}
                >
                  <button
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    aria-disabled={isMoved}
                    disabled={isMoved}
                    className="flex-1 min-w-0 text-left flex items-center gap-2.5 px-xl py-2.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-amber-deep"
                    onClick={() => { if (!isMoved) setSelectedId(folder.id) }}
                    onDoubleClick={() => { if (!isMoved) handleFolderOpen(folder) }}
                  >
                    <Icon name="folder" size={14} className={isMoved ? 'text-ink-4' : isSelected ? 'text-amber-deep' : 'text-ink-3'} />
                    <span className={`flex-1 text-[13px] ${isSelected ? 'font-semibold' : ''}`}>
                      {pickerFolderLabel(folder.id, displayName(folder))}
                    </span>
                    {isMoved ? (
                      <span className="text-[10.5px] text-ink-4 whitespace-nowrap">Can't move here</span>
                    ) : (
                      isSelected && <Icon name="check" size={13} className="text-amber-deep" />
                    )}
                  </button>
                  {!isMoved && (
                    <button
                      type="button"
                      aria-label={`Open ${displayName(folder)}`}
                      className="p-2 text-ink-3 hover:text-ink"
                      onClick={() => handleFolderOpen(folder)}
                    >
                      <Icon name="chevron-right" size={13} />
                    </button>
                  )}
                </div>
              )
            })
          )}
        </div>

        {/* Footer */}
        <div className="px-xl py-md border-t border-line flex items-center gap-2.5">
          <button
            type="button"
            onClick={handleNewFolder}
            disabled={creatingFolder}
            className="flex items-center gap-1.5 text-[11.5px] text-ink-3 hover:text-ink transition-colors cursor-pointer"
          >
            <Icon name="plus" size={11} />
            New folder
          </button>
          <div className="ml-auto flex gap-2">
            {/* "Copy here" removed (QA #1): there is no server-side copy — the
                button performed a MOVE, silently losing the original. Re-add only
                alongside a real copy/duplicate endpoint. */}
            <BBButton size="sm" variant="amber" onClick={() => void handleConfirm('move')}>
              Move here
            </BBButton>
          </div>
        </div>
      </div>
    </div>
  )
}
