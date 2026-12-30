// The drive's upload queue, conflict resolution, and progress.
import { useEffect, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react'
import { mintUploadIdentity } from '../../lib/upload-identity'
import { ownedItem } from '../../lib/owned-item'
import { useToast } from '../../components/toast'
import { useBrowseFiles, type FolderFile } from '../../components/upload-zone'
import type { UploadItem } from '../../components/upload-progress'
import { ApiError, getFile, listAllFiles, type DriveFile, type StorageUsage } from '../../lib/api'
import { contentKeyBytes, isRequestContentSource, isRequestUpload } from '../../lib/request-row'
import type { DedupWarning } from './drive-banners'
import type { useKeys } from '../../lib/key-context'
import type { useSearchIndex } from '../../hooks/use-search-index'
import type { useDriveData } from '../../lib/drive-data-context'
import type { usePlanBlock } from '../../hooks/use-plan-block'
import type { useOnboarding } from '../../lib/onboarding-context'
import type { UploadQuotaLedger, QuotaCheckItem } from '../../lib/upload-quota'
import type { StoredRow, UploadState } from '../../lib/upload-resume'
import { computeFingerprint, findByFingerprint, getActiveUploads, pausedRowCheckFailedMessage, PausedVersionRefusedError, removeUploadState } from '../../lib/upload-resume'
import { failedCount, holdFailed, holdUpload, releaseFailed, runningUploads, UPLOAD_FAILED_KEY } from '../../lib/running-uploads'
import { findUploaded, rememberUpload, sameSizeUploaded } from '../../lib/upload-dedup'
import { encryptedUpload, uploadThumbnails, UPLOADS_AT_ONCE, type UploadProgress } from '../../lib/encrypted-upload'
import { atMostEvery, createCardProgress } from '../../lib/progress-throttle'
import { encryptedDownload } from '../../lib/encrypted-download'
import { publishForMembers } from '../../lib/owner-upload-key'
import { dropAnchor, type DropAnchor } from '../../lib/publish-anchor'
import { createImportFolderTree } from '../../lib/import-folders'
import { listNames, runEach, UNREADABLE_FILE, type BulkFailure } from '../../lib/bulk-outcome'
import { bulkToast } from '../../lib/bulk-toast'
import { decryptFileMetadata, encryptFileMetadata } from '../../lib/crypto'
import { endSentUpload, forgetSentUpload, listedVersion, newFileThatLanded, readReplacedFile, replacedVersionChanged, type ReplacedVersion, type SentUpload } from '../../lib/sent-upload'
import { assertCurrentVersionWritable } from '../../lib/owner-write-guard'
import { lookupOwnRow } from '../../lib/stored-row'
import { getUniqueName, type ConflictItem } from '../../components/duplicate-file-dialog'
import { formatBytes } from '../../lib/format'
import { noCardTrialStatus, trialCapShortfallNotice } from '../../lib/no-card-trial'
import { requiredQuotaBytes } from '../../lib/upload-quota'
import { buildNameToFileMap as buildNameToFileMapPure } from '../../lib/name-collision'
import { resolveParentUploadContext, sharedParentFailureMessage } from '../../lib/shared-parent-context'
import { userFriendlyError } from '../../lib/user-friendly-error'
import { inferMimeFromName } from '../../lib/mime-from-name'
import { getRemainingBytes } from '../../components/quota-warning'
import { settleUpload, UploadBatches } from './upload-batches'

/** Where an upload goes. Kept with it: a retry can come after the person opened another folder. */
export interface UploadPlace {
  parentId: string | undefined
  /** The path the search index stores for it, "/" for the root; null when it isn't known here. */
  path: string | null
  /** Where the user was at the drop: what lets a shared folder's members open what is uploaded. */
  anchor: DropAnchor
  /** Lowercase names of the files there at the drop, and of those queued since. */
  names: Set<string>
}

export interface ResolvedUpload {
  file: File
  replaceFileId?: string
  finalName?: string
  conflictCreated?: boolean
  /** With `replaceFileId`: the version the person saw, from the server or the list at the drop. */
  replaces?: ReplacedVersion
  /** Where it goes: the folder of the drop, not the one open when it is queued. */
  place: UploadPlace
}

export interface FileUpload extends UploadPlace {
  kind: 'file'
  file: File
  /** Set when this is a new version of that file. */
  replaceFileId?: string
  /** The version of that file the person agreed to replace. */
  replaces?: ReplacedVersion
  conflictCreated: boolean
  /** Picked up from the paused uploads. */
  resumed?: boolean
  /** Goes into a folder that somebody else shared with this person. */
  memberUpload?: boolean
  /** The last attempt, for a retry or a cancel. */
  sent?: SentUpload
}

export interface FolderUpload extends UploadPlace {
  kind: 'folder'
  path: string
  rootName: string
  /** The files still to send. */
  files: FolderFile[]
  /** What arrived so far, over every try. */
  arrived: FolderFile[]
  /** Paths the browser could not read, so they were never sent. */
  unreadable: string[]
  /** Folders with nothing in them, still to make. */
  emptyFolders: string[]
  /** The last attempt of each file that did not arrive. */
  sent: Map<FolderFile, SentUpload>
  /** The folders made so far; a retry puts the rest in the same ones. */
  folders: ReturnType<typeof createImportFolderTree>
}

/** What an upload card needs to run (again). */
export type PendingUpload = FileUpload | FolderUpload

/** The attempts of an upload card that did not arrive, as far as known. */
export function attemptsOf(upload: PendingUpload): SentUpload[] {
  if (upload.kind === 'folder') return [...upload.sent.values()]
  return upload.sent ? [upload.sent] : []
}

export interface PendingConflictUpload {
  conflicts: (ConflictItem & { place: UploadPlace; replaces: ReplacedVersion })[]
  autoVersioned: ResolvedUpload[]
  nonConflicting: ResolvedUpload[]
}

export interface DriveUploadsParams {
  keys: ReturnType<typeof useKeys>
  search: ReturnType<typeof useSearchIndex>
  driveData: ReturnType<typeof useDriveData>
  files: DriveFile[]
  setFiles: Dispatch<SetStateAction<DriveFile[]>>
  uploads: UploadItem[]
  setUploads: Dispatch<SetStateAction<UploadItem[]>>
  pausedUploads: UploadState[]
  setPausedUploads: Dispatch<SetStateAction<UploadState[]>>
  uploadAbortRef: MutableRefObject<Map<string, AbortController>>
  uploadFilesRef: MutableRefObject<Map<string, PendingUpload>>
  quotaLedgerRef: MutableRefObject<UploadQuotaLedger>
  pendingConflict: PendingConflictUpload | null
  setPendingConflict: Dispatch<SetStateAction<PendingConflictUpload | null>>
  setDedupWarnings: Dispatch<SetStateAction<DedupWarning[]>>
  setChecking: Dispatch<SetStateAction<number>>
  onScreenRef: MutableRefObject<number>
  setRecentlyUploaded: Dispatch<SetStateAction<Set<string>>>
  markTourStepDone: (id: string, opts?: { hideBoard?: boolean }) => void
  fetchFiles: () => Promise<void>
  storageUsage: StorageUsage | null
  breadcrumbs: { id: string | null; name: string }[]
  currentParentId: string | undefined
  externalDecryptedNames: Record<string, string | null>
  blockUpload: ReturnType<typeof usePlanBlock>['blockUpload']
  handlePlanError: ReturnType<typeof usePlanBlock>['handlePlanError']
  refreshOnboarding: ReturnType<typeof useOnboarding>['refresh']
}

/** While files keep arriving, the list is read again this often. */
const REFRESH_MS = 1_500

export function useDriveUploads(params: DriveUploadsParams) {
  const {
    keys,
    search,
    driveData,
    files,
    setUploads,
    pausedUploads,
    setPausedUploads,
    uploadAbortRef,
    uploadFilesRef,
    quotaLedgerRef,
    pendingConflict,
    setPendingConflict,
    setDedupWarnings,
    setChecking,
    onScreenRef,
    setRecentlyUploaded,
    markTourStepDone,
    fetchFiles,
    storageUsage,
    breadcrumbs,
    currentParentId,
    externalDecryptedNames,
    blockUpload,
    handlePlanError,
    refreshOnboarding,
  } = params
  const { getFileKey, getMasterKey, getFileKeyForFile, getResidentUserId, isUnlocked, cryptoReady } = keys
  const { indexFile } = search
  const { refreshUsage: refreshDriveUsage } = driveData
  const noCardTrial = noCardTrialStatus(driveData.accountDocument)
  const { showToast, dismissToast } = useToast()
  useEffect(() => {
    onScreenRef.current++
    // The cards say here what failed.
    dismissToast(UPLOAD_FAILED_KEY)
    return () => { onScreenRef.current-- }
  }, [onScreenRef, dismissToast])

  // Which uploads were started together, so that they end in one message.
  const batches = useRef(new UploadBatches())
  const [progress] = useState(() => createCardProgress<Partial<UploadItem>>((newest) => {
    setUploads((prev) => prev.map((u) => (newest.has(u.id) ? { ...u, ...newest.get(u.id) } : u)))
  }))

  // Many files can arrive in one second: the list, the storage and the welcome
  // steps are read at the first, and then not more than once in a while.
  const refreshRef = useRef(() => {})
  useEffect(() => {
    refreshRef.current = () => {
      // Refresh storage usage so quota warning updates
      void refreshDriveUsage()
      // Advance onboarding state (first_upload_done might now be true)
      void refreshOnboarding()
      void fetchFiles()
    }
  })
  const [refreshSoon] = useState(() => atMostEvery(() => refreshRef.current(), REFRESH_MS))

  const somePausedRef = useRef(false)
  useEffect(() => { somePausedRef.current = pausedUploads.length > 0 }, [pausedUploads])

  function currentPlace(): UploadPlace & { path: string } {
    return {
      parentId: currentParentId,
      path: `/${breadcrumbs.slice(1).map((b) => b.name).join('/')}`,
      anchor: dropAnchor(currentParentId),
      names: namesHere(),
    }
  }

  /**
   * Only rows of the open folder count: while another folder loads, the list
   * can still hold the rows of the one before.
   */
  function rowsHere(): DriveFile[] {
    return files.filter((f) => f.parent_id === undefined || (f.parent_id ?? null) === (currentParentId ?? null))
  }

  /** Lowercase names of the files in the open folder. */
  function namesHere(): Set<string> {
    return new Set(rowsHere().flatMap((f) => {
      const name = f.is_folder ? null : externalDecryptedNames[f.id]
      return name ? [name.toLowerCase()] : []
    }))
  }

  /** Lowercase names of the files in a folder that is not open, as far as they can be read. */
  async function namesIn(parentId: string | undefined): Promise<Set<string>> {
    const names = new Set<string>()
    for (const f of await listAllFiles(parentId)) {
      if (f.is_folder) continue
      try {
        const key = await getFileKeyForFile(f)
        const name = isRequestContentSource(key) ? key.name : (await decryptFileMetadata(key, f.name_encrypted)).name
        if (name) names.add(name.toLowerCase())
      } catch {
        // A name nobody can read here can't be mistaken for another.
      }
    }
    return names
  }

  /** The names a new file can't have in that folder: there at the drop, there now, or on their way. */
  function takenNames(place: UploadPlace): Set<string> {
    const taken = new Set(place.names)
    if (place.parentId === currentParentId) namesHere().forEach((name) => taken.add(name))
    for (const u of uploadFilesRef.current.values()) {
      if (u.kind === 'file' && u.parentId === place.parentId) taken.add(u.file.name.toLowerCase())
    }
    return taken
  }

  /** The key of a file that gets a new version. One a guest or member added is not sealed under a key of its id. */
  async function replacedFileKey(fileId: string): Promise<Uint8Array> {
    return (await ownedItem.isForeign(fileId).catch(() => false))
      ? contentKeyBytes(await getFileKeyForFile(await getFile(fileId)))
      : getFileKey(fileId)
  }

  /** An upload that starts ends the record of an earlier one of the same file: that one is not offered any more. */
  async function dropEndedPaused() {
    if (!somePausedRef.current) return
    const kept = await getActiveUploads(getResidentUserId()).catch(() => null)
    if (kept) keepPaused((u) => kept.some((k) => k.fileId === u.fileId))
  }

  function keepPaused(stays: (u: UploadState) => boolean) {
    setPausedUploads((prev) => (prev.every(stays) ? prev : prev.filter(stays)))
  }

  async function handleResumeFile(selectedFiles: File[]) {
    if (!isUnlocked || !cryptoReady) {
      showToast({
        icon: 'lock',
        title: 'Vault is locked',
        description: 'Sign in again to unlock encryption before resuming.',
        danger: true,
      })
      return
    }

    for (const file of selectedFiles) {
      const match = await findByFingerprint(await computeFingerprint(file), getResidentUserId())
      if (!match) {
        showToast({
          icon: 'upload',
          title: 'No matching upload found',
          description: `"${file.name}" does not match any paused upload.`,
          danger: true,
          names: true,
        })
        continue
      }

      setPausedUploads((prev) => prev.filter((u) => u.fileId !== match.fileId))
      // On a card of this tab, or picked up by another one after the banner was drawn.
      if ((await runningUploads()).has(match.fileId)) {
        showToast({
          icon: 'upload',
          title: 'Already in your uploads',
          description: `${match.fileName} is in your list of uploads, here or in another tab. Continue it there.`,
        })
        continue
      }
      const release = holdUpload(match.fileId)
      try {
        await resumePausedUpload(file, match)
      } finally {
        release()
      }
    }
  }

  /**
   * A stored session is never continued: the file goes up again from the
   * start, as a card like any other. That is a Retry of the attempt in the
   * record, so what arrived is not sent again and a file that got another
   * version or name asks first.
   */
  async function resumePausedUpload(file: File, record: UploadState) {
    const owner = getResidentUserId()
    // Only a new version records whose pin it holds (upload-resume.ts).
    const isVersion = record.replace_pin !== undefined && record.replace_pin_file_id === record.fileId
    const putBack = (description: string) => {
      if (getResidentUserId() !== owner) return
      setPausedUploads((prev) => (prev.some((u) => u.fileId === record.fileId) ? prev : [...prev, record]))
      showToast({ icon: 'upload', title: 'Upload not restarted', description, danger: true })
    }

    let memberUpload = false
    if (isVersion) {
      let row: StoredRow
      try {
        row = await lookupOwnRow(record.fileId, await replacedFileKey(record.fileId))
      } catch (err) {
        if (!(err instanceof ApiError && err.status === 404)) {
          putBack(pausedRowCheckFailedMessage(err))
          return
        }
        row = { state: 'gone' }
      }
      if (row.state !== 'live') {
        await removeUploadState(record.fileId)
        showToast({ icon: 'upload', title: 'Upload not restarted', description: userFriendlyError(new PausedVersionRefusedError(row.state)), danger: true })
        return
      }
    } else {
      // F7 (SF-0001 round 5): into a folder shared WITH this user it is a
      // member's upload, and it needs that folder's key. Without it nothing is sent.
      try {
        memberUpload = (await resolveParentUploadContext(record.parentId, getMasterKey())).kind === 'member'
      } catch (err) {
        putBack(sharedParentFailureMessage(err))
        return
      }
    }

    // The vault was locked or changed hands meanwhile: the record waits for its owner.
    if (getResidentUserId() !== owner) return
    const parentId = record.parentId ?? undefined
    const upload: FileUpload = {
      kind: 'file',
      // Under the name it was going to get, whatever the picked file is called now.
      file: file.name === record.fileName ? file : new File([file], record.fileName, { type: file.type }),
      replaceFileId: isVersion ? record.fileId : undefined,
      replaces: record.replaces,
      conflictCreated: false,
      resumed: true,
      memberUpload,
      // L13 (SF-0001): the id of a record without the marker can be the
      // server's, so it is never looked up; the file goes up as a new one.
      sent: isVersion || record.selfMinted === true
        ? {
            fileId: record.fileId,
            isNew: !isVersion,
            sessionId: record.upload_session_id ?? undefined,
            versionId: record.object_version_id ?? undefined,
          }
        : undefined,
      ...(parentId === currentParentId
        ? currentPlace()
        : { parentId, path: null, anchor: dropAnchor(parentId), names: new Set<string>() }),
    }
    const uploadId = `resume-${Date.now()}-${record.fileId.slice(0, 8)}`
    setUploads((prev) => [...prev, { id: uploadId, name: upload.file.name, size: file.size, progress: 0, stage: 'Queued' as const }])
    uploadFilesRef.current.set(uploadId, upload)
    await doEncryptedUpload(uploadId, upload)
  }

  const { browse: browseResume, HiddenInput: HiddenResumeInput } = useBrowseFiles(handleResumeFile)

  // Build a map of lowercase decrypted name → DriveFile for conflict detection.
  // Delegates to the shared, unit-tested helper (task 1544 finding 3): a
  // decrypted name shared by more than one file is AMBIGUOUS and is left
  // out of the map, rather than silently resolving to whichever file
  // iterated last.
  function buildNameToFileMap(): Map<string, DriveFile> {
    return buildNameToFileMapPure(rowsHere(), (file) => externalDecryptedNames[file.id])
  }

  function shouldAutoVersionUpload(existingFile: DriveFile, incomingFile: File): boolean {
    const existingName = externalDecryptedNames[existingFile.id] ?? existingFile.name_encrypted
    const existingMime = existingFile.mime_type || inferMimeFromName(existingName)
    const incomingMime = incomingFile.type || inferMimeFromName(incomingFile.name)
    const sameType = !existingMime || !incomingMime || existingMime.toLowerCase() === incomingMime.toLowerCase()
    // Same name + same type → always auto-version (regardless of size).
    // Same name + different type → show dialog (ambiguous intent).
    return sameType
  }

  /**
   * Queue a resolved list of uploads.
   * Each item carries the File to upload, an optional replaceFileId for the
   * Replace path, and the final name to use (may differ from file.name for
   * the "Keep both" path where we rename with a suffix).
   */
  function queueResolvedUploads(
    resolved: ResolvedUpload[],
  ) {
    if (resolved.length === 0) return

    // ─── Quota check (task 1544 findings 1 + 2) ───────────
    // Runs HERE — after conflict/auto-version resolution — so a
    // version-replace (auto-version, or explicit "Replace" from the
    // conflict dialog) is credited the existing file's size, mirroring the
    // server's replace-credit logic (uploads.rs:495-513). A "Keep both"
    // upload gets no credit — it creates a new file, same as the server.
    //
    // Checked against the ledger, not the raw exceedsQuota — storageUsage
    // is React state that only updates after a fetch/refresh completes, so
    // a SECOND call to this function (e.g. the "Upload" of a duplicate-file
    // question, moments after the rest of its selection was queued) would otherwise
    // check against the exact same stale snapshot as the first call and
    // both could pass independently while together exceeding quota
    // (finding 2a). requiredQuotaBytes/the ledger's reserve() also clamp
    // each item's replace-credit to itself, never letting a shrinking
    // replacement fund a sibling upload in the same batch (finding 2b) —
    // doEncryptedUpload below runs once per item, independently.
    const remaining = getRemainingBytes(storageUsage?.used_bytes, storageUsage?.plan_limit_bytes)
    const quotaItems: QuotaCheckItem[] = resolved.map((r) => ({
      sizeBytes: r.file.size,
      replacedSizeBytes: r.replaceFileId ? r.replaces?.sizeBytes : undefined,
    }))
    if (quotaLedgerRef.current.wouldExceed(quotaItems, remaining)) {
      const needed = requiredQuotaBytes(quotaItems)
      const effectiveRemaining = Math.max(0, (remaining ?? 0) - quotaLedgerRef.current.reservedBytes)
      // Task 1757: inside a no-card trial the limit is the trial's cap, and the way past it is
      // to subscribe, so say that instead of the allowance-flavoured generic line.
      const trialNotice = trialCapShortfallNotice(noCardTrial, needed, effectiveRemaining, 'upload')
      showToast(
        trialNotice
          ? { icon: 'shield', ...trialNotice, danger: true }
          : {
              icon: 'shield',
              title: 'Not enough storage',
              description: `This upload needs ${formatBytes(needed)} but you only have ${formatBytes(effectiveRemaining)} remaining.`,
              href: '/billing',
              danger: true,
            },
      )
      return
    }

    // Task 1527: the welcome checklist's "upload" step is done once a file
    // is genuinely enqueued here — not when the picker merely opens (the
    // previous bug marked it done on click, even if the user cancelled).
    // This is the one place every upload path (direct, dedup-resolved,
    // conflict-resolved, auto-versioned, drag-drop) converges before
    // encryption starts, so it covers all of them.
    markTourStepDone('upload')

    const group = resolved.length > 3 ? { id: crypto.randomUUID(), files: resolved.length } : undefined
    const newUploads: UploadItem[] = resolved.map((r, i) => ({
      id: `upload-${Date.now()}-${i}`,
      name: r.finalName ?? r.file.name,
      size: r.file.size,
      progress: 0,
      stage: 'Queued' as const,
      ...(group ? { group } : {}),
    }))
    setUploads((prev) => [...prev, ...newUploads])
    batches.current.begin(newUploads.map((u) => u.id))

    resolved.forEach((r, i) => {
      const uploadId = newUploads[i].id
      // Reserve this item's (clamped) quota cost against the ledger NOW,
      // before doEncryptedUpload's async work even starts — release() is
      // called by its success/failure paths below once this specific
      // upload settles (task 1544 finding 2a).
      quotaLedgerRef.current.reserve(uploadId, quotaItems[i])
      // For "Keep both", create a renamed File object so encryptedUpload
      // encrypts the new name (not the original).
      const fileToUpload =
        r.finalName && r.finalName !== r.file.name
          ? new File([r.file], r.finalName, { type: r.file.type })
          : r.file
      const upload: FileUpload = {
        kind: 'file',
        file: fileToUpload,
        replaceFileId: r.replaceFileId,
        replaces: r.replaces,
        conflictCreated: r.conflictCreated === true,
        ...r.place,
      }
      r.place.names.add(fileToUpload.name.toLowerCase())
      uploadFilesRef.current.set(uploadId, upload)
      void doEncryptedUpload(uploadId, upload)
    })
  }

  async function handleFilesSelected(selectedFiles: File[]) {
    if (selectedFiles.length > 0 && blockUpload()) return
    // Quota is checked in queueResolvedUploads, AFTER conflict/auto-version
    // resolution — see task 1544 finding 1. Checking here (before we know
    // which files will replace an existing one) rejects same-size version
    // uploads at 0 remaining quota that the server would allow.

    // ─── Smart duplicate detection (session-based, pre-encryption) ────────
    // Compare with the files already uploaded this session. Only a file of a
    // size that was uploaded before is read for it, and only a duplicate waits
    // for an answer; the rest goes on.
    // Reading takes a while and another folder can be opened meanwhile, so
    // everything below keeps the place of the drop.
    const place = currentPlace()
    const folderName = breadcrumbs[breadcrumbs.length - 1]?.name ?? 'All files'
    const owner = getResidentUserId()
    const known = new Map<File, string>()
    const suspects = selectedFiles.filter((f) => sameSizeUploaded(`${owner}`, f.size))
    if (suspects.length > 0) setChecking((n) => n + suspects.length)
    for (const f of suspects) {
      // No check when reading fails (memory, permissions); a file over
      // DEDUP_HASH_MAX_BYTES is never one of these (task 1544 finding 4).
      const existing = await findUploaded(`${owner}`, f).catch(() => null)
      if (existing) known.set(f, existing.name)
      setChecking((n) => n - 1)
    }
    const cleared: File[] = []
    const duplicates: DedupWarning[] = []
    for (const f of selectedFiles) {
      const existingName = known.get(f)
      if (existingName !== undefined) duplicates.push({ file: f, existingName, place, folderName })
      else cleared.push(f)
    }
    // The vault was locked or changed hands while the files were checked.
    if (getResidentUserId() !== owner) {
      showToast({
        icon: 'lock',
        title: 'Vault is locked',
        description: 'Sign in again to unlock encryption before uploading.',
        danger: true,
      })
      return
    }
    if (duplicates.length > 0) {
      setDedupWarnings((prev) => [...prev, ...duplicates])
      sayQuestionWaits()
    }

    // ─── Conflict detection ───────────────────────
    // Run whenever the vault is unlocked. buildNameToFileMap() only includes
    // files that have already decrypted names — files not yet decrypted are
    // simply absent from the map (treating them as non-conflicting is the
    // correct safe default; false conflicts are worse than missed conflicts here).
    if (isUnlocked) {
      const nameToFile = buildNameToFileMap()
      const conflicts: PendingConflictUpload['conflicts'] = []
      const autoVersioned: ResolvedUpload[] = []
      const nonConflicting: ResolvedUpload[] = []
      // For a file that gets a number: also no name of another file in this drop.
      const taken = takenNames(place)
      for (const f of cleared) taken.add(f.name.toLowerCase())

      for (const f of cleared) {
        const existing = nameToFile.get(f.name.toLowerCase())
        if (existing && isRequestUpload(existing)) {
          // What somebody sent in stays as it is: this is a file next to it.
          const finalName = getUniqueName(f.name, taken, new Set())
          taken.add(finalName.toLowerCase())
          nonConflicting.push({ file: f, place, finalName, conflictCreated: true })
        } else if (existing) {
          const existingName = externalDecryptedNames[existing.id] ?? f.name
          const replaces = listedVersion(existing, existingName)
          if (shouldAutoVersionUpload(existing, f)) {
            autoVersioned.push({ file: f, replaceFileId: existing.id, replaces, place })
          } else {
            conflicts.push({ newFile: f, existingFileId: existing.id, existingName, replaces, place })
          }
        } else {
          nonConflicting.push({ file: f, place })
        }
      }

      if (conflicts.length > 0) {
        // Pause only unresolved conflicts. Same-name, same-type changed files
        // are already resolved as version uploads.
        // An earlier selection can still be waiting for its answer: add to it.
        setPendingConflict((prev) => ({
          conflicts: [...(prev?.conflicts ?? []), ...conflicts],
          autoVersioned: [...(prev?.autoVersioned ?? []), ...autoVersioned],
          nonConflicting: [...(prev?.nonConflicting ?? []), ...nonConflicting],
        }))
        sayQuestionWaits()
        return
      }

      queueResolvedUploads([...nonConflicting, ...autoVersioned])
      return
    }

    // ─── Locked: no names to compare with ─────────
    queueResolvedUploads(cleared.map((f) => ({ file: f, place })))
  }

  /** The person opened another page while the files were checked: the question is on this one. */
  function sayQuestionWaits() {
    if (onScreenRef.current > 0) return
    showToast({ icon: 'upload', title: 'Not everything is uploaded yet', description: 'There is a question about your files. Open All files to answer it.' })
  }

  /** The answer to one duplicate-file question; the others keep waiting. */
  function handleDedupAnswer(warning: DedupWarning, upload: boolean) {
    setDedupWarnings((prev) => prev.filter((w) => w !== warning))
    if (!upload) return
    // Two files with one name can't be told apart later, so a taken name gets a number, as "Keep both" does.
    const { file, place } = warning
    const finalName = getUniqueName(file.name, takenNames(place), new Set())
    queueResolvedUploads([{ file, place, finalName, conflictCreated: finalName !== file.name }])
  }

  // ─── Conflict dialog resolution ──────────────────

  function handleConflictReplace() {
    if (!pendingConflict) return
    const { conflicts, autoVersioned, nonConflicting } = pendingConflict
    setPendingConflict(null)
    queueResolvedUploads([
      ...nonConflicting,
      ...autoVersioned,
      ...conflicts.map((c) => ({
        file: c.newFile,
        replaceFileId: c.existingFileId,
        replaces: c.replaces,
        place: c.place,
        // The file keeps the name it has.
        finalName: c.existingName,
      })),
    ])
  }

  function handleConflictKeepBoth() {
    if (!pendingConflict) return
    const { conflicts, autoVersioned, nonConflicting } = pendingConflict
    setPendingConflict(null)

    // The files can belong to folders that are not open now: each folder has its own taken names.
    const taken = new Map<string | undefined, Set<string>>()
    const takenIn = (place: UploadPlace) => {
      const names = taken.get(place.parentId) ?? takenNames(place)
      taken.set(place.parentId, names)
      return names
    }
    const sure = [...nonConflicting, ...autoVersioned]
    for (const r of sure) takenIn(r.place).add((r.finalName ?? r.file.name).toLowerCase())

    const resolved = [
      ...sure,
      ...conflicts.map((c) => {
        const names = takenIn(c.place).add(c.existingName.toLowerCase())
        const finalName = getUniqueName(c.newFile.name, names, new Set())
        names.add(finalName.toLowerCase())
        return { file: c.newFile, finalName, conflictCreated: true, place: c.place }
      }),
    ]
    queueResolvedUploads(resolved)
  }

  function handleConflictCancel() {
    setPendingConflict(null)
  }

  /** One upload of a selection is over; the last one says what arrived. */
  function endBatch(uploadId: string, name: string | null) {
    const names = batches.current.settle(uploadId, name)
    if (names && names.length > 0) {
      showToast({ icon: 'check', title: 'Uploaded', description: names.length === 1 ? names[0] : `${names.length} files` })
    }
  }

  /** The file to replace is no longer the one the person saw: nothing is sent, they choose again. */
  function askAboutReplacing(uploadId: string, upload: FileUpload, fileId: string, current: ReplacedVersion) {
    uploadAbortRef.current.delete(uploadId)
    uploadFilesRef.current.delete(uploadId)
    quotaLedgerRef.current.release(uploadId)
    releaseFailed(uploadId)
    setUploads((prev) => settleUpload(prev, uploadId, 'gone'))
    endBatch(uploadId, null)
    const { file, parentId, path, anchor, names } = upload
    const conflict = {
      newFile: file,
      existingFileId: fileId,
      existingName: current.name ?? file.name,
      place: { parentId, path, anchor, names },
      replaces: current,
    }
    setPendingConflict((prev) => prev
      ? { ...prev, conflicts: [...prev.conflicts, conflict] }
      : { conflicts: [conflict], autoVersioned: [], nonConflicting: [] })
    const choose = onScreenRef.current > 0 ? 'Choose what to do.' : 'Open All files to choose what to do.'
    showToast({
      icon: 'upload',
      title: 'Not uploaded yet',
      description: upload.replaces
        ? `${file.name} was changed or renamed in the meantime. ${choose}`
        : `${file.name} may have been changed since this upload was paused. ${choose}`,
    })
  }

  /**
   * Upload a single file.
   *
   * @param upload.replaceFileId  When set (Replace mode), uses the EXISTING file's ID
   *   so the server creates a new version of that file. The key is derived from
   *   this ID — same key as the original, so old versions remain decryptable.
   *   When undefined (normal / Keep-both mode), generates a fresh UUID.
   *
   * A retry first settles the attempt before it (`upload.sent`): what arrived
   * after all is not sent again, and what was half-sent is ended. A resumed
   * upload is such a retry too.
   */
  async function doEncryptedUpload(uploadId: string, upload: FileUpload) {
    const { file, replaceFileId, conflictCreated, parentId, path, anchor } = upload
    if (!isUnlocked || !cryptoReady) {
      showToast({
        icon: 'lock',
        title: 'Vault is locked',
        description: 'Sign in again to unlock encryption before uploading.',
        danger: true,
      })
      setUploads((prev) => settleUpload(prev, uploadId, 'gone'))
      uploadFilesRef.current.delete(uploadId)
      releaseFailed(uploadId)
      // Never started — nothing to hold reserved (task 1544 finding 2a).
      quotaLedgerRef.current.release(uploadId)
      endBatch(uploadId, null)
      return
    }

    const abortController = new AbortController()
    uploadAbortRef.current.set(uploadId, abortController)
    // The account changed meanwhile: its cards are gone, so nothing more is sent, listed or said.
    // A cancel also takes the card away, and ends in its own branch below.
    const accountChanged = () => !abortController.signal.aborted && uploadFilesRef.current.get(uploadId) !== upload

    try {
      // Replace mode uses the existing file's ID for versioning; a create
      // proposes the id core minted for it (L13), never a JS-made one. Inside
      // the try: a failure here must show as failed, not stay "Queued".
      const landed = upload.sent && !replaceFileId ? await newFileThatLanded(upload.sent) : null
      if (accountChanged()) {
        batches.current.settle(uploadId, null)
        return
      }
      // The earlier attempt is settled: from here this attempt holds its own file.
      if (!replaceFileId) releaseFailed(uploadId)
      const identity = replaceFileId || landed ? null : await mintUploadIdentity(getMasterKey(), upload.memberUpload ? 'foreign' : 'owner')
      const fileId = replaceFileId ?? landed?.id ?? identity!.idText
      const fileKey = identity?.fileKey ?? await (replaceFileId ? replacedFileKey(replaceFileId) : getFileKey(fileId))
      // A member's file goes up with its key wrapped for the folder's owner and members (F7).
      const parent = upload.memberUpload && !landed ? await resolveParentUploadContext(parentId, getMasterKey()) : null
      if (parent?.kind === 'own') throw new Error('This folder is no longer shared with you.')
      let arrived = landed !== null
      // Which version of the file the one that arrived is: the first of a new file.
      let arrivedVersion: number | undefined = arrived ? 1 : undefined
      let replaceOf: { nameEncrypted: string } | undefined
      let baseVersionNumber: number | undefined
      if (replaceFileId) {
        if (upload.sent) await endSentUpload(upload.sent)
        releaseFailed(uploadId)
        const { row, current, versionIds } = await readReplacedFile(replaceFileId, fileKey)
        if (accountChanged()) {
          batches.current.settle(uploadId, null)
          return
        }
        const sentVersion = upload.sent?.versionId
        if (sentVersion && (sentVersion === current.versionId || versionIds.has(sentVersion))) {
          arrived = true
          arrivedVersion = sentVersion === current.versionId ? current.versionNumber : undefined
        } else {
          abortController.signal.throwIfAborted()
          // A paused upload from before it kept what it replaces always asks.
          if (upload.replaces ? replacedVersionChanged(upload.replaces, current) : upload.resumed) {
            // Picked up from another folder: "Keep both" needs the names that are taken there.
            if (upload.path === null) {
              upload.names = await namesIn(parentId).catch(() => upload.names)
              abortController.signal.throwIfAborted()
              if (accountChanged()) {
                batches.current.settle(uploadId, null)
                return
              }
            }
            askAboutReplacing(uploadId, upload, replaceFileId, current)
            return
          }
          upload.replaces = current
          // SF-0002 review: the row may be read-only from its CONTENT alone; a
          // version gate needs chunk 0 checked, not only a mark set on open.
          await assertCurrentVersionWritable(row, getMasterKey(), {
            viewerId: getResidentUserId(),
            signal: abortController.signal,
          })
          // The existing file's current name, whose recorded pin decides the
          // format of the new version (task 1943); a new file has none.
          replaceOf = { nameEncrypted: row.name_encrypted }
          baseVersionNumber = current.versionNumber
        }
      }
      let uploadStartedAt: number | undefined
      if (identity) upload.sent = { fileId, isNew: true }
      if (arrived) await uploadThumbnails(fileId, file, fileKey, arrivedVersion)
      else await encryptedUpload(file, fileId, fileKey, getMasterKey(), parentId, (p) => {
        if (p.stage === 'Uploading' && !uploadStartedAt) {
          uploadStartedAt = Date.now()
        }
        progress.push(uploadId, {
          stage: p.stage,
          progress: p.progress,
          bytesUploaded: p.bytesUploaded,
          uploadedChunks: p.uploadedChunks,
          totalChunks: p.totalChunks,
          chunkSizeBytes: p.chunkSizeBytes,
          storageRegion: p.region,
          storageCountry: p.country ?? undefined,
          startedAt: uploadStartedAt,
          waiting: p.waiting,
        })
      }, undefined, parent?.context, abortController.signal, {
        conflictCreated,
        replaceOf,
        baseVersionNumber,
        replaces: upload.replaces,
        newItemId: identity ? { idText: identity.idText, tag: identity.tag } : undefined,
        patient: true,
        onSession: (session) => {
          upload.sent = { fileId, isNew: !replaceFileId, ...session }
          void dropEndedPaused()
        },
      })
      if (accountChanged()) {
        batches.current.settle(uploadId, null)
        return
      }
      // L15 (2275): publish only from an anchored call site — this tab's click
      // trail at the drop must lead to the destination; otherwise nothing is sent
      // and nothing is queued (the item stays owner-only). Only an anchored
      // create whose destination is not yet proven is deferred.
      if (!replaceFileId && parentId && !upload.memberUpload) {
        await publishForMembers({
          parentId,
          fileId,
          keys: async () => ({ masterKey: getMasterKey(), fileKey }),
          anchor,
          say: showToast,
        })
        if (accountChanged()) {
          batches.current.settle(uploadId, null)
          return
        }
      }

      if (path !== null) indexFile(fileId, {
        name: file.name,
        path,
        type: file.type || 'application/octet-stream',
        size: file.size,
        parent: parentId ?? null,
        starred: false,
        created: new Date().toISOString(),
        modified: new Date().toISOString(),
        tags: [],
      })

      // What still waits to be shown is older than the file that arrived.
      progress.drop(uploadId)
      setUploads((prev) => settleUpload(prev, uploadId, 'arrived'))
      uploadAbortRef.current.delete(uploadId)
      uploadFilesRef.current.delete(uploadId)
      // Settled successfully — the refresh below will make storageUsage
      // reflect this for real; drop the reservation that stood in for it
      // until now (task 1544 finding 2a).
      quotaLedgerRef.current.release(uploadId)
      releaseFailed(uploadId)
      keepPaused((u) => u.fileId !== fileId)
      endBatch(uploadId, file.name)
      // Notify sidebar badge that a file was uploaded
      window.dispatchEvent(new CustomEvent('beebeeb:file-uploaded'))
      // For the duplicate question of this session; kept per account, and only while it is open.
      const uploader = getResidentUserId()
      if (uploader) rememberUpload(uploader, file)
      refreshSoon()
      // Mark as recently uploaded for glow animation
      setRecentlyUploaded((prev) => new Set(prev).add(fileId))
      setTimeout(() => {
        setRecentlyUploaded((prev) => {
          const next = new Set(prev)
          next.delete(fileId)
          return next
        })
      }, 1200)
    } catch (err) {
      progress.drop(uploadId)
      uploadAbortRef.current.delete(uploadId)
      // Failed or cancelled — nothing changed server-side, so this
      // reservation must not linger and permanently overcount a future
      // queueResolvedUploads call (task 1544 finding 2a). Covers both
      // branches below.
      quotaLedgerRef.current.release(uploadId)
      const cancelled = abortController.signal.aborted
      if (cancelled || (err instanceof DOMException && err.name === 'AbortError')) {
        // Cancelled by user — silently remove from list, drop the cached File
        setUploads((prev) => settleUpload(prev, uploadId, 'gone'))
        uploadFilesRef.current.delete(uploadId)
        endBatch(uploadId, null)
        if (cancelled && upload.sent) {
          // The upload has settled, so what it left on the server can go.
          await forgetSentUpload(upload.sent)
          fetchFiles()
        }
        releaseFailed(uploadId)
        return
      }
      if (accountChanged()) {
        batches.current.settle(uploadId, null)
        return
      }
      holdFailed(uploadId, upload.sent ? [upload.sent.fileId] : [])
      const errorMessage = userFriendlyError(err)
      // Task 1037 — 409 plan_required / account_lapsed get the plan notice
      // (and the chooser for plan_required), not a generic "Upload failed".
      if (!handlePlanError(err)) {
        const onScreen = onScreenRef.current > 0
        const count = failedCount()
        showToast({
          icon: 'upload',
          ...(onScreen || count === 1
            ? { title: 'Upload failed', description: `${file.name}: ${errorMessage}` }
            : { title: `${count} uploads failed`, description: 'Open All files to try again.' }),
          danger: true,
          key: UPLOAD_FAILED_KEY,
          // On screen the card keeps saying it.
          fades: onScreen,
        })
      }
      // Mark the card as Error so the user sees it failed and can hit Retry.
      // Keep the upload in uploadFilesRef so handleRetryUpload can run it again
      // as it was, without the user re-picking the file.
      setUploads((prev) =>
        prev.map((u) =>
          u.id === uploadId
            ? { ...u, stage: 'Error' as const, progress: 0, errorMessage, waiting: false }
            : u,
        ),
      )
      endBatch(uploadId, null)
    }
  }

  function handleRetryUpload(uploadId: string) {
    if (blockUpload()) return
    const upload = uploadFilesRef.current.get(uploadId)
    if (!upload) {
      // Cached File was lost (e.g. page reload between failure and retry click).
      // Just drop the stale card — the user will need to re-pick the file.
      releaseFailed(uploadId)
      setUploads((prev) => settleUpload(prev, uploadId, 'gone'))
      endBatch(uploadId, null)
      return
    }
    // Reset the card to Queued so the existing UI re-engages (prevents a flash
    // of "Uploaded 0%" if doEncryptedUpload's progress callback hasn't fired
    // yet by the time the user looks at the card).
    setUploads((prev) =>
      prev.map((u) =>
        u.id === uploadId
          ? {
              ...u,
              stage: 'Queued' as const,
              progress: 0,
              bytesUploaded: undefined,
              startedAt: undefined,
              errorMessage: undefined,
              waiting: false,
            }
          : u,
      ),
    )
    batches.current.begin([uploadId])
    if (upload.kind === 'folder') void runFolderUpload(uploadId, upload)
    else void doEncryptedUpload(uploadId, upload)
  }

  async function handleFolderFilesSelected(folderFiles: FolderFile[], unreadable: string[] = [], emptyFolders: string[] = []) {
    if ((folderFiles.length > 0 || emptyFolders.length > 0) && blockUpload()) return
    if (!isUnlocked || !cryptoReady) {
      showToast({
        icon: 'lock',
        title: 'Vault is locked',
        description: 'Sign in again to unlock encryption before uploading.',
        danger: true,
      })
      return
    }

    if (folderFiles.length === 0 && emptyFolders.length === 0) {
      if (unreadable.length === 0) {
        showToast({ icon: 'upload', title: 'Nothing to upload', description: 'This folder has no files.' })
      } else {
        showFolderToast(unreadable[0].split('/')[0], [], [], unreadable)
      }
      return
    }

    // ─── Quota check ──────────────────────────────
    // Unlike handleFilesSelected, a folder upload never resolves to a
    // version-replace: every folder and file below gets a fresh UUID (see
    // the creation loop below), so there is no existing file to credit
    // back — a raw totalSize > remaining comparison is correct here (task
    // 1544 finding 1 only applies to handleFilesSelected's conflict/
    // auto-version path).
    const remaining = getRemainingBytes(storageUsage?.used_bytes, storageUsage?.plan_limit_bytes)
    if (remaining !== null) {
      const totalSize = folderFiles.reduce((sum, ff) => sum + ff.file.size, 0)
      if (quotaLedgerRef.current.wouldExceed([{ sizeBytes: totalSize }], remaining)) {
        const effectiveRemaining = Math.max(0, remaining - quotaLedgerRef.current.reservedBytes)
        const trialNotice = trialCapShortfallNotice(noCardTrial, totalSize, effectiveRemaining, 'folder')
        showToast(
          trialNotice
            ? { icon: 'shield', ...trialNotice, danger: true }
            : {
                icon: 'shield',
                title: 'Not enough storage',
                description: `This folder needs ${formatBytes(totalSize)} but you only have ${formatBytes(effectiveRemaining)} remaining.`,
                href: '/billing',
                danger: true,
              },
        )
        return
      }
    }

    const place = currentPlace()
    const { path } = place
    const upload: FolderUpload = {
      kind: 'folder',
      rootName: (folderFiles[0]?.relativePath ?? emptyFolders[0]).split('/')[0],
      files: folderFiles,
      arrived: [],
      unreadable,
      emptyFolders,
      sent: new Map(),
      folders: createImportFolderTree(() => getMasterKey(), {
        rootParentId: place.parentId,
        anchor: place.anchor,
        say: showToast,
        sealName: encryptFileMetadata,
        onFolderCreated: (folder) => {
          indexFile(folder.id, {
            name: folder.name,
            path: indexPath(path, folder.path.split('/').slice(1, -1).join('/')),
            type: 'folder',
            size: 0,
            parent: folder.parentId ?? null,
            starred: false,
            created: new Date().toISOString(),
            modified: new Date().toISOString(),
            tags: [],
          })
        },
      }),
      ...place,
    }
    const uploadId = `folder-upload-${Date.now()}`
    uploadFilesRef.current.set(uploadId, upload)
    await runFolderUpload(uploadId, upload)
  }

  /** The search-index path of `folderPath` ("" for none) inside `path`. */
  function indexPath(path: string, folderPath: string): string {
    if (!folderPath) return path
    return path === '/' ? `/${folderPath}` : `${path}/${folderPath}`
  }

  /**
   * About the whole folder, also after a retry that sent only a part of it.
   * `failed` names files and empty folders by their path.
   */
  function showFolderToast(
    rootName: string,
    arrived: FolderFile[],
    failed: BulkFailure[],
    unreadable: string[],
  ) {
    const count = arrived.length
    // What failed is on the card. An unreadable file is on no card: this message
    // is the only place that names it, so it stays until the person closes it.
    const onCard = failed.length > 0 && unreadable.length === 0
    const toast = bulkToast<string>(
      {
        done: arrived.map((ff) => ff.relativePath),
        failed: [
          ...failed,
          ...unreadable.map((path) => ({ item: path, reason: UNREADABLE_FILE })),
        ],
      },
      {
        icon: 'check',
        all: {
          title: 'Folder uploaded',
          description: count > 0 ? `${rootName}/ -- ${count} file${count !== 1 ? 's' : ''}` : `${rootName}/`,
        },
        none: 'Folder upload failed',
        did: 'uploaded',
        nameOf: (path) => path.split('/').pop(),
      },
    )
    showToast(onCard ? { ...toast, key: UPLOAD_FAILED_KEY, fades: onScreenRef.current > 0 } : toast)
  }

  /**
   * Sends a folder's files, a few at once. A file that fails does not stop the
   * others; what failed stays on the card, and Retry sends only that, into the
   * folders that were already made. Folders with nothing in them come after the files.
   */
  async function runFolderUpload(uploadId: string, upload: FolderUpload) {
    const { rootName, files: batch, folders, arrived, unreadable } = upload
    const total = batch.length
    const abortController = new AbortController()
    uploadAbortRef.current.set(uploadId, abortController)
    folders.retryStopped()

    const card: UploadItem = {
      id: uploadId,
      name: total > 0 ? `${rootName}/ (${total} file${total !== 1 ? 's' : ''})` : `${rootName}/`,
      size: batch.reduce((sum, ff) => sum + ff.file.size, 0),
      progress: 0,
      stage: 'Encrypting',
    }
    setUploads((prev) => (prev.some((u) => u.id === uploadId)
      ? prev.map((u) => (u.id === uploadId ? card : u))
      : [...prev, card]))
    quotaLedgerRef.current.reserve(uploadId, { sizeBytes: card.size })

    try {
    // How far the files are that are being sent now, and what all of them add up to.
    const sending = new Map<FolderFile, { percent: number; sent: number; of: number }>()
    // The files being sent whose request waits for the connection.
    const waiting = new Set<FolderFile>()
    const sum = { percent: 0, sent: 0, of: 0 }
    // What the card says of the whole folder; it never goes back to the step of a next file.
    const shown: Partial<UploadItem> = {}
    const showProgress = (ff: FolderFile, p: UploadProgress) => {
      const was = sending.get(ff) ?? { percent: 0, sent: 0, of: 0 }
      const now = { percent: p.progress, sent: p.uploadedChunks ?? was.sent, of: p.totalChunks ?? was.of }
      sending.set(ff, now)
      if (p.waiting) waiting.add(ff)
      else waiting.delete(ff)
      sum.percent += now.percent - was.percent
      sum.sent += now.sent - was.sent
      sum.of += now.of - was.of
      if (shown.stage !== 'Uploading') shown.stage = p.stage === 'Done' ? 'Uploading' : p.stage
      shown.chunkSizeBytes = p.chunkSizeBytes ?? shown.chunkSizeBytes
      shown.storageRegion = p.region ?? shown.storageRegion
      shown.storageCountry = p.country ?? shown.storageCountry
      // The folder waits only when every file that is being sent waits.
      shown.waiting = sending.size > 0 && [...sending.keys()].every((k) => waiting.has(k))
      progress.push(uploadId, {
        ...shown,
        progress: Math.round(sum.percent / total),
        uploadedChunks: sum.sent,
        totalChunks: sum.of || undefined,
      })
    }
    // The account cannot upload at all: the rest is not tried, and the notice was shown.
    let refusal: unknown = null
    // The account changed meanwhile: its cards are gone, so nothing more is sent, listed or said.
    const accountChanged = () => !abortController.signal.aborted && uploadFilesRef.current.get(uploadId) !== upload
    // Not cancelled, and still the same account: only then another file or folder is tried.
    const goesOn = () => !abortController.signal.aborted && !accountChanged()

    const { done, failed } = await runEach(batch, async (ff) => {
      abortController.signal.throwIfAborted()
      if (refusal) throw refusal
      if (accountChanged()) throw new Error('This upload belongs to another account.')
      try {
        await uploadFolderFile(upload, ff, abortController.signal, accountChanged, (p) => showProgress(ff, p))
      } catch (err) {
        // Said once, also when several files are refused at the same moment.
        if (!refusal && goesOn() && handlePlanError(err)) refusal = err
        throw err
      } finally {
        // One that failed counts as done too.
        sum.percent += 100 - (sending.get(ff)?.percent ?? 0)
        sending.delete(ff)
        waiting.delete(ff)
      }
    }, UPLOADS_AT_ONCE)
    progress.drop(uploadId)

    // What is made leaves the list; what fails, or was not reached, stays for a Retry.
    const failedFolders: BulkFailure[] = []
    for (const folderPath of [...upload.emptyFolders]) {
      if (!goesOn()) break
      if (refusal) {
        failedFolders.push({ item: folderPath, error: refusal })
        continue
      }
      try {
        await folders.ensure(folderPath)
        upload.emptyFolders = upload.emptyFolders.filter((path) => path !== folderPath)
      } catch (err) {
        if (goesOn() && handlePlanError(err)) refusal = err
        failedFolders.push({ item: folderPath, error: err })
      }
    }

    uploadAbortRef.current.delete(uploadId)
    if (accountChanged()) return
    arrived.push(...done)
    if (done.length > 0) {
      // Notify sidebar badge that files were uploaded
      window.dispatchEvent(new CustomEvent('beebeeb:file-uploaded', { detail: { count: done.length } }))
      refreshDriveUsage()
    }
    // Also when no file arrived: folders may have been made.
    fetchFiles()

    const complete = failed.length === 0 && upload.emptyFolders.length === 0
    if (complete || abortController.signal.aborted) {
      setUploads((prev) => settleUpload(prev, uploadId, 'gone'))
      uploadFilesRef.current.delete(uploadId)
    } else {
      upload.files = failed.map((f) => f.item)
      holdFailed(uploadId, attemptsOf(upload).map((s) => s.fileId))
      const errorMessage = `Not uploaded: ${listNames([
        ...failed.map((f) => f.item.file.name),
        ...failedFolders.map((f) => f.item.split('/').pop()),
      ])}`
      setUploads((prev) =>
        prev.map((u) => (u.id === uploadId ? { ...u, stage: 'Error' as const, progress: 0, errorMessage, waiting: false } : u)),
      )
    }

    if (abortController.signal.aborted) {
      // The uploads have settled, so what they left on the server can go.
      await Promise.all(attemptsOf(upload).map(forgetSentUpload))
      fetchFiles()
    }
    if (complete || abortController.signal.aborted) releaseFailed(uploadId)

    if (!complete && abortController.signal.aborted) {
      if (arrived.length > 0) {
        const all = arrived.length + failed.length + unreadable.length
        const unread = unreadable.length > 0
          ? ` ${UNREADABLE_FILE.slice(0, -1)}: ${listNames(unreadable.map((path) => path.split('/').pop()))}.`
          : ''
        showToast({ icon: 'upload', title: 'Folder upload cancelled', description: `${arrived.length} of ${all} files were uploaded.${unread}` })
      }
      return
    }
    if (refusal && done.length === 0) return
    showFolderToast(
      rootName,
      arrived,
      [...failed.map((f) => ({ ...f, item: f.item.relativePath })), ...failedFolders],
      unreadable,
    )
    } finally {
      quotaLedgerRef.current.release(uploadId)
      batches.current.settle(uploadId, null)
    }
  }

  async function uploadFolderFile(
    upload: FolderUpload,
    ff: FolderFile,
    signal: AbortSignal,
    accountChanged: () => boolean,
    onProgress: NonNullable<Parameters<typeof encryptedUpload>[5]>,
  ): Promise<void> {
    const folderPath = ff.relativePath.split('/').slice(0, -1).join('/')
    const parentId = await upload.folders.ensure(folderPath)

    // A retry: the file may have arrived after all, with only the answer lost.
    const before = upload.sent.get(ff)
    let fileId = before ? (await newFileThatLanded(before))?.id : undefined
    if (accountChanged()) return
    if (fileId) {
      await uploadThumbnails(fileId, ff.file, await getFileKey(fileId), 1)
    } else {
      const newItemId = await ownedItem.mint(getMasterKey(), 'owner')
      fileId = newItemId.idText
      const sent: SentUpload = { fileId, isNew: true }
      upload.sent.set(ff, sent)
      await encryptedUpload(
        ff.file, fileId, await getFileKey(fileId), getMasterKey(), parentId, onProgress, undefined, undefined, signal,
        { newItemId, patient: true, onSession: (session) => { Object.assign(sent, { versionId: undefined }, session); void dropEndedPaused() } },
      )
    }
    upload.sent.delete(ff)
    if (accountChanged()) return
    if (parentId) {
      // The file is in; what goes wrong here must not send it again.
      const id = fileId
      await publishForMembers({
        parentId,
        fileId: id,
        keys: async () => ({ masterKey: getMasterKey(), fileKey: await getFileKey(id) }),
        anchor: upload.anchor,
        say: showToast,
      })
      if (accountChanged()) return
    }
    indexFile(fileId, {
      name: ff.file.name,
      path: indexPath(upload.path, folderPath),
      type: ff.file.type || 'application/octet-stream',
      size: ff.file.size,
      parent: parentId ?? null,
      starred: false,
      created: new Date().toISOString(),
      modified: new Date().toISOString(),
      tags: [],
    })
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
      console.error('Download failed:', err)
      showToast({
        icon: 'download',
        title: 'Download failed',
        description: userFriendlyError(err),
        danger: true,
      })
    }
  }

  return {
    handleResumeFile,
    browseResume,
    HiddenResumeInput,
    handleFilesSelected,
    handleFolderFilesSelected,
    handleRetryUpload,
    handleConflictReplace,
    handleConflictKeepBoth,
    handleConflictCancel,
    handleDedupAnswer,
    handleFileDownload,
  }
}
