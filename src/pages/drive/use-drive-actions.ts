// The drive's action handlers: rename, move, delete, star, and share.
import { useCallback, useEffect, useMemo, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from 'react'
import type { DriveFile } from '../../lib/api'
import type { BackupsDeleteRequest } from './drive-creation-overlays'
import { decryptFileMetadata, readFileMetadata } from '../../lib/crypto'
import { moveOwnerItems } from '../../lib/owner-upload-key'
import { dropDeferredForItems, localStorageQueue } from '../../lib/publish-anchor'
import { renameOwnerRow } from '../../lib/owner-rename'
import { showNameAtOnce } from '../../lib/name-cache'
import { getFile, restoreFile } from '../../lib/api'
import { trashItems } from '../../lib/bulk-trash'
import { moveToast, trashToast } from '../../lib/bulk-toast'
import { downloadAsZip, ZIP_SIZE_WARNING_BYTES } from '../../lib/bulk-download'
import { userFriendlyError } from '../../lib/user-friendly-error'
import { selectedBytes } from '../../lib/folder-bytes'
import { isRequestUpload } from '../../lib/request-row'
import { cannotShareReason } from '../../lib/share-missing-items'
import { BACKUPS_NO_FOLDER_SHARE, BACKUPS_READ_ONLY, BACKUPS_ROOT_REFUSAL, backupsDepth, backupsRootRefusal, isProtectedBackupsRoot, isStepUpRequired } from '../../lib/backups-root'
import { UNDO_SELECTION_MAX, anySharedFolder, captureUndoIdentity, createUndoTrash, isInBackups, placesInTree, undoGuard, withSharedNotice } from './undo-trash'

import type { useSync } from '../../lib/sync-context'
import type { useAuth } from '../../lib/auth-context'
import type { useKeys } from '../../lib/key-context'
import type { useSearchIndex } from '../../hooks/use-search-index'
import type { useDriveData } from '../../lib/drive-data-context'
import type { useToast } from '../../components/toast'

export interface DriveActionsParams {
  keys: ReturnType<typeof useKeys>
  search: ReturnType<typeof useSearchIndex>
  driveData: ReturnType<typeof useDriveData>
  sync: ReturnType<typeof useSync>
  /** LD-0113: ask for the password, then run `retry` with the confirmation token. */
  requestStepUp: (retry: (token: string) => void) => void
  user: ReturnType<typeof useAuth>['user']
  showToast: ReturnType<typeof useToast>['showToast']
  files: DriveFile[]
  setFiles: Dispatch<SetStateAction<DriveFile[]>>
  currentParentIdRef: MutableRefObject<string | null>
  moveFileId: string | null
  renameFileId: string | null
  bulkMoveIds: string[]
  setMoveFileId: Dispatch<SetStateAction<string | null>>
  setRenameFileId: Dispatch<SetStateAction<string | null>>
  setVersionFileId: Dispatch<SetStateAction<string | null>>
  setShareFileId: Dispatch<SetStateAction<string | null>>
  setManageSharesFileId: Dispatch<SetStateAction<string | null>>
  setBundleFileIds: Dispatch<SetStateAction<string[]>>
  setBulkMoveIds: Dispatch<SetStateAction<string[]>>
  setBulkMoveOpen: Dispatch<SetStateAction<boolean>>
  setBulkZipProgress: Dispatch<SetStateAction<{ done: number; total: number } | null>>
  setTrashingIds: Dispatch<SetStateAction<Set<string>>>
  setBackupsDeleteRequest: Dispatch<SetStateAction<BackupsDeleteRequest | null>>
  displayName: (file: DriveFile) => string
  handleFolderOpen: (folder: DriveFile) => void
  handleToggleStar: (fileId: string) => Promise<void> | void
  performSingleTrash: (file: DriveFile) => void
  handleFileDownload: (file: DriveFile) => Promise<void> | void
  openPreview: (file: DriveFile) => void
  isBackupsRoot: (file: DriveFile) => boolean
  fetchFiles: () => Promise<void>
  fetchMyShares: () => Promise<void>
  /** Takes rows out of the open folder at once; the returned function puts back the ones that stayed. */
  takeOut: (ids: readonly string[], afterMs?: number) => (stayed?: readonly string[]) => void
}

/** How long a trashed row stays before it leaves the list. */
const ROW_LEAVES_MS = 200

export function useDriveActions(params: DriveActionsParams) {
  const {
    keys,
    search,
    driveData,
    sync,
    requestStepUp,
    user,
    showToast,
    files,
    setFiles,
    currentParentIdRef,
    moveFileId,
    renameFileId,
    bulkMoveIds,
    setMoveFileId,
    setRenameFileId,
    setVersionFileId,
    setShareFileId,
    setManageSharesFileId,
    setBundleFileIds,
    setBulkMoveIds,
    setBulkMoveOpen,
    setBulkZipProgress,
    setTrashingIds,
    setBackupsDeleteRequest,
    displayName,
    handleFolderOpen,
    handleToggleStar,
    performSingleTrash,
    handleFileDownload,
    openPreview,
    isBackupsRoot,
    fetchFiles,
    fetchMyShares,
    takeOut,
  } = params
  const { getFileKey, getMasterKey, getFileKeyForFile, sealRequestRename, getResidentUserId, isUnlocked, isUnlockedFor, cryptoReady } = keys
  const { reindexFields, unindexFiles } = search
  const { unpinFolders } = driveData
  const zipStopRef = useRef<AbortController | null>(null)
  /** Stops the ZIP being made, if any. */
  const cancelBulkDownload = useCallback(() => {
    zipStopRef.current?.abort()
  }, [])
  // ─── Search re-index on rename/move (task 0843) ──────
  // The on-upload `indexFile` path never sees later renames/moves, so without
  // this the search index keeps the OLD name / OLD path until a full rebuild.

  // Build the search-index path string ("/A/B") for a destination folder by
  // walking parents up the sync tree and decrypting each name. Returns "/" for
  // the vault root. Best-effort: an unreadable ancestor is skipped.
  const buildIndexPathForParent = useCallback(async (parentId: string | null): Promise<string> => {
    const parts: string[] = []
    let currentId = parentId
    for (let depth = 0; depth < 50 && currentId; depth++) {
      const node = sync.getNode(currentId)
      if (!node) break
      try {
        const key = await getFileKey(node.id)
        const { name } = await decryptFileMetadata(key, node.name_encrypted)
        if (name && name !== 'Encrypted file') parts.unshift(name)
      } catch { /* unreadable ancestor — skip */ }
      currentId = node.parent_id ?? null
    }
    return parts.length ? `/${parts.join('/')}` : '/'
  }, [sync, getFileKey])

  // Re-index after a successful move: patch parent + recomputed path. Fire-and-
  // forget; a miss self-heals on the next reconcileFromTree (drive-layout).
  const reindexAfterMove = useCallback((ids: string[], destinationId: string | null) => {
    void buildIndexPathForParent(destinationId).then((path) => {
      for (const id of ids) void reindexFields(id, { parent: destinationId, path })
    })
  }, [buildIndexPathForParent, reindexFields])

  /** Every listed row by id, so lookups by selection do not walk the list once per id. */
  const rowsById = useMemo(() => new Map(files.map((f) => [f.id, f] as const)), [files])

  /** For naming an item in a message; undefined when its row is not loaded here. */
  const nameOf = (id: string) => {
    const file = rowsById.get(id)
    return file && displayName(file)
  }

  // ─── Move handler ─────────────────────────────────

  async function handleMoveConfirm(destinationId: string | null, _mode: 'move' | 'copy', pickerRootId: string | null) {
    if (!moveFileId) return
    if (intoBackups(destinationId)) { refuseReadOnly(); setMoveFileId(null); return }
    const mark = sync.mark()
    const settle = destinationId === currentParentIdRef.current ? () => {} : takeOut([moveFileId])
    try {
      // rv-web198c P2-5: a move into a shared folder publishes its wraps.
      const outcome = await moveOwnerItems({ ids: [moveFileId], destinationId, rows: files, masterKey: isUnlocked ? getMasterKey() : undefined, viewerId: user?.user_id ?? null, pickerRootId })
      sync.applyOwn(outcome.done.map((id) => ({ opType: 'file_move', payload: { id, new_parent_id: destinationId } })), mark)
      settle(outcome.failed.map((f) => f.item))
      reindexAfterMove(outcome.done, destinationId)
      showToast(moveToast(outcome, { all: { title: 'File moved', description: 'Moved successfully.' }, nameOf }))
      void fetchFiles()
    } catch (err) {
      settle([moveFileId])
      showToast({
        icon: 'x',
        title: 'Move failed',
        description: userFriendlyError(err),
        danger: true,
      })
    } finally {
      setMoveFileId(null)
    }
  }

  // ─── Rename handler ─────────────────────────────────

  async function handleRenameConfirm(newName: string) {
    if (!renameFileId) return
    if (!isUnlocked || !cryptoReady) {
      showToast({
        icon: 'lock',
        title: 'Vault is locked',
        description: 'Unlock the vault before renaming files.',
        danger: true,
      })
      return
    }
    const row = rowsById.get(renameFileId)
    const mark = sync.mark()
    const shown = row ? showNameAtOnce(row, newName) : null
    if (row) setFiles((prev) => prev.map((f) => (f.id === renameFileId ? { ...f } : f)))
    try {
      // SF-0002 review: the write-time read-only check runs first (a row whose
      // current version is still repair-sealed is refused even if it was never
      // opened). rv-web198c P2-4: a guest's or member's row is renamed under
      // ITS key, proven to open its current name; otherwise it is refused.
      const saved = await renameOwnerRow({
        fileId: renameFileId,
        file: row,
        newName,
        viewerId: user?.user_id ?? null,
        residentUserId: getResidentUserId(),
        masterKey: getMasterKey(),
        getFileKey,
        getFileKeyForFile: (f) => getFileKeyForFile(f, { plaintextChunk: true }),
        readName: readFileMetadata,
        sealRequestRename,
      })
      shown?.keep(saved.name_encrypted)
      sync.applyOwn([{ opType: 'file_rename', payload: { id: renameFileId, new_name_encrypted: saved.name_encrypted }, at: saved.updated_at }], mark)
      if (row) {
        setFiles((prev) => prev.map((f) => (f.id === renameFileId
          ? { ...f, name_encrypted: saved.name_encrypted, updated_at: saved.updated_at ?? f.updated_at }
          : f)))
      }
      void reindexFields(renameFileId, { name: newName })
      showToast({ icon: 'check', title: 'Renamed', description: `"${newName}"` })
      void fetchFiles()
    } catch (err) {
      shown?.undo()
      if (row) setFiles((prev) => prev.map((f) => (f.id === renameFileId ? { ...f } : f)))
      showToast({
        icon: 'x',
        title: 'Rename failed',
        description: userFriendlyError(err),
        danger: true,
      })
      // A lost answer: the list says which name it has.
      void fetchFiles()
    } finally {
      setRenameFileId(null)
    }
  }

  // ─── File action handler (from FileList context menu + double-click) ──

  // LD-0113: the server refuses these on its flagged Backups root; say so here
  // with core's words instead of letting the request fail.
  // Core's app rule (backup::protect::check_app_mutation): under the Backups root, trash and
  // delete are allowed (the server asks for the password on a device or category folder);
  // rename, move, create and new shares are read-only. Unknown depth: the server decides.
  const depthOf = (id: string | null | undefined) => backupsDepth(id, sync.getNode)
  const underBackups = (id: string) => (depthOf(id) ?? 0) >= 1
  const intoBackups = (folderId: string | null | undefined) => folderId != null && (depthOf(folderId) ?? -1) >= 0
  function refuseReadOnly(): true {
    showToast({ icon: 'lock', title: 'Backups are read-only', description: BACKUPS_READ_ONLY, danger: true })
    return true
  }

  function refuseProtected(ids: string[], action: 'trash' | 'move'): boolean {
    if (action === 'move' && ids.some(underBackups)) return refuseReadOnly()
    if (!ids.some((id) => { const f = rowsById.get(id); return !!f && isProtectedBackupsRoot(f) })) return false
    showToast({ icon: 'lock', title: 'Not allowed', description: BACKUPS_ROOT_REFUSAL[action], danger: true })
    return true
  }

  async function handleFileAction(action: string, file: DriveFile) {
    const refusal = isProtectedBackupsRoot(file) ? backupsRootRefusal(action) : null
    if (refusal) {
      showToast({ icon: 'lock', title: 'Not allowed', description: refusal, danger: true })
      return
    }
    if (underBackups(file.id)) {
      if (action === 'move' || action === 'rename') { refuseReadOnly(); return }
      if (file.is_folder && (action === 'share' || action === 'manage-shares' || action === 'copy-link')) {
        showToast({ icon: 'lock', title: 'Not allowed', description: BACKUPS_NO_FOLDER_SHARE, danger: true })
        return
      }
    }
    switch (action) {
      case 'open':
        if (file.is_folder) handleFolderOpen(file)
        else openPreview(file)
        break
      case 'preview':
        if (!file.is_folder) openPreview(file)
        break
      case 'share':
        setShareFileId(file.id)
        break
      case 'manage-shares':
      // Legacy action id kept for any callers still passing 'copy-link'
      // before the context-menu rename — funnels into the same modal.
      case 'copy-link':
        setManageSharesFileId(file.id)
        // Refresh the share list so the modal opens with current data.
        fetchMyShares()
        break
      case 'move':
        setMoveFileId(file.id)
        break
      case 'rename':
        if (!isUnlocked || !cryptoReady) {
          showToast({ icon: 'lock', title: 'Vault is locked', description: 'Unlock the vault before renaming files.', danger: true })
          return
        }
        setRenameFileId(file.id)
        break
      case 'star':
      case 'unstar':
        handleToggleStar(file.id)
        break
      case 'versions':
        if (!file.is_folder) setVersionFileId(file.id)
        break
      case 'download':
        // Folders have no blob of their own: package the subtree as a ZIP via
        // the same path as selection + bulk Download (handleFileDownload()
        // returns early for folders, so calling it here did nothing).
        if (file.is_folder) handleBulkDownload([file.id])
        else handleFileDownload(file)
        break
      case 'trash': {
        // The root "Backups" folder holds device backups (task 0838) — gate it
        // behind an explicit warning instead of the silent one-tap trash.
        if (isBackupsRoot(file)) {
          setBackupsDeleteRequest({ kind: 'single', file })
          break
        }
        performSingleTrash(file)
        break
      }
    }
  }

  // ─── Drop to folder handler ────────────────────────

  async function handleDropToFolder(ids: string[], targetFolder: DriveFile, knownFolderName?: string) {
    if (refuseProtected(ids, 'move')) return
    if (intoBackups(targetFolder.id)) { refuseReadOnly(); return }
    // Use the pre-decrypted name from the event if available (covers pinned
    // folders that may not be in the current `files` list / decryptedNames map).
    const targetName = knownFolderName || displayName(targetFolder) || 'folder'
    const mark = sync.mark()
    const settle = targetFolder.id === currentParentIdRef.current ? () => {} : takeOut(ids)
    try {
      // A drop onto a row shows a destination, not a picker answer for its
      // root: no answer, so no wraps are published (L15 (b)3), and the toast
      // says so. The items stay shareable through "Share N items".
      const outcome = await moveOwnerItems({ ids, destinationId: targetFolder.id, rows: files, masterKey: isUnlocked ? getMasterKey() : undefined, viewerId: user?.user_id ?? null, pickerRootId: null })
      sync.applyOwn(outcome.done.map((id) => ({ opType: 'file_move', payload: { id, new_parent_id: targetFolder.id } })), mark)
      settle(outcome.failed.map((f) => f.item))
      reindexAfterMove(outcome.done, targetFolder.id)
      const movedName = ids.length === 1 ? (nameOf(ids[0]) ?? 'File') : ''
      showToast(moveToast(outcome, {
        all: {
          title: ids.length === 1 ? `Moved to ${targetName}` : `Moved ${ids.length} items to ${targetName}`,
          description: movedName || undefined,
        },
        nameOf,
      }))
      void fetchFiles()
    } catch (err) {
      settle(ids)
      showToast({ icon: 'x', title: 'Move failed', description: userFriendlyError(err), danger: true })
    }
  }

  // Listen for sidebar pinned-folder drops dispatched from quick-access.tsx.
  // Sidebar uses dnd-kit for sortable reordering, so it can't share file-list's
  // native HTML5 dnd state — instead it fires a window event with file ids and
  // a target folder id, and we look up the folder + run the same move flow.
  useEffect(() => {
    function onDrop(e: Event) {
      const ce = e as CustomEvent<{ folderId: string; fileIds: string[]; folderName?: string }>
      const detail = ce.detail
      if (!detail?.folderId || !Array.isArray(detail.fileIds)) return
      const target = files.find((f) => f.id === detail.folderId)
      if (target) {
        handleDropToFolder(detail.fileIds, target, detail.folderName)
        return
      }
      // Pinned folder may not be in the current `files` list — fetch it.
      getFile(detail.folderId)
        .then((folder) => handleDropToFolder(detail.fileIds, folder, detail.folderName))
        .catch(() => {
          showToast({ icon: 'x', title: 'Move failed', description: 'Could not load target folder.', danger: true })
        })
    }
    window.addEventListener('beebeeb:drop-into-folder', onDrop)
    return () => window.removeEventListener('beebeeb:drop-into-folder', onDrop)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [files])

  // ─── Bulk action handlers ────────────────────────────

  async function handleBulkTrash(ids: string[]) {
    if (refuseProtected(ids, 'trash')) return
    // If the selection includes the Backups root, gate the whole batch behind
    // the warning (task 0838). Resolve immediately — the dialog drives the rest.
    const backupsRoot = ids.map((id) => rowsById.get(id)).find((f) => !!f && isBackupsRoot(f))
    if (backupsRoot) {
      setBackupsDeleteRequest({ kind: 'bulk', ids })
      return
    }
    return performBulkTrash(ids)
  }

  async function performBulkTrash(ids: string[], confirmToken?: string) {
    const mark = sync.mark()
    const rowsAtTap = new Map(rowsById)
    const tree = placesInTree(ids.flatMap((id) => rowsAtTap.get(id) ?? []), sync.getNode)
    const isStillAllowed = undoGuard(captureUndoIdentity(getResidentUserId()), isUnlockedFor)
    const settle = takeOut(ids, ROW_LEAVES_MS)
    setTrashingIds(new Set(ids))
    try {
      const outcome = await trashItems(ids, confirmToken)
      const trashed = outcome.done
      // L15: trashed items lose their deferred publish on this client.
      const queue = localStorageQueue()
      if (queue) dropDeferredForItems(queue, trashed)
      void unindexFiles(trashed)
      // Drop any trashed folders from Quick Access (no-op for unpinned ids).
      unpinFolders(trashed)
      sync.applyOwn(trashed.map((id) => ({ opType: 'file_trash', payload: { id } })), mark)
      // The rows stay away until the new list is there without them.
      settle(outcome.failed.map((f) => f.item))
      const undoable = outcome.moved.filter((id) => !isInBackups(id, rowsAtTap.get(id), sync.getNode, nameOf(id)))
      const sharedRows = trashed
        .map((id) => rowsAtTap.get(id))
        .filter((row): row is DriveFile => !!row && row.is_folder && !isInBackups(row.id, row, sync.getNode, nameOf(row.id)))
      const shared = sharedRows.length > 0 ? await anySharedFolder(sharedRows) : false
      const base = trashToast(outcome, nameOf)
      const undoIds = undoable.length > 0 && undoable.length <= UNDO_SELECTION_MAX ? undoable : []
      const onUndo = undoIds.length > 0
        ? createUndoTrash(undoIds, {
          isStillAllowed,
          ...tree,
          putBack: (gone) => {
            settle(gone)
            sync.applyOwn(gone.map((id) => ({ opType: 'file_restore', payload: { id } })), sync.mark())
          },
          takeOut: (failed) => {
            const failedSet = new Set(failed)
            setFiles((prev) => prev.filter((row) => !failedSet.has(row.id)))
            sync.applyOwn(failed.map((id) => ({ opType: 'file_trash', payload: { id } })), sync.mark())
          },
          restore: (id) => restoreFile(id),
          showToast,
          afterRestore: () => { void fetchFiles() },
        })
        : undefined
      if (isStillAllowed()) showToast({
        ...base,
        ...(base.description && shared ? { description: withSharedNotice(base.description, shared) } : {}),
        ...(onUndo ? { onUndo } : {}),
      })
      void fetchFiles()
    } catch (err) {
      // The rows are back in place right away; a late answer cannot take them out again.
      settle(ids)
      // A backup device or category folder in the batch: confirm the password, then once more.
      if (!isStillAllowed()) return
      if (isStepUpRequired(err) && !confirmToken) requestStepUp((token) => { void performBulkTrash(ids, token) })
      else showToast({ icon: 'trash', title: 'Could not move to Trash', description: userFriendlyError(err), danger: true })
      void fetchFiles()
    } finally {
      setTrashingIds(new Set())
    }
  }

  async function handleBulkMoveConfirm(destinationId: string | null, _mode: 'move' | 'copy', pickerRootId: string | null) {
    const ids = bulkMoveIds
    if (intoBackups(destinationId)) { refuseReadOnly(); setBulkMoveOpen(false); setBulkMoveIds([]); return }
    const count = ids.length
    const mark = sync.mark()
    const settle = destinationId === currentParentIdRef.current ? () => {} : takeOut(ids)
    try {
      const outcome = await moveOwnerItems({ ids, destinationId, rows: files, masterKey: isUnlocked ? getMasterKey() : undefined, viewerId: user?.user_id ?? null, pickerRootId })
      sync.applyOwn(outcome.done.map((id) => ({ opType: 'file_move', payload: { id, new_parent_id: destinationId } })), mark)
      settle(outcome.failed.map((f) => f.item))
      reindexAfterMove(outcome.done, destinationId)
      showToast(moveToast(outcome, {
        all: { title: 'Files moved', description: `${count} file${count !== 1 ? 's' : ''} moved successfully.` },
        nameOf,
      }))
      void fetchFiles()
    } catch (err) {
      settle(ids)
      showToast({ icon: 'x', title: 'Move failed', description: userFriendlyError(err), danger: true })
    } finally {
      setBulkMoveOpen(false)
      setBulkMoveIds([])
    }
  }

  function handleBulkShare(ids: string[]) {
    if (ids.some((id) => { const f = rowsById.get(id); return !!f && (isProtectedBackupsRoot(f) || (f.is_folder && underBackups(f.id))) })) {
      showToast({ icon: 'lock', title: 'Not allowed', description: BACKUPS_NO_FOLDER_SHARE, danger: true })
      return
    }
    if (ids.length === 1) {
      setShareFileId(ids[0])
      return
    }
    // Bundle share (task 0417): N>1 files → ONE anonymous link over the ordered
    // set. Folders cannot be bundle items (a bundle is a flat set of files), so
    // reject a selection containing any folder before opening the dialog.
    const idSet = new Set(ids)
    const selected = files.filter((f) => idSet.has(f.id))
    if (selected.some((f) => f.is_folder)) {
      showToast({ icon: 'share', title: 'Folders can’t be bundled', description: 'A multi-file share link covers files only. Deselect folders and try again.' })
      return
    }
    // 2326 review2 P2-2 (L15): a row received through a file request has no
    // key a bundle can wrap; refuse the selection with the share panel's copy
    // instead of publishing an undecryptable item.
    if (selected.some((f) => isRequestUpload(f))) {
      showToast({
        icon: 'share',
        title: 'Files can’t be shared',
        description: cannotShareReason('request_row')!,
        danger: true,
      })
      return
    }
    if (selected.length < 2) {
      showToast({ icon: 'share', title: 'Nothing to share', description: 'Select at least one file to share.' })
      return
    }
    setBundleFileIds(ids)
  }

  async function handleBulkDownload(ids: string[]) {
    const idSet = new Set(ids)
    const selectedItems = files.filter((f) => idSet.has(f.id))
    if (selectedItems.length === 0) {
      showToast({ icon: 'download', title: 'Nothing to download', description: 'Select at least one file to download.' })
      return
    }

    // Single non-folder file → regular download (no zip overhead)
    if (selectedItems.length === 1 && !selectedItems[0].is_folder) {
      await handleFileDownload(selectedItems[0])
      return
    }

    if (zipStopRef.current) {
      showToast({ icon: 'download', title: 'One ZIP at a time', description: 'Wait until this one is ready, or cancel it.' })
      return
    }

    // What the selection holds, including the files inside its folders.
    const nodes = sync.allNodes()
    const inTree = new Set(nodes.map((n) => n.id))
    const ownBytes = selectedItems.reduce((s, f) => s + (!f.is_folder && !inTree.has(f.id) ? (f.size_bytes ?? 0) : 0), 0)
    const estimatedBytes = selectedBytes(ids, nodes).bytes + ownBytes
    if (estimatedBytes > ZIP_SIZE_WARNING_BYTES) {
      showToast({
        icon: 'cloud',
        title: 'Large download',
        description: 'Total size is over 1 GB. This may take a while.',
      })
    }

    // Multi-file or folder → ZIP
    const total = selectedItems.length
    const controller = new AbortController()
    zipStopRef.current = controller
    const startedAs = getResidentUserId()
    showToast({ icon: 'download', title: `Creating ZIP…`, description: `Downloading ${total} item${total !== 1 ? 's' : ''}` })
    setBulkZipProgress({ done: 0, total })

    try {
      const { errorCount } = await downloadAsZip(
        selectedItems,
        async (f) => {
          // A lock or a sign-out stops the ZIP, also when this page is gone by then.
          if (getResidentUserId() !== startedAs) controller.abort()
          return getFileKeyForFile(f, { plaintextChunk: true })
        },
        {
          onProgress: (done, tot) => setBulkZipProgress({ done, total: tot }),
          zipFilename: `beebeeb-files-${new Date().toISOString().slice(0, 10)}.zip`,
          signal: controller.signal,
        },
        getMasterKey(),
      )
      if (errorCount > 0) {
        showToast({
          icon: 'download',
          title: 'ZIP downloaded with errors',
          description: `${errorCount} file${errorCount !== 1 ? 's' : ''} failed. See _errors.txt inside the zip.`,
          danger: true,
        })
      } else {
        showToast({ icon: 'download', title: 'ZIP downloaded', description: `${total} item${total !== 1 ? 's' : ''} packaged successfully.` })
      }
    } catch (err) {
      // Cancelled by the person, not failed: nothing to say.
      if (err instanceof DOMException && err.name === 'AbortError') return
      showToast({
        icon: 'download',
        title: 'ZIP failed',
        description: userFriendlyError(err),
        danger: true,
      })
    } finally {
      if (zipStopRef.current === controller) zipStopRef.current = null
      setBulkZipProgress(null)
    }
  }

  return {
    handleMoveConfirm,
    handleRenameConfirm,
    handleFileAction,
    handleDropToFolder,
    handleBulkTrash,
    performBulkTrash,
    handleBulkMoveConfirm,
    handleBulkShare,
    handleBulkDownload,
    cancelBulkDownload,
  }
}
