/**
 * Which preview component draws a decrypted blob (W-P2-4 sweep).
 *
 * Lifted verbatim out of file-preview.tsx: the kind dispatch is pure, so the
 * page component keeps only the download/edit side effects. The TIFF and
 * thumbnail-first comments live with the branches they explain.
 */
import { AUDIO_EXTENSIONS_SET, VIDEO_EXTENSIONS_SET, getExtension } from '../../lib/preview-load-policy'
import {
  CODE_MIME_TYPES,
  EXT_LANGUAGE,
  HEIC_IMAGE_EXTS,
  HEIC_IMAGE_MIMES,
  IMAGE_EXTENSIONS_SET,
  PPTX_EXTS,
  PPTX_MIMES,
  RAW_IMAGE_EXTS,
  RAW_IMAGE_MIMES,
  TEXT_EXTENSIONS,
  TEXT_MIME_TYPES,
  TIFF_EXTS,
  TIFF_MIMES,
  ZIP_EXTS,
} from './file-kinds'
import type { RawExifInfo } from '../../lib/raw-embedded-jpeg'
import { ImagePreview, type StandIn } from './image-preview'
import { PdfPreview } from './pdf-preview'
import { VideoPreview } from './video-preview'
import { AudioPreview } from './audio-preview'
import { MarkdownPreview } from './markdown-preview'
import { TextPreview } from './text-preview'
import { DocxPreview } from './docx-preview'
import { XlsxPreview } from './xlsx-preview'
import { UnsupportedPreview } from './unsupported-preview'
import { RawPreview } from './raw-preview'
import { HeicPreview } from './heic-preview'
import { TiffPreview } from './tiff-preview'
import { ZipListingPreview } from './zip-listing-preview'

function isDocx(mimeType: string | null | undefined, filename: string): boolean {
  return (
    mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
    getExtension(filename) === 'docx'
  )
}

function isXlsx(mimeType: string | null | undefined, filename: string): boolean {
  return (
    mimeType === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' ||
    getExtension(filename) === 'xlsx'
  )
}

function isMarkdown(mimeType: string | null | undefined, filename: string): boolean {
  const ext = getExtension(filename)
  return mimeType === 'text/markdown' || ext === 'md' || ext === 'mdx'
}

export interface ImageControlProps {
  /** The small picture that is on screen until the photo can take its place. */
  standIn?: StandIn | null
  /** The browser can't show the picture made from the file; the file itself is still there. */
  onUndecodable?: () => void
  zoom: number
  rotation: number
  onZoomChange: (zoom: number) => void
  onClose?: () => void
  onPrev?: () => void
  onNext?: () => void
  hasPrev?: boolean
  hasNext?: boolean
  /** RAW only (task 1574) — reports the extracted EXIF summary so the Info
   *  rail can show camera/lens/exposure, mirroring mobile's Info sheet. */
  onRawInfo?: (info: RawExifInfo | null) => void
}

export const MIN_ZOOM = 0.5
export const MAX_ZOOM = 4.0
export const ZOOM_STEP = 0.2

export function pickRenderer(
  mimeType: string | null | undefined,
  /** Null while only the small picture of a photo is here (`imageControls.standIn`). */
  blob: Blob | null,
  filename: string,
  imageControls?: ImageControlProps,
  /** True once `blob` is confirmed to be the full downloaded original —
   *  false while it's still a server-generated thumbnail (task 1574 gate,
   *  Codex review round 2, 2026-09-27; see the TIFF branch below and the
   *  doc comment at this function's TIFF check for why this matters). */
  blobIsOriginal = true,
): React.ReactNode {
  const ext = getExtension(filename)

  // Not the original: a picture made from it. The decoders below read the
  // photo's own format, so this one goes to the plain image, whatever it was made from.
  if (!blob || !blobIsOriginal) {
    return (
      <ImagePreview
        blob={blob}
        standIn={imageControls?.standIn}
        onUndecodable={imageControls?.onUndecodable}
        filename={filename}
        zoom={imageControls?.zoom ?? 1}
        rotation={imageControls?.rotation ?? 0}
        onZoomChange={imageControls?.onZoomChange ?? (() => {})}
        onClose={imageControls?.onClose}
        onPrev={imageControls?.onPrev}
        onNext={imageControls?.onNext}
        hasPrev={imageControls?.hasPrev}
        hasNext={imageControls?.hasNext}
      />
    )
  }

  // Office formats — client-side via lazy-loaded mammoth / SheetJS
  if (isDocx(mimeType, filename)) {
    return <DocxPreview blob={blob} filename={filename} />
  }
  if (isXlsx(mimeType, filename)) {
    return <XlsxPreview blob={blob} filename={filename} />
  }
  // Presentation formats + legacy .doc/.xls — show download card (see the
  // PPTX_EXTS/PPTX_MIMES doc comment above for why, task 1574).
  if (PPTX_MIMES.has(mimeType ?? '') || PPTX_EXTS.has(ext) || ext === 'doc' || ext === 'xls') {
    return <UnsupportedPreview blob={blob} filename={filename} />
  }

  // ZIP — a listing, not extraction (task 1574).
  if (ZIP_EXTS.has(ext)) {
    return <ZipListingPreview blob={blob} filename={filename} />
  }

  // Camera RAW — extract embedded JPEG preview, fall back to download card
  if (RAW_IMAGE_MIMES.has(mimeType ?? '') || RAW_IMAGE_EXTS.has(ext)) {
    return (
      <RawPreview
        blob={blob}
        standIn={imageControls?.standIn}
        filename={filename}
        zoom={imageControls?.zoom ?? 1}
        rotation={imageControls?.rotation ?? 0}
        onZoomChange={imageControls?.onZoomChange ?? (() => {})}
        onClose={imageControls?.onClose}
        onPrev={imageControls?.onPrev}
        onNext={imageControls?.onNext}
        hasPrev={imageControls?.hasPrev}
        hasNext={imageControls?.hasNext}
        onInfo={imageControls?.onRawInfo}
      />
    )
  }

  // HEIC/HEIF — convert the decrypted blob to JPEG client-side for preview.
  if (HEIC_IMAGE_MIMES.has(mimeType ?? '') || HEIC_IMAGE_EXTS.has(ext)) {
    return (
      <HeicPreview
        blob={blob}
        standIn={imageControls?.standIn}
        filename={filename}
        zoom={imageControls?.zoom ?? 1}
        rotation={imageControls?.rotation ?? 0}
        onZoomChange={imageControls?.onZoomChange ?? (() => {})}
        onClose={imageControls?.onClose}
        onPrev={imageControls?.onPrev}
        onNext={imageControls?.onNext}
        hasPrev={imageControls?.hasPrev}
        hasNext={imageControls?.hasNext}
      />
    )
  }

  // TIFF — decoded off the main thread via utif2 (task 1574), see
  // TIFF_MIMES/TIFF_EXTS doc comment above. Checked before the generic
  // image branch below, which otherwise fed TIFF bytes straight to a plain
  // `<img>` that Chromium can never decode (task 1565 finding).
  if (TIFF_MIMES.has(mimeType ?? '') || TIFF_EXTS.has(ext)) {
    return (
      <TiffPreview
        blob={blob}
        standIn={imageControls?.standIn}
        filename={filename}
        zoom={imageControls?.zoom ?? 1}
        rotation={imageControls?.rotation ?? 0}
        onZoomChange={imageControls?.onZoomChange ?? (() => {})}
        onClose={imageControls?.onClose}
        onPrev={imageControls?.onPrev}
        onNext={imageControls?.onNext}
        hasPrev={imageControls?.hasPrev}
        hasNext={imageControls?.hasNext}
      />
    )
  }

  if (mimeType?.startsWith('image/') || IMAGE_EXTENSIONS_SET.has(ext)) {
    return (
      <ImagePreview
        blob={blob}
        standIn={imageControls?.standIn}
        filename={filename}
        zoom={imageControls?.zoom ?? 1}
        rotation={imageControls?.rotation ?? 0}
        onZoomChange={imageControls?.onZoomChange ?? (() => {})}
        onClose={imageControls?.onClose}
        onPrev={imageControls?.onPrev}
        onNext={imageControls?.onNext}
        hasPrev={imageControls?.hasPrev}
        hasNext={imageControls?.hasNext}
      />
    )
  }
  if (mimeType === 'application/pdf' || ext === 'pdf') {
    return <PdfPreview blob={blob} />
  }
  if (mimeType?.startsWith('video/') || VIDEO_EXTENSIONS_SET.has(ext)) {
    return <VideoPreview blob={blob} filename={filename} />
  }
  if (mimeType?.startsWith('audio/') || AUDIO_EXTENSIONS_SET.has(ext)) {
    return <AudioPreview blob={blob} filename={filename} />
  }
  if (isMarkdown(mimeType, filename)) {
    return <MarkdownPreview blob={blob} />
  }

  // Code files — text preview with syntax coloring
  const lang = (mimeType ? CODE_MIME_TYPES[mimeType] : undefined) ?? EXT_LANGUAGE[ext]
  if (lang) {
    return <TextPreview blob={blob} language={lang} filename={filename} />
  }

  // Plain text files
  if ((mimeType ? TEXT_MIME_TYPES.has(mimeType) : false) || TEXT_EXTENSIONS.has(ext)) {
    return <TextPreview blob={blob} filename={filename} />
  }

  return null
}
