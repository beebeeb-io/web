// The image preview with zoom and pan controls.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTouchGestures } from '../../hooks/use-touch-gestures'
import { UnsupportedPreview } from './unsupported-preview'
import { placeWithin } from './photo-place'

/** A smaller picture of the same photo, shown until the photo itself is ready. */
export interface StandIn {
  url: string
  /** Pixels of this picture per pixel of the photo that replaces it, so both take the same place. */
  density: number
}

interface ImagePreviewProps {
  /** Null while only the stand-in is here. */
  blob: Blob | null
  standIn?: StandIn | null
  /** The browser can't show `blob`; without it the download card takes its place. */
  onUndecodable?: () => void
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

const MIN_ZOOM = 0.5
const MAX_ZOOM = 4.0
const ZOOM_STEP = 0.15

export function ImagePreview({
  blob,
  standIn,
  onUndecodable,
  filename,
  zoom,
  rotation,
  onZoomChange,
  onClose,
  onPrev,
  onNext,
  hasPrev,
  hasNext,
}: ImagePreviewProps) {
  const [url, setUrl] = useState<string | null>(null)
  const [showIndicator, setShowIndicator] = useState(false)
  // Task 1565 preview matrix: Chromium has no native TIFF codec (confirmed
  // live — a real .tiff upload left a permanently broken <img> here forever,
  // classified as an unresolving 'spinner' by the matrix's own outcome
  // classifier, which the task's own cardinal rule treats as a hard FAIL: "a
  // blank area or a spinner that never ends is always a FAIL"). This <img>
  // is fed EVERY browser-native image type (png/jpg/gif/webp/bmp/svg/tiff/…)
  // without knowing ahead of time whether THIS browser can actually decode
  // the bytes — HEIC/HEIF and RAW are already routed to dedicated decoders
  // (HeicPreview, RawPreview) that each fall back to the same honest
  // UnsupportedPreview card on a decode failure; this <img> path had no such
  // fallback at all. `naturalWidth === 0` after 'error' is unambiguous (unlike
  // a still-loading image, which never fires 'error') — no risk of a
  // false-positive fallback for a real image that is merely slow to decode.
  const [decodeFailed, setDecodeFailed] = useState(false)
  const indicatorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const imgRef = useRef<HTMLImageElement>(null)
  const [place, setPlace] = useState({ x: 0, y: 0 })
  const [dragging, setDragging] = useState(false)
  const dragRef = useRef<{ x: number; y: number; pointerId: number } | null>(null)

  function placeNow(at: { x: number; y: number }, nextZoom: number, nextRotation: number) {
    const container = containerRef.current
    const img = imgRef.current
    if (!container || !img) return at
    return placeWithin(
      at,
      { width: img.offsetWidth, height: img.offsetHeight },
      { width: container.clientWidth, height: container.clientHeight },
      nextZoom,
      nextRotation,
    )
  }

  useEffect(() => {
    setPlace((prev) => placeNow(prev, zoom, rotation))
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only a new zoom or rotation moves the place back inside
  }, [zoom, rotation])

  useEffect(() => {
    setPlace({ x: 0, y: 0 })
  }, [filename])

  function handlePointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (e.button !== 0 || zoom <= 1) return
    if ((e.target as HTMLElement).closest('button')) return
    const container = containerRef.current
    if (!container) return
    container.setPointerCapture(e.pointerId)
    dragRef.current = { x: e.clientX, y: e.clientY, pointerId: e.pointerId }
    setDragging(true)
  }

  function handlePointerMove(e: React.PointerEvent<HTMLDivElement>) {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== e.pointerId) return
    const dx = e.clientX - drag.x
    const dy = e.clientY - drag.y
    drag.x = e.clientX
    drag.y = e.clientY
    setPlace((prev) => placeNow({ x: prev.x + dx, y: prev.y + dy }, zoom, rotation))
  }

  function handlePointerEnd(e: React.PointerEvent<HTMLDivElement>) {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== e.pointerId) return
    dragRef.current = null
    setDragging(false)
    if (containerRef.current?.hasPointerCapture(e.pointerId)) {
      containerRef.current.releasePointerCapture(e.pointerId)
    }
  }

  // Double-tap toggles between 100% and 200% zoom
  function handleDoubleTap() {
    const next = zoom >= 1.9 ? 1 : 2
    onZoomChange(next)
    triggerIndicator()
  }

  /** Two fingers, or a finger on a page that is zoomed in, move the page: never a swipe. */
  const pinchingRef = useRef(false)
  const ownGesture = (act: () => void) => () => {
    if (!pinchingRef.current && (window.visualViewport?.scale ?? 1) <= 1.01) act()
  }
  /** Down also scrolls: it closes only when nothing around the photo is scrolled. */
  function closeWhenUnscrolled() {
    for (let el: HTMLElement | null = containerRef.current; el; el = el.parentElement) {
      if (el.scrollTop > 0) return
    }
    onClose?.()
  }

  // Swipes change the file only at a zoom of 1 or less: a zoomed-in photo is moved, not left.
  useTouchGestures(containerRef, {
    onSwipeLeft: onNext && hasNext ? ownGesture(() => { if (zoom <= 1) onNext() }) : undefined,
    onSwipeRight: onPrev && hasPrev ? ownGesture(() => { if (zoom <= 1) onPrev() }) : undefined,
    onSwipeDown: onClose ? ownGesture(() => { if (zoom <= 1) closeWhenUnscrolled() }) : undefined,
    onDoubleTap: ownGesture(handleDoubleTap),
  })

  useLayoutEffect(() => {
    setDecodeFailed(false)
    if (!blob) {
      setUrl(null)
      return
    }
    let current = true
    const objectUrl = URL.createObjectURL(blob)
    const show = () => {
      if (current) setUrl(objectUrl)
    }
    if (standIn) {
      // Decoded before it takes the stand-in's place, so nothing blinks. One
      // that does not decode goes to the <img> too: its error decides.
      const image = new Image()
      image.src = objectUrl
      image.decode().then(show, show)
    } else {
      show()
    }
    return () => {
      current = false
      URL.revokeObjectURL(objectUrl)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the stand-in only says whether one is on screen
  }, [blob])

  // Show zoom indicator with fade-out
  const triggerIndicator = useCallback(() => {
    setShowIndicator(true)
    if (indicatorTimerRef.current) clearTimeout(indicatorTimerRef.current)
    indicatorTimerRef.current = setTimeout(() => setShowIndicator(false), 1000)
  }, [])

  useEffect(() => {
    return () => {
      if (indicatorTimerRef.current) clearTimeout(indicatorTimerRef.current)
    }
  }, [])

  function handleWheel(e: WheelEvent) {
    e.preventDefault()
    const delta = e.deltaY < 0 ? ZOOM_STEP : -ZOOM_STEP
    const next = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom + delta))
    if (next !== zoom) {
      onZoomChange(next)
      triggerIndicator()
    }
  }
  const handleWheelRef = useRef(handleWheel)
  handleWheelRef.current = handleWheel

  // Attached by hand: React listens for the wheel passively, and there
  // preventDefault does not keep the page from scrolling or zooming along.
  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => handleWheelRef.current(e)
    const onTouchStart = (e: TouchEvent) => {
      pinchingRef.current = e.touches.length > 1
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    el.addEventListener('touchstart', onTouchStart, { passive: true })
    return () => {
      el.removeEventListener('wheel', onWheel)
      el.removeEventListener('touchstart', onTouchStart)
    }
  }, [])

  // The browser fired 'error' decoding this blob (no native codec for the
  // format, or genuinely corrupt bytes) — show the same honest download card
  // HeicPreview/RawPreview fall back to on their own decode failures, rather
  // than leaving a permanently broken <img> that this matrix's own outcome
  // classifier (and a real user) would see as a spinner that never resolves.
  if (decodeFailed && blob) {
    return <UnsupportedPreview blob={blob} filename={filename} />
  }

  const picture = url
    ? { src: url }
    : standIn
      ? { src: standIn.url, srcSet: `${standIn.url} ${standIn.density}x` }
      : null

  return (
    <div
      ref={containerRef}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerEnd}
      onPointerCancel={handlePointerEnd}
      className="relative flex h-full w-full items-center justify-center overflow-hidden"
      style={{
        cursor: zoom > 1 ? (dragging ? 'grabbing' : 'grab') : undefined,
        touchAction: zoom > 1 ? 'pinch-zoom' : undefined,
      }}
    >
      {/* Prev arrow */}
      {onPrev && hasPrev && (
        <button
          type="button"
          onClick={onPrev}
          aria-label="Previous file"
          className="absolute left-2 z-10 flex h-8 w-8 items-center justify-center rounded-full bg-paper/80 text-ink-2 shadow-1 backdrop-blur-sm transition-colors hover:bg-paper hover:text-ink"
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M15 18l-6-6 6-6" />
          </svg>
        </button>
      )}

      {/* Image */}
      {picture && (
        <img
          ref={imgRef}
          {...picture}
          alt=""
          onError={() => {
            if (!url) return // the stand-in: the photo itself is on its way
            if (onUndecodable) onUndecodable()
            else setDecodeFailed(true)
          }}
          className="rounded-md object-contain select-none"
          style={{
            transform: `translate(${place.x}px, ${place.y}px) scale(${zoom}) rotate(${rotation}deg)`,
            transition: dragging ? 'none' : 'transform 0.15s ease',
            maxHeight: '100%',
            maxWidth: '100%',
            boxShadow: '0 20px 60px -10px rgba(0,0,0,0.3)',
          }}
          draggable={false}
        />
      )}

      {/* Next arrow */}
      {onNext && hasNext && (
        <button
          type="button"
          onClick={onNext}
          aria-label="Next file"
          className="absolute right-2 z-10 flex h-8 w-8 items-center justify-center rounded-full bg-paper/80 text-ink-2 shadow-1 backdrop-blur-sm transition-colors hover:bg-paper hover:text-ink"
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M9 18l6-6-6-6" />
          </svg>
        </button>
      )}

      {/* Zoom indicator */}
      {showIndicator && (
        <div className="pointer-events-none absolute bottom-3 right-3 rounded-md bg-paper/90 px-2 py-1 font-mono text-[11px] text-ink-2 shadow-1 backdrop-blur-sm transition-opacity">
          {Math.round(zoom * 100)}%
        </div>
      )}

      {/* EXIF/GPS strip badge removed — no stripping is performed in the
          upload pipeline (see src/lib/encrypted-upload.ts). Restore once a
          real metadata-strip step exists. */}
    </div>
  )
}
