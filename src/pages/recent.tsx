// The /recent route: recently changed files.
import { useState, useEffect, useCallback, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import { DriveLayout } from '../components/drive-layout'
import { Icon } from '@beebeeb/shared'
import { FileList } from '../components/file-list'
import { FileDetailsPanel, type FileDetailsMeta } from '../components/file-details-panel'
import { FilePreviewLater } from '../components/file-preview-later'
import { besidePreview } from '../components/preview/preview-pictures'
import { ShareDialog } from '../components/share-dialog'
import { MoveModal } from '../components/move-modal'
import { RenameDialog } from '../components/rename-dialog'
import { freshPreviewFile, useFilePreview } from '../hooks/use-file-preview'
import { useToast } from '../components/toast'
import { useKeys } from '../lib/key-context'
import { readFileMetadata } from '../lib/crypto'
import { renameOwnerRow } from '../lib/owner-rename'
import { showNameAtOnce } from '../lib/name-cache'
import { moveOwnerItems } from '../lib/owner-upload-key'
import { trashItems } from '../lib/bulk-trash'
import { moveToast, trashToast } from '../lib/bulk-toast'
import { encryptedDownload } from '../lib/encrypted-download'
import {
  listFiles,
  restoreFile,
  toggleStar,
  deleteFile,
  type DriveFile,
} from '../lib/api'
import { UNDO_SELECTION_MAX, anySharedFolder, capturePlaces, captureUndoIdentity, createUndoTrash, isInBackups, placesInTree, putRowsAt, trashDescription, undoGuard, withSharedNotice } from './drive/undo-trash'
import { keepRows, lastRows } from '../lib/last-visit'
import { getOfflineCacheScope } from '../lib/offline-cache'
import { useCoalescedWsEvent } from '../lib/ws-context'
import { useSync } from '../lib/sync-context'
import { useSelfHealRefetch } from '../hooks/use-self-heal-refetch'
import { userFriendlyError } from '../lib/user-friendly-error'
import { EmptyRecent } from '../components/empty-states/empty-recent'
import { mergeRecentlyChangedFiles } from '../lib/recent-files'

const RECENT_LIMIT = 50

export function Recent() {
  const { getFileKey, getFileKeyForFile, sealRequestRename, getMasterKey, getResidentUserId, isUnlocked, isUnlockedFor, cryptoReady } = useKeys()
  const { showToast } = useToast()
  const sync = useSync()
  const { setNodeStarred } = sync
  const navigate = useNavigate()
  const { previewFile, openPreview, closePreview } = useFilePreview()

  const [before] = useState(() => lastRows('recent'))
  const [files, setFiles] = useState<DriveFile[]>(before ?? [])
  const [loading, setLoading] = useState(!before)
  /** The account and the unlocking that `files` belongs to; null until they were read. */
  const scopeRef = useRef(before && getOfflineCacheScope())
  const [decryptedNames, setDecryptedNames] = useState<Record<string, string | null>>({})
  const [selectedFileId, setSelectedFileId] = useState<string | null>(null)
  const [ordered, setOrdered] = useState<DriveFile[] | null>(null)

  // Dialog state
  const [shareFileId, setShareFileId] = useState<string | null>(null)
  const [moveFileId, setMoveFileId] = useState<string | null>(null)
  const [renameFileId, setRenameFileId] = useState<string | null>(null)

  // `loading` covers the first load only: a refetch keeps the rows on screen, also when it fails.
  const fetchFiles = useCallback(async () => {
    const scope = getOfflineCacheScope()
    try {
      const [liveFiles, trashedFiles] = await Promise.all([
        listFiles(undefined, false, { recent: true, limit: RECENT_LIMIT }),
        listFiles(undefined, true, { recent: true, limit: RECENT_LIMIT }),
      ])
      scopeRef.current = scope
      setFiles(mergeRecentlyChangedFiles(liveFiles, trashedFiles, RECENT_LIMIT))
    } catch (err) {
      console.error('[Recent] Failed to load recent files:', err)
      showToast({ icon: 'x', title: 'Failed to load recent files', danger: true })
    } finally {
      setLoading(false)
    }
  }, [showToast])

  useEffect(() => { fetchFiles() }, [fetchFiles])

  // For the next visit.
  useEffect(() => {
    if (scopeRef.current) keepRows('recent', files, scopeRef.current)
  }, [files])

  // Task 2493: a bulk delete or move is one event per row; refetch once per burst.
  useCoalescedWsEvent(
    ['file.created', 'file.uploaded', 'file.deleted', 'file.trashed', 'file.restored', 'file.renamed', 'file.moved', 'file.starred', 'version.restored'],
    500,
    useCallback(() => { fetchFiles() }, [fetchFiles]),
  )

  // Self-heal on realtime reconnect / tab refocus — recovers from a deletion
  // event lost while the WS was down.
  useSelfHealRefetch(fetchFiles)

  function displayName(file: DriveFile): string {
    const cached = decryptedNames[file.id]
    if (cached === undefined) return 'Encrypted file' // pending — never expose raw name_encrypted
    if (cached === null) return 'Encrypted file'      // decryption failed
    return cached                                     // success
  }

  async function handleFileDownload(file: DriveFile) {
    if (!isUnlocked || !cryptoReady || file.is_folder) return
    try {
      const fileKey = await getFileKeyForFile(file, { plaintextChunk: true })
      await encryptedDownload(
        file.id,
        fileKey,
        file.name_encrypted,
        file.mime_type ?? undefined,
        file.chunk_count,
        file.size_bytes,
        { masterKey: getMasterKey() },
      )
    } catch (err) {
      showToast({ icon: 'download', title: 'Download failed', description: userFriendlyError(err), danger: true })
    }
  }

  async function handleMoveConfirm(destinationId: string | null, _mode?: 'move' | 'copy', pickerRootId: string | null = null) {
    if (!moveFileId) return
    const mark = sync.mark()
    try {
      // rv-web198c P2-5: a move into a shared folder publishes its wraps.
      const outcome = await moveOwnerItems({ ids: [moveFileId], destinationId, rows: files, masterKey: isUnlocked ? getMasterKey() : undefined, viewerId: null, pickerRootId })
      sync.applyOwn(outcome.done.map((id) => ({ opType: 'file_move', payload: { id, new_parent_id: destinationId } })), mark)
      showToast(moveToast(outcome, { all: { title: 'File moved', description: 'Moved successfully.' }, nameOf: (id) => decryptedNames[id] }))
      fetchFiles()
    } catch (err) {
      showToast({ icon: 'x', title: 'Move failed', description: userFriendlyError(err), danger: true })
    } finally {
      setMoveFileId(null)
    }
  }

  async function handleRenameConfirm(newName: string) {
    if (!renameFileId || !isUnlocked || !cryptoReady) return
    const row = files.find((f) => f.id === renameFileId)
    const mark = sync.mark()
    const shown = row ? showNameAtOnce(row, newName) : null
    if (row) setFiles((prev) => prev.map((f) => (f.id === renameFileId ? { ...f } : f)))
    try {
      // SF-0002 review: the write-time read-only check runs first (the row may
      // never have been opened). rv-web198c P2-4: a guest's or member's row is
      // renamed under ITS key.
      const saved = await renameOwnerRow({
        fileId: renameFileId,
        file: row,
        newName,
        viewerId: null,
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
      showToast({ icon: 'check', title: 'Renamed', description: `"${newName}"` })
      fetchFiles()
    } catch (err) {
      shown?.undo()
      if (row) setFiles((prev) => prev.map((f) => (f.id === renameFileId ? { ...f } : f)))
      showToast({ icon: 'x', title: 'Rename failed', description: userFriendlyError(err), danger: true })
    } finally {
      setRenameFileId(null)
    }
  }

  async function handleFileAction(action: string, file: DriveFile) {
    if (file.is_trashed) {
      showToast({
        icon: 'trash',
        title: 'Moved to Trash',
        description: 'Open Trash to restore or permanently delete this item.',
      })
      navigate('/trash')
      return
    }

    switch (action) {
      case 'open':
        if (file.is_folder) navigate(`/?folder=${file.id}`)
        else openPreview(file)
        break
      case 'preview':
        if (!file.is_folder) openPreview(file)
        break
      case 'share':
        setShareFileId(file.id)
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
        try {
          const result = await toggleStar(file.id)
          setNodeStarred(file.id, result.is_starred) // keep the sync tree in step (task 1577)
          setFiles((prev) => prev.map((f) => f.id === file.id ? { ...f, is_starred: result.is_starred } : f))
        } catch (err) {
          showToast({ icon: 'star', title: 'Failed to update star', description: userFriendlyError(err), danger: true })
        }
        break
      case 'download':
        await handleFileDownload(file)
        break
      case 'trash': {
        const mark = sync.mark()
        const fileIndex = files.findIndex((f) => f.id === file.id)
        const tree = placesInTree([file], sync.getNode)
        const isStillAllowed = undoGuard(captureUndoIdentity(getResidentUserId()), isUnlockedFor)
        setFiles((prev) => prev.filter((f) => f.id !== file.id))
        try {
          await deleteFile(file.id)
          sync.applyOwn([{ opType: 'file_trash', payload: { id: file.id } }], mark)
          const inBackups = isInBackups(file.id, file, sync.getNode, decryptedNames[file.id])
          const shared = file.is_folder && !inBackups ? await anySharedFolder([file]) : false
          const onUndo = inBackups
            ? undefined
            : createUndoTrash([file.id], {
              isStillAllowed,
              ...tree,
              putBack: (ids) => {
                setFiles((prev) => putRowsAt(prev, [{ row: file, index: fileIndex }]))
                sync.applyOwn(ids.map((id) => ({ opType: 'file_restore', payload: { id } })), sync.mark())
              },
              takeOut: () => {
                setFiles((prev) => prev.filter((f) => f.id !== file.id))
                sync.applyOwn([{ opType: 'file_trash', payload: { id: file.id } }], sync.mark())
              },
              restore: (id) => restoreFile(id),
              showToast,
              afterRestore: () => { fetchFiles() },
            })
          if (isStillAllowed()) showToast({ icon: 'trash', title: 'Moved to Trash', description: trashDescription(displayName(file), shared), ...(onUndo ? { onUndo } : {}) })
          fetchFiles()
        } catch (err) {
          const from = fileIndex
          setFiles((prev) => {
            if (prev.some((f) => f.id === file.id)) return prev
            const next = [...prev]
            next.splice(Math.min(Math.max(from, 0), next.length), 0, file)
            return next
          })
          if (isStillAllowed()) showToast({ icon: 'trash', title: 'Could not move to Trash', description: userFriendlyError(err), danger: true })
        }
        break
      }
    }
  }

  async function handleBulkTrash(ids: string[]) {
    const liveIds = ids.filter((id) => !files.find((f) => f.id === id)?.is_trashed)
    if (liveIds.length === 0) {
      navigate('/trash')
      return
    }
    const liveSet = new Set(liveIds)
    const leaving = capturePlaces(files, liveIds)
    const rowsAtTap = new Map(files.map((f) => [f.id, f] as const))
    const tree = placesInTree(files.filter((f) => liveSet.has(f.id)), sync.getNode)
    const isStillAllowed = undoGuard(captureUndoIdentity(getResidentUserId()), isUnlockedFor)
    const mark = sync.mark()
    setFiles((prev) => prev.filter((f) => !liveSet.has(f.id)))
    const putBack = (gone: typeof leaving) => {
      if (gone.length === 0) return
      setFiles((prev) => putRowsAt(prev, gone))
    }
    try {
      const outcome = await trashItems(liveIds)
      const doneSet = new Set(outcome.done)
      sync.applyOwn(outcome.done.map((id) => ({ opType: 'file_trash', payload: { id } })), mark)
      const undoable = outcome.moved.filter((id) => !isInBackups(id, rowsAtTap.get(id), sync.getNode, decryptedNames[id]))
      const sharedRows = outcome.done
        .map((id) => rowsAtTap.get(id))
        .filter((row): row is DriveFile => !!row && row.is_folder && !isInBackups(row.id, row, sync.getNode, decryptedNames[row.id]))
      const shared = sharedRows.length > 0 ? await anySharedFolder(sharedRows) : false
      const base = trashToast(outcome, (id) => decryptedNames[id])
      const undoIds = undoable.length > 0 && undoable.length <= UNDO_SELECTION_MAX ? undoable : []
      const undoPlaces = leaving.filter((place) => undoIds.includes(place.row.id))
      const onUndo = undoIds.length > 0
        ? createUndoTrash(undoIds, {
          isStillAllowed,
          ...tree,
          putBack: (gone) => {
            const goneSet = new Set(gone)
            putBack(undoPlaces.filter((place) => goneSet.has(place.row.id)))
            sync.applyOwn(gone.map((id) => ({ opType: 'file_restore', payload: { id } })), sync.mark())
          },
          takeOut: (failed) => {
            const failedSet = new Set(failed)
            setFiles((prev) => prev.filter((row) => !failedSet.has(row.id)))
            sync.applyOwn(failed.map((id) => ({ opType: 'file_trash', payload: { id } })), sync.mark())
          },
          restore: (id) => restoreFile(id),
          showToast,
          afterRestore: () => { fetchFiles() },
        })
        : undefined
      if (isStillAllowed()) showToast({
        ...base,
        ...(base.description && shared ? { description: withSharedNotice(base.description, shared) } : {}),
        ...(onUndo ? { onUndo } : {}),
      })
      putBack(leaving.filter(({ row }) => !doneSet.has(row.id)))
      if (outcome.failed.length > 0) fetchFiles()
    } catch (err) {
      putBack(leaving)
      if (isStillAllowed()) showToast({ icon: 'trash', title: 'Could not move to Trash', description: userFriendlyError(err), danger: true })
    }
  }

  async function handleBulkDownload(ids: string[]) {
    const idSet = new Set(ids)
    const filesToDownload = files.filter((f) => idSet.has(f.id) && !f.is_folder && !f.is_trashed)
    if (files.some((f) => idSet.has(f.id) && f.is_folder)) {
      showToast({ icon: 'download', title: 'Folders not downloaded', description: 'Download a folder from All files.', danger: true })
    }
    for (const file of filesToDownload) {
      await handleFileDownload(file)
    }
  }

  function buildDetailsMeta(file: DriveFile): FileDetailsMeta {
    const name = displayName(file)
    const ext = name.includes('.') ? name.split('.').pop() ?? '' : ''
    return {
      id: file.id,
      name,
      extension: ext,
      mimeType: file.mime_type || null,
      sizeBytes: file.size_bytes,
      isFolder: file.is_folder,
      hasThumbnail: file.has_thumbnail ?? false,
      createdAt: file.created_at,
      updatedAt: file.updated_at,
      location: file.is_trashed ? 'Trash' : 'Recent',
      cipher: isUnlocked ? 'AES-256-GCM' : undefined,
      keyId: isUnlocked ? file.id : undefined,
      nameEncrypted: file.name_encrypted,
      writeTarget: file,
    }
  }

  const selectedFile = files.find((f) => f.id === selectedFileId) ?? null
  const shareFile = files.find((f) => f.id === shareFileId) ?? null
  const moveFile = files.find((f) => f.id === moveFileId) ?? null
  const renameFile = files.find((f) => f.id === renameFileId) ?? null
  const trashedCount = files.filter((f) => f.is_trashed).length

  return (
    <DriveLayout>
      <div className="px-5 py-2.5 border-b border-line flex items-center gap-3">
        <Icon name="clock" size={15} />
        <div>
          <div className="text-sm font-semibold text-ink">Recent</div>
          <div className="text-[11px] text-ink-3 font-mono tabular-nums">
            {files.length} item{files.length !== 1 ? 's' : ''}
            {trashedCount > 0 ? ` · ${trashedCount} in Trash` : ' · current files'}
          </div>
        </div>
        <button
          type="button"
          onClick={() => navigate('/settings/activity')}
          className="ml-auto inline-flex items-center gap-1.5 text-[12px] text-ink-2 hover:text-ink transition-colors"
        >
          <Icon name="activity" size={13} />
          Activity log
        </button>
      </div>

      <FileList
        files={files}
        loading={loading}
        emptyState={<EmptyRecent onUpload={() => navigate('/')} />}
        onRefresh={fetchFiles}
        sortable={false}
        showDateGroups
        onNavigateFolder={(folder) => navigate(`/?folder=${folder.id}`)}
        onOrderChange={setOrdered}
        onFileAction={handleFileAction}
        onToggleStar={(fileId) => {
          const file = files.find((f) => f.id === fileId)
          if (file) void handleFileAction('star', file)
        }}
        onDecryptedNamesChange={setDecryptedNames}
        selectedFileId={selectedFileId}
        onSelectFile={(file) => file && setSelectedFileId(file.id)}
        onBulkTrash={handleBulkTrash}
        onBulkDownload={handleBulkDownload}
      />

      {shareFile && (
        <ShareDialog
          open={shareFileId !== null}
          onClose={() => setShareFileId(null)}
          fileId={shareFile.id}
          fileName={displayName(shareFile)}
          fileSize={shareFile.size_bytes}
          isFolder={shareFile.is_folder}
          file={shareFile}
        />
      )}

      {moveFile && (
        <MoveModal
          open={moveFileId !== null}
          onClose={() => setMoveFileId(null)}
          items={[{ id: moveFile.id, name: displayName(moveFile), isFolder: moveFile.is_folder }]}
          mode="move"
          onConfirm={handleMoveConfirm}
        />
      )}

      <RenameDialog
        open={renameFileId !== null}
        onClose={() => setRenameFileId(null)}
        currentName={renameFile ? displayName(renameFile) : ''}
        onRename={handleRenameConfirm}
      />

      <FileDetailsPanel
        open={selectedFile !== null}
        onClose={() => setSelectedFileId(null)}
        file={selectedFile ? buildDetailsMeta(selectedFile) : null}
        onDownload={() => selectedFile && handleFileDownload(selectedFile)}
        onShare={() => {
          if (selectedFile) {
            setShareFileId(selectedFile.id)
            setSelectedFileId(null)
          }
        }}
        onStar={() => {
          if (selectedFile) {
            handleFileAction('star', selectedFile)
          }
        }}
        isStarred={selectedFile?.is_starred ?? false}
        onMove={() => {
          if (selectedFile) {
            setMoveFileId(selectedFile.id)
            setSelectedFileId(null)
          }
        }}
        onTrash={() => {
          if (selectedFile) {
            handleFileAction('trash', selectedFile)
            setSelectedFileId(null)
          }
        }}
        onPreview={() => {
          if (selectedFile && !selectedFile.is_folder) {
            openPreview(selectedFile)
            setSelectedFileId(null)
          }
        }}
      />

      {previewFile && (
        <FilePreviewLater
          file={freshPreviewFile(previewFile, files)}
          decryptedName={decryptedNames[previewFile.id] ?? undefined}
          onClose={closePreview}
          onVersionRestored={fetchFiles}
          {...besidePreview(ordered && ordered.some((f) => f.id === previewFile.id) ? ordered : files, previewFile, openPreview)}
        />
      )}
    </DriveLayout>
  )
}
