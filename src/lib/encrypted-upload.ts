// Encrypts and uploads one file, reporting honest progress and shared-folder context.
import { WorkQueue } from './work-queue'
import { expectedUserHeaders, getAuthStamp } from '@beebeeb/shared'
// ─── Encrypted chunked upload ──────────────────────
// Encrypts one chunk at a time, in order, and has a few sealed ones on their way
// at once (`putsAtOnce`). That keeps browser memory bounded to those plus one
// plaintext chunk, even when the server returns a larger storage-v2 chunk plan.
//
// Supports resumable uploads: v1 uploads reconcile uploaded chunks through
// server status, while v2 uploads reuse the stored upload session and rely on
// idempotent chunk PUTs. Since task 1943 a resume first asks core's resume
// rule (`resumePolicy`): only a v1 session resumed by a v1 writer continues;
// anything else leaves the old session alone and uploads from chunk 0 into a
// fresh one (a v2 writer's frames bind a new version id); the server's init
// takes over the old session once its lease has expired.

import {
  CHUNK_SIZE,
  planChunks,
  startEncryptedStream,
  startEncryptedStreamForNewItem,
  startEncryptedStreamWithChunkSize,
  encryptFilename,
  serializeEncryptedBlob,
  readFileMetadata,
  toContentPin,
  UnverifiedFileMetadataError,
  deriveFileKey,
  zeroize,
  resolveWriteTarget,
  releaseWriteTarget,
  readVersionCommitment,
  sealVersionName,
  sealNewItemVersionName,
  addNameDay,
  wrapFolderChild,
  wrapOwnerFileKey,
  createTargetEncryptor,
  type ContentPin,
} from './crypto'
import type { StreamingEncryptor } from './crypto-stream-encrypt'
import { abandonUpload, ApiError, getFile, initUpload, uploadChunk, completeUpload, getUploadStatus, uploadSessionIsOpen } from './api'
import { markCustodySeen } from './custody-memory'
import { isUpgradeRequired } from './folder-upgrade'
import { newUploadSessionId } from './upload-init-body'
import { isServerChangedItemIdError } from './item-id-echo'
import { lookupOwnRow } from './stored-row'
import { withNetworkRetry } from './net-retry'
import { fileStorageCountry } from './storage-regions'
import type { DriveFile } from './api'
import {
  computeFingerprint,
  findByFingerprint,
  saveUploadState,
  removeUploadState,
  recordedCountry,
  planResume,
  PausedVersionRefusedError,
  FileChangedElsewhereError,
  initOverOwnSession,
  type ResumePlan,
  type UploadState,
} from './upload-resume'
import { isLikelyAlbumArtOrIcon } from './photo-library'
import { assertOwnerRepairWritable } from './owner-repair'
import { runWithSessionReinit, isUploadSessionGone, UploadRestartFailedError } from './upload-session-reinit'
import { ownedItem } from './owned-item'
import { holdUpload } from './running-uploads'
import type { ReplacedVersion } from './sent-upload'
import { takenDayOf } from './taken-day'

/**
 * Legacy fallback — only used when WASM plan_chunks is unavailable.
 * New uploads call planChunks() to get the adaptive chunk size.
 */
const LEGACY_FALLBACK_CHUNK_SIZE_BYTES = CHUNK_SIZE

// `withNetworkRetry` (exponential backoff for transient fetch-throws, layered on
// top of api.ts request()'s 800ms retry) is shared with share downloads — it now
// lives in ./net-retry (imported above).

export interface UploadProgress {
  stage: 'Preparing' | 'Encrypting' | 'Uploading' | 'Done'
  progress: number
  /** Total bytes uploaded so far (only set during 'Uploading' stage) */
  bytesUploaded?: number
  uploadedChunks?: number
  totalChunks?: number
  chunkSizeBytes?: number
  region?: string | null
  /**
   * Task 2062 — the COUNTRY the server chose at init (`storage_location.country`),
   * known before the first byte moves. Restored from the resume record for a resumed
   * session (task 2083); null for an old record and for an unknown pool. Never a city.
   */
  country?: string | null
  /** The request waits for the connection before it tries again. */
  waiting?: boolean
}

/**
 * Perform an encrypted upload, resuming if a prior partial upload
 * for the same file is found.
 *
 * When `resumeFileId` is provided (from a resume banner click), it
 * skips the fingerprint lookup and goes straight to server status check.
 */
export interface SharedFolderUploadContext {
  folderKey: Uint8Array
  /** L7b: the shared folder's wrap format, from its custody record. Goes to `l7` when the folder is converted meanwhile. */
  format: import('./folder-share-crypto').FolderWrapFormat
  sharedFolderId: string
  inviteId: string
}

interface EncryptedUploadOptions {
  conflictCreated?: boolean
  /**
   * Set ONLY when this upload is a new version of an EXISTING file (Replace,
   * a same-file editor save): that file's current `name_encrypted`.
   *
   * Core 1908 checklist item 4: the server keeps a file's `name_encrypted` on
   * replace, and every version of a file id is read with the pin it records.
   * So a replace reads the pin from it (core's FILE reader) and the encryptor
   * writes in that format; if the pin cannot be read, nothing is uploaded.
   *
   * A brand-new file id never passes this (lead ruling 2026-10-17): the plain
   * encryptor then writes core's WRITE_FORMAT and no pin is ever applied, so
   * the web can never create a v2 file before the gated write switch.
   * test/1943-writer-pin.test.ts holds both rules.
   */
  replaceOf?: { nameEncrypted: string }
  /**
   * L13 (contract 2275): the `NewItemId` this create proposes, minted by core
   * for THIS upload (`mintUploadIdentity`). When present the id text must be
   * exactly the id the caller passed — core re-checks the tag before any
   * seal — and the content is sealed through core's `forNewItem`.
   */
  newItemId?: { idText: string; tag: Uint8Array }
  /** With `replaceOf`: the number of the version this one replaces, when the caller read it. */
  baseVersionNumber?: number
  /** With `replaceOf`: the version the person agreed to replace. Kept with a paused upload, so a resume can compare. */
  replaces?: ReplacedVersion
  /**
   * Called twice for every session this upload opens: with the id it proposes, before the init, and
   * with the server's ids once it answered, before the first chunk.
   */
  onSession?: (session: { sessionId: string; versionId?: string }) => void
  /**
   * The person sees a card of this upload that can be cancelled, so it goes on
   * by itself after a dropped line instead of failing after a few seconds.
   */
  patient?: boolean
}

/**
 * Core said the stored session must not be continued (task 1943): the caller
 * never PUTs into it again and uploads from chunk 0 into a fresh session.
 * Internal signal.
 */
class SessionRestartRequired extends Error {
  constructor() {
    super('resume refused by the core resume rule; restarting in a fresh session')
    this.name = 'SessionRestartRequired'
  }
}

/** Shown when a replace is refused because the existing file's pin cannot be read. */
export const UNVERIFIED_REPLACE_COPY =
  "We couldn't verify this file's encrypted details, so it was not replaced."

/** This many files go up at the same time. */
export const UPLOADS_AT_ONCE = 4
const uploadAdmission = new WorkQueue(UPLOADS_AT_ONCE)

/** Of those at most two large ones, so small files never wait for hours behind them. */
const LARGE_FILE_BYTES = 32 * 1024 * 1024
const largeAdmission = new WorkQueue(2)

/** Making the previews opens whole photos in memory: never more than two at a time. */
const previewWork = new WorkQueue(2)

/** How many sealed pieces of one file are on their way at the same time: four of 4 MiB, two of 32 MiB. */
const putsAtOnce = (chunkBytes: number) => Math.max(2, Math.min(4, Math.floor((48 * 1024 * 1024) / chunkBytes)))

/**
 * A fresh id for an upload that may not reuse the id it found: minted in core
 * (L13), never a JS v4, so the id carries the tag a create proposes. In a folder
 * shared with this person it is a foreign id: only for those does the owner look
 * for the wrapped key.
 */
const mintFileId = async (masterKey: Uint8Array, sharedFolder: SharedFolderUploadContext | undefined) =>
  ownedItem.mint(masterKey, sharedFolder ? 'foreign' : 'owner')

/** Core's answer for an item id; an id it does not know as one (an old record) is not foreign. */
const isForeignId = (id: string): Promise<boolean> => ownedItem.isForeign(id).catch(() => false)

/** File id -> sessions of failed uploads of this tab that the server could not be asked about. The next start of that file asks again. */
const leftOpen = new Map<string, Set<string>>()

function rememberLeftOpen(fileId: string, sessionId: string): void {
  leftOpen.set(fileId, (leftOpen.get(fileId) ?? new Set<string>()).add(sessionId))
}

/** True when one of these sessions is still open. No answer is no proof; that one is asked again at the next start. */
async function anyStillOpen(fileId: string, sessionIds: string[]): Promise<boolean> {
  for (const id of sessionIds) {
    try {
      if (await uploadSessionIsOpen(id)) return true
    } catch {
      rememberLeftOpen(fileId, id)
    }
  }
  return false
}

/** All upload entry points share admission, including retries and folder uploads. */
export function encryptedUpload(...args: Parameters<typeof uploadFile>): ReturnType<typeof uploadFile> {
  const owner = expectedUserHeaders()['X-Beebeeb-Expected-User']
  const release = holdUpload(args[1])
  const admitted = () => uploadAdmission.run(() => {
    // Folder uploads may have no signal. Never let queued keys/file bytes adopt
    // another account's session, or start after the resident vault key is cleared.
    if (expectedUserHeaders()['X-Beebeeb-Expected-User'] !== owner) {
      throw new DOMException('Upload account changed while queued', 'AbortError')
    }
    return uploadFile(...args)
  }, args[8])
  return (args[0].size > LARGE_FILE_BYTES ? largeAdmission.run(admitted, args[8]) : admitted()).finally(release)
}

/** The keys an upload derived, plus what to free when it ends (the held write target, a sealed encryptor). */
type OwnKeys = Uint8Array[] & { cleanup?: () => Promise<void> }

/** `uploadFile`'s parameters: `uploadFileWith`'s, without its own-keys list. */
type UploadFileArgs = Parameters<typeof uploadFileWith> extends [Uint8Array[], ...infer Rest] ? Rest : never

/**
 * One upload. Keys it derives itself (an upload restarted under an id it
 * minted, see `writeUnderOwnId`) are zeroized when it ends, whatever the
 * outcome; keys the caller passed in stay the caller's.
 */
async function uploadFile(...args: UploadFileArgs): Promise<DriveFile> {
  const ownKeys: OwnKeys = []
  try {
    return await uploadFileWith(ownKeys, ...args)
  } finally {
    await ownKeys.cleanup?.().catch(() => {})
    for (const key of ownKeys) zeroize(key)
  }
}

async function uploadFileWith(
  ownKeys: OwnKeys,
  file: File,
  fileId: string,
  fileKey: Uint8Array,
  masterKey: Uint8Array,
  parentId?: string,
  onProgress?: (p: UploadProgress) => void,
  resumeFileId?: string,
  sharedFolderContext?: SharedFolderUploadContext,
  signal?: AbortSignal,
  options: EncryptedUploadOptions = {},
): Promise<DriveFile> {
  // Whose upload this is: the record that lets it be picked up again is only for them.
  const userId = expectedUserHeaders()['X-Beebeeb-Expected-User']
  // Null at sign-up: the welcome file goes up before the account is set.
  const account = getAuthStamp().userId
  const patient = options.patient === true
  // SF-0002: a repaired read-only row is never replaced or given a new
  // version. A NEW upload (fresh id) is unaffected: only a marked id throws.
  assertOwnerRepairWritable(fileId)
  // L13: a create proposes the id THIS client minted and only that id. Core
  // re-checks the (id, tag) pair here, before a name, a chunk or a resume
  // record can be sealed; a caller that hands a different id is a bug.
  if (options.newItemId) {
    if (options.newItemId.idText !== fileId) {
      throw new Error('new-item id mismatch: the upload writes an id it did not mint')
    }
    await ownedItem.resume(masterKey, options.newItemId.idText, options.newItemId.tag)
  }
  // How many requests of this upload wait for the connection, and what was said last.
  let waits = 0
  let last: UploadProgress | null = null
  const report = (p: UploadProgress) => {
    last = p
    onProgress?.(p)
  }
  const watch = (waiting: boolean) => {
    const before = waits > 0
    waits = Math.max(0, waits + (waiting ? 1 : -1))
    if (last && before !== (waits > 0)) {
      last = { ...last, waiting: waits > 0 }
      onProgress?.(last)
    }
  }
  report({ stage: 'Preparing', progress: 0 })

  const mimeType = file.type || null
  const metadataPlain = JSON.stringify({ name: file.name, mime_type: mimeType })
  // The day a photo or video was taken goes along in its sealed name.
  const takenMs = await takenDayOf(file)
  // Detect media at upload time — MIME types are encrypted so the server cannot
  // infer this itself. is_media is stored unencrypted so the /files/media endpoint
  // can return all media files without decrypting anything.
  const isMediaMime = (mimeType?.startsWith('image/') || mimeType?.startsWith('video/')) ?? false
  // cover.jpg stopgap (spec 2026-06-17 §ASK 3): is_media is the only lever the
  // Photos view filters on today, so the minimal fix is to NOT flag obvious
  // album art / icons as media — that keeps a Music folder's cover.jpg out of
  // Photos without a schema change. The file still uploads normally and appears
  // in the Drive listing (which doesn't filter on is_media); only its Photos
  // membership changes. The heuristic is conservative — it errs toward leaving
  // real photos in (see photo-library.ts).
  const isMedia = isMediaMime && !isLikelyAlbumArtOrIcon(file.name, file.size, mimeType)
  let activeFileKey = fileKey
  // F9: the core-minted handle this create proposes. It starts as the caller's
  // and, when a stored session restarts under a fresh id, becomes the id minted
  // here — so the restart re-proves its tag instead of discarding it.
  let newItemId = options.newItemId
  // A member's new file in a shared folder carries a FOREIGN id. Core seals a new row's name with a
  // version commitment only for an owner id (a foreign row is adopted first, then written through
  // its write target), so a foreign create goes out as web always sent it: a plain sealed name.
  // With an L7 shared-folder wrap its name is still sealed with a commitment: core opens the member's own
  // child wrap as a write target (folder_wrap origin) and seals through that (`sealForeignNewName`).
  let foreignNew = newItemId ? await ownedItem.isForeign(newItemId.idText) : false
  let foreignCreate = foreignNew && sharedFolderContext?.format !== 'l7'

  // Replace only: the existing file's recorded pin, read BEFORE anything
  // reaches the server. A new file stays `null` and never applies a pin.
  // A pin belongs to ONE file id, the replaced file's, which is the id this
  // upload writes under (L13: every init and completion answer is checked
  // against it, so it cannot change under the pin). A pin is resumed only from
  // a record that names that id (`adoptRecordedReplacePin`).
  let replacePin: ContentPin | null = null
  // The row's write target (a replace), opened BEFORE anything else so a current name that cannot
  // be read throws VersionUnreadableError before any init. Held in the worker until the upload ends.
  let replaceName: string | null = null
  let target: { handle: number; itemId: string } | null = null
  // Frame 0 sealed, the commitment taken and the name sealed, ready for the next init (CLI 0.17.5 order).
  let prepared: { enc: StreamingEncryptor; frame0: Uint8Array; chunkBytes: number; name: string | null } | null = null
  async function disposePrepared(): Promise<void> {
    const p = prepared
    prepared = null
    await p?.enc.dispose()
  }
  /** Set once this upload writes under an id minted here. */
  let releaseOwnId: (() => void) | undefined
  ownKeys.cleanup = async () => {
    releaseOwnId?.()
    await disposePrepared()
    if (target) await releaseWriteTarget(target.handle)
  }
  async function openTarget(nameEncrypted: string): Promise<void> {
    // Core cannot derive the key of a file somebody else added. The caller opened it already (the
    // owner's own copy, or the shared folder's); core gets it as an owner wrap and checks it on the name.
    const ownerWrap = (await isForeignId(fileId)) ? await wrapOwnerFileKey(masterKey, fileId, fileKey) : null
    target = await resolveWriteTarget({ masterKey, itemId: fileId, kind: 1, nameEncrypted, ownerWrap })
    replaceName = nameEncrypted
  }
  if (options.replaceOf) {
    await openTarget(options.replaceOf.nameEncrypted)
    replacePin = await readReplacedPin(options.replaceOf.nameEncrypted)
  }

  /** The pin a replaced row's own stored name records; refused if it does not authenticate. */
  async function readReplacedPin(rowName: string): Promise<ContentPin> {
    try {
      return (await readFileMetadata(fileKey, rowName)).pin
    } catch (err) {
      throw new UnverifiedFileMetadataError(UNVERIFIED_REPLACE_COPY, { cause: err })
    }
  }

  /**
   * True while this upload creates a NEW item under an id minted for it: not a
   * replace or version of a listed row (no `replaceOf`, no pin of a row).
   */
  function isCreate(): boolean {
    return !options.replaceOf && replacePin === null
  }

  /**
   * The pin of the file this upload writes, or null for a new file. The ONLY
   * way the encryptor and the resume record get a pin. (The id it belongs to
   * no longer needs a gate here: an answer naming another id aborts in the
   * api.ts primitives, and an upload that moves to its own fresh id
   * (`writeUnderOwnId`) is a create, which never holds a pin.)
   */
  function pinForCurrentFile(): ContentPin | null {
    return replacePin
  }

  // A replace sends the replaced file's OWN name, byte for byte (crypto review
  // of web#170, Minor 2): it is authenticated (read above) and records the pin
  // this content is written with. The server keeps a live row's name on
  // replace (routes/uploads.rs: the UPDATE leaves `name_encrypted` alone), but
  // when the row is gone it INSERTs the body's name, and a freshly sealed
  // `encryptFilename` name records no pin: a v2 file would come back unpinned.
  // A new file seals a name of its own (no pin, core's write rule).
  // (Only a legacy upload with no write target and no minted id keeps this plain name; every other
  // upload publishes the name sealed with its version commitment, see `prepareWrite`.)
  let nameEncrypted = options.replaceOf
    ? options.replaceOf.nameEncrypted
    : await encryptMetadata(activeFileKey)

  // Use the core adaptive chunk-size ladder for the initial client proposal.
  // The server may override this during v2 init — the client proposes, server decides.
  let fallbackPlan: { chunk_size_bytes: number; chunk_count: number }
  try {
    fallbackPlan = await planChunks(file.size, 'web')
  } catch {
    // WASM not available (e.g. worker not initialized yet) — use legacy constant
    fallbackPlan = {
      chunk_size_bytes: LEGACY_FALLBACK_CHUNK_SIZE_BYTES,
      chunk_count: Math.max(1, Math.ceil(file.size / LEGACY_FALLBACK_CHUNK_SIZE_BYTES)),
    }
  }
  const fallbackChunkCount = fallbackPlan.chunk_count

  // ── Resume detection ──────────────────────────────
  // The id this upload writes under: the caller's, or one minted here when a
  // legacy create record restarts (`writeUnderOwnId`). Never an id taken from
  // an answer (L13: the api.ts primitives check every answer against it).
  let serverFileId = fileId
  let skipChunks = new Set<number>()
  let uploadSessionId: string | null = null
  /** The session this call opened itself. One from a stored record can be running in another tab. */
  let ownSession: string | null = null
  let objectVersionId: string | null = null
  let chunkBytes = fallbackPlan.chunk_size_bytes
  let totalChunks = fallbackChunkCount
  let region: string | null = null
  let country: string | null = null
  // Core 1908 resume rule (checklist item 7): the chunk format of the frames
  // the current session already holds (from the resume record; undefined when
  // it does not say), and whether this call resumes STORED frames rather than
  // a session it opened itself.
  let sessionFormat: number | undefined
  let resumingStoredFrames = false

  async function encryptMetadata(key: Uint8Array): Promise<string> {
    // Encrypt metadata as JSON so we can store MIME type zero-knowledge.
    // The server only sees the opaque ciphertext — it cannot infer the file type.
    // Backward-compat: old code encrypted just the filename string; new code
    // encrypts {"name":"filename","mime_type":"image/jpeg"}. Both formats are
    // handled by decryptFileMetadata() on the read side.
    const encName = await encryptFilename(key, metadataPlain)
    return addNameDay(key, await serializeEncryptedBlob(encName.nonce, encName.ciphertext), takenMs)
  }

  /**
   * A member's new file (foreign id): its first name is the plain one sealed under the member's own key, and
   * the member's child wrap of that key (the one published after the upload) lets core open it as a write
   * target, which seals the name with this upload's commitment. The target lives only for this call.
   */
  async function sealForeignNewName(
    itemId: string,
    ctx: SharedFolderUploadContext,
    mime: string | undefined,
    versionId: string,
    versionCounter: number,
  ): Promise<string> {
    const plainName = await encryptMetadata(activeFileKey)
    const wrap = await wrapFolderChild(ctx.folderKey, ctx.sharedFolderId, itemId, 1, activeFileKey)
    const opened = await resolveWriteTarget({
      masterKey,
      itemId,
      kind: 1,
      nameEncrypted: plainName,
      sharedFolderId: ctx.sharedFolderId,
      folderKey: ctx.folderKey,
      folderWrap: wrap,
    })
    try {
      return await sealVersionName(opened.itemId, plainName, file.name, mime, versionId, versionCounter, takenMs)
    } finally {
      await releaseWriteTarget(opened.handle)
    }
  }

  /**
   * True when every step of this upload may declare the shared write: the id is foreign and the file's
   * key goes to the owner wrapped under the shared folder's key.
   */
  async function isSharedWrite(): Promise<boolean> {
    return sharedFolderContext !== undefined && (await isForeignId(serverFileId))
  }

  /** True when this upload publishes a version commitment: a replace (write target) or a create with its minted id. */
  function commitsVersion(): boolean {
    return target !== null || (newItemId !== undefined && isCreate() && !foreignCreate)
  }

  /**
   * CLI 0.17.5 order: create the encryptor (a replace through the row's write target, a new file through
   * `forNewItem`), seal frame 0, take `versionCommitment(previous)`, seal the name. The sealed name goes
   * out at init and again, as the same value, at complete. A fresh encryptor (a new version id) per init.
   */
  async function prepareWrite(): Promise<NonNullable<typeof prepared>> {
    await disposePrepared()
    const chunk = fallbackPlan.chunk_size_bytes
    const commits = commitsVersion()
    const enc = target
      ? await createTargetEncryptor(target.handle, file.size, 'web')
      : newItemId && isCreate()
        ? await startEncryptedStreamForNewItem(masterKey, newItemId, file.size, 'web')
        : await startEncryptedStream(masterKey, serverFileId, file.size, 'web')
    try {
      // A target encryptor keeps the row's recorded pin itself; only the legacy path applies one.
      const legacyPin = target ? null : pinForCurrentFile()
      if (legacyPin !== null) await enc.applyRecordedPin(legacyPin)
      const frame0 = await enc.pushChunk(new Uint8Array(await file.slice(0, Math.min(chunk, file.size)).arrayBuffer()))
      let name: string | null = null
      if (commits) {
        const mime = mimeType ?? undefined
        if (target && replaceName !== null) {
          const current = await readVersionCommitment(target.itemId, replaceName)
          const c = await enc.versionCommitment(current ? current.versionCounter : null)
          name = await sealVersionName(target.itemId, replaceName, file.name, mime, c.versionId, c.versionCounter, takenMs)
        } else if (newItemId && foreignNew && sharedFolderContext) {
          const c = await enc.versionCommitment(null)
          name = await sealForeignNewName(newItemId.idText, sharedFolderContext, mime, c.versionId, c.versionCounter)
        } else if (newItemId) {
          const c = await enc.versionCommitment(null)
          const pin = (await enc.format()) === 2 ? 2 : 0
          const sealed = await sealNewItemVersionName(masterKey, newItemId, file.name, mime, pin, c.versionId, c.versionCounter)
          name = await addNameDay(activeFileKey, sealed, takenMs)
        }
      }
      prepared = { enc, frame0, chunkBytes: chunk, name }
      return prepared
    } catch (err) {
      await enc.dispose()
      throw err
    }
  }

  /** A cancelled upload sends nothing more and never starts again; nor does one whose account is no longer the one signed in. */
  function throwIfCancelled(): void {
    if (signal?.aborted) throw new DOMException('Upload cancelled', 'AbortError')
    if (account !== null && getAuthStamp().userId !== account) throw new DOMException('Upload account changed', 'AbortError')
  }

  /** `again`: the one restart after an init that found this upload's own earlier session. */
  async function startUpload(requestedFileId: string = serverFileId, again = false): Promise<void> {
    const sealed = await prepareWrite()
    // `signal` MUST reach the actual `fetch()` call, not just `withNetworkRetry`
    // (task 1571 web PR #106, Codex P1) — otherwise a discard-during-save
    // aborts nothing server-side: `/api/v1/uploads/init` runs to completion
    // and sets `files.is_uploading = TRUE` regardless, and a fire-and-forget
    // `abandonUpload` issued at the moment of abort can land BEFORE that,
    // see `not_uploading` (nothing to abandon yet), and leave the file
    // wedged once init's late response arrives.
    //
    // L13 (contract 2275, SF-0001): initUpload throws ServerChangedItemIdError
    // when the answer names any id but the one proposed here (a create's own
    // minted id, or the listed row's id for a replace/version), before a chunk,
    // a name, a pin or a resume record can be sealed under it. A server
    // dedup/replace-by-name answer is that abort too, never a silent replace.
    const sharedWrite = await isSharedWrite()
    // One id for this init and every network repeat of it: when the first did arrive and only its
    // answer was lost, the repeat gets a 409 and this id tells whether the open session is ours.
    const proposed = newUploadSessionId()
    options.onSession?.({ sessionId: proposed })
    let init: Awaited<ReturnType<typeof initUpload>>
    try {
      init = await withNetworkRetry(() => {
        throwIfCancelled()
        return initUpload({
          file_id: requestedFileId,
          name_encrypted: sealed.name ?? nameEncrypted,
          ...(sealed.name !== null ? { version_metadata_encrypted: sealed.name } : {}),
          size_bytes: file.size,
          chunk_count: fallbackChunkCount,
          parent_id: parentId ?? null,
          is_media: isMedia,
          conflict_created: options.conflictCreated ?? false,
          ...(options.replaceOf && options.baseVersionNumber !== undefined
            ? { base_version_number: options.baseVersionNumber }
            : {}),
          upload_session_id: proposed,
        }, signal, sharedWrite)
      }, signal, { patient, onWait: watch })
    } catch (err) {
      if (err instanceof ApiError && err.status === 0) rememberLeftOpen(requestedFileId, proposed)
      // The session the init may have opened is abandoned under the id this
      // client REQUESTED, never the echoed one, and only for a create: its id
      // was minted for this upload, so no other upload can hold it. A replace's
      // id is a listed row, where the file-wide abandon could end another
      // device's live upload; that is left to the server's lease sweep.
      if (isServerChangedItemIdError(err) && isCreate()) {
        await abandonUpload(requestedFileId).catch(() => {})
      }
      // Somebody who may only add gets a 403 for a row that is there already: this upload's own start, whose answer was lost.
      if (!again && sharedWrite && isCreate() && err instanceof ApiError && err.status === 403 && err.code !== 'shared_write_unsupported') {
        throwIfCancelled()
        // The question makes the server end this member's own session; the answer itself is not needed.
        await uploadSessionIsOpen(proposed).catch(() => false)
        throwIfCancelled()
        return startUpload(requestedFileId, true)
      }
      if (!(err instanceof ApiError && err.status === 409 && /already in progress/i.test(err.message))) throw err
      if (!again) {
        throwIfCancelled()
        // The abandon is file-wide: only when the open session is proven to be the one proposed here, or one
        // an earlier failed upload of this tab left open.
        const ours = await anyStillOpen(requestedFileId, [proposed, ...(leftOpen.get(requestedFileId) ?? [])])
        throwIfCancelled()
        if (ours) {
          // Until the abandon is answered the session may still be open: the next start asks about it again.
          rememberLeftOpen(requestedFileId, proposed)
          await abandonUpload(requestedFileId)
          leftOpen.delete(requestedFileId)
          throwIfCancelled()
          return startUpload(requestedFileId, true)
        }
        // In somebody else's folder the question itself made the server end the session when it was
        // ours, and the abandon is the owner's alone. A file that is busy elsewhere answers 409 again.
        if (sharedWrite) return startUpload(requestedFileId, true)
      }
      if (err.details?.upload_session_id === undefined && err.details?.lease_expired === undefined) {
        throw new FileChangedElsewhereError()
      }
      throw err
    }
    serverFileId = init.file_id
    leftOpen.delete(requestedFileId)
    totalChunks = init.chunk_count
    // Task 2062: both protocols answer with the pool's country at init.
    country = fileStorageCountry(init)
    // A fresh session holds no frames: nothing to resume, nothing recorded yet.
    sessionFormat = undefined
    resumingStoredFrames = false
    if (init.protocol !== 'v2') return

    uploadSessionId = init.upload_session_id
    ownSession = init.upload_session_id
    objectVersionId = init.object_version_id
    options.onSession?.({ sessionId: init.upload_session_id, versionId: init.object_version_id })
    chunkBytes = init.chunk_size_bytes
    region = init.region
    // Frame 0 is sealed before init at the client's chunk size: a server plan that differs would
    // leave the commitment bound to frames that are never sent. Refuse rather than seal wrongly.
    if (sealed.name !== null && chunkBytes !== sealed.chunkBytes) {
      await disposePrepared()
      throw new Error('The server chose a different chunk size than this upload sealed; nothing was written.')
    }
  }

  // L13 (SF-0001): a stored session is adopted only when THIS client marked
  // its id as its own; `planResume` (upload-resume.ts) is the one rule, shared
  // with the Drive resume banner. A resume writes under the id it resumes, so
  // the caller's key stays the key of the id this upload proposes.
  if (resumeFileId !== undefined && resumeFileId !== fileId) {
    throw new Error('A resumed upload must write under the id it resumes.')
  }

  let fingerprint: string
  if (resumeFileId) {
    // Caller explicitly wants to resume this file ID
    serverFileId = resumeFileId
    fingerprint = await computeFingerprint(file)
    const existing = await findByFingerprint(fingerprint, userId)
    const record = existing?.fileId === resumeFileId ? existing : null
    const plan = record ? await planStoredSession(record) : null
    if (record && plan && plan.kind !== 'resume') {
      await restartStoredSession(record, plan)
      await persistResumeState()
    } else {
      adoptRecordedReplacePin(record, resumeFileId)
      if (record?.upload_session_id) {
        uploadSessionId = record.upload_session_id
        objectVersionId = record.object_version_id ?? null
        chunkBytes = record.chunk_size_bytes ?? LEGACY_FALLBACK_CHUNK_SIZE_BYTES
        totalChunks = record.chunk_count ?? record.totalChunks
        region = record.region ?? null
        country = recordedCountry(record)
        resumingStoredFrames = true
        sessionFormat = record.chunk_format
      } else {
        if (record) {
          chunkBytes = record.chunk_size_bytes ?? LEGACY_FALLBACK_CHUNK_SIZE_BYTES
          totalChunks = record.chunk_count ?? record.totalChunks
          region = record.region ?? null
          country = recordedCountry(record)
        }
        try {
          const status = await getUploadStatus(resumeFileId)
          skipChunks = new Set(status.uploaded_chunks)
          resumingStoredFrames = true
          sessionFormat = record?.chunk_format
        } catch {
          // Status check failed — server record may be gone, start fresh
          skipChunks = new Set()
          // A resume has no commitment of its own (no target, no minted id): restart commit-sealed,
          // never through the bare-id writer, whose v2 content core refuses to read.
          await restartInFreshSession()
        }
      }
    }
  } else {
    // Check IndexedDB for a matching fingerprint. A browser that can't read it has nothing to go on from.
    fingerprint = await computeFingerprint(file)
    const existing = await findByFingerprint(fingerprint, userId).catch(() => null)

    if (
      existing &&
      existing.fileId === fileId &&
      existing.fileSize === file.size
    ) {
      const plan = await planStoredSession(existing)
      if (plan.kind !== 'resume') {
        await restartStoredSession(existing, plan)
      } else {
        // Found a prior upload — check server status
        serverFileId = existing.fileId
        chunkBytes = existing.chunk_size_bytes ?? LEGACY_FALLBACK_CHUNK_SIZE_BYTES
        totalChunks = existing.chunk_count ?? existing.totalChunks
        region = existing.region ?? null
        country = recordedCountry(existing)
        adoptRecordedReplacePin(existing, fileId)
        if (existing.upload_session_id) {
          uploadSessionId = existing.upload_session_id
          objectVersionId = existing.object_version_id ?? null
          resumingStoredFrames = true
          sessionFormat = existing.chunk_format
        } else {
          try {
            const status = await getUploadStatus(existing.fileId)
            skipChunks = new Set(status.uploaded_chunks)
            resumingStoredFrames = true
            sessionFormat = existing.chunk_format
          } catch {
            // Server doesn't know about it anymore — start fresh
            await removeUploadState(existing.fileId)
            await startUpload()
          }
        }
      }
    } else {
      if (existing && existing.fileId !== fileId) {
        // A stored session for another id is not this upload's: only its local
        // record goes. It is NOT abandoned server-side. The only abandon the
        // server offers is file-wide (`POST /files/{id}/upload/abandon` takes
        // no session id), so it would end whatever upload that row holds NOW,
        // possibly another tab's or device's live one, on nothing more than a
        // content-fingerprint match (same rule as restartInFreshSession,
        // web#170). The server's lease sweep ends the stale session.
        await removeUploadState(existing.fileId)
      }
      // No prior upload — start fresh
      await startUpload()
    }

    // Save state to IndexedDB for future resume
    await persistResumeState()
  }

  /**
   * The plan for a stored session that names this upload's id. A caller that
   * targets that id as a listed row it is replacing already passed the row's
   * own stored name (`replaceOf`, read and pinned above): an unmarked record
   * then restarts as a version of it, with no second lookup. Otherwise the
   * one rule decides (`planResume`), looking the row up when it needs to.
   */
  async function planStoredSession(record: UploadState): Promise<ResumePlan> {
    if (record.selfMinted !== true && options.replaceOf) {
      return { kind: 'restart-version', fileId, resumeFileId: fileId, replaceOf: options.replaceOf }
    }
    return planResume(record, { mintId: () => mintFileId(masterKey, sharedFolderContext), lookupRow: (id) => lookupOwnRow(id, fileKey) })
  }

  /**
   * Init the fresh session of a restart of OUR OWN stored session (the user picked this paused file).
   * The server may still hold the killed session of that row under its lease (409): it is this
   * client's own, so it is abandoned once (the row keeps its current version) and the init is retried.
   */
  async function startOverOwnSession(record: UploadState | null | undefined, id: string): Promise<void> {
    // The abandon is file-wide: only when the 409 proves the open session is ours or stale (upload-resume.ts).
    await initOverOwnSession(() => startUpload(id), () => abandonUpload(id), record?.upload_session_id)
  }

  /**
   * L13: a stored session this client did not mark as its own (written before
   * the marker existed) is never adopted: no stored frame, chunk status or
   * session of it is reused, and it is not abandoned (see above). The upload
   * starts over in a fresh init, recorded with the marker by the caller.
   *
   * - `restart-version`: a new version of that same row. It sends the row's
   *   OWN stored name, byte for byte, and writes in the format that name's pin
   *   records (SF-0001 round 3): a freshly sealed name carries no pin, and if
   *   the row were gone the server would insert it. Its record is kept until
   *   the fresh init succeeded (the new record then replaces it), so a refused
   *   init (a live lease: 409) leaves it on offer.
   * - `refuse`: the row is gone, trashed or does not authenticate. Nothing is
   *   sent; the record goes (it can never restart) and the error says why.
   * - `restart-new`: a create record's id may be the server's, so it is never
   *   proposed again: the upload moves to a fresh id minted here, with its own
   *   key and name.
   */
  async function restartStoredSession(record: UploadState, plan: ResumePlan): Promise<void> {
    if (plan.kind === 'restart-version') {
      if (!options.replaceOf) {
        await openTarget(plan.replaceOf.nameEncrypted)
        replacePin = await readReplacedPin(plan.replaceOf.nameEncrypted)
        nameEncrypted = plan.replaceOf.nameEncrypted
      }
    } else if (plan.kind === 'refuse') {
      await removeUploadState(record.fileId)
      throw new PausedVersionRefusedError(plan.reason)
    } else {
      // F9: a fresh id minted here keeps its tag; core re-checks it before the
      // restarted create seals anything under that id (L13).
      if (plan.kind === 'restart-new' && plan.newItemId) {
        if (plan.newItemId.idText !== plan.fileId) {
          throw new Error('new-item id mismatch: the restarted upload writes an id it did not mint')
        }
        await ownedItem.resume(masterKey, plan.newItemId.idText, plan.newItemId.tag)
        newItemId = plan.newItemId
        foreignNew = await ownedItem.isForeign(plan.newItemId.idText)
        foreignCreate = foreignNew && sharedFolderContext?.format !== 'l7'
      }
      await removeUploadState(record.fileId)
      await writeUnderOwnId(plan.fileId)
    }
    await startOverOwnSession(plan.kind === 'restart-version' ? record : null, serverFileId)
  }

  /** Move this upload to an id minted here: its own key, and its name sealed under it. */
  async function writeUnderOwnId(id: string): Promise<void> {
    const ownKey = await deriveFileKey(masterKey, id)
    ownKeys.push(ownKey)
    releaseOwnId?.()
    releaseOwnId = holdUpload(id)
    serverFileId = id
    activeFileKey = ownKey
    nameEncrypted = await encryptMetadata(activeFileKey)
  }

  /** Best effort: a full disk or a browser without storage only means that a reload can't offer this upload again. */
  async function persistResumeState(): Promise<void> {
    const pin = pinForCurrentFile()
    await saveUploadState({
      userId,
      fingerprint,
      fileId: serverFileId,
      fileName: file.name,
      fileSize: file.size,
      totalChunks,
      upload_session_id: uploadSessionId,
      object_version_id: objectVersionId,
      chunk_size_bytes: chunkBytes,
      chunk_count: totalChunks,
      region,
      country,
      chunk_format: sessionFormat,
      // Recorded only under the file it belongs to, with that file's id.
      ...(pin !== null ? { replace_pin: pin, replace_pin_file_id: serverFileId, replaces: options.replaces } : {}),
      // L13 (SF-0001): after the init echo check, this id is one this client
      // chose — its own minted id, or the listed row's id for a replace.
      selfMinted: true,
      parentId: parentId ?? null,
      createdAt: Date.now(),
    }).catch(() => {})
  }

  /**
   * A resumed REPLACE writes with the pin it applied before (recorded from the
   * replaced file's authenticated metadata). A caller's fresh `replaceOf` read
   * wins; a record without a pin is a new file, which never pins.
   *
   * The pin is adopted ONLY when the record says it belongs to the very file
   * being resumed (`replace_pin_file_id === record.fileId === resumedId`). A
   * pin recorded for another file, or with no owning id (written before this
   * rule, by unmerged web#170 builds only), is never applied: applied to a
   * remapped new file it would restart a v1 session and write v2 content
   * under an unpinned name.
   */
  function adoptRecordedReplacePin(
    record: Pick<UploadState, 'fileId' | 'replace_pin' | 'replace_pin_file_id'> | null | undefined,
    resumedId: string,
  ): void {
    if (pinForCurrentFile() !== null || !record || record.replace_pin === undefined) return
    if (record.fileId !== resumedId || record.replace_pin_file_id !== resumedId) return
    replacePin = toContentPin(record.replace_pin)
  }

  /**
   * Core said restart: never PUT into the old session again. Init a fresh
   * session for the same file id and record it, then upload from chunk 0.
   *
   * The old session is NOT abandoned from here. The only abandon the server
   * offers is file-wide (`POST /files/{id}/upload/abandon` takes no session
   * id): it reverts or deletes whatever upload the file holds NOW, which may
   * be another tab's or device's live upload rather than the session this
   * stale record names (Codex P1, web#170). The init decides instead: a
   * session whose lease expired is taken over inside the init (the server's
   * own abandon core), and a live one answers 409, so the upload fails here
   * with nothing touched.
   *
   * The old resume record is kept until the fresh init has succeeded and its
   * own record is written (same file id: the write replaces it). If the init
   * fails (offline, a timeout, the 409 above) the paused upload stays on
   * offer and can be retried (Codex P2, web#170).
   */
  async function restartInFreshSession(): Promise<void> {
    throwIfCancelled()
    let staleRecordId: string | null = null
    // The user resumed a stored session of ours that a v2 writer cannot continue, and nothing seals
    // without the commitment: a replace (its record pins its own row) restarts as a version of the row
    // as it is NOW; a create has no stored tag, so it restarts under a fresh id minted here.
    if (!commitsVersion()) {
      if (replacePin !== null) {
        const row = await lookupOwnRow(serverFileId, activeFileKey)
        if (row.state !== 'live') {
          await removeUploadState(serverFileId)
          throw new PausedVersionRefusedError(row.state)
        }
        await openTarget(row.nameEncrypted)
        replacePin = await readReplacedPin(row.nameEncrypted)
      } else {
        const minted = await mintFileId(masterKey, sharedFolderContext)
        await ownedItem.resume(masterKey, minted.idText, minted.tag)
        newItemId = minted
        foreignNew = sharedFolderContext !== undefined
        foreignCreate = foreignNew && sharedFolderContext?.format !== 'l7'
        staleRecordId = serverFileId
        await writeUnderOwnId(minted.idText)
      }
    }
    const id = serverFileId
    const hadSession = uploadSessionId
    skipChunks = new Set()
    uploadSessionId = null
    objectVersionId = null
    chunkBytes = fallbackPlan.chunk_size_bytes
    totalChunks = fallbackChunkCount
    region = null
    await startOverOwnSession(hadSession ? ({ upload_session_id: hadSession } as UploadState) : null, id)
    // A create restarted under a fresh id: the old id's record goes only now that the fresh init succeeded.
    if (staleRecordId !== null && staleRecordId !== id) await removeUploadState(staleRecordId)
    // Same id (the init answer is checked against it): this write replaces
    // the old record.
    await persistResumeState()
  }

  // Transfers every chunk against the CURRENT session and completes it. Run
  // again from chunk 0 (with a fresh encryptor) after a re-init.
  async function transferAndComplete(): Promise<DriveFile> {
    throwIfCancelled()
    // The key goes first, on every attempt: a file that lands in a shared folder is one its people can open.
    if (sharedFolderContext) {
      await addSharedFolderKey(sharedFolderContext, serverFileId, false, activeFileKey, signal).catch((err: unknown) => {
        // The server no longer has the file of a stored session: start over, never resume it.
        if (resumingStoredFrames && err instanceof ApiError && err.status === 400) throw new SessionRestartRequired()
        throw err
      })
    }

    let completedChunks = skipChunks.size

    report({
      stage: 'Uploading',
      progress: Math.round((completedChunks / totalChunks) * 95),
      bytesUploaded: Math.min(completedChunks * chunkBytes, file.size),
      uploadedChunks: completedChunks,
      totalChunks,
      chunkSizeBytes: chunkBytes,
      region,
      country,
    })

    function reportProgress() {
      completedChunks++
      const bytesUploaded = Math.min(completedChunks * chunkBytes, file.size)
      report({
        stage: 'Uploading',
        progress: Math.round((completedChunks / totalChunks) * 95),
        bytesUploaded,
        uploadedChunks: completedChunks,
        totalChunks,
        chunkSizeBytes: chunkBytes,
        region,
        country,
      })
    }

    // Report initial progress for skipped chunks
    if (skipChunks.size > 0) {
      const bytesUploaded = Math.min(skipChunks.size * chunkBytes, file.size)
      report({
        stage: 'Uploading',
        progress: Math.round((skipChunks.size / totalChunks) * 95),
        bytesUploaded,
        uploadedChunks: skipChunks.size,
        totalChunks,
        chunkSizeBytes: chunkBytes,
        region,
        country,
      })
    }

    // ── Streaming encryption via the shared core ChunkEncryptor ───────────────
    // Create the worker-owned encryptor now that the init has fixed the chunk
    // plan. The per-file key is derived ONCE inside core from masterKey +
    // serverFileId (the id this client proposed; L13 checks every answer
    // against it) — the SAME derivation that produced `activeFileKey` — so we
    // pass masterKey here and keep `activeFileKey` only for the metadata,
    // thumbnail, and folder-share paths below.
    //
    // If the v2 server overrode the chunk size, pin the encryptor to that exact
    // size so its internal plan can't diverge from the slices we PUT. Otherwise
    // use the web ladder, which is identical to the `planChunks()` proposal above
    // (both call core's `plan_chunks`), so chunk_count stays consistent with init.
    const serverOverrodeChunkSize = chunkBytes !== fallbackPlan.chunk_size_bytes
    // The encryptor `startUpload` sealed before init (frame 0, commitment, name), if any. A legacy
    // upload (no write target, no minted id) whose server plan differs falls back to the id-bound
    // derive at the server's chunk size; a protected one never does (it refused at init).
    let sealed = prepared
    prepared = null
    if (sealed && serverOverrodeChunkSize && sealed.name === null) {
      await sealed.enc.dispose()
      sealed = null
    }
    if (!sealed && (!serverOverrodeChunkSize || commitsVersion())) {
      // A resume that never inits (continuing stored frames): seal now, same rule.
      sealed = await prepareWrite()
      prepared = null
    }
    // A resume never writes with the bare-id encryptor: no commitment, so core refuses the content.
    if (!sealed && resumeFileId && !commitsVersion()) {
      throw new Error('resume would write without a version commitment')
    }
    const enc = sealed
      ? sealed.enc
      : await startEncryptedStreamWithChunkSize(masterKey, serverFileId, file.size, chunkBytes)
    const frame0 = sealed?.frame0
    const sharedWrite = await isSharedWrite()
    const versionName = sealed?.name ?? undefined

    try {
      // Replace of an existing file (or a version of it): write in the format
      // its recorded pin requires, before the first chunk. A new file has no
      // pin and writes core's write format.
      const pin = pinForCurrentFile()
      if (pin !== null && !sealed && !target) {
        await enc.applyRecordedPin(pin)
      }

      // Core's resume rule decides whether stored frames may be continued.
      const writing = await enc.format()
      if (resumingStoredFrames && (await enc.resumePolicy(sessionFormat)) !== 'continue') {
        throw new SessionRestartRequired()
      }
      // Record which frames this session holds BEFORE the first PUT.
      if (sessionFormat !== writing) {
        sessionFormat = writing
        await persistResumeState()
      }

      // Push EVERY chunk in order so the encryptor's nonce/index/count stay in
      // lockstep with finish()'s integrity guard — INCLUDING chunks the server
      // already has on resume: we still push them to advance the stream, we just
      // don't re-PUT them. A sealed chunk may arrive in any order and more than
      // once, so a few are on their way at the same time; the next one is only
      // read when there is room, which bounds the memory.
      const lanes = uploadSessionId ? putsAtOnce(chunkBytes) : 1
      const onTheWay = new Set<Promise<void>>()
      const failed: { err: unknown }[] = []
      const stop = new AbortController()
      const stopAll = () => stop.abort()
      const fail = (err: unknown) => {
        // The first one says what went wrong; the others end with it.
        failed.push({ err })
        stopAll()
      }
      signal?.addEventListener('abort', stopAll, { once: true })
      try {
        for (let i = 0; i < totalChunks; i++) {
          while (onTheWay.size >= lanes) await Promise.race(onTheWay)
          if (failed.length > 0) break
          throwIfCancelled()

          const start = i * chunkBytes
          const end = Math.min(start + chunkBytes, file.size)
          const buffer = i === 0 && frame0 ? new ArrayBuffer(0) : await file.slice(start, end).arrayBuffer()
          // pushChunk transfers the plaintext into the worker (zero-copy) and
          // returns the full wire frame (nonce || ciphertext || tag) to PUT directly.
          const frame = i === 0 && frame0 ? frame0 : await enc.pushChunk(new Uint8Array(buffer))

          if (skipChunks.has(i)) continue // already uploaded — pushed for alignment only

          const put: Promise<void> = withNetworkRetry(() => {
            throwIfCancelled()
            return uploadChunk(serverFileId, i, frame, uploadSessionId, stop.signal, sharedWrite)
          }, stop.signal, { patient, busy: true, onWait: watch })
            .then(reportProgress)
            .catch(fail)
            .finally(() => { onTheWay.delete(put) })
          onTheWay.add(put)
        }
      } catch (err) {
        fail(err)
      } finally {
        // Nothing of this attempt is still on its way when it ends, so what follows sees a settled session.
        await Promise.all(onTheWay)
        signal?.removeEventListener('abort', stopAll)
      }
      if (failed.length > 0) throw failed[0].err

      throwIfCancelled()

      // Integrity guard: confirms all planned chunks were emitted and the
      // ciphertext total matches before we tell the server the upload is done.
      // A shrinking/corrupt source throws here and surfaces as an upload error.
      await enc.finish()
    } catch (err) {
      // Free the worker-side encryptor for aborted/failed uploads. No-op after
      // a successful finish() (the handle is already gone).
      await enc.dispose()
      throw err
    }

    // L13: completeUpload throws ServerChangedItemIdError (stage `complete`)
    // when the answer names any id but this upload's. That happens before the
    // resume record is dropped, and no key is ever published for the answer's
    // id. The record is KEPT
    // (the bytes went up under this upload's own id, and the file may exist):
    // the Drive resume banner offers this file again and first asks the server
    // whether it arrived, as a Retry of the card does. Nothing is abandoned
    // (the upload may have committed).
    const complete = () => {
      throwIfCancelled()
      return completeUpload(serverFileId, uploadSessionId, versionName, sharedWrite)
    }
    // Without a session (the older route) a second one is not known to be harmless.
    if (!uploadSessionId) return complete()
    const completed = await withNetworkRetry(complete, signal, { patient, busy: true, onWait: watch })
    // The first one did arrive and only its answer was lost: this answer names the file and nothing else of it.
    if (!(completed as { already_completed?: boolean }).already_completed) return completed
    return getFile(serverFileId).catch(() => completed)
  }

  // ── Upload chunks + complete ──────────────────────
  // Task 1589: a v2 session the server swept (lease expired while the tab was
  // closed / the laptop slept) answers 404 (or 400 "not writable: expired").
  // runWithSessionReinit then drops the dead resume entry, re-inits ONCE for
  // the same file id and runs transferAndComplete again from chunk 0.
  // A resume refused by core's rule restarts ONCE in a fresh session.
  async function transferObeyingResumeRule(): Promise<DriveFile> {
    try {
      return await transferAndComplete()
    } catch (err) {
      if (!(err instanceof SessionRestartRequired)) throw err
    }
    await restartInFreshSession()
    return transferAndComplete()
  }

  // A failed chunk PUT or `complete` (a 500, a refusal, a dropped connection) must not leave THIS upload's
  // session pending for its whole lease (3600 s: the file would sit "upload pending" for an hour). The
  // failure abandons it (best effort, the original error still surfaces) so the retry starts clean.
  // Not for: a cancel (the caller abandons that, see 1571), an answer naming another id (the upload may
  // have committed, see the `complete` note above), or a session the server already swept.
  // Nor for a session taken from a stored record: another tab can be running it.
  const abandonOwnSessionOnFailure = async (err: unknown): Promise<void> => {
    // No session of ours open (a restart whose init was refused leaves it null): the open one is another device's.
    if (uploadSessionId === null || uploadSessionId !== ownSession) return
    if (signal?.aborted || (err as { name?: string } | null)?.name === 'AbortError') return
    if (isServerChangedItemIdError(err) || err instanceof UploadRestartFailedError || isUploadSessionGone(err)) return
    // The abandon is file-wide, so it is only sent while this session is the open one: a `complete` that
    // did arrive closed it, and the file can be taking another device's version by now.
    const own = uploadSessionId
    if (await anyStillOpen(serverFileId, [own])) {
      await abandonUpload(serverFileId).then(
        () => { leftOpen.delete(serverFileId) },
        () => rememberLeftOpen(serverFileId, own),
      )
    }
  }

  const fileMeta = await runWithSessionReinit({
    attempt: transferObeyingResumeRule,
    hasSession: () => uploadSessionId !== null,
    // Throws before there is a promise: the caller only ignores a removal that failed.
    dropResumeEntry: () => {
      throwIfCancelled()
      return removeUploadState(serverFileId)
    },
    reinit: async () => {
      throwIfCancelled()
      const requested = serverFileId
      uploadSessionId = null
      objectVersionId = null
      skipChunks = new Set()
      chunkBytes = fallbackPlan.chunk_size_bytes
      totalChunks = fallbackChunkCount
      region = null
      await startUpload(requested)
      await persistResumeState()
    },
    signal,
  }).catch(async (err: unknown) => {
    await abandonOwnSessionOnFailure(err)
    throw err
  })

  // Clean up IndexedDB state on success. The file is in, whatever this browser does with its record.
  await removeUploadState(serverFileId).catch(() => {})

  await uploadThumbnails(serverFileId, file, activeFileKey, fileMeta.version_number)

  report({ stage: 'Done', progress: 100 })
  return fileMeta
}

/**
 * An item's key, sealed under the shared folder's key in the format of `ctx`: bound to (shared root, this
 * item, its kind) for a custody folder (L7), the legacy invite format only for an invite-only folder (L7b).
 */
export async function sealSharedFolderKey(
  ctx: SharedFolderUploadContext,
  itemId: string,
  isFolder: boolean,
  key: Uint8Array,
): Promise<string> {
  const { sealFolderChild } = await import('./folder-share-crypto')
  return sealFolderChild(ctx.format, ctx.folderKey, { rootId: ctx.sharedFolderId, itemId, isFolder }, key)
}

/** Whether the folder has a custody record now. A lookup that fails is no answer, and throws. */
async function hasCustodyRecord(folderId: string, signal?: AbortSignal): Promise<boolean> {
  const { noCustodyRecord } = await import('./folder-share-crypto')
  const { getSharedFolder } = await import('./api')
  try {
    await withNetworkRetry(() => getSharedFolder(folderId), signal)
    return true
  } catch (err) {
    if (noCustodyRecord(err)) return false
    throw err
  }
}

/**
 * Runs `send`, which seals a key in the format of the context it is handed and sends it. The owner's app may
 * convert the folder to L7 at any moment: the server then refuses the legacy format, and with a custody record
 * there `ctx` goes to L7 and `send` runs once more, under the same folder key (a conversion keeps it). An L7
 * context never goes back. `send` gets a copy, so another upload that converts `ctx` meanwhile can't change
 * the format between sealing and sending.
 */
export async function sendInFolderFormat<T>(
  ctx: SharedFolderUploadContext,
  send: (ctx: SharedFolderUploadContext) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const current = { ...ctx }
  try {
    return await send(current)
  } catch (err) {
    if (current.format !== 'legacy_invite' || !isUpgradeRequired(err)) throw err
    if (!(await hasCustodyRecord(ctx.sharedFolderId, signal))) throw err
  }
  // L7d: recorded before the key is used.
  markCustodySeen(ctx.sharedFolderId)
  ctx.format = 'l7'
  return send({ ...ctx })
}

/**
 * Registers the key of an item in a shared folder, wrapped under the folder key. The item must be known to
 * the server (an upload from its init on, a folder once it is made); sending the same key again is harmless.
 */
export async function addSharedFolderKey(
  ctx: SharedFolderUploadContext,
  itemId: string,
  isFolder: boolean,
  key: Uint8Array,
  signal?: AbortSignal,
): Promise<void> {
  const { folderKeyId, wireWrapFormat } = await import('./folder-share-crypto')
  const { addFolderKeys } = await import('./api')
  const keyId = await folderKeyId(ctx.folderKey)
  await sendInFolderFormat(ctx, async (current) => {
    const encryptedKey = await sealSharedFolderKey(current, itemId, isFolder, key)
    await withNetworkRetry(
      () => addFolderKeys(ctx.inviteId, [{ file_id: itemId, encrypted_file_key: encryptedKey }], keyId, wireWrapFormat(current.format)),
      signal,
    )
  }, signal)
}

/**
 * Makes and uploads the encrypted thumbnails of an image file (medium + large); best effort.
 * `version`: which version of the file `file` is, when it is known.
 */
export async function uploadThumbnails(fileId: string, file: File, fileKey: Uint8Array, version?: number): Promise<void> {
  try {
    const { isImageType, generateThumbnails, encryptAndUploadThumbnail, encryptAndUploadLargeThumbnail } = await import('./thumbnail')
    if (!isImageType(file.type)) return
    await previewWork.run(async () => {
      const { medium, large } = await generateThumbnails(file)
      try {
        if (medium) await encryptAndUploadThumbnail(fileId, medium, fileKey, version)
      } catch { /* best effort */ }
      try {
        if (large) await encryptAndUploadLargeThumbnail(fileId, large, fileKey, version)
      } catch { /* best effort */ }
    })
  } catch {
    // Thumbnail generation is best-effort
  }
}
