// The /recent route: recently changed files.
import { useState, useEffect, useCallback } from 'react'
import { useNavigate } from 'react-router-dom'
import { DriveLayout } from '../components/drive-layout'
import { Icon } from '@beebeeb/shared'
import { FileList } from '../components/file-list'
import { FileDetailsPanel, type FileDetailsMeta } from '../components/file-details-panel'
import { FilePreview } from '../components/preview/file-preview'
import { ShareDialog } from '../components/share-dialog'
import { MoveModal } from '../components/move-modal'
import { RenameDialog } from '../components/rename-dialog'
import { useFilePreview } from '../hooks/use-file-preview'
import { useToast } from '../components/toast'
import { useKeys } from '../lib/key-context'
import { readFileMetadata } from '../lib/crypto'
import { renameOwnerRow } from '../lib/owner-rename'
import { moveOwnerItems } from '../lib/owner-upload-key'
import { trashItems } from '../lib/bulk-trash'
import { moveToast, trashToast } from '../lib/bulk-toast'
import { encryptedDownload } from '../lib/encrypted-download'
import {
  listFiles,
  toggleStar,
  deleteFile,
  type DriveFile,
} from '../lib/api'
import { useCoalescedWsEvent } from '../lib/ws-context'
import { useSync } from '../lib/sync-context'
import { useSelfHealRefetch } from '../hooks/use-self-heal-refetch'
import { userFriendlyError } from '../lib/user-friendly-error'
import { EmptyRecent } from '../components/empty-states/empty-recent'
import { mergeRecentlyChangedFiles } from '../lib/recent-files'

const RECENT_LIMIT = 50

export function Recent() {
  const { getFileKey, getFileKeyForFile, sealRequestRename, getMasterKey, getResidentUserId, isUnlocked, cryptoReady } = useKeys()
  const { showToast } = useToast()
  const { setNodeStarred } = useSync()
  const navigate = useNavigate()
  const { previewFile, openPreview, closePreview } = useFilePreview()

  const [files, setFiles] = useState<DriveFile[]>([])
  const [loading, setLoading] = useState(true)
  const [decryptedNames, setDecryptedNames] = useState<Record<string, string | null>>({})
  const [selectedFileId, setSelectedFileId] = useState<string | null>(null)

  // Dialog state
  const [shareFileId, setShareFileId] = useState<string | null>(null)
  const [moveFileId, setMoveFileId] = useState<string | null>(null)
  const [renameFileId, setRenameFileId] = useState<string | null>(null)

  const fetchFiles = useCallback(async () => {
    setLoading(true)
    try {
      const [liveFiles, trashedFiles] = await Promise.all([
        listFiles(undefined, false, { recent: true, limit: RECENT_LIMIT }),
        listFiles(undefined, true, { recent: true, limit: RECENT_LIMIT }),
      ])
      setFiles(mergeRecentlyChangedFiles(liveFiles, trashedFiles, RECENT_LIMIT))
    } catch (err) {
      console.error('[Recent] Failed to load recent files:', err)
      showToast({ icon: 'x', title: 'Failed to load recent files', danger: true })
      setFiles([])
    } finally {
      setLoading(false)
    }
  }, [showToast])

  useEffect(() => { fetchFiles() }, [fetchFiles])

  // Task 2493: a bulk delete or move is one event per row; refetch once per burst.
  useCoalescedWsEvent(
    ['file.created', 'file.uploaded', 'file.deleted', 'file.trashed', 'file.renamed', 'file.moved', 'version.restored'],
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
      showToast({ icon: 'download', title: 'Download failed', description: err instanceof Error ? err.message : 'Could not decrypt the file.', danger: true })
    }
  }

  async function handleMoveConfirm(destinationId: string | null, _mode?: 'move' | 'copy', pickerRootId: string | null = null) {
    if (!moveFileId) return
    try {
      // rv-web198c P2-5: a move into a shared folder publishes its wraps.
      const outcome = await moveOwnerItems({ ids: [moveFileId], destinationId, rows: files, masterKey: isUnlocked ? getMasterKey() : undefined, viewerId: null, pickerRootId })
      showToast(moveToast(outcome, { all: { title: 'File moved', description: 'Moved successfully.' }, nameOf: (id) => decryptedNames[id] }))
      fetchFiles()
    } catch (err) {
      showToast({ icon: 'x', title: 'Move failed', description: err instanceof Error ? err.message : 'Could not move file.', danger: true })
    } finally {
      setMoveFileId(null)
    }
  }

  async function handleRenameConfirm(newName: string) {
    if (!renameFileId || !isUnlocked || !cryptoReady) return
    try {
      // SF-0002 review: the write-time read-only check runs first (the row may
      // never have been opened). rv-web198c P2-4: a guest's or member's row is
      // renamed under ITS key.
      await renameOwnerRow({
        fileId: renameFileId,
        file: files.find((f) => f.id === renameFileId),
        newName,
        viewerId: null,
        residentUserId: getResidentUserId(),
        masterKey: getMasterKey(),
        getFileKey,
        getFileKeyForFile: (f) => getFileKeyForFile(f, { plaintextChunk: true }),
        readName: readFileMetadata,
        sealRequestRename,
      })
      showToast({ icon: 'check', title: 'Renamed', description: `Renamed to "${newName}".` })
      fetchFiles()
    } catch (err) {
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
        if (file.is_folder) navigate('/')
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
      case 'trash':
        try {
          await deleteFile(file.id)
          showToast({ icon: 'trash', title: 'Moved to Trash', description: displayName(file) })
          setFiles((prev) => prev.filter((f) => f.id !== file.id))
        } catch (err) {
          showToast({ icon: 'trash', title: 'Could not move to Trash', description: userFriendlyError(err), danger: true })
        }
        break
    }
  }

  async function handleBulkTrash(ids: string[]) {
    const liveIds = ids.filter((id) => !files.find((f) => f.id === id)?.is_trashed)
    if (liveIds.length === 0) {
      navigate('/trash')
      return
    }
    try {
      const outcome = await trashItems(liveIds)
      setFiles((prev) => prev.filter((f) => !outcome.done.includes(f.id)))
      showToast(trashToast(outcome, (id) => decryptedNames[id]))
      if (outcome.failed.length > 0) fetchFiles()
    } catch (err) {
      showToast({ icon: 'trash', title: 'Could not move to Trash', description: userFriendlyError(err), danger: true })
    }
  }

  async function handleBulkDownload(ids: string[]) {
    const filesToDownload = files.filter((f) => ids.includes(f.id) && !f.is_folder && !f.is_trashed)
    if (files.some((f) => ids.includes(f.id) && f.is_folder)) {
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
      noteEncrypted: file.note_encrypted ?? null,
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
        onNavigateFolder={() => navigate('/')}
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
        onNoteUpdated={(fid, enc) => {
          setFiles((prev) =>
            prev.map((f) => (f.id === fid ? { ...f, note_encrypted: enc } : f)),
          )
        }}
      />

      {previewFile && (() => {
        const previewIdx = files.findIndex((f) => f.id === previewFile.id)
        const hasPrev = previewIdx > 0
        const hasNext = previewIdx < files.length - 1
        return (
          <FilePreview
            file={previewFile}
            decryptedName={decryptedNames[previewFile.id] ?? undefined}
            onClose={closePreview}
            hasPrev={hasPrev}
            hasNext={hasNext}
            onPrev={hasPrev ? () => openPreview(files[previewIdx - 1]) : undefined}
            onNext={hasNext ? () => openPreview(files[previewIdx + 1]) : undefined}
          />
        )
      })()}
    </DriveLayout>
  )
}
