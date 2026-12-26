// The TIFF preview with browser-support fallback.
import { useEffect, useState } from 'react'
import { decodeTiffToPng } from '../../lib/tiff-decode-worker-client'
import { ImagePreview, type StandIn } from './image-preview'
import { UnsupportedPreview } from './unsupported-preview'

interface TiffPreviewProps {
  blob: Blob
  standIn?: StandIn | null
  filename: string
  zoom: number
  rotation: number
  onZoomChange: (zoom: number) => void
  onClose?: () => void
  onPrev?: () => void
  onNext?: () => void
  hasPrev?: boolean
  hasNext?: boolean
}

/**
 * Chromium has no native TIFF codec (task 1565 finding — a real .tiff
 * upload left the plain `<img>` tag firing 'error' forever, honestly
 * downgraded to UnsupportedPreview but never actually RENDERING). This
 * decodes the TIFF off the main thread (`tiff-decode.worker.ts`, `utif2`)
 * into a PNG blob, then hands off to `ImagePreview` — the same
 * decode-then-delegate pattern `HeicPreview` already uses for HEIC/HEIF.
 */
export function TiffPreview({
  blob,
  standIn,
  filename,
  zoom,
  rotation,
  onZoomChange,
  onClose,
  onPrev,
  onNext,
  hasPrev,
  hasNext,
}: TiffPreviewProps) {
  const [pngBlob, setPngBlob] = useState<Blob | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let cancelled = false
    setPngBlob(null)
    setFailed(false)

    async function decode() {
      try {
        const result = await decodeTiffToPng(blob)
        if (cancelled) return
        if (result) setPngBlob(result)
        else setFailed(true)
      } catch {
        if (!cancelled) setFailed(true)
      }
    }

    decode()
    return () => {
      cancelled = true
    }
  }, [blob])

  if (failed) {
    return <UnsupportedPreview blob={blob} filename={filename} />
  }

  if (pngBlob || standIn) {
    return (
      <ImagePreview
        blob={pngBlob}
        standIn={standIn}
        filename={filename}
        zoom={zoom}
        rotation={rotation}
        onZoomChange={onZoomChange}
        onClose={onClose}
        onPrev={onPrev}
        onNext={onNext}
        hasPrev={hasPrev}
        hasNext={hasNext}
      />
    )
  }

  return (
    <div className="flex flex-col items-center gap-3">
      <div className="h-8 w-8 animate-spin rounded-full border-2 border-line border-t-amber" />
      <span className="text-sm text-ink-3">Decoding TIFF...</span>
    </div>
  )
}
