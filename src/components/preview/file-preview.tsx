// The preview overlay that picks and hosts the right renderer for a file.
import { useCallback, useEffect, useRef, useState, type ComponentType, type Ref } from 'react'
import { listVersions, type DriveFile, type FileVersion, type VersionListItem } from '../../lib/api'
import { decryptToBlob, decryptVersionToBlob, encryptedDownload, saveBlobAs, streamOverCapDownload, TooLargeToDownloadHereError, type TransferProgress } from '../../lib/encrypted-download'
import { OWNER_REPAIR_READ_ONLY, isOwnerRepairReadOnly } from '../../lib/owner-repair'
import { ownerWriteRefusal, restoreOwnerVersion } from '../../lib/owner-write-guard'
import {
  TooLargeToPreviewError,
  WHOLE_FILE_MEDIA_CAP_BYTES,
  chooseDownloadAction,
  getExtension,
  wholeFileMediaCapCopy,
} from '../../lib/preview-load-policy'
import { formatSize } from '../../lib/format-size'
import { userFriendlyError } from '../../lib/user-friendly-error'
import {
  HEIC_IMAGE_EXTS,
  HEIC_IMAGE_MIMES,
  IMAGE_EXTENSIONS_SET,
  RAW_IMAGE_EXTS,
  RAW_IMAGE_MIMES,
  ZIP_EXTS,
  getKindLabel,
  hasPreview,
  resolveEditableKind,
} from './file-kinds'
import {
  DownloadPromptCard,
  OverCapCard,
  PreviewErrorCard,
  PreviewProgress,
  ReadOnlyEditorNotice,
  StreamErrorCard,
  UNSUPPORTED_TYPE_COPY,
} from './file-preview-cards'
import { createTransferThrottle } from '../../lib/progress-throttle'
import {
  fetchAndDecryptLargeThumbnail,
  fetchAndDecryptThumbnail,
  listedPictureBytes,
  openLargePicture,
  openThumbnail,
} from '../../lib/thumbnail'
import { PreviewChrome } from './preview-chrome'
import { InfoRail, CONTENT_CIPHER_LABEL } from './info-rail'
import { VersionScrubber } from './version-scrubber'
import { VideoPreview } from './video-preview'
import { AudioPreview } from './audio-preview'
import { useMediaStream } from '../../lib/media-stream/use-media-stream'
import { DOWNLOAD_CARD_COPY, mediaKindFor } from '../../lib/media-stream/path'
import { MAX_ZOOM, MIN_ZOOM, ZOOM_STEP, pickRenderer, type ImageControlProps } from './pick-renderer'
import { ZipListingPreview } from './zip-listing-preview'
import { lazyPart } from './lazy-part'
import { listZipInPieces } from '../../lib/preview-zip'
import type { ZipListing } from '../../lib/zip-listing'
import type { StandIn } from './image-preview'
import { preparePictures, standInFrom } from './preview-pictures'
import type { RawExifInfo } from '../../lib/raw-embedded-jpeg'
import { Icon } from '@beebeeb/shared'
import { useToast } from '../toast'
import { useKeys } from '../../lib/key-context'
import { contentKeyBytes, isRequestUpload, type ContentKey } from '../../lib/request-row'
import { needsOwnership, sharedRootFor } from '../../lib/owner-adoption'
import { sayCopyUnpublished } from '../../lib/owner-upload-key'
import { sharedFoldersEnabled } from '../../lib/use-feature-flag'
import { useAuth } from '../../lib/auth-context'
import { decryptFileMetadata } from '../../lib/crypto'
import { checkEditability, type EditabilityResult } from '../../lib/text-editability'
import type { FileEditorHandle } from '../editor/file-editor'
type EditorPartProps = { ref?: Ref<FileEditorHandle> } & Record<string, unknown>
const FileEditor = lazyPart<EditorPartProps>(
  () => import('../editor/file-editor').then((m) => m.FileEditor as unknown as ComponentType<EditorPartProps>),
)
import { readText, type TextForm } from '../editor/draft'
import { useLeaveWarning } from '../../hooks/use-leave-warning'
import { useStayQuestion } from '../editor/use-stay-question'
import { UnsavedChangesDialog } from '../editor/unsaved-changes-dialog'
import { resolveOfficeFileKind } from '../../lib/office/office-file-kind'
import { isOfficeLabsEnabled } from '../../lib/office/office-labs'
import { rawInfoRowsOf } from '../../lib/raw-info-rows'
import { formatDocumentDate } from '../../lib/dates'
import { SharedItemNotReadyError } from '../../lib/shared-item-key'
import { remakePictures } from '../../lib/restored-picture'

interface FilePreviewProps {
  file: DriveFile
  /** Pre-decrypted filename. If not provided, component will attempt to decrypt. */
  decryptedName?: string
  onClose: () => void
  /** Fires after a successful "Restore this version" so the parent can refresh listings. */
  onVersionRestored?: () => void | Promise<void>
  /** Prev/next navigation callbacks for image galleries */
  onPrev?: () => void
  onNext?: () => void
  hasPrev?: boolean
  hasNext?: boolean
  /** The files those callbacks go to, the likeliest first: their pictures are fetched once this file is there. */
  neighbours?: DriveFile[]
  /** Open straight into the text editor once the file is known editable —
   *  set for a file just created from Drive's "+ New" menu (task 1582). */
  startInEditMode?: boolean
  /** The folder being browsed, so a guest-added row can find its shared root. */
  folderId?: string
  /** Trash this file — offered on the "can't open" card so the row is actionable. */
  onDelete?: (file: DriveFile) => void | Promise<void>
  /** Set for a file in a folder that somebody else shared: its key, and nothing that only an owner can do is offered. */
  memberKey?: (file: DriveFile) => Promise<Uint8Array>
}

/** A file this soon after the one before it is only passed: what it needs is fetched when it stays. */
const PASSING_MS = 400
const STAYS_MS = 150
/** How long a file without its name waits before it is shown as it comes. */
const NAME_WAIT_MS = 5000
/** The longest side of a photo from a phone, for the place that its small picture takes. */
const CAMERA_PX = 4000

/**
 * Whether the load effect waits for the decrypted name before it chooses a
 * way to show the file. An archive is named by its extension, so it cannot be
 * told from any other file until the name is here.
 */
export function shouldWaitForName(facts: {
  nameIsKnown: boolean
  isRequestRow: boolean
  waitOver: boolean
}): boolean {
  return !facts.nameIsKnown && !facts.isRequestRow && !facts.waitOver
}

/**
 * The version list for a Download, asking for it when the chosen row is not
 * here yet: the request under way is joined, or one more is made.
 */
export async function waitForVersionRow(
  selectedVersionId: string | null,
  versions: FileVersion[] | null,
  pending: Promise<FileVersion[] | null> | null,
  fetchList: () => Promise<FileVersion[] | null>,
): Promise<FileVersion[] | null> {
  if (selectedVersionId === null || versions?.some((v) => v.id === selectedVersionId)) return versions
  const list = await (pending ?? fetchList()).catch(() => null)
  return list ?? versions
}

/** The size that counts for a Download is the chosen version's; the row's own when there is none. */
export function versionDownloadOverCap(
  capCopy: string | null,
  version: { size_bytes: number } | null | undefined,
  file: { size_bytes: number },
): boolean {
  return capCopy !== null || (version ?? file).size_bytes > WHOLE_FILE_MEDIA_CAP_BYTES
}

/** Which pictures made from a file it can start with; null when it is no photo. */
function startOf(name: string, mime: string | null): 'picture' | 'heic' | 'raw' | null {
  const ext = getExtension(name)
  // A HEIC opens with its large picture; the small one only stands in until
  // the original is decoded. A camera RAW always reads the original: its
  // camera details are in there.
  if (HEIC_IMAGE_EXTS.has(ext) || HEIC_IMAGE_MIMES.has(mime ?? '')) return 'heic'
  if (RAW_IMAGE_EXTS.has(ext) || RAW_IMAGE_MIMES.has(mime ?? '')) return 'raw'
  // TIFF starts with a picture too, however large the file is: `pickRenderer`
  // gives it to its decoder only once `blobIsOriginal` is true, so a WebP
  // never reaches utif2 (task 1574).
  return mime?.startsWith('image/') || IMAGE_EXTENSIONS_SET.has(ext) ? 'picture' : null
}

/**
 * Whether the preview should ask the server for the version list. Drive rows
 * carry no `version_number` (the server's file list omits it; the list route
 * returns `current_version` and per-item `version_number`), so only a row that
 * SAYS it is version 1 skips the fetch. The scrubber hides itself for <= 1.
 */
export function shouldFetchVersions(file: { version_number?: number | null }): boolean {
  return file.version_number == null || file.version_number > 1
}

/** The version a row is of: the lists give it inside download_version, the tree as version_number. */
function versionOf(file: DriveFile): number | null {
  return file.version_number ?? file.download_version?.version_number ?? null
}

export function FilePreview({ file, decryptedName: decryptedNameProp, onClose, onVersionRestored, onPrev, onNext, hasPrev, hasNext, neighbours, startInEditMode, folderId, onDelete, memberKey }: FilePreviewProps) {
  const { getFileKeyForFile, getRequestRow, getFileKeyForSharedFile, getSharedFileOrigin, getMasterKey, getResidentUserId, isUnlocked } = useKeys()
  // SF-0002: the row's name or a version was sealed under the iOS Files-app
  // convention, so it is openable/downloadable but not writable in place.
  const ownerReadOnly = isOwnerRepairReadOnly(file.id)
  const [blob, setBlob] = useState<Blob | null>(null)
  /** True when `blob` holds the full original (non-image / fallback / version
   *  paths). False when `blob` is only a thumbnail (the thumbnail-first image
   *  path). The toolbar Download must always save the original — never a
   *  downscaled thumbnail — so it fetches the original when this is false. */
  const [blobIsOriginal, setBlobIsOriginal] = useState(false)
  /** The Downloads in flight, by file and version: each one shows only where it started. */
  const [saving, setSaving] = useState<ReadonlySet<string>>(new Set())
  /** Bytes saved so far by the download in flight, and which file and version it is of. */
  const [savedProgress, setSavedProgress] = useState<{ written: number; total: number | null; of: string } | null>(null)
  const [error, setError] = useState<string | null>(null)
  /** The file has no preview: it is not fetched at all. */
  const [noPreview, setNoPreview] = useState(false)
  /** An archive's list, read from its first and last pieces. */
  const [archive, setArchive] = useState<ZipListing | null>(null)
  /** Live whole-file transfer progress (LD-0001 PR-C); null before the first event. */
  const [transfer, setTransfer] = useState<TransferProgress | null>(null)
  /** Set when this load was skipped because the media is over the 2 GiB cap. */
  const [capCopy, setCapCopy] = useState<string | null>(null)
  /** The small picture of a photo, until the picture or the file it opens with takes its place. */
  const [standIn, setStandIn] = useState<StandIn | null>(null)
  /** The file whose stored pictures are not used (this browser can't show them, or it was just restored); it is read itself. */
  const [unreadableId, setUnreadableId] = useState<string | null>(null)
  /** Name and MIME type from the encrypted metadata (no MIME type for legacy files), and the file they are of. */
  const [localMeta, setLocalMeta] = useState<{ of: string; name: string; mimeType: string | null } | null>(null)

  // Image zoom + rotation state — reset on each new file
  const [zoom, setZoom] = useState(1)
  const [rotation, setRotation] = useState(0)
  // RAW EXIF summary (camera/lens/exposure), task 1574 — reported by
  // RawPreview once its worker-based extraction resolves; null for every
  // non-RAW file and reset on each new file below.
  const [rawExifInfo, setRawExifInfo] = useState<RawExifInfo | null>(null)
  const prevFileIdRef = useRef<string | null>(null)
  /** When this file came, and whether the one before it had only just come. */
  const cameRef = useRef({ at: -Infinity, passing: false })
  useEffect(() => {
    if (prevFileIdRef.current !== file.id) {
      const now = performance.now()
      cameRef.current = { at: now, passing: now - cameRef.current.at < PASSING_MS }
      setZoom(1)
      setRotation(0)
      setRawExifInfo(null)
      // The versions of the file before this one are not this one's.
      setVersions(null)
      setSelectedVersionId(null)
      // Navigating to a different file (prev/next) always leaves edit mode —
      // there is no cross-file unsaved draft to guard here since a plain
      // navigation only happens when nothing was dirty (the close/nav guard
      // below blocks it otherwise).
      setOpened(null)
      setDirty(false)
      setEditability(null)
      setDecoded(null)
      // Reset the save-conflict baseline to the NEW file's own version
      // immediately (PR #103 review thread) — the version-list-fetch effect
      // below only corrects it when the destination file has > 1 version
      // (it early-returns to `setVersions(null)` for a version-1 file
      // without touching this number), so navigating from a v5 file to a
      // v1 file left `currentVersionNumber` stuck at 5. A save opened on
      // that v1 file then compared a racing v2 against baseline 5 — no
      // conflict shown, silent overwrite. Reproduced live: see
      // e2e/1563-text-editor.spec.ts "prev/next resets the save-conflict
      // baseline".
      setCurrentVersionNumber(versionOf(file))
      setShareOrigin(undefined)
      prevFileIdRef.current = file.id
    }
  }, [file.id])

  // ── Text/markdown/code editor (task 1563) ────────────────────────────────
  const [opened, setOpened] = useState<{ id: string; text: string; form: TextForm } | null>(null)
  const editing = opened?.id === file.id
  const [dirty, setDirty] = useState(false)
  const [editability, setEditability] = useState<EditabilityResult | null>(null)
  const [decoded, setDecoded] = useState<{ text: string; form: TextForm } | null>(null)
  const [unsavedGuard, setUnsavedGuard] = useState<'close' | 'exit-edit' | 'leave' | null>(null)
  const leaveRef = useRef<(() => void) | null>(null)
  const editorRef = useRef<FileEditorHandle>(null)
  /** What is on screen: whether it is the full saved content, and its version number when that is known. */
  const contentRef = useRef<{ id: string; bytes: number; saved: boolean; version: number | null } | null>(null)
  /** Something came while the editor was open: read it once the editor closes. */
  const waitingRef = useRef(false)
  const [loadRound, setLoadRound] = useState(0)
  // The DOM node PreviewChrome's merged top bar renders while editing — the
  // editor's own Split preview / Wrap / Save controls portal into it (PR
  // #103 review: "double header" — see preview-chrome.tsx `onToolbarSlotReady`
  // and file-editor.tsx's `toolbarSlotEl`/`createPortal`). State (not a bare
  // ref) because the portal target needs a re-render once the ref callback
  // actually fires with the mounted node.
  const [toolbarSlot, setToolbarSlot] = useState<HTMLDivElement | null>(null)

  // Version state — only populated for files with > 1 version.
  const [versions, setVersions] = useState<FileVersion[] | null>(null)
  // Mirrors `versions` for the content-loading effect below (task 1563 bug
  // fix). That effect reads `versions` ONLY in its historical-version
  // branch (selectedVersionId !== null) — it used to also list `versions`
  // in its dependency array, so ANY setVersions() call (e.g. after a
  // task-1563 save refreshes the version list) re-ran the WHOLE effect even
  // while viewing the live version, re-fetching + re-decrypting the file
  // from the network using the now-STALE `file.size_bytes` prop (the parent
  // hasn't re-rendered with fresh metadata yet) against the server's
  // ALREADY-UPDATED ciphertext — a GCM tag mismatch ("decryption failed:
  // ciphertext is invalid or key is wrong"), reproduced live via the
  // task-1563 e2e save test. Reading the historical branch's lookup through
  // a ref (kept current, but NOT a dependency) fixes the live-view case
  // without changing behavior for the historical-version branch, which
  // still sees the latest array.
  const versionsRef = useRef<FileVersion[] | null>(null)
  const versionsRequestRef = useRef<{ fileId: string; promise: Promise<FileVersion[] | null> } | null>(null)
  useEffect(() => {
    versionsRef.current = versions
  }, [versions])
  const [nameWaitOver, setNameWaitOver] = useState(false)
  /** A Download waits on these before its button says it is busy. */
  const downloadingRef = useRef<Set<string>>(new Set())
  const [currentVersionNumber, setCurrentVersionNumber] = useState<number | null>(versionOf(file))
  // null = viewing the live current version; otherwise a historical version id.
  const [selectedVersionId, setSelectedVersionId] = useState<string | null>(null)
  const [versionLoading, setVersionLoading] = useState(false)
  // Bumped on every successful blob swap so the canvas key changes and
  // the renderer re-mounts with the decrypt-fade-in animation.
  const [renderKey, setRenderKey] = useState(0)
  const saveKey = `${file.id}/${selectedVersionId ?? ''}`
  const downloading = saving.has(saveKey)
  const progress = savedProgress?.of === saveKey ? savedProgress : null
  // Task 2237b: set when this row was added through a folder link and neither
  // the owner wrap nor the folder key opens it. `undefined` = not applicable,
  // `null` = cannot open with no known label.
  const [shareOrigin, setShareOrigin] = useState<string | null | undefined>(undefined)
  const { user } = useAuth()
  const { showToast } = useToast()
  const sharedFile = needsOwnership(file, user?.user_id)

  /** Every load path asks here: an ordinary file derives from the master key,
   *  a guest- or member-added row goes through the shared-folder resolver. */
  // `ownerDerived` says whether the key came from the owner's own derivation.
  // Only then may a content read ask core for the read-only repair key: a
  // shared-folder or foreign key is never switched to an owner key (SF-0002
  // review).
  const resolveFileKey = useCallback(async (): Promise<{
    key: ContentKey
    nameKey: Uint8Array | null
    name: string | null
    mimeType: string | null
    ownerDerived: boolean
  }> => {
    if (memberKey) { const key = await memberKey(file); return { key, nameKey: key, name: null, mimeType: null, ownerDerived: false } }
    // 2275 §15: a request row comes back from core as metadata plus a
    // decrypt-only content source — there is no key. Checked before the shared
    // walk: a request uploader's row is not a guest/member-added row.
    if (isRequestUpload(file)) {
      const row = await getRequestRow(file)
      return { key: row.content, nameKey: null, name: row.name, mimeType: row.mimeType, ownerDerived: false }
    }
    if (!sharedFile) {
      const key = await getFileKeyForFile(file, { plaintextChunk: true })
      return { key, nameKey: contentKeyBytes(key), name: null, mimeType: null, ownerDerived: true }
    }
    // rv-web198d R1: with the flag off there is no shared-folder walk for the
    // owner (no invites read, no link route asked); the key is derived, as on main.
    if (!(await sharedFoldersEnabled())) {
      const key = await getFileKeyForFile(file, { plaintextChunk: true })
      return { key, nameKey: contentKeyBytes(key), name: null, mimeType: null, ownerDerived: true }
    }
    const root = await sharedRootFor(folderId ?? null, file.id)
    const key = root ? await getFileKeyForSharedFile(file, root) : null
    if (key) return { key, nameKey: key, name: null, mimeType: null, ownerDerived: false }
    const label = root ? await getSharedFileOrigin(file, root) : null
    setShareOrigin(label)
    throw new Error(label ? `Can't open this file (added via ${label})` : "Can't open this file")
  }, [sharedFile, getFileKeyForFile, getRequestRow, getFileKeyForSharedFile, getSharedFileOrigin, file, folderId, memberKey])

  // Display name: use prop, then locally decrypted, then raw
  const localMetaNow = localMeta?.of === file.id ? localMeta : null
  const name = decryptedNameProp ?? localMetaNow?.name ?? file.name_encrypted

  // Decrypt filename (and MIME type if present in encrypted metadata)
  // decryptFileMetadata handles both legacy (bare filename) and new
  // ({ name, mime_type }) formats. The result holds both, so the renderer
  // can infer format even when file.mime_type is null (ZK uploads from
  // commit 85310c5+).
  useEffect(() => {
    if (decryptedNameProp || !isUnlocked) return
    let cancelled = false
    async function decrypt() {
      try {
        const { nameKey, name: resolvedName, mimeType: resolvedMime } = await resolveFileKey()
        const { name, mimeType } = resolvedName !== null
          ? { name: resolvedName, mimeType: resolvedMime }
          : await decryptFileMetadata(nameKey as Uint8Array, file.name_encrypted)
        if (!cancelled) setLocalMeta({ of: file.id, name, mimeType })
      } catch {
        // The name does not come: no use in waiting for it.
        if (!cancelled) setNameWaitOver(true)
      }
    }
    decrypt()
    return () => { cancelled = true }
  }, [file.id, file.name_encrypted, decryptedNameProp, isUnlocked, getFileKeyForFile, resolveFileKey, file])

  // Fetch the version list once per file (only if there's actually history).
  useEffect(() => {
    if (!isUnlocked) return
    // A file in somebody else's folder has no owner version history here.
    if (memberKey) {
      setVersions(null)
      return
    }
    if (!shouldFetchVersions(file)) {
      setVersions(null)
      return
    }
    let cancelled = false
    const ask = () => {
      const request = listVersions(file.id)
        .then((res) => {
          if (!cancelled) {
            setVersions(res.versions)
            setCurrentVersionNumber(res.current_version)
          }
          return res.versions
        })
        .catch(() => {
          if (!cancelled) setVersions(null)
          return null
        })
      versionsRequestRef.current = { fileId: file.id, promise: request }
      void request
    }
    const later = cameRef.current.passing ? setTimeout(ask, STAYS_MS) : undefined
    if (later === undefined) ask()
    return () => {
      cancelled = true
      clearTimeout(later)
    }
  }, [file.id, file.version_number, isUnlocked, file.size_bytes, loadRound, memberKey])

  // Effective MIME: prefer server value (legacy), then encrypted metadata, then null
  const effectiveMime = file.mime_type ?? localMetaNow?.mimeType ?? null

  // C6 (round 3): the load below is keyed on the content identity only (file
  // id, version, unlock state, chunk count, size). The name, the MIME, the
  // file object and the key resolver are read at the start of each load
  // through this ref, so the name resolving, or a parent re-render with a new
  // file object, never restarts a download (progress used to jump back to 0).
  const nameIsKnown = decryptedNameProp !== undefined || localMetaNow !== null
  const isRequestRow = isRequestUpload(file)
  useEffect(() => {
    setNameWaitOver(false)
    if (nameIsKnown || isRequestRow) return
    const timer = setTimeout(() => setNameWaitOver(true), NAME_WAIT_MS)
    return () => clearTimeout(timer)
  }, [file.id, nameIsKnown, isRequestRow])
  const loadInputsRef = useRef({ file, name, nameIsKnown, effectiveMime, resolveFileKey, editing })
  loadInputsRef.current = { file, name, nameIsKnown, effectiveMime, resolveFileKey, editing }

  /** The streaming reader's key resolver: the same lookup, key only. A request
   *  row has no raw key: its content source reaches the worker as-is and every
   *  frame opens through the reader's `openFrame`. */
  const resolveStreamKey = useCallback(async () => (await resolveFileKey()).key, [resolveFileKey])

  // LD-0001 PR-B: the streaming session (contract §4). The path is decided
  // synchronously on this render, so the whole-file effect below can never
  // start a download for a file that will stream. Keyed by (file.id,
  // selectedVersionId) inside the hook — a parent re-render with a new `file`
  // object does not restart playback.
  const mediaKind = mediaKindFor(effectiveMime, getExtension(name))
  const stream = useMediaStream({
    file,
    mediaKind,
    selectedVersionId,
    isUnlocked,
    mime: effectiveMime,
    // The stream reader takes the bare key: SF-0002's repair is not applied on
    // the streaming path, so a repaired row shows the stream error card.
    resolveFileKey: resolveStreamKey,
  })

  const picturesUnreadable = unreadableId === file.id

  // Load + decrypt content for the current selection (null = live version).
  // For images viewing the current version, try large thumbnail first to avoid
  // downloading the full original (spec 031 — thumbnail-first viewing). Until
  // it is there the small one of the lists stands in.
  useEffect(() => {
    const { file, resolveFileKey, editing } = loadInputsRef.current
    const on = contentRef.current
    if (
      on?.id === file.id &&
      (editing || (isUnlocked && selectedVersionId === null && on.saved && on.bytes === file.size_bytes && (on.version ?? 0) >= (versionOf(file) ?? 0)))
    ) {
      waitingRef.current = editing
      return
    }
    contentRef.current = null
    let cancelled = false
    setBlob(null)
    setBlobIsOriginal(false)
    setStandIn(null)
    setError(null)
    setTransfer(null)
    setCapCopy(null)
    setNoPreview(false)
    setArchive(null)
    // Every run starts (and every cleanup ends) with the version spinner off:
    // an aborted version load used to leave it spinning forever (item 7).
    setVersionLoading(false)
    if (!isUnlocked) return
    // A ZIP is known by its name; until the name is here the waiting state stays and no way is chosen.
    if (shouldWaitForName({ nameIsKnown, isRequestRow, waitOver: nameWaitOver })) return
    // LD-0001 PR-B: a file on the streaming path must NEVER load whole-file,
    // nor a video whose stream errored after metadata (round 3 B8: the
    // unsupported card stays; a whole-file reload would hit the same codec).
    if (stream.streaming || stream.blockWholeFile) {
      setVersionLoading(false)
      return
    }

    const abort = new AbortController()
    const hasPictures = selectedVersionId === null && !picturesUnreadable
    const listed = listedPictureBytes(file)

    /** True once something of this file is on screen: what comes then takes its place without fading in again. */
    let onScreen = false
    function show(next: Blob, isOriginal: boolean) {
      if (cancelled) return
      contentRef.current = { id: file.id, bytes: file.size_bytes, saved: false, version: selectedVersionId === null ? versionOf(file) : null }
      setBlob(next)
      setBlobIsOriginal(isOriginal)
      if (!onScreen) setRenderKey((k) => k + 1)
      onScreen = true
    }
    async function showStandIn(url: string | null, photoPx?: number) {
      const found = url && !onScreen ? await standInFrom(url, file, photoPx) : null
      if (!found || cancelled || onScreen) return
      setStandIn(found)
      setRenderKey((k) => k + 1)
      onScreen = true
    }

    // What this tab has open already needs no key and no request.
    const known = loadInputsRef.current
    const knownStart = hasPictures && known.nameIsKnown ? startOf(known.name, known.effectiveMime) : null
    if (knownStart) {
      const large = knownStart === 'raw' ? undefined : openLargePicture(file)
      if (large) {
        show(large, false)
        return () => { cancelled = true }
      }
      // The small picture of a photo without a large one is not a stand-in but what it opens with.
      const small = knownStart !== 'picture' || file.has_large_thumbnail ? openThumbnail(file.id, listed) : undefined
      if (small) void showStandIn(small, knownStart === 'heic' ? CAMERA_PX : undefined)
    }

    // One React update per 150 ms at most, plus every phase change and the
    // final event (item 12): a fast transfer used to re-render the preview on
    // every network read.
    const throttle = createTransferThrottle((p) => {
      if (!cancelled) setTransfer(p)
    })
    const onTransfer = (p: TransferProgress) => {
      if (!cancelled) throttle.push(p)
    }

    async function loadAndDecrypt() {
      try {
        // Only passed on the way to another file: nothing is fetched for it.
        if (cameRef.current.passing) {
          await new Promise((resolve) => setTimeout(resolve, STAYS_MS))
          if (cancelled) return
          cameRef.current.passing = false
        }
        const resolved = await resolveFileKey()
        const { key: fileKey, nameKey, ownerDerived } = resolved

        // The name says which kind of file it is. When it does not, the type in the sealed details does.
        let { name, effectiveMime } = loadInputsRef.current
        let known = loadInputsRef.current.nameIsKnown
        if ((!known || (!effectiveMime && !hasPreview(null, name))) && !cancelled) {
          const meta = resolved.name !== null || !nameKey
            ? resolved
            : await decryptFileMetadata(nameKey, file.name_encrypted).catch(() => null)
          if (!known && meta?.name) { name = meta.name; known = true }
          if (!effectiveMime && meta?.mimeType) {
            effectiveMime = meta.mimeType
            if (!cancelled) setLocalMeta({ of: file.id, name, mimeType: meta.mimeType })
          }
        }
        if (cancelled) return
        if (known && !hasPreview(effectiveMime, name)) { setNoPreview(true); return }

        // Thumbnail-first path for images (current version only)
        const start = hasPictures ? startOf(name, effectiveMime) : null
        if (start && !cancelled && fileKey instanceof Uint8Array) {
          const fetchSmall = () =>
            fetchAndDecryptThumbnail(file.id, fileKey, { listed, signal: abort.signal })
          // Only request the large variant when the server says it exists.
          // Mobile/CLI/legacy uploads have only a medium thumbnail, so an
          // unconditional /thumbnail/large request would waste a guaranteed-404.
          // The medium fallback below is a reachable sibling: it runs whenever
          // the large fetch is skipped (no large variant) OR fails.
          const large = start !== 'raw' && file.has_large_thumbnail
            ? fetchAndDecryptLargeThumbnail(file, fileKey, abort.signal)
            : null
          if (file.has_thumbnail && (large || start !== 'picture')) {
            void fetchSmall().then((url) => showStandIn(url, start === 'heic' ? CAMERA_PX : undefined))
          }
          const picture = await large
          if (picture) {
            show(picture, false)
            return
          }
          // Large skipped or failed — try medium thumbnail
          if (start === 'picture' && file.has_thumbnail !== false && !cancelled) {
            const mediumThumbnailUrl = await fetchSmall()
            if (mediumThumbnailUrl && !cancelled) {
              const thumbRes = await fetch(mediumThumbnailUrl)
              if (thumbRes.ok) {
                show(await thumbRes.blob(), false)
                return
              }
            }
          }
        }

        // If this effect run was superseded (the file's decrypted name/versions
        // resolved async and re-ran loadAndDecrypt), bail BEFORE the full download.
        // Otherwise a stale run would fetch the entire original even though a
        // newer run is already rendering the thumbnail — wasting bandwidth and
        // defeating thumbnail-first viewing (spec 031).
        if (cancelled) return

        // An archive shows its list from its first and last pieces. The rest is not downloaded.
        if (selectedVersionId === null && ZIP_EXTS.has(getExtension(name))) {
          const listing = await listZipInPieces(file, fileKey, nameKey, abort.signal).catch(() => undefined)
          if (cancelled) return
          if (listing) {
            setArchive(listing)
            setRenderKey((k) => k + 1)
            return
          }
          if (listing === null) {
            setNoPreview(true)
            return
          }
        }

        // Nothing over the cap is read into the page: the card offers the download.
        const bytes = selectedVersionId === null ? file.size_bytes : versionsRef.current?.find((x) => x.id === selectedVersionId)?.size_bytes ?? 0
        if (bytes > WHOLE_FILE_MEDIA_CAP_BYTES) {
          setCapCopy(wholeFileMediaCapCopy(effectiveMime, name) ?? 'This file is too large to show here. Download it to open it.')
          return
        }

        // Full download path (non-images, historical versions, or thumbnail fallback)
        let plaintext: Blob
        if (selectedVersionId === null) {
          const res = await decryptToBlob(
            file.id,
            fileKey,
            file.name_encrypted,
            effectiveMime ?? undefined,
            file.chunk_count,
            file.size_bytes,
            {
              onProgress: onTransfer,
              signal: abort.signal,
              mediaCapBytes: WHOLE_FILE_MEDIA_CAP_BYTES,
              // C5: the renderer's rule (row MIME first) decides "is media".
              rowMimeType: file.mime_type ?? null,
              // SF-0002: only an OWNER key may fall back to a repaired key.
              masterKey: ownerDerived ? getMasterKey() : undefined,
              // A9c: a request row's name lives under its own key, its content under C.
              nameKey,
            },
          )
          plaintext = res.plaintext
        } else {
          const v = versionsRef.current?.find((x) => x.id === selectedVersionId)
          if (!v) throw new Error('Version not found')
          setVersionLoading(true)
          plaintext = await decryptVersionToBlob(
            file.id,
            v.id,
            fileKey,
            file.name_encrypted,
            effectiveMime ?? undefined,
            v.chunk_count,
            v.size_bytes,
            {
              onProgress: onTransfer,
              signal: abort.signal,
              mediaCapBytes: WHOLE_FILE_MEDIA_CAP_BYTES,
              // C5: the renderer's rule (row MIME first) decides "is media".
              rowMimeType: file.mime_type ?? null,
              // SF-0002: only an OWNER key may fall back to a repaired key.
              masterKey: ownerDerived ? getMasterKey() : undefined,
              // A9c: a request row's name lives under its own key, its content under C.
              nameKey,
              // The version's own sealed metadata (listVersions); absent: the file's.
              versionMetadataEncrypted: (v as VersionListItem).version_metadata_encrypted,
            },
          )
        }
        show(plaintext, true)
      } finally {
        if (!cancelled) setVersionLoading(false)
      }
    }

    // A transient network blip (offline flicker, dropped connection) makes
    // fetch() reject with a TypeError "Failed to fetch" — distinct from a
    // permanent failure (404, decrypt error). Retry those a couple of times with
    // backoff so the preview recovers instead of dead-ending on the error card
    // (task 0691). Permanent errors fail fast.
    function isTransientNetworkError(err: unknown): boolean {
      return err instanceof TypeError && /fetch|network|load failed/i.test(err.message)
    }

    async function loadWithRetry() {
      const maxAttempts = 3
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (attempt > 1) {
          // Each attempt starts from a clean transfer state (item 10): a retry
          // must not show the previous attempt's bytes/parts. C7: the throttle
          // starts fresh too, so the new attempt's first event is not held
          // behind the previous attempt's 150 ms window.
          throttle.reset()
          if (!cancelled) setTransfer(null)
        }
        try {
          await loadAndDecrypt()
          return
        } catch (err: unknown) {
          if (cancelled) return
          // The owner's app has not sent this item's key yet: say so as it is.
          if (err instanceof SharedItemNotReadyError) {
            setError(err.message)
            return
          }
          // An over-cap card is a decision, not a failure: show the card.
          if (err instanceof TooLargeToPreviewError) {
            setCapCopy(err.message)
            return
          }
          if (isTransientNetworkError(err) && attempt < maxAttempts) {
            await new Promise((r) => setTimeout(r, 400 * attempt))
            if (cancelled) return
            continue
          }
          setError(userFriendlyError(err))
          return
        }
      }
    }
    loadWithRetry()

    return () => {
      cancelled = true
      throttle.cancel()
      // A cleanup always clears the version spinner too (item 7).
      setVersionLoading(false)
      abort.abort()
    }
    // `versions` is intentionally NOT a dependency — see versionsRef above.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- C6: keyed on content identity; inputs via loadInputsRef
  }, [file.id, selectedVersionId, isUnlocked, file.chunk_count, file.size_bytes, stream.streaming, stream.blockWholeFile, picturesUnreadable, loadRound, nameIsKnown, isRequestRow, nameWaitOver])

  const wasEditingRef = useRef(false)
  // Once the editor closes, what another device saved meanwhile is read.
  useEffect(() => {
    const was = wasEditingRef.current
    wasEditingRef.current = editing
    if (was && !editing && waitingRef.current && contentRef.current?.bytes !== loadInputsRef.current.file.size_bytes) {
      waitingRef.current = false
      setLoadRound((n) => n + 1)
    }
  }, [editing])

  const rowVersion = versionOf(file)
  // A newer version of the same length is read again too: the text and its number belong together.
  useEffect(() => {
    const on = contentRef.current
    if (editing || selectedVersionId !== null || on?.id !== file.id || on.version === null) return
    if (on.version >= (rowVersion ?? 0)) return
    setLoadRound((n) => n + 1)
  }, [file.id, rowVersion, selectedVersionId, editing, blob])

  const handleRestore = useCallback(async () => {
    if (memberKey || selectedVersionId === null) return
    const version = versions?.find((v) => v.id === selectedVersionId)
    if (!version) return
    if (!confirm('Restore this version? The current version becomes a previous one.')) return
    try {
      // SF-0002 round 2 (W4): refused when the row is read-only, and when the
      // version being restored is upper_repair-sealed; nothing is POSTed then.
      await restoreOwnerVersion({
        file,
        version,
        masterKey: isUnlocked ? getMasterKey() : undefined,
        residentUserId: getResidentUserId(),
        getFileKeyForFile,
      })
      // After restore: refetch versions, refresh the file the caller holds (its size and sealed name
      // are the restored version's now), then snap back to live.
      const res = await listVersions(file.id)
      // Previous and next can put another file on the screen meanwhile: these belong to this one only.
      const here = () => prevFileIdRef.current === file.id
      if (here()) {
        setVersions(res.versions)
        setCurrentVersionNumber(res.current_version)
      }
      // The restore is done; a failed list refresh must not read as a failed restore.
      try {
        await onVersionRestored?.()
      } catch {
        /* the list refetches on its own */
      }
      // Its stored pictures are still those of the version before it: read the file itself.
      if (here()) {
        setUnreadableId(file.id)
        setSelectedVersionId(null)
      }
      // A restored photo still has the small pictures of the version before it.
      void (async () => {
        try {
          const { key, ownerDerived } = await resolveFileKey()
          if (key instanceof Uint8Array) {
            await remakePictures({
              fileId: file.id,
              name,
              mimeType: effectiveMime ?? null,
              fileKey: key,
              masterKey: ownerDerived && isUnlocked ? getMasterKey() : undefined,
            })
            // The lists pick up the new small picture.
            await onVersionRestored?.()
          }
        } catch {
          // Best effort: the old small picture stays until the list is read again.
        }
      })()
    } catch (err) {
      showToast({
        icon: 'x',
        title: 'Restore failed',
        description: ownerWriteRefusal(err) ?? userFriendlyError(err),
        danger: true,
      })
    }
  }, [file, versions, selectedVersionId, isUnlocked, getMasterKey, getResidentUserId, getFileKeyForFile, onVersionRestored, showToast, memberKey, resolveFileKey, name, effectiveMime])

  // ── Text/markdown/code editor (task 1563) ─────────────────────────────────
  // Editing is only offered for the LIVE version — editing a historical
  // version directly isn't supported (restore it first, then edit).
  const editKind = !memberKey && selectedVersionId === null ? resolveEditableKind(effectiveMime, name) : null

  // ── Office editor (task 1567) — docx/doc/odt/xlsx/xls/ods/pptx/ppt/odp,
  // feature-flagged off by default (see src/lib/flags.ts). Same LIVE-version-
  // only restriction as the text editor above. Mutually exclusive with
  // `editKind` (disjoint mime/extension sets). Opens in its OWN top-level
  // tab (`/office/<fileId>`, see office-editor-page.tsx's header
  // comment for why) rather than inline here — the engine's SharedArrayBuffer
  // requirement needs the TOP-LEVEL document itself cross-origin isolated,
  // which this page (shared with the rest of Drive) deliberately is not.
  // Gated by the build flag only (isOfficeLabsEnabled() aliases
  // FEATURE_OFFICE_EDITOR since the Labs opt-in was dropped — office-labs.ts).
  const officeKind =
    !memberKey && isOfficeLabsEnabled() && selectedVersionId === null ? resolveOfficeFileKind(effectiveMime, name) : null
  const canEditOffice = !!officeKind

  function openOfficeEditorTab() {
    window.open(`/office/${encodeURIComponent(file.id)}`, `bb-office-${file.id}`)
  }

  useEffect(() => {
    let cancelled = false
    if (!blob || !blobIsOriginal || !editKind) {
      setEditability(null)
      setDecoded(null)
      return
    }
    blob
      .arrayBuffer()
      .then((buf) => {
        if (cancelled) return
        const bytes = new Uint8Array(buf)
        const result = checkEditability(bytes)
        setEditability(result)
        setDecoded(result.editable ? readText(bytes) : null)
      })
      .catch(() => {
        if (!cancelled) {
          setEditability(null)
          setDecoded(null)
        }
      })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [blob, blobIsOriginal, editKind?.isMarkdown, editKind?.language])

  const canEdit = !!editKind && editability?.editable === true

  // The editor's code comes while the file is still being looked at, so Edit opens at once.
  useEffect(() => {
    if (canEdit) void FileEditor.fetchCode().catch(() => {})
  }, [canEdit])

  // "+ New" → Text file / Markdown (task 1582): enter edit mode by itself,
  // once, as soon as the (empty) file has been decrypted and checked. Keyed
  // on the file id so prev/next never inherits it.
  function startEditing() {
    if (decoded) setOpened({ id: file.id, ...decoded })
  }

  const autoEditedFileIdRef = useRef<string | null>(null)
  useEffect(() => {
    if (!startInEditMode || !canEdit || editing) return
    if (autoEditedFileIdRef.current === file.id) return
    autoEditedFileIdRef.current = file.id
    startEditing()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [startInEditMode, canEdit, editing, file.id])

  // A text that is not saved asks before leaving, whichever way somebody leaves.
  useLeaveWarning(editing && dirty)
  useStayQuestion(editing && dirty, (leave) => {
    leaveRef.current = leave
    setUnsavedGuard('leave')
  })

  const requestExitEdit = useCallback(() => {
    if (dirty) {
      setUnsavedGuard('exit-edit')
    } else {
      setOpened(null)
    }
  }, [dirty])

  const requestClose = useCallback(() => {
    if (editing && dirty) {
      setUnsavedGuard('close')
    } else {
      onClose()
    }
  }, [editing, dirty, onClose])

  function handleGuardDiscard() {
    const action = unsavedGuard
    // Cancel whatever save/conflict-resolution upload FileEditor might have
    // in flight BEFORE it unmounts (both branches below unmount it — 'close'
    // tears down the whole preview, 'exit-edit' flips back to read mode).
    // Without this, "Discard changes" only cleared React state; a save
    // already in progress kept running in the background and could still
    // land as a new version moments after the dialog said it would be
    // discarded (PR #103 review thread).
    editorRef.current?.abortSave()
    setUnsavedGuard(null)
    setDirty(false)
    if (action === 'close' || action === 'leave') {
      setOpened(null)
      onClose()
      if (action === 'leave') {
        const leave = leaveRef.current
        leaveRef.current = null
        leave?.()
      }
    } else if (action === 'exit-edit') {
      setOpened(null)
    }
  }

  function handleGuardCancel() {
    leaveRef.current = null
    setUnsavedGuard(null)
  }

  /** A same-file save (new version) — refresh the read-mode blob + version
   *  list in place so switching back to Read shows the saved content
   *  without a reload, and Drive's own listing picks up the new version. */
  function handleEditorSaved(updatedFile: DriveFile, written: string) {
    const saved = new Blob([written], { type: effectiveMime ?? 'text/plain' })
    contentRef.current = { id: file.id, bytes: saved.size, saved: true, version: updatedFile.version_number ?? (currentVersionNumber ?? 0) + 1 }
    setBlob(saved)
    setBlobIsOriginal(true)
    setRenderKey((k) => k + 1)
    setCurrentVersionNumber((n) => updatedFile.version_number ?? (n ?? 0) + 1)
    listVersions(file.id)
      .then((res) => {
        setVersions(res.versions)
        setCurrentVersionNumber(res.current_version)
      })
      .catch(() => {})
    onVersionRestored?.()
  }

  /** Keep Both created a sibling file — this file's own content is
   *  untouched, so there's nothing to refresh here beyond Drive's listing.
   *  Exits edit mode directly (not through requestExitEdit's dirty guard):
   *  the edit that would have been "lost" was just saved successfully as
   *  the sibling, so there's nothing left to confirm discarding. */
  function handleEditorSiblingCreated(_newFile: DriveFile) {
    setDirty(false)
    setOpened(null)
    onVersionRestored?.()
    void sayCopyUnpublished(file.parent_id, showToast)
  }


  const sizeStr = formatSize(file.size_bytes)
  const kindLabel = getKindLabel(effectiveMime, name)

  // Zoom helpers
  const imageExt = getExtension(name)
  // RAW is included here (task 1574) now that RawPreview delegates its
  // actual rendering to ImagePreview once extraction succeeds — before this
  // task, `isImage` excluded RAW entirely, so the top-bar zoom/rotate
  // buttons were never wired for it and RawPreview's own wheel-zoom handler
  // received a permanent no-op `onZoomChange` (imageControls was always
  // `undefined`) — zoom silently did nothing. TIFF was already covered via
  // IMAGE_EXTENSIONS_SET.
  const isImage =
    effectiveMime?.startsWith('image/') ||
    IMAGE_EXTENSIONS_SET.has(imageExt) ||
    HEIC_IMAGE_EXTS.has(imageExt) ||
    RAW_IMAGE_EXTS.has(imageExt) ||
    RAW_IMAGE_MIMES.has(effectiveMime ?? '')
  function handleZoomIn() {
    setZoom((z) => Math.min(MAX_ZOOM, +(z + ZOOM_STEP).toFixed(2)))
  }
  function handleZoomOut() {
    setZoom((z) => Math.max(MIN_ZOOM, +(z - ZOOM_STEP).toFixed(2)))
  }
  function handleRotate() {
    setRotation((r) => (r + 90) % 360)
  }

  const imageControls: ImageControlProps | undefined = isImage
    ? {
        standIn,
        onUndecodable: () => setUnreadableId(file.id),
        zoom,
        rotation,
        onZoomChange: setZoom,
        onClose,
        onPrev,
        onNext,
        hasPrev,
        hasNext,
        onRawInfo: setRawExifInfo,
      }
    : undefined

  // LD-0001 PR-B: a streaming session renders the media element against
  // /sw-stream/<id> — no blob exists on that path.
  const streamRenderer =
    stream.src && mediaKind === 'video' ? (
      <VideoPreview src={stream.src} onElement={stream.setElement} overlay={stream.overlay} />
    ) : stream.src && mediaKind === 'audio' ? (
      <AudioPreview src={stream.src} filename={name} onElement={stream.setElement} />
    ) : null
  const standsIn = isImage && !blob && !error && !capCopy && standIn !== null
  const renderer = blob || standsIn
    ? pickRenderer(effectiveMime, blob, name, imageControls, blobIsOriginal)
    : archive
      ? <ZipListingPreview listing={archive} filename={name} onDownload={handleDownload} />
      : streamRenderer
  const canPreview = renderer !== null

  // The pictures of the files next to this one, once this one is on screen.
  const isThere = blob !== null || streamRenderer !== null || archive !== null
  const neighbourIds = neighbours?.map((f) => f.id).join()
  useEffect(() => {
    if (!isThere || !isUnlocked || !neighbours) return
    const abort = new AbortController()
    void preparePictures(neighbours.filter((f) => !needsOwnership(f, user?.user_id)), getFileKeyForFile, abort.signal)
    return () => abort.abort()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a list that was read again holds the same files
  }, [isThere, isUnlocked, neighbourIds])

  // Download ALWAYS saves the full original to the browser's own downloads —
  // never the large/medium thumbnail the image preview loads for fast
  // rendering. It goes on when the preview closes or shows the next file; the
  // browser's own Cancel stops it. On error the preview stays and says so.
  async function handleDownload() {
    const key = saveKey
    if (saving.has(key) || downloadingRef.current.has(key)) return
    downloadingRef.current.add(key)
    try {
      await runDownload(key)
    } finally {
      downloadingRef.current.delete(key)
    }
  }

  async function runDownload(key: string) {
    // The size that counts is the chosen version's: wait for its row when the list is not here yet.
    const pending = versionsRequestRef.current?.fileId === file.id ? versionsRequestRef.current.promise : null
    const versionList = await waitForVersionRow(
      selectedVersionId,
      versions,
      pending,
      () => listVersions(file.id).then((res) => res.versions).catch(() => null),
    )
    if (versionList !== versions && versionList) setVersions(versionList)
    const chosenVersion = selectedVersionId === null
      ? null
      : versionList?.find((x) => x.id === selectedVersionId) ?? null
    // The decision is pure (preview-load-policy.ts): the branch taken here is
    // the branch under test.
    const action = chooseDownloadAction({
      hasOriginalBlob: !!blob && blobIsOriginal,
      overCap: versionDownloadOverCap(capCopy, chosenVersion, file),
      selectedVersionId,
      file,
      version: chosenVersion,
    })
    if (action.kind === 'save-blob') {
      if (blob) saveBlobAs(blob, name)
      return
    }
    const mark = (on: boolean) =>
      setSaving((prev) => {
        const next = new Set(prev)
        if (on) next.add(key)
        else next.delete(key)
        return next
      })
    const onProgress = (written: number, total: number | null) =>
      setSavedProgress({ written, total, of: key })
    mark(true)
    try {
      const { key: fileKey, nameKey, ownerDerived } = await resolveFileKey()
      if (action.kind === 'stream-to-disk') {
        // Over the cap: stream the plaintext to disk through the service
        // worker. `downloading` disables the button for the duration.
        const version = action.versionId === null
          ? null
          : versionList?.find((x) => x.id === action.versionId) ?? null
        await streamOverCapDownload(
          {
            fileId: file.id,
            fileKey,
            nameEncrypted: file.name_encrypted,
            mimeType: effectiveMime ?? undefined,
            versionId: action.versionId,
            versionMetadataEncrypted: (version as VersionListItem | null)?.version_metadata_encrypted,
            chunkCount: action.chunkCount,
            sizeBytes: action.sizeBytes,
            // A9c: a request row's name lives under its own key, its content under C.
            nameKey,
          },
          { onProgress },
        )
        return
      }
      if (action.kind === 'version-not-found') throw new Error('Version not found')
      if (action.kind === 'decrypt-live') {
        // It saves by itself; over the cap it never holds the whole file.
        await encryptedDownload(
          file.id,
          fileKey,
          file.name_encrypted,
          effectiveMime ?? undefined,
          file.chunk_count,
          file.size_bytes,
          {
            masterKey: ownerDerived ? getMasterKey() : undefined,
            // A9c: a request row's name lives under its own key, its content under C.
            nameKey,
            onProgress,
            neverBuffer: file.size_bytes > WHOLE_FILE_MEDIA_CAP_BYTES,
          },
        )
        return
      }
      const version = versionList?.find((x) => x.id === action.versionId) ?? null
      const original = await decryptVersionToBlob(
        file.id,
        action.versionId,
        fileKey,
        file.name_encrypted,
        effectiveMime ?? undefined,
        action.chunkCount,
        action.sizeBytes,
        {
          masterKey: ownerDerived ? getMasterKey() : undefined,
          // A9c: a request row's name lives under its own key, its content under C.
          nameKey,
          // The version's own sealed metadata (listVersions); absent: the file's.
          versionMetadataEncrypted: (version as VersionListItem | null)?.version_metadata_encrypted,
        },
      )
      saveBlobAs(original, name)
    } catch (err: unknown) {
      // An abandoned (aborted) download is not an error. A real failure is said
      // also when the preview was closed meanwhile: the browser's download goes on.
      if ((err as { name?: unknown } | null)?.name === 'AbortError') return
      showToast({
        icon: 'download',
        title: 'Download failed',
        description: err instanceof TooLargeToDownloadHereError ? err.message : userFriendlyError(err),
        danger: true,
      })
    } finally {
      mark(false)
      setSavedProgress((prev) => (prev?.of === key ? null : prev))
    }
  }

  // Keyboard navigation for prev/next (arrow keys) + ⌘E to enter the editor.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      // Don't intercept when typing in an input
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return
      // While editing, CodeMirror's own contenteditable surface owns the
      // keyboard entirely — arrow keys move the cursor, not the file
      // gallery, and Escape must NOT silently close a dirty editor (it
      // used to reach the raw onClose() here, which had no unsaved-changes
      // guard at all).
      if (editing) return
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'e') {
        if (canEdit) {
          e.preventDefault()
          startEditing()
        }
        return
      }
      // The arrows go to the next file only on their own; with a modifier or
      // on a slider they are left to the browser and the slider.
      const target = e.target as Element | null
      const leftAlone = e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || !!target?.closest?.('[role="slider"]')
      if (e.key === 'Escape') {
        requestClose()
      } else if (leftAlone) {
        return
      } else if (e.key === 'ArrowLeft' && onPrev && hasPrev) {
        e.preventDefault()
        onPrev()
      } else if (e.key === 'ArrowRight' && onNext && hasNext) {
        e.preventDefault()
        onNext()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onPrev, onNext, hasPrev, hasNext, requestClose, editing, canEdit])

  // Read-only editor notice (design screen 06): shown whenever the file is
  // an editor candidate (markdown/code/plain-text) but fails the byte-level
  // editability gate — too large, binary, or not valid UTF-8. For
  // 'too-large' the normal renderer still shows underneath (TextPreview's
  // own 500-line cap already makes it a reasonable read-only peek); for
  // 'binary'/'invalid-utf8' the renderer is suppressed entirely rather than
  // showing garbled decoded bytes.
  const showReadOnlyNotice = !!editKind && editability !== null && !editability.editable
  const suppressRendererForNotice =
    showReadOnlyNotice && editability!.reason !== 'too-large'

  // RAW camera details (task 1574) — the Info rail's camera/lens/exposure rows.
  const rawInfoRows = rawInfoRowsOf(rawExifInfo)

  return (
    <PreviewChrome
      filename={name}
      kind={effectiveMime ?? ''}
      size={sizeStr}
      // The top bar's back control always closes the WHOLE preview, in
      // either mode — unchanged from before the header merge. "Exit edit
      // mode but stay on this file" is still its own separate control (the
      // editor's own "Done", now portaled into this same row instead of a
      // second row underneath it — PR #103 review: "double header" was
      // about the DUPLICATE FILENAME/ROW, not about collapsing these two
      // distinct actions into one).
      onClose={requestClose}
      decrypted={!!blob || standsIn || archive !== null}
      onDownload={!editing && isUnlocked && shareOrigin === undefined ? handleDownload : undefined}
      downloading={downloading}
      isStarred={file.is_starred}
      onZoomIn={isImage && (blob || standsIn) ? handleZoomIn : undefined}
      onZoomOut={isImage && (blob || standsIn) ? handleZoomOut : undefined}
      onRotate={isImage && (blob || standsIn) ? handleRotate : undefined}
      onEdit={
        ownerReadOnly
          ? undefined
          : canEditOffice && !editing
          ? openOfficeEditorTab
          : canEdit && !editing
            ? startEditing
            : undefined
      }
      editing={editing}
      dirty={dirty}
      onToolbarSlotReady={setToolbarSlot}
      belowTopBar={
        !editing && versions && versions.length > 1 ? (
          <VersionScrubber
            versions={versions}
            currentVersionNumber={currentVersionNumber ?? 0}
            selectedVersionId={selectedVersionId}
            onSelect={setSelectedVersionId}
            onRestore={handleRestore}
            loading={versionLoading}
          />
        ) : undefined
      }
      rightRail={
        editing ? undefined : (
          <InfoRail
            filename={name}
            kind={kindLabel}
            size={sizeStr}
            items={[
              ['Modified', formatDocumentDate(file.updated_at)],
              ...rawInfoRows,
            ]}
            cipher={CONTENT_CIPHER_LABEL}
            chunkCount={
              selectedVersionId === null
                ? file.chunk_count
                : versions?.find((v) => v.id === selectedVersionId)?.chunk_count
            }
            // LD-0001 PR-B: a stream verifies tags only, per distinct part.
            tagsVerified={stream.tagsVerified || (!!blob && blobIsOriginal && !error)}
            streamLine={stream.infoLine ?? undefined}
          />
        )
      }
    >
      {/* Loading state — honest whole-file progress (LD-0001 PR-C) */}
      {!renderer && !blob && !error && !capCopy && !noPreview && !archive && !stream.errorCopy && stream.path !== 'download-card' && stream.path !== 'unsupported' && (
        <PreviewProgress transfer={transfer} />
      )}

      {/* No preview for this file: nothing was fetched; it only offers the download. */}
      {!blob && !error && noPreview && (
        <DownloadPromptCard
          copy={UNSUPPORTED_TYPE_COPY}
          downloading={downloading}
          savedProgress={progress}
          onDownload={handleDownload}
        />
      )}

      {/* Over the 2 GiB whole-file media cap (contract §4 row 5) */}
      {!blob && !error && capCopy && (
        <OverCapCard
          copy={capCopy}
          downloading={downloading}
          savedProgress={progress}
          onDownload={handleDownload}
        />
      )}

      {/* Streaming-only states (LD-0001 PR-B, contract §4 rows 5-9). */}
      {!blob && !error && stream.errorCopy && (
        <StreamErrorCard
          copy={stream.errorCopy}
          retryable={stream.path !== 'changed'}
          onRetry={stream.retry}
        />
      )}
      {!blob && !error && stream.path === 'download-card' && (
        <DownloadPromptCard
          copy={DOWNLOAD_CARD_COPY}
          downloading={downloading}
          savedProgress={progress}
          onDownload={handleDownload}
        />
      )}
      {!blob && !error && stream.path === 'unsupported' && (
        <DownloadPromptCard
          copy={UNSUPPORTED_TYPE_COPY}
          downloading={downloading}
          savedProgress={progress}
          onDownload={handleDownload}
        />
      )}

      {/* Error state */}
      {error && (
        <PreviewErrorCard
          message={error}
          shareSourced={shareOrigin !== undefined}
          onClose={requestClose}
          onDelete={!memberKey && onDelete && shareOrigin !== undefined ? () => void onDelete(file) : undefined}
          onRetry={shareOrigin === undefined ? () => setLoadRound((n) => n + 1) : undefined}
        />
      )}

      {/* Unsupported type */}
      {blob && !canPreview && (
        <DownloadPromptCard
          copy={UNSUPPORTED_TYPE_COPY}
          downloading={downloading}
          savedProgress={progress}
          onDownload={handleDownload}
        />
      )}

      {/* Editor (task 1563) — replaces the read-mode renderer entirely
          while active. Fills the canvas area itself (PreviewChrome's canvas
          centers its children, which the editor doesn't want). */}
      {opened && editing && (
        <div className="absolute inset-0 p-3" data-testid="editor-container">
          <FileEditor
            key={opened.id}
            ref={editorRef}
            file={file}
            decryptedName={name}
            initialText={opened.text}
            form={opened.form}
            mimeType={effectiveMime}
            isMarkdown={editKind?.isMarkdown ?? false}
            language={editKind?.language}
            openedVersionNumber={currentVersionNumber}
            onDirtyChange={setDirty}
            onSaved={handleEditorSaved}
            onSiblingCreated={handleEditorSiblingCreated}
            toolbarSlotEl={toolbarSlot}
            onRequestExitEdit={requestExitEdit}
          />
        </div>
      )}

      {/* SF-0002: repaired-from-iOS file — readable, not writable. */}
      {!editing && ownerReadOnly && (
        <div
          className="mx-auto flex w-full max-w-[560px] items-start gap-2.5 rounded-md border border-line bg-paper px-4 py-3 text-left shadow-1"
          data-testid="owner-repair-readonly-notice"
        >
          <Icon name="lock" size={16} className="mt-0.5 shrink-0 text-ink-3" />
          <p className="text-[12.5px] leading-relaxed text-ink-2">{OWNER_REPAIR_READ_ONLY}</p>
        </div>
      )}

      {/* Read-only editor notice (design screen 06) — shown for a
          markdown/code/text file that fails the editability gate. */}
      {!editing && showReadOnlyNotice && editability && (
        <ReadOnlyEditorNotice editability={editability} onDownload={handleDownload} />
      )}

      {/* Actual preview — keyed on renderKey so each file and version fades in
          once; the picture that follows a stand-in only takes its place. */}
      {!editing && renderer && !suppressRendererForNotice && (
        <div key={renderKey} className="decrypt-fade-in flex h-full w-full items-center justify-center">
          {renderer}
        </div>
      )}

      {unsavedGuard && (
        <UnsavedChangesDialog onDiscard={handleGuardDiscard} onCancel={handleGuardCancel} />
      )}
    </PreviewChrome>
  )
}
