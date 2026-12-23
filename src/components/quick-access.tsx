// The sidebar quick-access list of pinned folders.
import { useState, useEffect, useCallback } from 'react'
import {
  DndContext,
  closestCenter,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core'
import {
  SortableContext,
  verticalListSortingStrategy,
  useSortable,
  arrayMove,
} from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { Link, useLocation } from 'react-router-dom'
import { Icon } from './icons'
import { ApiError } from '@beebeeb/shared'
import { useKeys } from '../lib/key-context'
import { isRequestContentSource } from '../lib/request-row'
import { setPreference, getFile } from '../lib/api'
import { decryptFileMetadata } from '../lib/crypto'
import { getFolderColorDot } from '../lib/folder-colors'
import { useDriveData } from '../lib/drive-data-context'
import { useSync } from '../lib/sync-context'

interface PinnedFolder {
  id: string
  name: string
  /** Set for a folder somebody else shared: it opens on its own page. */
  inviteId?: string
}

function SortablePinnedFolder({ folder, isActive, onUnpin, colorDot }: {
  folder: PinnedFolder
  isActive: boolean
  onUnpin: (id: string) => void
  colorDot?: string | null
}) {
  const { attributes, listeners, setNodeRef, transform, transition } = useSortable({ id: folder.id })
  const style = { transform: CSS.Transform.toString(transform), transition }
  const [dragOver, setDragOver] = useState(false)

  // Native HTML5 drop target — accepts file ids dragged from the main file
  // list. Sortable reordering uses pointer events (dnd-kit), so the two
  // event streams don't collide.
  function handleDragOver(e: React.DragEvent) {
    if (!e.dataTransfer.types.includes('text/plain')) return
    // Own files do not move into somebody else's folder.
    if (folder.inviteId) return
    // A folder drag (application/beebeeb-folder) means the user wants to PIN
    // to Quick Access — let it bubble to the outer drop zone, don't treat it
    // as "move files into this folder".
    if (e.dataTransfer.types.includes('application/beebeeb-folder')) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move'
    setDragOver(true)
  }

  function handleDragLeave(e: React.DragEvent) {
    const related = e.relatedTarget as Node | null
    if (related && (e.currentTarget as HTMLElement).contains(related)) return
    setDragOver(false)
  }

  function handleDrop(e: React.DragEvent) {
    // Folder drags are handled by the outer Quick Access pin zone — don't intercept.
    if (e.dataTransfer.types.includes('application/beebeeb-folder')) return
    e.preventDefault()
    setDragOver(false)
    if (folder.inviteId) return
    let fileIds: string[]
    try {
      fileIds = JSON.parse(e.dataTransfer.getData('text/plain')) as string[]
    } catch { return }
    fileIds = fileIds.filter((id) => id !== folder.id)
    if (fileIds.length === 0) return
    window.dispatchEvent(
      new CustomEvent('beebeeb:drop-into-folder', {
        detail: { folderId: folder.id, fileIds, folderName: folder.name },
      }),
    )
  }

  return (
    <div
      ref={setNodeRef}
      style={style}
      {...attributes}
      className={`group relative rounded-md transition-shadow ${
        dragOver ? 'ring-2 ring-amber ring-inset bg-amber-bg/50' : ''
      }`}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <Link
        to={folder.inviteId ? `/shared-folder/${folder.id}?invite=${folder.inviteId}` : `/?folder=${folder.id}`}
        {...listeners}
        className={`w-full flex items-center gap-2.5 px-2 py-[7px] rounded-md text-[13px] transition-colors ${
          isActive ? 'bg-paper-3 font-semibold text-ink' : 'text-ink-2 hover:bg-paper-3/50'
        }`}
      >
        <Icon name="folder" size={13} className="shrink-0 text-amber-deep" />
        {colorDot && (
          <span
            aria-hidden="true"
            style={{
              width: 7,
              height: 7,
              borderRadius: '50%',
              backgroundColor: colorDot,
              flexShrink: 0,
            }}
          />
        )}
        <span className="flex-1 truncate">{folder.name}</span>
      </Link>
      <button
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => { e.preventDefault(); e.stopPropagation(); onUnpin(folder.id) }}
        className="absolute right-2 top-1/2 -translate-y-1/2 opacity-0 group-hover:opacity-100 transition-opacity text-amber-deep hover:text-ink z-10"
        title="Unpin from sidebar"
      >
        <Icon name="pin" size={10} />
      </button>
    </div>
  )
}

export function QuickAccess({ sharedFolders }: {
  /** The folders somebody else shared with this person, with their opened names. */
  sharedFolders: { id: string; file_id: string; decryptedName?: string }[]
}) {
  const { pinnedFolderIds: contextPinnedIds, unpinFolders } = useDriveData()
  // Local copy for optimistic drag-to-reorder; synced from context on change.
  const [pinnedIds, setPinnedIds] = useState<string[]>(() => contextPinnedIds.slice(0, 10))
  const [folders, setFolders] = useState<PinnedFolder[]>([])
  const [folderColorDots, setFolderColorDots] = useState<Record<string, string | null>>({})
  const { getFileKeyForFile, isUnlocked } = useKeys()
  const { getNode, ready: syncReady, treeVersion } = useSync()
  const location = useLocation()
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }))

  // Sync local list from context whenever the server-side list changes.
  useEffect(() => {
    setPinnedIds(contextPinnedIds.slice(0, 10))
  }, [contextPinnedIds])

  useEffect(() => {
    if (!isUnlocked || pinnedIds.length === 0) {
      setFolders([])
      return
    }
    let cancelled = false
    async function loadNames() {
      const results: PinnedFolder[] = []
      // Pinned ids that no longer resolve to a live folder for this user. We only
      // unpin on POSITIVE, UNAMBIGUOUS evidence of removal:
      //   - the sync tree marks the (own-vault) node trashed, OR
      //   - a 404 from getFile for an id that IS still in the own-vault tree.
      // Never on a transient decrypt/WASM error (those are retried), and never on
      // mere absence from the own-vault snapshot. A folder shared TO the user
      // legitimately isn't in our tree AND returns 404 from GET /files/{id}
      // (the endpoint filters by user_id), so a 404 there is NOT proof of removal
      // — treating it as such silently dropped every accessible shared pin on
      // each reload (task 0846). The proper server fix is 0847; this client guard
      // stays as defense in depth. Tradeoff: a permanently-deleted OWN folder that
      // is also absent from the tree may persist as a stale pin — far less harmful
      // than dropping a valid shared pin.
      const deadIds: string[] = []
      // Retry transient failures (WASM init race, key cache warm-up for
      // iOS-uploaded backup folders). Mirrors the retry pattern in file-list.tsx.
      const MAX_ATTEMPTS = 4
      const RETRY_DELAY_MS = 300
      for (const id of pinnedIds) {
        const shared = sharedFolders.find((f) => f.file_id === id)
        if (shared) {
          results.push({ id, name: shared.decryptedName ?? 'Shared folder', inviteId: shared.id })
          continue
        }
        // Fast path: the sync tree already knows this folder was trashed (covers
        // a parent-folder cascade delete, where the pinned child is gone but its
        // id lingers in pinned_folders). No network needed.
        if (syncReady && getNode(id)?.is_trashed) {
          deadIds.push(id)
          continue
        }
        let resolved: string | null = null
        let gone = false
        for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
          if (cancelled) return
          try {
            const file = await getFile(id)
            const fileKey = await getFileKeyForFile(file)
            const { name } = isRequestContentSource(fileKey)
              ? { name: fileKey.name ?? 'Encrypted file' }
              : await decryptFileMetadata(fileKey, file.name_encrypted)
            if (name !== 'Encrypted file') {
              resolved = name
              break
            }
            // decryptFileMetadata returned placeholder — treat as failure and retry
            if (attempt < MAX_ATTEMPTS - 1) {
              await new Promise((r) => setTimeout(r, RETRY_DELAY_MS * (attempt + 1)))
              continue
            }
          } catch (err) {
            if (err instanceof ApiError && err.status === 404) {
              // A 404 is only definitive when the id is in our OWN vault tree —
              // then it really was permanently deleted. If it's NOT in the tree,
              // it's almost certainly a folder shared TO us (GET /files/{id}
              // returns 404 for those, server-side); keep the pin with a
              // placeholder name instead of dropping a valid shared pin (0846).
              if (syncReady && getNode(id)) {
                gone = true
              }
              break
            }
            if (attempt < MAX_ATTEMPTS - 1) {
              await new Promise((r) => setTimeout(r, RETRY_DELAY_MS * (attempt + 1)))
            }
          }
        }
        if (gone) {
          deadIds.push(id)
          continue
        }
        results.push({ id, name: resolved ?? 'Folder' })
      }
      if (cancelled) return
      setFolders(results)
      // Persist the prune once, after rendering the survivors. unpinFolders
      // updates the context list, which syncs back into pinnedIds.
      if (deadIds.length > 0) unpinFolders(deadIds)
    }
    loadNames()
    return () => { cancelled = true }
  }, [pinnedIds, isUnlocked, getFileKeyForFile, getNode, syncReady, treeVersion, unpinFolders, sharedFolders])

  // Load color dots whenever the folder list changes
  useEffect(() => {
    const dots: Record<string, string | null> = {}
    for (const folder of folders) {
      dots[folder.id] = getFolderColorDot(folder.id)
    }
    setFolderColorDots(dots)
  }, [folders])

  // Listen for color changes dispatched by file-list
  useEffect(() => {
    function onColorChanged(e: Event) {
      const { folderId } = (e as CustomEvent<{ folderId: string }>).detail
      setFolderColorDots((prev) => ({ ...prev, [folderId]: getFolderColorDot(folderId) }))
    }
    window.addEventListener('beebeeb:folder-color-changed', onColorChanged)
    return () => window.removeEventListener('beebeeb:folder-color-changed', onColorChanged)
  }, [])

  const handleDragEnd = useCallback((event: DragEndEvent) => {
    const { active, over } = event
    if (!over || active.id === over.id) return
    const oldIndex = pinnedIds.indexOf(active.id as string)
    const newIndex = pinnedIds.indexOf(over.id as string)
    const newOrder = arrayMove(pinnedIds, oldIndex, newIndex)
    setPinnedIds(newOrder)
    setPreference('pinned_folders', { folder_ids: newOrder }).catch(() => {})
  }, [pinnedIds])

  const handleUnpin = useCallback((folderId: string) => {
    const newIds = pinnedIds.filter(id => id !== folderId)
    setPinnedIds(newIds)
    setPreference('pinned_folders', { folder_ids: newIds }).catch(() => {})
    window.dispatchEvent(new Event('beebeeb:pins-changed'))
  }, [pinnedIds])

  const currentFolder = new URLSearchParams(location.search).get('folder')

  return (
    <>
      <div className="mx-4 my-2.5 h-px bg-line" />
      <div className="px-4 py-1">
        <div className="flex items-center gap-1.5 mb-1">
          <Icon name="pin" size={10} className="text-amber-deep shrink-0" />
          <div className="text-[10px] font-medium uppercase tracking-wider text-ink-3">
            Pinned
          </div>
        </div>
      </div>
      {folders.length === 0 ? (
        <div className="px-4 pb-2 text-[11px] text-ink-3 leading-relaxed">
          Drag a folder here to pin it
        </div>
      ) : (
        <nav className="px-3 pb-1.5">
          <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
            <SortableContext items={pinnedIds} strategy={verticalListSortingStrategy}>
              {folders.map(folder => (
                <SortablePinnedFolder
                  key={folder.id}
                  folder={folder}
                  isActive={folder.inviteId ? location.pathname === `/shared-folder/${folder.id}` : currentFolder === folder.id}
                  onUnpin={handleUnpin}
                  colorDot={folderColorDots[folder.id]}
                />
              ))}
            </SortableContext>
          </DndContext>
        </nav>
      )}
    </>
  )
}
