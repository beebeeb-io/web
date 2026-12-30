// The /photos route: the media gallery.
import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import { BBButton, getAuthStamp } from '@beebeeb/shared'
import { DriveLayout } from '../components/drive-layout'
import { Icon } from '@beebeeb/shared'
import type { DriveFile } from '../lib/api'
import { useKeys } from '../lib/key-context'
import { groupPhotoDays, photoMoment } from '../lib/photo-days'
import { isRequestContentSource } from '../lib/request-row'
import { fetchAndDecryptThumbnail, listedPictureBytes } from '../lib/thumbnail'
import { photoPlace } from '../lib/last-visit'
import { EmptyPhotos } from '../components/empty-states/empty-photos'
import { PhotoGroupSkeleton } from '@beebeeb/shared'
import { FilePreviewLater } from '../components/file-preview-later'
import { besidePreview } from '../components/preview/preview-pictures'
import { freshPreviewFile, useFilePreview } from '../hooks/use-file-preview'
import { formatBytes } from '../lib/format'
import type { UploadItem } from '../components/upload-progress'
import { UploadCards } from '../components/upload-progress-card'
import { UploadZone } from '../components/upload-zone'
import { encryptedUpload, uploadThumbnails } from '../lib/encrypted-upload'
import { forgetSentUpload, newFileThatLanded } from '../lib/sent-upload'
import { failedCount, holdFailed, releaseFailed, UPLOAD_FAILED_KEY } from '../lib/running-uploads'
import { dropAnchor } from '../lib/publish-anchor'
import { ownedItem } from '../lib/owned-item'
import { useToast } from '../components/toast'
import { useDriveData } from '../lib/drive-data-context'
import { trialsClosed } from '../lib/no-card-trial'
import { trialStillPossible } from '../lib/trial-checkout'
import { isLikelyAlbumArtOrIcon } from '../lib/photo-library'
import { useCoalescedWsEvent } from '../lib/ws-context'
import { useSelfHealRefetch } from '../hooks/use-self-heal-refetch'
import { UpgradeNudge } from '../components/upgrade-nudge'
import { usePlanBlock } from '../hooks/use-plan-block'
import { userFriendlyError } from '../lib/user-friendly-error'
import { useDriveUploadsState } from './drive/drive-uploads-context'
import { attemptsOf, type FileUpload } from './drive/use-drive-uploads'
import { PhotoGrid, type PhotoDay } from './photos/photo-grid'
import { PhotoPictures } from './photos/photo-pictures'
import { usePhotoList } from './photos/use-photo-list'

// ─── Constants ──────────────────────────────────

const IMAGE_EXTENSIONS = new Set([
  'jpg', 'jpeg', 'png', 'gif', 'webp', 'heic', 'heif',
  'bmp', 'tiff', 'tif', 'avif', 'svg', 'ico',
])

const VIDEO_EXTENSIONS = new Set([
  'mp4', 'mov', 'avi', 'mkv', 'webm', 'm4v', '3gp', '3g2',
])

const MEDIA_MIME_PREFIXES = ['image/', 'video/']

/** Check if a filename or MIME type represents a media file (image/video).
 *  mimeType may be null for files uploaded after the ZK audit fix — infer
 *  from extension first, fall back to mime_type when present. */
function isMediaFile(name: string, mimeType: string | null | undefined): boolean {
  const ext = name.split('.').pop()?.toLowerCase() ?? ''
  if (IMAGE_EXTENSIONS.has(ext) || VIDEO_EXTENSIONS.has(ext)) return true
  if (!mimeType) return false
  return MEDIA_MIME_PREFIXES.some((p) => mimeType.startsWith(p))
}

/**
 * Loads the photos of the page that is on screen, null while Photos is not.
 * Outside the component: an upload can outlast the page it was started on.
 */
const photosOnScreenRef: { current: (() => Promise<void>) | null } = { current: null }

// ─── Date range options ─────────────────────────

const DATE_RANGES = ['Last 7 days', 'Last 30 days', 'Last 3 months', 'All time'] as const

const RANGE_MS: Record<(typeof DATE_RANGES)[number], number> = {
  'Last 7 days': 7 * 24 * 60 * 60 * 1000,
  'Last 30 days': 30 * 24 * 60 * 60 * 1000,
  'Last 3 months': 90 * 24 * 60 * 60 * 1000,
  'All time': Infinity,
}

/** How long the names wait at most for the pictures on the screen. */
const PICTURES_FIRST_MS = 1500

/** Grey days, only when the photos take longer than a moment. */
function LoadingDays() {
  const [slow, setSlow] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), 300)
    return () => clearTimeout(timer)
  }, [])
  return slow && (
    <div>
      <PhotoGroupSkeleton />
      <PhotoGroupSkeleton />
    </div>
  )
}

// ─── Photos page ────────────────────────────────

export function Photos() {
  const navigate = useNavigate()
  const { getFileKey, getFileKeyForFile, getMasterKey, isUnlocked, cryptoReady } = useKeys()
  const { showToast } = useToast()
  // Task 1037 — needs_plan / lapsed accounts cannot upload: say so clearly.
  const { blockUpload, handlePlanError } = usePlanBlock()
  const { planDetails, accountDocument } = useDriveData()
  const planSlug = planDetails.subscription?.plan ?? 'free'
  const isFree = planSlug === 'free'
  const canTryFree =
    !!planDetails.subscription && trialStillPossible(planDetails.subscription) && !trialsClosed(accountDocument)
  const { previewFile, openPreview, closePreview } = useFilePreview()
  const [dateRange, setDateRange] = useState<(typeof DATE_RANGES)[number]>('All time')
  const [dateDropdownOpen, setDateDropdownOpen] = useState(false)
  /** The element that scrolls the photos. */
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null)
  // Shared with Drive and kept above the page: leaving Photos loses no upload.
  const { uploads, setUploads, uploadAbortRef, uploadFilesRef, onScreenRef } = useDriveUploadsState()
  const photoInputRef = useRef<HTMLInputElement>(null)
  /** The names of the photos and other files stored since the last message: one message for all of them together. */
  const sentRef = useRef({ photos: [] as string[], other: [] as string[] })
  /** The uploads this page started that still run. */
  const mineRef = useRef(new Set<string>())

  /** Says what was stored, once no upload of this page runs any more (stored, failed or cancelled). */
  function flushSent() {
    if (mineRef.current.size > 0) return
    const photos = sentRef.current.photos
    const other = sentRef.current.other
    sentRef.current = { photos: [], other: [] }
    if (photos.length === 1) {
      showToast({ icon: 'check', title: 'Uploaded', description: photos[0] })
    } else if (photos.length > 1) {
      showToast({ icon: 'check', title: 'Uploaded', description: `${photos.length} photos and videos` })
    }
    if (other.length === 1) {
      showToast({
        icon: 'info',
        title: 'File saved to All files',
        description: `${other[0]} is not a photo or video. It is in All files.`,
      })
    } else if (other.length > 1) {
      showToast({
        icon: 'info',
        title: 'Files saved to All files',
        description: `${other.length} files are not photos or videos. They are in All files.`,
      })
    }
  }

  const getFileKeyRef = useRef(getFileKeyForFile)
  getFileKeyRef.current = getFileKeyForFile
  const [pictures] = useState(() => new PhotoPictures(async (file, signal) => {
    const fileKey = await getFileKeyRef.current(file)
    // No key bytes for such a row, so no thumbnail.
    if (isRequestContentSource(fileKey)) return null
    return fetchAndDecryptThumbnail(file.id, fileKey, { listed: listedPictureBytes(file), signal })
  }))
  const picturesFirst = useCallback(async () => {
    // The cells ask for their pictures once they are in the page.
    await new Promise((resolve) => setTimeout(resolve, 100))
    await pictures.screenIsFilled(PICTURES_FIRST_MS)
  }, [pictures])

  const { files, names, days, loading, loadFailed, reload, reloadNow, tryAgain } = usePhotoList(picturesFirst)

  useEffect(() => {
    photosOnScreenRef.current = reload
    return () => { photosOnScreenRef.current = null }
  }, [reload])

  // Coming back opens the grid where it was left. Every visit begins with all photos: a place among fewer is not kept.
  const [place] = useState(photoPlace)
  const dateRangeRef = useRef(dateRange)
  dateRangeRef.current = dateRange
  useEffect(() => () => {
    if (dateRangeRef.current !== 'All time') place.first = null
  }, [place])

  // Reconcile remote mutations: a photo trashed/deleted/moved/renamed on another
  // client must not linger as a ghost thumbnail here. The Photos grid previously
  // refreshed only on mount + its own uploads, so it had no path to drop a file
  // removed elsewhere. Server-authoritative re-fetch on each event (mirrors
  // recent.tsx).
  //
  // Debounced: a bulk delete/move emits one event per file. Coalesce the burst
  // into a single trailing reload() so N events ≠ N full media refetches.
  useCoalescedWsEvent(
    ['file.uploaded', 'file.deleted', 'file.trashed', 'file.restored', 'file.moved', 'file.renamed', 'version.restored'],
    400,
    reload,
  )

  // Self-heal when the realtime channel reconnects or the tab refocuses, in case
  // a deletion event was lost while this tab was backgrounded/asleep/offline.
  useSelfHealRefetch(useCallback(() => {
    pictures.askAgain()
    void reload()
  }, [pictures, reload]))

  // ─── Upload handlers ─────────────────────────────

  function startUpload(uploadId: string, upload: FileUpload) {
    const { userId } = getAuthStamp()
    mineRef.current.add(uploadId)
    void doEncryptedUpload(uploadId, upload).finally(() => {
      mineRef.current.delete(uploadId)
      // Another account is here now: nothing of the one before it is said.
      if (getAuthStamp().userId !== userId) sentRef.current = { photos: [], other: [] }
      else flushSent()
    })
  }

  function handleFilesSelected(files: File[]) {
    if (blockUpload()) return
    const newUploads: UploadItem[] = files.map((f, i) => ({
      id: `photo-upload-${Date.now()}-${i}`,
      name: f.name,
      size: f.size,
      progress: 0,
      stage: 'Queued' as const,
      fromPhotos: true as const,
    }))
    setUploads((prev) => [...prev, ...newUploads])
    files.forEach((file, i) => {
      const uploadId = newUploads[i].id
      // Whole, so that Retry and Cancel work on the card in Drive too.
      const upload: FileUpload = {
        kind: 'file',
        file,
        parentId: undefined,
        path: '/',
        anchor: dropAnchor(undefined),
        names: new Set(),
        conflictCreated: false,
      }
      uploadFilesRef.current.set(uploadId, upload)
      startUpload(uploadId, upload)
    })
  }

  /** A retry first asks whether the attempt before it arrived after all; that one is not sent again. */
  async function doEncryptedUpload(uploadId: string, upload: FileUpload) {
    const { file } = upload
    if (!isUnlocked || !cryptoReady) {
      showToast({ icon: 'lock', title: 'Vault is locked', description: 'Sign in again to unlock encryption before uploading.', danger: true })
      setUploads((prev) => prev.filter((u) => u.id !== uploadId))
      uploadFilesRef.current.delete(uploadId)
      releaseFailed(uploadId)
      return
    }
    const abortController = new AbortController()
    uploadAbortRef.current.set(uploadId, abortController)
    // The account changed meanwhile: its cards are gone, so nothing more is sent, listed or said.
    // A cancel also takes the card away, and ends in its own branch below.
    const accountChanged = () => !abortController.signal.aborted && uploadFilesRef.current.get(uploadId) !== upload
    try {
      // F9: a create mints its id in core; the tag travels with the upload.
      // Inside the try: a failure here must show as failed, not stay "Queued".
      const landed = upload.sent ? await newFileThatLanded(upload.sent) : null
      if (accountChanged()) return
      // The earlier attempt is settled: from here this attempt holds its own file.
      releaseFailed(uploadId)
      const newItemId = landed ? undefined : await ownedItem.mint(getMasterKey(), 'owner')
      const fileId = landed?.id ?? newItemId!.idText
      const fileKey = await getFileKey(fileId)
      if (newItemId) upload.sent = { fileId, isNew: true }
      if (landed) await uploadThumbnails(fileId, file, fileKey, 1)
      else await encryptedUpload(file, fileId, fileKey, getMasterKey(), undefined, (p) => {
        setUploads((prev) => prev.map((u) => u.id === uploadId ? {
          ...u,
          stage: p.stage,
          progress: p.progress,
          bytesUploaded: p.bytesUploaded,
          uploadedChunks: p.uploadedChunks,
          totalChunks: p.totalChunks,
          chunkSizeBytes: p.chunkSizeBytes,
          storageRegion: p.region,
          storageCountry: p.country ?? undefined,
        } : u))
      }, undefined, undefined, abortController.signal, {
        newItemId,
        patient: true,
        onSession: (session) => { upload.sent = { fileId, isNew: true, ...session } },
      })
      if (accountChanged()) return
      setUploads((prev) => prev.filter((u) => u.id !== uploadId))
      uploadAbortRef.current.delete(uploadId)
      uploadFilesRef.current.delete(uploadId)
      releaseFailed(uploadId)
      // Photos page only renders media (images/videos). When the user uploads
      // anything else from here, it still gets stored — but it lands in All
      // Files (root) and never appears in this grid. Signal that explicitly
      // once the uploads of this page have settled.
      if (isMediaFile(file.name, file.type)) sentRef.current.photos.push(file.name)
      else sentRef.current.other.push(file.name)
      void photosOnScreenRef.current?.()
    } catch (err) {
      uploadAbortRef.current.delete(uploadId)
      const cancelled = abortController.signal.aborted
      if (cancelled || (err instanceof DOMException && err.name === 'AbortError')) {
        setUploads((prev) => prev.filter((u) => u.id !== uploadId))
        uploadFilesRef.current.delete(uploadId)
        // The upload has settled, so what it left on the server can go.
        if (cancelled && upload.sent) await forgetSentUpload(upload.sent)
        releaseFailed(uploadId)
        return
      }
      if (accountChanged()) return
      holdFailed(uploadId, upload.sent ? [upload.sent.fileId] : [])
      const errorMessage = userFriendlyError(err)
      if (!handlePlanError(err)) {
        // Drive shows these cards too.
        const onScreen = photosOnScreenRef.current !== null || onScreenRef.current > 0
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
      setUploads((prev) => prev.map((u) => u.id === uploadId ? { ...u, stage: 'Error' as const, progress: 0, errorMessage } : u))
    }
  }

  function handleCancelUpload(uploadId: string) {
    const controller = uploadAbortRef.current.get(uploadId)
    if (controller) {
      // In flight: the upload takes its card away once it has settled.
      controller.abort()
    } else {
      // Not in flight any more: end what the attempt left behind, so it isn't offered again as paused.
      setUploads((prev) => prev.filter((u) => u.id !== uploadId))
      const upload = uploadFilesRef.current.get(uploadId)
      const attempts = upload ? attemptsOf(upload) : []
      void Promise.all(attempts.map(forgetSentUpload)).then(() => releaseFailed(uploadId))
    }
    uploadFilesRef.current.delete(uploadId)
  }

  function handleRetryUpload(uploadId: string) {
    if (blockUpload()) return
    const upload = uploadFilesRef.current.get(uploadId)
    // Photos only makes cards of single files.
    if (upload?.kind !== 'file') {
      releaseFailed(uploadId)
      setUploads((prev) => prev.filter((u) => u.id !== uploadId))
      return
    }
    setUploads((prev) => prev.map((u) => u.id === uploadId ? {
      ...u,
      stage: 'Queued' as const,
      progress: 0,
      bytesUploaded: undefined,
      startedAt: undefined,
      errorMessage: undefined,
    } : u))
    startUpload(uploadId, upload)
  }

  // All files returned by /api/v1/files/media already have is_media=true —
  // the server filters on the flag set at upload time, so no client-side
  // media detection is needed. We just exclude folders (should be none, but
  // be defensive).
  //
  // cover.jpg stopgap (spec 2026-06-17 §ASK 3): the upload-time fix only stops
  // FUTURE album art from being flagged is_media. Existing cover.jpg / folder.jpg
  // already carry is_media=true on the server, so we also filter them out of the
  // VIEW here — using the decrypted name (so the heuristic sees the real filename,
  // not the ciphertext). This makes already-polluting art disappear immediately.
  // Conservative by design: it only drops obvious artwork/icons (see
  // photo-library.ts) so real photos are never hidden.
  //
  // Newest first by the moment a photo was taken, else by its upload; the preview goes through them in the same order.
  const { photoDays, ordered, totalSize } = useMemo(() => {
    const now = Date.now()
    const shown = new Map<string, DriveFile>()
    const rows: { id: string; ms: number }[] = []
    let totalSize = 0
    for (const file of files) {
      if (file.is_folder || shown.has(file.id)) continue
      // Only once the name is open: before that there is only ciphertext, and an unknown name keeps the file.
      const read = names.get(file.id)
      if (read && isLikelyAlbumArtOrIcon(read.name, file.size_bytes, read.mimeType ?? file.mime_type)) continue
      const ms = photoMoment(file, days)
      if (now - ms >= RANGE_MS[dateRange]) continue
      shown.set(file.id, file)
      rows.push({ id: file.id, ms })
      totalSize += file.size_bytes
    }
    const dayText = new Intl.DateTimeFormat('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
    const photoDays: PhotoDay[] = groupPhotoDays(rows)
      .flatMap((year) => year.months)
      .flatMap((month) => month.days)
      .map(({ startMs, ids }) => ({ startMs, date: dayText.format(startMs), files: ids.map((id) => shown.get(id)!) }))
    return { photoDays, ordered: photoDays.flatMap((day) => day.files), totalSize }
  }, [files, names, days, dateRange])
  const totalItems = ordered.length

  return (
    <DriveLayout>
        {/* Header */}
        <div className="px-5 py-3 border-b border-line flex items-center gap-3">
          <Icon name="image" size={15} />
          <div>
            <div className="text-sm font-semibold text-ink">Photos</div>
            <div className="text-[11px] text-ink-3">
              {loading ? (
                <span aria-hidden="true">&nbsp;</span>
              ) : (
                <>
                  <span className="font-mono tabular-nums">{totalItems.toLocaleString()}</span> item{totalItems !== 1 ? 's' : ''}
                  {totalItems > 0 && (
                    <>
                      {' -- '}
                      <span className="font-mono tabular-nums">{formatBytes(totalSize)}</span>
                    </>
                  )}
                </>
              )}
            </div>
          </div>

          {/* Date range selector */}
          <div className="ml-auto relative">
            <BBButton
              size="sm"
              onClick={() => setDateDropdownOpen(!dateDropdownOpen)}
              className="gap-1.5"
            >
              <Icon name="clock" size={12} />
              {dateRange}
              <Icon name="chevron-down" size={10} />
            </BBButton>
            {dateDropdownOpen && (
              <div className="absolute right-0 top-full mt-1 bg-paper border border-line-2 rounded-lg shadow-2 z-20 overflow-hidden min-w-[160px]">
                {DATE_RANGES.map((range) => (
                  <button
                    key={range}
                    className={`w-full flex items-center gap-2 px-3 py-2 text-[13px] hover:bg-paper-2 transition-colors text-left ${
                      dateRange === range ? 'font-semibold text-ink' : 'text-ink-2'
                    }`}
                    onClick={() => {
                      setDateRange(range)
                      setDateDropdownOpen(false)
                    }}
                  >
                    {dateRange === range && <Icon name="check" size={12} />}
                    <span className={dateRange !== range ? 'pl-5' : ''}>{range}</span>
                  </button>
                ))}
              </div>
            )}
          </div>

          <BBButton size="sm" variant="amber" className="gap-1.5" onClick={() => photoInputRef.current?.click()}>
            <Icon name="upload" size={12} /> Upload
          </BBButton>
          <input
            ref={photoInputRef}
            type="file"
            multiple
            accept="image/*,video/*"
            className="hidden"
            onChange={(e) => {
              const files = Array.from(e.target.files ?? [])
              if (files.length > 0) handleFilesSelected(files)
              e.target.value = ''
            }}
          />
        </div>

        {/* Photo grid */}
        <UploadZone onFiles={handleFilesSelected}>
        <div ref={setScroller} className="flex-1 overflow-y-auto px-5 py-[18px]">
          {isFree && (
            <div className="mb-3">
              <UpgradeNudge
                surface="photos"
                targetPlan="basic"
                heading="Photo backup needs a paid plan."
                body={`Basic gives you 200 GB of encrypted storage and full photo and video sync from the apps.${canTryFree ? ' You can try it free for 14 days.' : ''}`}
                onUpgrade={() => navigate('/pricing?plan=basic')}
              />
            </div>
          )}
          <UploadCards uploads={uploads.filter((u) => u.fromPhotos)} onCancel={handleCancelUpload} onRetry={handleRetryUpload} />
          {loading ? (
            <LoadingDays />
          ) : loadFailed ? (
            <div className="flex flex-col items-center justify-center text-center py-20 px-6" role="alert">
              <div className="text-[15px] font-semibold text-ink mb-1">Your photos could not be loaded</div>
              <div className="text-[13px] text-ink-3 mb-3">Check your connection and try again.</div>
              <BBButton size="sm" onClick={tryAgain}>Try again</BBButton>
            </div>
          ) : photoDays.length === 0 ? (
            <EmptyPhotos
              onUpload={() => photoInputRef.current?.click()}
              onGoToDrive={() => navigate('/')}
            />
          ) : scroller && (
            <PhotoGrid days={photoDays} names={names} pictures={pictures} scroller={scroller} place={place} onOpen={openPreview} />
          )}
        </div>
        </UploadZone>

        {/* Status bar.
            EXIF/GPS stripping is NOT yet implemented in the upload pipeline
            (see src/lib/encrypted-upload.ts) — so the previous claim that
            EXIF was stripped on upload was false and was removed. Restore
            the badges here only after a real strip step exists. */}
        <div className="px-5 py-2 border-t border-line bg-paper-2 flex items-center gap-3.5 text-[11px] text-ink-3">
          <span className="flex items-center gap-1.5">
            <Icon name="shield" size={12} className="text-amber-deep" />
            All photos end-to-end encrypted
          </span>
        </div>

        {previewFile && (
          <FilePreviewLater
            file={freshPreviewFile(previewFile, files)}
            decryptedName={names.get(previewFile.id)?.name ?? (names.size > 0 ? 'Encrypted file' : undefined)}
            onClose={closePreview}
            onVersionRestored={reloadNow}
            {...besidePreview(ordered, previewFile, openPreview)}
          />
        )}
    </DriveLayout>
  )
}
