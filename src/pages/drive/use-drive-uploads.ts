// The drive's upload queue, conflict resolution, and progress.
import type { Dispatch, MutableRefObject, SetStateAction } from 'react'
import { mintUploadIdentity } from '../../lib/upload-identity'
import { ownedItem } from '../../lib/owned-item'
import { useToast } from '../../components/toast'
import { useBrowseFiles, type FolderFile } from '../../components/upload-zone'
import type { UploadItem } from '../../components/upload-progress'
import { getFile, type DriveFile, type StorageUsage } from '../../lib/api'
import { contentKeyBytes } from '../../lib/request-row'
import type { DedupWarning } from './drive-banners'
import type { useKeys } from '../../lib/key-context'
import type { useSearchIndex } from '../../hooks/use-search-index'
import type { useDriveData } from '../../lib/drive-data-context'
import type { usePlanBlock } from '../../hooks/use-plan-block'
import type { useOnboarding } from '../../lib/onboarding-context'
import type { UploadQuotaLedger, QuotaCheckItem } from '../../lib/upload-quota'
import type { SharedFolderUploadContext } from '../../lib/encrypted-upload'
import type { UploadState } from '../../lib/upload-resume'
import { computeFingerprint, findByFingerprint, planResume, pausedRowCheckFailedMessage, PausedVersionRefusedError, removeUploadState } from '../../lib/upload-resume'
import { hashFile, checkDuplicate, recordUpload } from '../../lib/upload-dedup'
import { encryptedUpload, uploadThumbnails } from '../../lib/encrypted-upload'
import { encryptedDownload } from '../../lib/encrypted-download'
import { publishForMembers } from '../../lib/owner-upload-key'
import { dropAnchor, type DropAnchor } from '../../lib/publish-anchor'
import { createImportFolderTree } from '../../lib/import-folders'
import { listNames, runEach, UNREADABLE_FILE, type BulkOutcome } from '../../lib/bulk-outcome'
import { bulkToast } from '../../lib/bulk-toast'
import { encryptFileMetadata } from '../../lib/crypto'
import { endSentUpload, listedVersion, newFileThatLanded, readReplacedFile, replacedVersionChanged, type ReplacedVersion, type SentUpload } from '../../lib/sent-upload'
import { assertCurrentVersionWritable } from '../../lib/owner-write-guard'
import { lookupOwnRow } from '../../lib/stored-row'
import { getUniqueName, type ConflictItem } from '../../components/duplicate-file-dialog'
import { formatBytes } from '../../lib/format'
import { noCardTrialStatus, trialCapShortfallNotice } from '../../lib/no-card-trial'
import { requiredQuotaBytes } from '../../lib/upload-quota'
import { buildNameToFileMap as buildNameToFileMapPure } from '../../lib/name-collision'
import { resolveParentUploadContext, sharedParentFailureMessage } from '../../lib/shared-parent-context'
import { UploadRestartFailedError } from '../../lib/upload-session-reinit'
import { userFriendlyError } from '../../lib/user-friendly-error'
import { inferMimeFromName } from '../../lib/mime-from-name'
import { getRemainingBytes } from '../../components/quota-warning'

/** Where an upload goes. Kept with it: a retry can come after the person opened another folder. */
export interface UploadPlace {
  parentId: string | undefined
  /** The path the search index stores for it, "/" for the root. */
  path: string
  /** Where the user was at the drop: what lets a shared folder's members open what is uploaded. */
  anchor: DropAnchor
}

export interface ResolvedUpload {
  file: File
  replaceFileId?: string
  finalName?: string
  conflictCreated?: boolean
  /** The version the person saw, when it was read from the server; else the listed one. */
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
  /** The last attempt, for a retry or a cancel. */
  sent?: SentUpload
}

export interface FolderUpload extends UploadPlace {
  kind: 'folder'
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

export interface PendingConflictUpload {
  /** `replaces` is set when an upload that was already queued asks again. */
  conflicts: (ConflictItem & { place: UploadPlace; replaces?: ReplacedVersion })[]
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

  function currentPlace(): UploadPlace {
    return {
      parentId: currentParentId,
      path: `/${breadcrumbs.slice(1).map((b) => b.name).join('/')}`,
      anchor: dropAnchor(currentParentId),
    }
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
    if (selectedFiles.length === 0) return

    for (const file of selectedFiles) {
      const fingerprint = await computeFingerprint(file)
      const match = await findByFingerprint(fingerprint)

      if (!match) {
        showToast({
          icon: 'upload',
          title: 'No matching upload found',
          description: `"${file.name}" does not match any paused upload.`,
          danger: true,
        })
        continue
      }

      // A paused new version names its own row; a paused new file in somebody else's folder has an id of the same kind.
      const isVersion = match.replace_pin_file_id === match.fileId
      const anchor = dropAnchor(match.parentId ?? undefined)
      const uploadId = `resume-${Date.now()}-${match.fileId.slice(0, 8)}`
      setUploads((prev) => [
        ...prev,
        {
          id: uploadId,
          name: file.name,
          size: file.size,
          progress: 0,
          stage: 'Uploading' as const,
        },
      ])

      setPausedUploads((prev) => prev.filter((u) => u.fileId !== match.fileId))

      // L13 (SF-0001): only a session this client minted may be resumed. A
      // record from before the marker (its id may be the server's) restarts —
      // never resumed, never left looping on the old id. `planResume` is the
      // same rule encryptedUpload applies: a paused new version of a live row
      // restarts as a version of it with that row's own stored name; one whose
      // row is gone is refused (nothing uploaded); anything else restarts under
      // a fresh id. Its row is not abandoned file-wide (that could end another
      // device's live upload); the server's lease sweep ends the stale session.
      try {
        // A file a guest or member added is not sealed under a key of its id.
        const foreignVersion = isVersion && (await ownedItem.isForeign(match.fileId).catch(() => false))
        const recordKey = foreignVersion
          ? contentKeyBytes(await getFileKeyForFile(await getFile(match.fileId)))
          : await getFileKey(match.fileId)
        let plan: Awaited<ReturnType<typeof planResume>>
        let replaceOf: { nameEncrypted: string } | undefined
        try {
          plan = await planResume(match, {
            mintId: () => ownedItem.mint(getMasterKey(), 'owner'),
            lookupRow: (id) => lookupOwnRow(id, recordKey),
          })
          if (plan.kind === 'restart-version') replaceOf = plan.replaceOf
          else if (foreignVersion && plan.kind === 'resume') {
            // Core cannot derive this file's key: it writes through the row's current name.
            const row = await lookupOwnRow(match.fileId, recordKey)
            if (row.state === 'live') replaceOf = { nameEncrypted: row.nameEncrypted }
            else plan = { kind: 'refuse', fileId: match.fileId, resumeFileId: undefined, reason: row.state }
          }
        } catch (err) {
          // The row check could not answer (401 / 403 / 410, no connection, a
          // crypto worker error). Nothing was uploaded and the record is KEPT:
          // it goes back on the paused banner, where Dismiss removes it, and
          // the toast says why. Never a "Queued" card that silently loops.
          setUploads((prev) => prev.filter((u) => u.id !== uploadId))
          setPausedUploads((prev) => (prev.some((u) => u.fileId === match.fileId) ? prev : [...prev, match]))
          showToast({ icon: 'upload', title: 'Upload not restarted', description: pausedRowCheckFailedMessage(err), danger: true })
          continue
        }
        if (plan.kind === 'refuse') {
          await removeUploadState(match.fileId)
          setUploads((prev) => prev.filter((u) => u.id !== uploadId))
          showToast({ icon: 'upload', title: 'Upload not restarted', description: userFriendlyError(new PausedVersionRefusedError(plan.reason)), danger: true })
          continue
        }
        // F7 (SF-0001 round 5): a paused upload into a folder shared WITH this
        // user is a member's upload: it must carry that folder's upload
        // context, so the file key is wrapped for the owner and members. When
        // that context cannot be resolved, nothing is uploaded (never an
        // unwrapped file in a shared folder): the record is KEPT, back on the
        // paused banner (Dismiss removes it), and the toast says why.
        let sharedFolderContext: SharedFolderUploadContext | undefined
        try {
          const parent = await resolveParentUploadContext(match.parentId, getMasterKey())
          sharedFolderContext = parent.kind === 'member' ? parent.context : undefined
        } catch (err) {
          setUploads((prev) => prev.filter((u) => u.id !== uploadId))
          setPausedUploads((prev) => (prev.some((u) => u.fileId === match.fileId) ? prev : [...prev, match]))
          showToast({ icon: 'upload', title: 'Upload not restarted', description: sharedParentFailureMessage(err), danger: true })
          continue
        }
        // A new file in somebody else's folder needs an id of the kind its owner opens a wrapped key for.
        if (sharedFolderContext && plan.kind === 'restart-new') {
          const newItemId = await ownedItem.mint(getMasterKey(), 'foreign')
          plan = { ...plan, fileId: newItemId.idText, newItemId }
        }
        if (plan.kind !== 'resume') {
          showToast({
            icon: 'upload',
            title: 'Upload restarted',
            description: plan.kind === 'restart-version'
              ? `${file.name} was started by an older version, so it uploads again from the start as a new version of the same file.`
              : `${file.name} was started by an older version, so it uploads again as a new file.`,
          })
        }
        const fileKey = plan.fileId === match.fileId ? recordKey : await getFileKey(plan.fileId)
        let resumeStartedAt: number | undefined
        const uploaded = await encryptedUpload(
          file,
          plan.fileId,
          fileKey,
          getMasterKey(),
          match.parentId ?? undefined,
          (p) => {
            if (p.stage === 'Uploading' && !resumeStartedAt) {
              resumeStartedAt = Date.now()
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
                      startedAt: resumeStartedAt,
                    }
                  : u,
              ),
            )
          },
          // The record's id while the upload stays on it (a resume, or a
          // legacy replace restarting as a version of its row); none for a
          // fresh id (encryptedUpload then drops the old record as another id's).
          plan.resumeFileId,
          // A member's upload into a folder shared with this user (F7).
          sharedFolderContext,
          undefined,
          // A version restart sends the row's own stored name, byte for byte;
          // a fresh-id restart carries the core-minted tag of the id it uses.
          replaceOf
            ? { replaceOf }
            : plan.kind === 'restart-new' && plan.newItemId
              ? { newItemId: plan.newItemId }
              : undefined,
        )
        if (match.parentId && !isVersion && !sharedFolderContext) {
          await publishForMembers({
            parentId: match.parentId,
            fileId: uploaded.id,
            keys: async () => ({ masterKey: getMasterKey(), fileKey: await getFileKey(uploaded.id) }),
            anchor,
            say: showToast,
          })
        }
        setUploads((prev) => prev.filter((u) => u.id !== uploadId))
        showToast({ icon: 'check', title: plan.kind === 'resume' ? 'Upload resumed' : 'Uploaded', description: file.name })
        fetchFiles()
      } catch (err) {
        // Task 1589: the server swept this paused upload (its lease expired)
        // and a fresh start failed too. encryptedUpload already dropped the
        // dead IndexedDB entry, so the banner will not offer it again — say
        // so plainly and drop the row instead of leaving it "Queued" forever.
        if (err instanceof UploadRestartFailedError) {
          showToast({
            icon: 'upload',
            title: 'Paused upload expired',
            description: `${file.name}: ${userFriendlyError(err)}`,
            danger: true,
          })
          setUploads((prev) => prev.filter((u) => u.id !== uploadId))
          continue
        }
        // Refused inside encryptedUpload (its own row check): the record is
        // already gone, so drop the row too and say why.
        if (err instanceof PausedVersionRefusedError) {
          showToast({ icon: 'upload', title: 'Upload not restarted', description: userFriendlyError(err), danger: true })
          setUploads((prev) => prev.filter((u) => u.id !== uploadId))
          continue
        }
        showToast({
          icon: 'upload',
          title: 'Resume failed',
          description: userFriendlyError(err),
          danger: true,
        })
        // Nothing is running any more, so no "Queued" card: what can still be
        // resumed goes back on the paused banner.
        setUploads((prev) => prev.filter((u) => u.id !== uploadId))
        const kept = await findByFingerprint(fingerprint).catch(() => null)
        if (kept) setPausedUploads((prev) => (prev.some((u) => u.fileId === kept.fileId) ? prev : [...prev, kept]))
      }
    }
  }

  const { browse: browseResume, HiddenInput: HiddenResumeInput } = useBrowseFiles(handleResumeFile)

  // Build a map of lowercase decrypted name → DriveFile for conflict detection.
  // Delegates to the shared, unit-tested helper (task 1544 finding 3): a
  // decrypted name shared by more than one file is AMBIGUOUS and is left
  // out of the map, rather than silently resolving to whichever file
  // iterated last.
  // Only rows of the open folder count: while another folder loads, the list
  // can still hold the rows of the one before.
  function buildNameToFileMap(): Map<string, DriveFile> {
    const here = files.filter((f) => f.parent_id === undefined || (f.parent_id ?? null) === (currentParentId ?? null))
    return buildNameToFileMapPure(here, (file) => externalDecryptedNames[file.id])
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
      replacedSizeBytes: r.replaceFileId
        ? files.find((f) => f.id === r.replaceFileId)?.size_bytes
        : undefined,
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
      const listed = r.replaceFileId ? files.find((f) => f.id === r.replaceFileId) : undefined
      const upload: FileUpload = {
        kind: 'file',
        file: fileToUpload,
        replaceFileId: r.replaceFileId,
        replaces: r.replaces ?? (listed && listedVersion(listed, externalDecryptedNames[listed.id])),
        conflictCreated: r.conflictCreated === true,
        ...r.place,
      }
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
    const cleared: File[] = []
    const duplicates: DedupWarning[] = []
    for (const f of selectedFiles) {
      // No check when hashing fails (memory, permissions) or the file exceeds
      // DEDUP_HASH_MAX_BYTES (null): never buffer a huge file whole (task 1544
      // finding 4).
      const hash = await hashFile(f).catch(() => null)
      const existing = hash === null ? null : checkDuplicate(hash)
      if (existing) duplicates.push({ file: f, existingName: existing.name, place, folderName })
      else cleared.push(f)
    }
    if (duplicates.length > 0) setDedupWarnings((prev) => [...prev, ...duplicates])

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
          if (shouldAutoVersionUpload(existing, f)) {
            autoVersioned.push({ file: f, replaceFileId: existing.id, place })
          } else {
            const existingName = externalDecryptedNames[existing.id] ?? f.name
            conflicts.push({
              newFile: f,
              existingFileId: existing.id,
              existingName: existingName ?? f.name,
              place,
            })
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

  /** The answer to one duplicate-file question; the others keep waiting. */
  function handleDedupAnswer(warning: DedupWarning, upload: boolean) {
    setDedupWarnings((prev) => prev.filter((w) => w !== warning))
    if (upload) queueResolvedUploads([{ file: warning.file, place: warning.place }])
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
        // The file may have been renamed since: it keeps its present name.
        finalName: c.replaces ? c.existingName : undefined,
      })),
    ])
  }

  function handleConflictKeepBoth() {
    if (!pendingConflict) return
    const { conflicts, autoVersioned, nonConflicting } = pendingConflict
    setPendingConflict(null)

    // Build the set of existing lowercase names for suffix generation.
    const existingNames = new Set(
      files
        .filter((f) => !f.is_folder)
        .map((f) => externalDecryptedNames[f.id])
        .filter(Boolean)
        .map((n) => (n as string).toLowerCase()),
    )
    // The files can belong to a folder that is not open now.
    for (const c of conflicts) existingNames.add(c.existingName.toLowerCase())
    // Track names already assigned in this batch to prevent duplicates.
    const usedInBatch = new Set<string>()

    const resolved = [
      ...nonConflicting,
      ...autoVersioned,
      ...conflicts.map((c) => {
        const finalName = getUniqueName(c.newFile.name, existingNames, usedInBatch)
        usedInBatch.add(finalName.toLowerCase())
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
    const { file, parentId, path, anchor } = upload
    const conflict = {
      newFile: file,
      existingFileId: fileId,
      existingName: current.name ?? file.name,
      place: { parentId, path, anchor },
      replaces: current,
    }
    setPendingConflict((prev) => prev
      ? { ...prev, conflicts: [...prev.conflicts, conflict] }
      : { conflicts: [conflict], autoVersioned: [], nonConflicting: [] })
    showToast({
      icon: 'upload',
      title: 'Not uploaded yet',
      description: `${file.name} was changed or renamed in the meantime. Choose what to do.`,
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
   * after all is not sent again, and what was half-sent is ended.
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
      const identity = replaceFileId || landed ? null : await mintUploadIdentity(getMasterKey(), 'owner')
      const fileId = replaceFileId ?? landed?.id ?? identity!.idText
      // A file a guest or member added is not sealed under a key of its id.
      const fileKey = identity?.fileKey ?? (replaceFileId && (await ownedItem.isForeign(replaceFileId).catch(() => false))
        ? contentKeyBytes(await getFileKeyForFile(await getFile(replaceFileId)))
        : await getFileKey(fileId))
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
          if (upload.replaces && replacedVersionChanged(upload.replaces, current)) {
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
      }, undefined, undefined, abortController.signal, {
        conflictCreated,
        replaceOf,
        baseVersionNumber,
        newItemId: identity ? { idText: identity.idText, tag: identity.tag } : undefined,
        onSession: (session) => { upload.sent = { fileId, isNew: !replaceFileId, ...session } },
      })
      // L15 (2275): publish only from an anchored call site — this tab's click
      // trail at the drop must lead to the destination; otherwise nothing is sent
      // and nothing is queued (the item stays owner-only). Only an anchored
      // create whose destination is not yet proven is deferred.
      if (!replaceFileId && parentId) {
        await publishForMembers({
          parentId,
          fileId,
          keys: async () => ({ masterKey: getMasterKey(), fileKey }),
          anchor,
          say: showToast,
        })
      }

      indexFile(fileId, {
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
      hashFile(file)
        .then((hash) => {
          if (hash !== null) recordUpload(hash, file.name)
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
          await endSentUpload(upload.sent).catch(() => {})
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
            path: indexPath(place, folder.path.split('/').slice(1, -1).join('/')),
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

  /** The search-index path of `folderPath` ("" for none) inside `place`. */
  function indexPath(place: UploadPlace, folderPath: string): string {
    if (!folderPath) return place.path
    return place.path === '/' ? `/${folderPath}` : `${place.path}/${folderPath}`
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
      try {
        await encryptedUpload(
          ff.file, fileId, await getFileKey(fileId), getMasterKey(), parentId, onProgress, undefined, undefined, signal, { newItemId },
        )
      } catch (err) {
        // The upload has settled, so what a cancelled one left on the server can go.
        if (signal.aborted) await endSentUpload(sent).catch(() => {})
        throw err
      }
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
      path: indexPath(upload, folderPath),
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
