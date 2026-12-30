// The HEIC image preview, decoded in a background worker.
import { useEffect, useState } from 'react'
import { heicToJpeg } from '../../lib/heic-decode-worker-client'
import { ImagePreview, type StandIn } from './image-preview'
import { UnsupportedPreview } from './unsupported-preview'

interface HeicPreviewProps {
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

export function HeicPreview({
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
}: HeicPreviewProps) {
  const [convertedBlob, setConvertedBlob] = useState<Blob | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let cancelled = false
    setConvertedBlob(null)
    setFailed(false)

    heicToJpeg(blob).then((jpegBlob) => {
      if (cancelled) return
      if (jpegBlob) setConvertedBlob(jpegBlob)
      else setFailed(true)
    }, () => {
      if (!cancelled) setFailed(true)
    })

    return () => {
      cancelled = true
    }
  }, [blob])

  if (failed) {
    return <UnsupportedPreview blob={blob} filename={filename} />
  }

  if (convertedBlob || standIn) {
    return (
      <ImagePreview
        blob={convertedBlob}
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
      <span className="text-sm text-ink-3">Converting preview...</span>
    </div>
  )
}
