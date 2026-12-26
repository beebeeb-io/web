// The drive's upload queue, conflict resolution, and progress.
import { useEffect, type Dispatch, type MutableRefObject, type SetStateAction } from 'react'
import { mintUploadIdentity } from '../../lib/upload-identity'
import { ownedItem } from '../../lib/owned-item'
import { useToast } from '../../components/toast'
import { useBrowseFiles, type FolderFile } from '../../components/upload-zone'
import type { UploadItem } from '../../components/upload-progress'
import { ApiError, getFile, listAllFiles, type DriveFile, type StorageUsage } from '../../lib/api'
import { contentKeyBytes, isRequestContentSource } from '../../lib/request-row'
import type { DedupWarning } from './drive-banners'
import type { useKeys } from '../../lib/key-context'
import type { useSearchIndex } from '../../hooks/use-search-index'
import type { useDriveData } from '../../lib/drive-data-context'
import type { usePlanBlock } from '../../hooks/use-plan-block'
import type { useOnboarding } from '../../lib/onboarding-context'
import type { UploadQuotaLedger, QuotaCheckItem } from '../../lib/upload-quota'
import type { StoredRow, UploadState } from '../../lib/upload-resume'
import { computeFingerprint, findByFingerprint, getActiveUploads, pausedRowCheckFailedMessage, PausedVersionRefusedError, removeUploadState } from '../../lib/upload-resume'
import { holdUpload, runningUploads } from '../../lib/running-uploads'
import { hashFile, checkDuplicate, recordUpload } from '../../lib/upload-dedup'
import { encryptedUpload, uploadThumbnails } from '../../lib/encrypted-upload'
import { encryptedDownload } from '../../lib/encrypted-download'
import { publishForMembers } from '../../lib/owner-upload-key'
import { dropAnchor, type DropAnchor } from '../../lib/publish-anchor'
import { createImportFolderTree } from '../../lib/import-folders'
import { listNames, runEach, UNREADABLE_FILE, type BulkOutcome } from '../../lib/bulk-outcome'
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

export function useDriveUploads(params: DriveUploadsParams) {
  const {
    keys,
    search,
    driveData,
    files,
    setUploads,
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
  const { showToast } = useToast()
  useEffect(() => {
    onScreenRef.current++
    return () => { onScreenRef.current-- }
  }, [onScreenRef])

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
    const kept = await getActiveUploads(getResidentUserId()).catch(() => null)
    if (kept) setPausedUploads((prev) => prev.filter((u) => kept.some((k) => k.fileId === u.fileId)))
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
        })
        continue
      }

      setPausedUploads((prev) => prev.filter((u) => u.fileId !== match.fileId))
      // Another tab can have picked it up after the banner was drawn.
      if ((await runningUploads()).has(match.fileId)) {
        showToast({ icon: 'upload', title: 'Already uploading', description: `${match.fileName} is still being uploaded.` })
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
    // Only a new version records whose pin it holds (upload-resume.ts).
    const isVersion = record.replace_pin !== undefined && record.replace_pin_file_id === record.fileId
    const putBack = (description: string) => {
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

    const newUploads: UploadItem[] = resolved.map((r, i) => ({
      id: `upload-${Date.now()}-${i}`,
      name: r.finalName ?? r.file.name,
      size: r.file.size,
      progress: 0,
      stage: 'Queued' as const,
    }))
    setUploads((prev) => [...prev, ...newUploads])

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
    // Hash each file with SHA-256 and check against files already uploaded
    // this session. Only a duplicate waits for an answer; the rest goes on.
    // Hashing takes a while and another folder can be opened meanwhile, so
    // everything below keeps the place of the drop.
    const place = currentPlace()
    const folderName = breadcrumbs[breadcrumbs.length - 1]?.name ?? 'All files'
    const owner = getResidentUserId()
    const cleared: File[] = []
    const duplicates: DedupWarning[] = []
    setChecking((n) => n + selectedFiles.length)
    for (const f of selectedFiles) {
      // No check when hashing fails (memory, permissions) or the file exceeds
      // DEDUP_HASH_MAX_BYTES (null): never buffer a huge file whole (task 1544
      // finding 4).
      const hash = await hashFile(f).catch(() => null)
      const existing = hash === null ? null : checkDuplicate(`${owner}:${hash}`)
      if (existing) duplicates.push({ file: f, existingName: existing.name, place, folderName })
      else cleared.push(f)
      setChecking((n) => n - 1)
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

      for (const f of cleared) {
        const existing = nameToFile.get(f.name.toLowerCase())
        if (existing) {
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

      if (autoVersioned.length > 0) {
        queueResolvedUploads([...nonConflicting, ...autoVersioned])
        return
      }
    }

    // ─── No conflicts — queue immediately ─────────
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
    for (const r of sure) takenIn(r.place).add(r.file.name.toLowerCase())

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

  /** The file to replace is no longer the one the person saw: nothing is sent, they choose again. */
  function askAboutReplacing(uploadId: string, upload: FileUpload, fileId: string, current: ReplacedVersion) {
    uploadAbortRef.current.delete(uploadId)
    uploadFilesRef.current.delete(uploadId)
    quotaLedgerRef.current.release(uploadId)
    setUploads((prev) => prev.filter((u) => u.id !== uploadId))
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
      setUploads((prev) => prev.filter((u) => u.id !== uploadId))
      uploadFilesRef.current.delete(uploadId)
      // Never started — nothing to hold reserved (task 1544 finding 2a).
      quotaLedgerRef.current.release(uploadId)
      return
    }

    const abortController = new AbortController()
    uploadAbortRef.current.set(uploadId, abortController)

    try {
      // Replace mode uses the existing file's ID for versioning; a create
      // proposes the id core minted for it (L13), never a JS-made one. Inside
      // the try: a failure here must show as failed, not stay "Queued".
      const landed = upload.sent && !replaceFileId ? await newFileThatLanded(upload.sent) : null
      const identity = replaceFileId || landed ? null : await mintUploadIdentity(getMasterKey(), upload.memberUpload ? 'foreign' : 'owner')
      const fileId = replaceFileId ?? landed?.id ?? identity!.idText
      const fileKey = identity?.fileKey ?? await (replaceFileId ? replacedFileKey(replaceFileId) : getFileKey(fileId))
      // A member's file goes up with its key wrapped for the folder's owner and members (F7).
      const parent = upload.memberUpload && !landed ? await resolveParentUploadContext(parentId, getMasterKey()) : null
      if (parent?.kind === 'own') throw new Error('This folder is no longer shared with you.')
      let arrived = landed !== null
      let replaceOf: { nameEncrypted: string } | undefined
      let baseVersionNumber: number | undefined
      if (replaceFileId) {
        if (upload.sent) await endSentUpload(upload.sent)
        const { row, current, versionIds } = await readReplacedFile(replaceFileId, fileKey)
        const sentVersion = upload.sent?.versionId
        if (sentVersion && (sentVersion === current.versionId || versionIds.has(sentVersion))) {
          arrived = true
        } else {
          abortController.signal.throwIfAborted()
          // A paused upload from before it kept what it replaces always asks.
          if (upload.replaces ? replacedVersionChanged(upload.replaces, current) : upload.resumed) {
            // Picked up from another folder: "Keep both" needs the names that are taken there.
            if (upload.path === null) {
              upload.names = await namesIn(parentId).catch(() => upload.names)
              abortController.signal.throwIfAborted()
              // The account changed meanwhile: its uploads are gone, and so is this question.
              if (uploadAbortRef.current.get(uploadId) !== abortController) return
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
      if (arrived) await uploadThumbnails(fileId, file, fileKey)
      else await encryptedUpload(file, fileId, fileKey, getMasterKey(), parentId, (p) => {
        if (p.stage === 'Uploading' && !uploadStartedAt) {
          uploadStartedAt = Date.now()
        }
        setUploads((prev) =>
          prev.map((u) =>
            u.id === uploadId
              ? {
                  ...u,
                  stage: p.stage,
                  progress: p.progress,
                  bytesUploaded: p.bytesUploaded,
                  uploadedChunks: p.uploadedChunks,
                  totalChunks: p.totalChunks,
                  chunkSizeBytes: p.chunkSizeBytes,
                  storageRegion: p.region,
                  storageCountry: p.country ?? undefined,
                  startedAt: uploadStartedAt,
                }
              : u,
          ),
        )
      }, undefined, parent?.context, abortController.signal, {
        conflictCreated,
        replaceOf,
        baseVersionNumber,
        replaces: upload.replaces,
        newItemId: identity ? { idText: identity.idText, tag: identity.tag } : undefined,
        onSession: (session) => {
          upload.sent = { fileId, isNew: !replaceFileId, ...session }
          void dropEndedPaused()
        },
      })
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

      setUploads((prev) => prev.filter((u) => u.id !== uploadId))
      uploadAbortRef.current.delete(uploadId)
      uploadFilesRef.current.delete(uploadId)
      // Settled successfully — the refreshDriveUsage()/fetchFiles() calls
      // below will make storageUsage reflect this for real; drop the
      // reservation that stood in for it until now (task 1544 finding 2a).
      quotaLedgerRef.current.release(uploadId)
      setPausedUploads((prev) => prev.filter((u) => u.fileId !== fileId))
      showToast({ icon: 'check', title: 'Uploaded', description: file.name })
      // Notify sidebar badge that a file was uploaded
      window.dispatchEvent(new CustomEvent('beebeeb:file-uploaded'))
      // Record hash for duplicate detection in this session (fire-and-forget).
      // hashFile returns null for files over DEDUP_HASH_MAX_BYTES — nothing
      // to record in that case (task 1544 finding 4).
      // Kept per account, so the name is only shown to the one who uploaded it.
      const account = getResidentUserId()
      hashFile(file)
        .then((hash) => {
          if (hash !== null) recordUpload(`${account}:${hash}`, file.name)
        })
        .catch(() => {})
      // Refresh storage usage so quota warning updates
      refreshDriveUsage()
      // Advance onboarding state (first_upload_done might now be true)
      void refreshOnboarding()
      // Mark as recently uploaded for glow animation
      setRecentlyUploaded((prev) => new Set(prev).add(fileId))
      setTimeout(() => {
        setRecentlyUploaded((prev) => {
          const next = new Set(prev)
          next.delete(fileId)
          return next
        })
      }, 1200)
      fetchFiles()
    } catch (err) {
      uploadAbortRef.current.delete(uploadId)
      // Failed or cancelled — nothing changed server-side, so this
      // reservation must not linger and permanently overcount a future
      // queueResolvedUploads call (task 1544 finding 2a). Covers both
      // branches below.
      quotaLedgerRef.current.release(uploadId)
      const cancelled = abortController.signal.aborted
      if (cancelled || (err instanceof DOMException && err.name === 'AbortError')) {
        // Cancelled by user — silently remove from list, drop the cached File
        setUploads((prev) => prev.filter((u) => u.id !== uploadId))
        uploadFilesRef.current.delete(uploadId)
        if (cancelled && upload.sent) {
          // The upload has settled, so what it left on the server can go.
          await forgetSentUpload(upload.sent)
          fetchFiles()
        }
        return
      }
      const errorMessage = userFriendlyError(err)
      // Task 1037 — 409 plan_required / account_lapsed get the plan notice
      // (and the chooser for plan_required), not a generic "Upload failed".
      if (!handlePlanError(err)) {
        showToast({
          icon: 'upload',
          title: 'Upload failed',
          description: errorMessage,
          danger: true,
        })
      }
      // Mark the card as Error so the user sees it failed and can hit Retry.
      // Keep the upload in uploadFilesRef so handleRetryUpload can run it again
      // as it was, without the user re-picking the file.
      setUploads((prev) =>
        prev.map((u) =>
          u.id === uploadId
            ? { ...u, stage: 'Error' as const, progress: 0, errorMessage }
            : u,
        ),
      )
    }
  }

  function handleRetryUpload(uploadId: string) {
    if (blockUpload()) return
    const upload = uploadFilesRef.current.get(uploadId)
    if (!upload) {
      // Cached File was lost (e.g. page reload between failure and retry click).
      // Just drop the stale card — the user will need to re-pick the file.
      setUploads((prev) => prev.filter((u) => u.id !== uploadId))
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
            }
          : u,
      ),
    )
    if (upload.kind === 'folder') void runFolderUpload(uploadId, upload)
    else void doEncryptedUpload(uploadId, upload)
  }

  async function handleFolderFilesSelected(folderFiles: FolderFile[], unreadable: string[] = []) {
    if (folderFiles.length > 0 && blockUpload()) return
    if (!isUnlocked || !cryptoReady) {
      showToast({
        icon: 'lock',
        title: 'Vault is locked',
        description: 'Sign in again to unlock encryption before uploading.',
        danger: true,
      })
      return
    }

    if (folderFiles.length === 0) {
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
      if (totalSize > remaining) {
        const trialNotice = trialCapShortfallNotice(noCardTrial, totalSize, remaining, 'folder')
        showToast(
          trialNotice
            ? { icon: 'shield', ...trialNotice, danger: true }
            : {
                icon: 'shield',
                title: 'Not enough storage',
                description: `This folder needs ${formatBytes(totalSize)} but you only have ${formatBytes(remaining)} remaining.`,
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
      rootName: folderFiles[0].relativePath.split('/')[0],
      files: folderFiles,
      arrived: [],
      unreadable,
      sent: new Map(),
      folders: createImportFolderTree(() => getMasterKey(), {
        rootParentId: place.parentId,
        anchor: place.anchor,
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

  /** About the whole folder, also after a retry that sent only a part of it. */
  function showFolderToast(
    rootName: string,
    arrived: FolderFile[],
    failed: BulkOutcome<FolderFile>['failed'],
    unreadable: string[],
  ) {
    const count = arrived.length
    showToast(bulkToast<string>(
      {
        done: arrived.map((ff) => ff.relativePath),
        failed: [
          ...failed.map((f) => ({ ...f, item: f.item.relativePath })),
          ...unreadable.map((path) => ({ item: path, reason: UNREADABLE_FILE })),
        ],
      },
      {
        icon: 'check',
        all: { title: 'Folder uploaded', description: `${rootName}/ -- ${count} file${count !== 1 ? 's' : ''}` },
        none: 'Folder upload failed',
        did: 'uploaded',
        nameOf: (path) => path.split('/').pop(),
      },
    ))
  }

  /**
   * Sends a folder's files one by one. A file that fails does not stop the
   * others; what failed stays on the card, and Retry sends only that, into the
   * folders that were already made.
   */
  async function runFolderUpload(uploadId: string, upload: FolderUpload) {
    const { rootName, files: batch, folders, arrived, unreadable } = upload
    const total = batch.length
    const abortController = new AbortController()
    uploadAbortRef.current.set(uploadId, abortController)
    folders.retryStopped()

    const card: UploadItem = {
      id: uploadId,
      name: `${rootName}/ (${total} file${total !== 1 ? 's' : ''})`,
      size: batch.reduce((sum, ff) => sum + ff.file.size, 0),
      progress: 0,
      stage: 'Encrypting',
    }
    setUploads((prev) => (prev.some((u) => u.id === uploadId)
      ? prev.map((u) => (u.id === uploadId ? card : u))
      : [...prev, card]))

    let settled = 0
    // The account cannot upload at all: the rest is not tried, and the notice was shown.
    let refusal: unknown = null

    const { done, failed } = await runEach(batch, async (ff) => {
      abortController.signal.throwIfAborted()
      if (refusal) throw refusal
      try {
        await uploadFolderFile(upload, ff, abortController.signal, (p) => {
          const progress = Math.round(((settled + p.progress / 100) / total) * 100)
          setUploads((prev) =>
            prev.map((u) =>
              u.id === uploadId
                ? {
                    ...u,
                    stage: p.stage === 'Done' ? 'Uploading' as const : p.stage,
                    progress,
                    uploadedChunks: p.uploadedChunks,
                    totalChunks: p.totalChunks,
                    chunkSizeBytes: p.chunkSizeBytes,
                    storageRegion: p.region,
                    storageCountry: p.country ?? undefined,
                  }
                : u,
            ),
          )
        })
      } catch (err) {
        if (!abortController.signal.aborted && handlePlanError(err)) refusal = err
        throw err
      } finally {
        settled++
      }
    }, 1)

    uploadAbortRef.current.delete(uploadId)
    arrived.push(...done)
    if (done.length > 0) {
      // Notify sidebar badge that files were uploaded
      window.dispatchEvent(new CustomEvent('beebeeb:file-uploaded', { detail: { count: done.length } }))
      refreshDriveUsage()
    }
    // Also when no file arrived: folders may have been made.
    fetchFiles()

    if (failed.length === 0 || abortController.signal.aborted) {
      setUploads((prev) => prev.filter((u) => u.id !== uploadId))
      uploadFilesRef.current.delete(uploadId)
    } else {
      upload.files = failed.map((f) => f.item)
      const errorMessage = `Not uploaded: ${listNames(failed.map((f) => f.item.file.name))}`
      setUploads((prev) =>
        prev.map((u) => (u.id === uploadId ? { ...u, stage: 'Error' as const, progress: 0, errorMessage } : u)),
      )
    }

    if (abortController.signal.aborted) {
      // The uploads have settled, so what they left on the server can go.
      await Promise.all(attemptsOf(upload).map(forgetSentUpload))
      fetchFiles()
    }

    if (failed.length > 0 && abortController.signal.aborted) {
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
    showFolderToast(rootName, arrived, failed, unreadable)
  }

  async function uploadFolderFile(
    upload: FolderUpload,
    ff: FolderFile,
    signal: AbortSignal,
    onProgress: NonNullable<Parameters<typeof encryptedUpload>[5]>,
  ): Promise<void> {
    const folderPath = ff.relativePath.split('/').slice(0, -1).join('/')
    const parentId = await upload.folders.ensure(folderPath)

    // A retry: the file may have arrived after all, with only the answer lost.
    const before = upload.sent.get(ff)
    let fileId = before ? (await newFileThatLanded(before))?.id : undefined
    if (fileId) {
      await uploadThumbnails(fileId, ff.file, await getFileKey(fileId))
    } else {
      const newItemId = await ownedItem.mint(getMasterKey(), 'owner')
      fileId = newItemId.idText
      const sent: SentUpload = { fileId, isNew: true }
      upload.sent.set(ff, sent)
      await encryptedUpload(
        ff.file, fileId, await getFileKey(fileId), getMasterKey(), parentId, onProgress, undefined, undefined, signal,
        { newItemId, onSession: (session) => { Object.assign(sent, session); void dropEndedPaused() } },
      )
    }
    upload.sent.delete(ff)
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
        description: err instanceof Error ? err.message : 'Could not decrypt the file.',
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
