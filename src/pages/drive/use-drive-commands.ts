// The drive's command-palette command list.
import { useEffect, type Dispatch, type MutableRefObject, type SetStateAction } from 'react'
import type { NavigateFunction } from 'react-router-dom'
import type { DriveFile } from '../../lib/api'
import type { FileActivityEntry, FileDetailsMeta } from '../../components/file-details-panel'
import type { FolderSuggestion } from './drive-banners'
import { attemptsOf, type PendingUpload } from './use-drive-uploads'
import { settleUpload } from './upload-batches'
import { forgetSentUpload } from '../../lib/sent-upload'
import { releaseFailed } from '../../lib/running-uploads'
import type { UploadItem } from '../../components/upload-progress'
import type { NewDocumentType } from '../../lib/new-document'
import type { useKeys } from '../../lib/key-context'
import type { useSearchIndex } from '../../hooks/use-search-index'
import type { useDriveData } from '../../lib/drive-data-context'
import type { useSync } from '../../lib/sync-context'
import type { useAuth } from '../../lib/auth-context'
import type { useOnboarding } from '../../lib/onboarding-context'
import type { useToast } from '../../components/toast'
import { timeAgo } from '../../components/file-list'
import { createNamedOwnerFolder, folderCreateFailureToast } from '../../lib/new-folder'
import { moveToast } from '../../lib/bulk-toast'
import { createOwnerFolder, moveOwnerItems, publishForMembers } from '../../lib/owner-upload-key'
import { ownedItem } from '../../lib/owned-item'
import { foldName, NewDocumentNameClashError } from '../../lib/new-document'
import { blankDocumentBytes } from '../../lib/office/blank-documents'
import { FEATURE_OFFICE_EDITOR } from '../../lib/flags'
import { userFriendlyError } from '../../lib/user-friendly-error'
import { isBackupsRoot as isBackupsRootPure, isProtectedBackupsRoot, isStepUpRequired } from '../../lib/backups-root'
import { encryptFileMetadata, serializeEncryptedBlob } from '../../lib/crypto'
import { readNames } from '../../lib/read-names'
import { encryptedUpload } from '../../lib/encrypted-upload'
import { nameCacheEpoch, rememberName } from '../../lib/name-cache'
import { ApiError, deleteFile, getFile, getSharesForFile, listAllFiles, listVersions, restoreFile, toggleStar } from '../../lib/api'
import { anySharedFolder, captureUndoIdentity, createUndoTrash, isInBackups, placesInTree, trashDescription, undoGuard } from './undo-trash'

/** How long a trashed row stays before it leaves the list. */
const ROW_LEAVES_MS = 200
import { noteDriveFolderClick, publishDeferredOnAnchoredSite } from '../../lib/drive-anchors'
import { dropAnchor, dropDeferredForItems, localStorageQueue } from '../../lib/publish-anchor'

export interface DriveCommandsParams {
  keys: ReturnType<typeof useKeys>
  search: ReturnType<typeof useSearchIndex>
  driveData: ReturnType<typeof useDriveData>
  sync: ReturnType<typeof useSync>
  /** LD-0113: ask for the password, then run `retry` with the confirmation token. */
  requestStepUp: (retry: (token: string) => void) => void
  user: ReturnType<typeof useAuth>['user']
  showToast: ReturnType<typeof useToast>['showToast']
  navigate: NavigateFunction
  openPreview: (file: DriveFile) => void
  fetchFiles: () => Promise<void>
  markTourStepDone: (id: string) => void
  refreshOnboarding: ReturnType<typeof useOnboarding>['refresh']
  dismissSuggestion: (key: string) => void
  lastResolvedFolderRef: MutableRefObject<string | null>
  files: DriveFile[]
  setFiles: Dispatch<SetStateAction<DriveFile[]>>
  externalDecryptedNames: Record<string, string | null>
  breadcrumbs: { id: string | null; name: string }[]
  setBreadcrumbs: Dispatch<SetStateAction<{ id: string | null; name: string }[]>>
  currentParentId: string | undefined
  selectedFileId: string | null
  setFileActivity: Dispatch<SetStateAction<FileActivityEntry[]>>
  folderSuggestion: FolderSuggestion | null
  setFolderSuggestion: Dispatch<SetStateAction<FolderSuggestion | null>>
  setSuggestionCreating: Dispatch<SetStateAction<boolean>>
  setPreviewEditFileId: Dispatch<SetStateAction<string | null>>
  setTrashingIds: Dispatch<SetStateAction<Set<string>>>
  setStarPulseId: Dispatch<SetStateAction<string | null>>
  setUploads: Dispatch<SetStateAction<UploadItem[]>>
  uploadAbortRef: MutableRefObject<Map<string, AbortController>>
  uploadFilesRef: MutableRefObject<Map<string, PendingUpload>>
  /** Takes rows out of the open folder at once; the returned function puts back the ones that stayed. */
  takeOut: (ids: readonly string[], afterMs?: number) => (stayed?: readonly string[]) => void
}

export function useDriveCommands(params: DriveCommandsParams) {
  const {
    keys,
    search,
    driveData,
    sync,
    requestStepUp,
    user,
    showToast,
    navigate,
    openPreview,
    fetchFiles,
    markTourStepDone,
    refreshOnboarding,
    dismissSuggestion,
    lastResolvedFolderRef,
    files,
    setFiles,
    externalDecryptedNames,
    breadcrumbs,
    setBreadcrumbs,
    currentParentId,
    selectedFileId,
    setFileActivity,
    folderSuggestion,
    setFolderSuggestion,
    setSuggestionCreating,
    setPreviewEditFileId,
    setTrashingIds,
    setStarPulseId,
    setUploads,
    uploadAbortRef,
    uploadFilesRef,
    takeOut,
  } = params
  const { getFileKey, getMasterKey, getFileKeyForFile, getResidentUserId, isUnlocked, isUnlockedFor, cryptoReady } = keys
  const { indexFile, unindexFile } = search
  const { refreshUsage: refreshDriveUsage, unpinFolders } = driveData
  function displayName(file: DriveFile): string {
    const cached = externalDecryptedNames[file.id]
    if (cached === undefined) return '' // pending — caller should not use this until truthy
    return cached ?? 'Encrypted file'   // null = failed
  }

  async function handleCreateFolder(name: string) {
    const epoch = nameCacheEpoch()
    const folder = currentParentId ?? null
    const mark = sync.mark()
    try {
      // The name is sealed under the key of an id minted for this folder
      // before anything is sent; with the vault locked nothing is sent
      // (src/lib/new-folder.ts). Inside a shared folder its name-key wrap is
      // published too (guests and members read the name through it).
      const result = await createNamedOwnerFolder({
        name,
        parentId: currentParentId,
        vaultReady: isUnlocked && cryptoReady,
        getFileKey: (id) => getFileKey(id),
        getMasterKey,
        seal: encryptFileMetadata,
        say: showToast,
      })

      // The new folder is in the list at once, with its name; the listing comes behind it.
      rememberName(epoch, result.id, result.name_encrypted, { name, mimeType: null, takenMs: null })
      sync.applyOwn([{ opType: 'folder_create', payload: { id: result.id, name_encrypted: result.name_encrypted, parent_id: folder }, at: result.created_at }], mark)
      if (lastResolvedFolderRef.current === folder) {
        setFiles((prev) => (prev.some((f) => f.id === result.id) ? prev : [...prev, { ...result, parent_id: folder }]))
      }

      const pathPrefix = breadcrumbs.slice(1).map((b) => b.name).join('/')
      indexFile(result.id, {
        name,
        path: pathPrefix ? `/${pathPrefix}` : '/',
        type: 'folder',
        size: 0,
        parent: currentParentId ?? null,
        starred: false,
        created: new Date().toISOString(),
        modified: new Date().toISOString(),
        tags: [],
      })

      fetchFiles()
    } catch (err) {
      showToast(folderCreateFailureToast(err))
    }
  }

  // ─── "+ New" document (task 1582) ────────────────────────────────────────
  //
  // Creates a real, valid, empty file of the chosen type in the current
  // folder through the SAME encrypted upload path as any other upload
  // (encryptedUpload: name + mime encrypted as metadata, content encrypted
  // chunk by chunk on this device). There is no plaintext fallback: with the
  // vault locked, creation is refused.
  //
  // Called synchronously from the name prompt's submit event. For Office
  // types the editor tab is opened HERE, before the first await, while the
  // browser still counts it as a user gesture — opening it after the upload
  // resolves would be eaten by the popup blocker. The tab shows a short
  // "encrypting" line until the file exists, then navigates to the editor.
  function handleCreateDocument(type: NewDocumentType, name: string): Promise<void> {
    if (!isUnlocked || !cryptoReady) {
      return Promise.reject(new Error('Your vault is locked. Sign in again to unlock encryption, then try again.'))
    }
    if (type.editor === 'office' && !FEATURE_OFFICE_EDITOR) {
      return Promise.reject(new Error('The Office editor is not enabled on this device.'))
    }
    // A tab handle, not the create id: the id is minted in core below, after
    // this function has already returned to the click that opened the tab.
    const tabToken = crypto.randomUUID()
    // Where the person is now: they may open another folder while it is made.
    const anchor = dropAnchor(currentParentId)
    let tab: Window | null = null
    if (type.editor === 'office') {
      tab = window.open('', `bb-office-${tabToken}`)
      if (tab) {
        try {
          tab.document.title = `Creating ${name}`
          tab.document.body.style.cssText =
            'margin:0;display:flex;align-items:center;justify-content:center;height:100vh;font:14px Inter,system-ui,sans-serif;color:#6b6760;background:#fbfaf7'
          tab.document.body.textContent = `Encrypting ${name} on this device…`
        } catch {
          // Cosmetic only.
        }
      }
    }
    return (async () => {
      try {
        // Authoritative clash check against a FRESH, complete listing of the
        // folder (every page), each name decrypted now — not the on-screen
        // cache, which can lag a sibling renamed or added from another
        // device (PR #117 review). The server cannot catch this itself: it
        // only ever sees encrypted names.
        const siblings = await listAllFiles(currentParentId ?? undefined)
        const wanted = foldName(name)
        // One that can't be read now cannot clash with a name we can see.
        for (const { name: sibling } of (await readNames(siblings, (f) => getFileKeyForFile(f))).values()) {
          if (foldName(sibling) === wanted) throw new NewDocumentNameClashError(name)
        }
        const bytes = await blankDocumentBytes(type)
        const file = new File([bytes as BlobPart], name, { type: type.mimeType })
        // F9: the create's id is core's; its tag travels with the upload.
        const newItemId = await ownedItem.mint(getMasterKey(), 'owner')
        const fileId = newItemId.idText
        const fileKey = await getFileKey(fileId)
        const created = await encryptedUpload(
          file,
          fileId,
          fileKey,
          getMasterKey(),
          currentParentId,
          undefined,
          undefined,
          undefined,
          undefined,
          { newItemId },
        )
        if (currentParentId) {
          await publishForMembers({
            parentId: currentParentId,
            fileId: created.id,
            keys: async () => ({ masterKey: getMasterKey(), fileKey }),
            anchor,
            say: showToast,
          })
        }
        const pathPrefix = breadcrumbs.slice(1).map((b) => b.name).join('/')
        const now = new Date().toISOString()
        indexFile(created.id, {
          name,
          path: pathPrefix ? `/${pathPrefix}` : '/',
          type: type.mimeType,
          size: bytes.length,
          parent: currentParentId ?? null,
          starred: false,
          created: now,
          modified: now,
          tags: [],
        })
        window.dispatchEvent(new CustomEvent('beebeeb:file-uploaded'))
        void fetchFiles()
        void refreshDriveUsage()
        // A created file is a real first file: advance onboarding and the
        // Get started card's "upload" step like any upload.
        markTourStepDone('upload')
        void refreshOnboarding()

        if (type.editor === 'office') {
          const url = `/office/${encodeURIComponent(created.id)}`
          if (tab && !tab.closed) {
            tab.location.replace(url)
          } else if (!window.open(url, `bb-office-${created.id}`)) {
            showToast({
              icon: 'check',
              title: `Created ${name}`,
              description: 'Your browser blocked the editor tab. Open the file from Drive to edit it.',
            })
            return
          }
        } else {
          setPreviewEditFileId(created.id)
          openPreview(created)
        }
        showToast({ icon: 'check', title: 'Created', description: name })
      } catch (err) {
        if (tab && !tab.closed) tab.close()
        if (err instanceof NewDocumentNameClashError) throw err
        throw new Error(userFriendlyError(err))
      }
    })()
  }

  // ─── Smart folder suggestion: create folder + move files ─────────────────

  async function handleAcceptFolderSuggestion() {
    if (!folderSuggestion || !isUnlocked || !cryptoReady) return
    const folderName = folderSuggestion.type === 'images' ? 'Photos' : 'Documents'
    const filesToMove = folderSuggestion.type === 'images'
      ? files.filter((f) => !f.is_folder && (f.mime_type ?? '').startsWith('image/'))
      : files.filter((f) => !f.is_folder && f.mime_type === 'application/pdf')

    setSuggestionCreating(true)
    let created: DriveFile | null = null
    try {
      const folderNewItemId = await ownedItem.mint(getMasterKey(), 'owner')
      const folderId = folderNewItemId.idText
      const folderKey = await getFileKey(folderId)
      const enc = await encryptFileMetadata(folderKey, folderName)
      const nameEncrypted = await serializeEncryptedBlob(enc.nonce, enc.ciphertext)
      const result = await createOwnerFolder({ nameEncrypted, folderId, masterKey: getMasterKey(), newItemId: folderNewItemId })
      created = result

      // Move all matching files into it
      // A folder created for the suggestion is not a picker answer for a
      // shared root: no answer, so no wraps are published (L15 (b)3).
      const outcome = await moveOwnerItems({ ids: filesToMove.map((f) => f.id), destinationId: result.id, rows: filesToMove, masterKey: getMasterKey(), viewerId: user?.user_id ?? null, pickerRootId: null })

      showToast(moveToast(outcome, {
        all: {
          title: `${folderName} folder created`,
          description: `${filesToMove.length} file${filesToMove.length !== 1 ? 's' : ''} moved.`,
        },
        nameOf: (id) => externalDecryptedNames[id],
      }))
    } catch (err) {
      showToast({
        icon: 'x',
        title: created ? 'Move failed' : 'Could not create folder',
        description: userFriendlyError(err),
        danger: true,
      })
    } finally {
      // The folder exists, whatever happened to the move.
      if (created) {
        setFolderSuggestion(null)
        fetchFiles()
      }
      setSuggestionCreating(false)
    }
  }

  function handleDismissFolderSuggestion() {
    if (!folderSuggestion) return
    dismissSuggestion(folderSuggestion.type)
    setFolderSuggestion(null)
  }

  // ─── Backups-folder delete guard (task 0838 / 0848) ────────
  // The root folder literally named "Backups" is the device-backup root the
  // desktop/mobile engines write to (Backups/{device}/{category}/). Match by
  // decrypted name AND root position so a user's own folder called "Backups"
  // nested elsewhere is unaffected.
  //
  // The pure logic lives in src/lib/backups-root.ts (extracted for unit tests,
  // task 0848). This wrapper reads the pending-vs-resolved name from component
  // state and forwards it explicitly so the pure function stays testable.
  function isBackupsRoot(file: DriveFile): boolean {
    // externalDecryptedNames[id] is undefined at runtime when the key is absent
    // (name still pending), even though the Record type says string|null.
    // Cast to include undefined so the pure function's type accepts it.
    const name = externalDecryptedNames[file.id] as string | null | undefined
    // LD-0113: once the listing carries the server's flagged root, a folder's
    // NAME no longer makes it the Backups root (a user's own "Backups" is just
    // a folder; the flagged one never reaches this warning, it is refused).
    if (files.some(isProtectedBackupsRoot)) return false
    return isBackupsRootPure(file, name)
  }

  // Cheap descendant summary from the in-memory sync tree (no network): how many
  // items live under Backups and how many top-level device folders it has.
  function summarizeBackups(backupsId: string): { deviceCount: number; itemCount: number } {
    let itemCount = 0
    let deviceCount = 0
    const queue: string[] = [backupsId]
    const seen = new Set<string>()
    while (queue.length) {
      const parentId = queue.shift() as string
      for (const child of sync.children(parentId)) {
        if (seen.has(child.id) || child.is_trashed) continue
        seen.add(child.id)
        itemCount++
        if (parentId === backupsId && child.is_folder) deviceCount++
        if (child.is_folder) queue.push(child.id)
      }
    }
    return { deviceCount, itemCount }
  }

  async function performSingleTrash(file: DriveFile, confirmToken?: string): Promise<void> {
    const trashName = displayName(file)
    const mark = sync.mark()
    const tree = placesInTree([file], sync.getNode)
    const isStillAllowed = undoGuard(captureUndoIdentity(getResidentUserId()), isUnlockedFor)
    let undone = false
    setTrashingIds((prev) => new Set(prev).add(file.id))
    const settle = takeOut([file.id], ROW_LEAVES_MS)
    const left = new Promise<void>((resolve) => { setTimeout(resolve, ROW_LEAVES_MS) })
    try {
      let err: unknown = null
      try {
        await deleteFile(file.id, confirmToken)
      } catch (e) {
        // No answer or a server failure: the row may have gone anyway. Ask once.
        if (e instanceof ApiError && (e.status === 0 || e.status >= 500)) {
          try {
            const now = await getFile(file.id)
            if (!now.is_trashed) err = e
          } catch {
            err = e
          }
        } else {
          err = e
        }
      }
      if (err === null) {
        // L15: a trashed item loses its deferred publish on this client.
        const queue = localStorageQueue()
        if (queue) dropDeferredForItems(queue, [file.id])
        const inBackups = isInBackups(file.id, file, sync.getNode, externalDecryptedNames[file.id])
        const shared = file.is_folder && !inBackups ? await anySharedFolder([file]) : false
        const onUndo = inBackups
          ? undefined
          : createUndoTrash([file.id], {
            isStillAllowed,
            ...tree,
            putBack: (ids) => {
              undone = true
              settle(ids)
              sync.applyOwn(ids.map((id) => ({ opType: 'file_restore', payload: { id } })), sync.mark())
            },
            takeOut: () => {
              settle()
              sync.applyOwn([{ opType: 'file_trash', payload: { id: file.id } }], sync.mark())
            },
            restore: (id) => restoreFile(id),
            showToast,
            afterRestore: () => { void fetchFiles() },
          })
        if (isStillAllowed()) showToast({ icon: 'trash', title: 'Moved to Trash', description: trashDescription(trashName, shared), ...(onUndo ? { onUndo } : {}) })
        unindexFile(file.id)
        // A trashed folder must not linger in Quick Access (task 0837).
        if (file.is_folder) unpinFolders([file.id])
        // The row leaves at the tap and stays away, also when the answer came late.
        await left
        if (!undone) {
          sync.applyOwn([{ opType: 'file_trash', payload: { id: file.id } }], mark)
          settle()
        }
        void fetchFiles()
        return
      }
      // Refused: the row is back in place at once.
      settle([file.id])
      // A backup device or category folder: confirm the password, then try once more.
      if (!isStillAllowed()) return
      if (isStepUpRequired(err) && !confirmToken) requestStepUp((token) => { void performSingleTrash(file, token) })
      else showToast({ icon: 'trash', title: 'Could not move to Trash', description: userFriendlyError(err), danger: true })
      void fetchFiles()
    } finally {
      setTrashingIds((prev) => { const next = new Set(prev); next.delete(file.id); return next })
    }
  }

  function handleFolderOpen(folder: DriveFile) {
    // Idempotent: a row's single-click + double-click can both fire open, which
    // would append a duplicate breadcrumb (same id → React duplicate-key) and
    // push a redundant history entry. If we're already in this folder, no-op.
    if (currentParentId === folder.id) return
    // The URL is the source of truth for the current folder (task 0839): pushing
    // /?folder=<id> gives the browser Back button a history entry per level and
    // makes the location copy-pasteable. Set the ref so the ?folder= effect
    // treats this as already-resolved and keeps the optimistic breadcrumb below
    // instead of re-walking the chain.
    lastResolvedFolderRef.current = folder.id
    // L15 (b)3: this is the user's own click in this tab — the one thing that
    // anchors a shared root, so a create here may publish (and anything
    // deferred for a site now anchored is sent).
    noteDriveFolderClick(folder.id)
    if (isUnlocked && cryptoReady) {
      publishDeferredOnAnchoredSite(getMasterKey()).catch(() => {})
    }
    setBreadcrumbs((prev) =>
      prev[prev.length - 1]?.id === folder.id
        ? prev
        : [...prev, { id: folder.id, name: externalDecryptedNames[folder.id] ?? 'Folder' }],
    )
    navigate(`/?folder=${folder.id}`)
  }

  function handleBreadcrumbNav(index: number) {
    const next = breadcrumbs.slice(0, index + 1)
    const target = next[next.length - 1]
    lastResolvedFolderRef.current = target.id
    // A breadcrumb is a click by the user in this tab, like the folder row.
    if (target.id) {
      noteDriveFolderClick(target.id)
      if (isUnlocked && cryptoReady) {
        publishDeferredOnAnchoredSite(getMasterKey()).catch(() => {})
      }
    }
    setBreadcrumbs(next)
    navigate(target.id ? `/?folder=${target.id}` : '/')
  }

  function handleCancelUpload(uploadId: string) {
    const controller = uploadAbortRef.current.get(uploadId)
    if (controller) {
      controller.abort()
    } else {
      // Not in flight: remove the card and end what the attempt left behind,
      // so it isn't offered again as a paused upload.
      setUploads((prev) => settleUpload(prev, uploadId, 'gone'))
      const upload = uploadFilesRef.current.get(uploadId)
      const attempts = upload ? attemptsOf(upload) : []
      if (attempts.length > 0) {
        void Promise.all(attempts.map(forgetSentUpload)).then(() => {
          releaseFailed(uploadId)
          return fetchFiles()
        })
      } else {
        releaseFailed(uploadId)
      }
    }
    uploadFilesRef.current.delete(uploadId)
  }

  // ─── File details panel helpers ───────────────────

  const selectedFile = files.find((f) => f.id === selectedFileId) ?? null

  useEffect(() => {
    if (!selectedFileId || !selectedFile) {
      setFileActivity([])
      return
    }
    const id = selectedFileId
    let cancelled = false
    // ── Baseline: created event, shown at once ──────────────────────────────
    const created: FileActivityEntry = {
      label: selectedFile.is_folder ? 'Folder created' : 'File created',
      when: timeAgo(selectedFile.created_at),
      icon: selectedFile.is_folder ? 'folder' : 'upload',
    }
    setFileActivity([created])
    // Version history (files only) and shares are asked for side by side.
    const versions = selectedFile.is_folder ? Promise.resolve(null) : listVersions(id)
    const shares = getSharesForFile(id)
    void Promise.allSettled([versions, shares]).then(([v, s]) => {
      if (cancelled) return
      const events: FileActivityEntry[] = [created]
      if (v.status === 'fulfilled' && v.value) {
        const sorted = [...v.value.versions].sort((a, b) => a.version_number - b.version_number)
        for (const ver of sorted) {
          if (ver.version_number > 1) {
            events.push({
              label: `Version ${ver.version_number} uploaded`,
              when: timeAgo(ver.created_at),
              icon: 'clock',
            })
          }
        }
      }
      if (s.status === 'fulfilled') {
        for (const sh of s.value) {
          events.push({
            label: 'Share link created',
            when: timeAgo(sh.created_at),
            icon: 'share',
          })
          if (sh.revoked) {
            events.push({
              label: 'Share link revoked',
              when: sh.expires_at ? timeAgo(sh.expires_at) : 'previously',
              icon: 'x',
            })
          }
        }
      }
      setFileActivity(events)
    })
    return () => { cancelled = true }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedFileId, selectedFile !== null])

  function buildDetailsMeta(file: DriveFile): FileDetailsMeta {
    const name = displayName(file)
    const ext = name.includes('.') ? name.split('.').pop() ?? '' : ''
    const locationPath = breadcrumbs.map((b) => b.name).join(' / ')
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
      location: locationPath || '/',
      cipher: isUnlocked ? 'AES-256-GCM' : undefined,
      keyId: isUnlocked ? file.id : undefined,
      region: undefined,
      nameEncrypted: file.name_encrypted,
      writeTarget: file,
    }
  }

  async function handleToggleStar(fileId: string) {
    // The star answers the click at once, and goes back when the server refused.
    const before = files.find((f) => f.id === fileId)?.is_starred ?? false
    const show = (starred: boolean) =>
      setFiles((prev) => prev.map((f) => (f.id === fileId ? { ...f, is_starred: starred } : f)))
    show(!before)
    try {
      const result = await toggleStar(fileId)
      // Mirror into the sync tree too: the drive re-derives its rows from the
      // tree on every tree change (refreshFromSync), so a star recorded only
      // in `files` is reverted by the next re-derive (task 1577).
      sync.setNodeStarred(fileId, result.is_starred)
      show(result.is_starred)
      // Trigger star pulse animation
      setStarPulseId(fileId)
      setTimeout(() => setStarPulseId(null), 400)
      // Notify the sidebar starred section to refresh
      window.dispatchEvent(new Event('beebeeb:star-changed'))
    } catch (err) {
      show(before)
      showToast({
        icon: 'star',
        title: 'Failed to update star',
        description: userFriendlyError(err),
        danger: true,
      })
    }
  }

  return {
    displayName,
    handleCreateFolder,
    handleCreateDocument,
    handleAcceptFolderSuggestion,
    handleDismissFolderSuggestion,
    isBackupsRoot,
    summarizeBackups,
    performSingleTrash,
    handleFolderOpen,
    handleBreadcrumbNav,
    handleCancelUpload,
    buildDetailsMeta,
    handleToggleStar,
  }
}
