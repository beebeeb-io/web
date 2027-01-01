// The video preview player with frame-fit handling.
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { UnsupportedPreview } from './unsupported-preview'
import { seekTo } from './player-keys'

interface VideoPreviewProps {
  /** A whole-file blob (the non-streaming paths). */
  blob?: Blob
  /** Names the download card when this browser cannot play the blob. */
  filename?: string
  /** LD-0001 PR-B: a `/sw-stream/<id>` URL from the streaming session. */
  src?: string
  /** The hook wires the element's events and its network-error recovery. */
  onElement?: (el: HTMLVideoElement | null) => void
  /** The buffering/stalled pill (streaming only). */
  overlay?: ReactNode
  /** The browser cannot play `blob`; without it the download card takes its place. */
  onUnplayable?: () => void
  /** Starts by itself; a browser that refuses keeps the play button. */
  autoPlay?: boolean
}

interface VideoFrameFitInput {
  containerWidth: number
  containerHeight: number
  videoWidth?: number
  videoHeight?: number
}

interface VideoFrameFit {
  width: number
  height: number
  aspectRatio: string
}

function formatTime(seconds: number): string {
  const m = Math.floor(seconds / 60)
  const s = Math.floor(seconds % 60)
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

export function getVideoFrameFit({
  containerWidth,
  containerHeight,
  videoWidth,
  videoHeight,
}: VideoFrameFitInput): VideoFrameFit {
  const safeContainerWidth = Math.max(0, containerWidth)
  const safeContainerHeight = Math.max(0, containerHeight)
  const naturalWidth = videoWidth && videoWidth > 0 ? videoWidth : 16
  const naturalHeight = videoHeight && videoHeight > 0 ? videoHeight : 9
  const videoRatio = naturalWidth / naturalHeight

  if (safeContainerWidth <= 0 || safeContainerHeight <= 0) {
    return {
      width: 0,
      height: 0,
      aspectRatio: `${naturalWidth} / ${naturalHeight}`,
    }
  }

  if (safeContainerWidth / safeContainerHeight > videoRatio) {
    return {
      width: safeContainerHeight * videoRatio,
      height: safeContainerHeight,
      aspectRatio: `${naturalWidth} / ${naturalHeight}`,
    }
  }

  return {
    width: safeContainerWidth,
    height: safeContainerWidth / videoRatio,
    aspectRatio: `${naturalWidth} / ${naturalHeight}`,
  }
}

export function VideoPreview({ blob, filename, src, onElement, overlay, onUnplayable, autoPlay }: VideoPreviewProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const [blobUrl, setBlobUrl] = useState<string | null>(null)
  // Streaming: the session's URL IS the source, from the first render on: the
  // hook wires the element in the same commit, and a URL set in an effect here
  // would mount the element after that.
  const url = src ?? blobUrl
  const [failed, setFailed] = useState(false)
  const [playing, setPlaying] = useState(false)
  const [currentTime, setCurrentTime] = useState(0)
  const [duration, setDuration] = useState(0)
  const [containerSize, setContainerSize] = useState({ width: 0, height: 0 })
  const [videoSize, setVideoSize] = useState<{ width: number; height: number } | null>(null)

  const setVideo = useCallback((el: HTMLVideoElement | null) => {
    videoRef.current = el
    onElement?.(el)
  }, [onElement])

  useEffect(() => {
    // A stream's new URL (a recovered network error) must not reset the
    // player's own state, which the hook restores from the element.
    if (src || !blob) {
      setBlobUrl(null)
      return
    }
    const objectUrl = URL.createObjectURL(blob)
    setCurrentTime(0)
    setDuration(0)
    setPlaying(false)
    setVideoSize(null)
    setFailed(false)
    setBlobUrl(objectUrl)
    return () => URL.revokeObjectURL(objectUrl)
  }, [blob, src])

  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    function updateSize(width: number, height: number) {
      setContainerSize((prev) => (
        prev.width === width && prev.height === height ? prev : { width, height }
      ))
    }

    const rect = container.getBoundingClientRect()
    updateSize(rect.width, rect.height)

    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return
      updateSize(entry.contentRect.width, entry.contentRect.height)
    })
    observer.observe(container)

    return () => observer.disconnect()
  }, [url])

  const progress = duration > 0 ? (currentTime / duration) * 100 : 0
  const frameFit = getVideoFrameFit({
    containerWidth: containerSize.width,
    containerHeight: containerSize.height,
    videoWidth: videoSize?.width,
    videoHeight: videoSize?.height,
  })
  const hasMeasuredContainer = frameFit.width > 0 && frameFit.height > 0

  function togglePlay() {
    const video = videoRef.current
    if (!video) return
    if (video.paused) {
      // A refused or interrupted start also arrives as the element's own event.
      video.play().catch(() => {})
    } else {
      video.pause()
    }
  }

  function handleSeek(e: React.MouseEvent<HTMLDivElement>) {
    const video = videoRef.current
    if (!video || !duration) return
    const rect = e.currentTarget.getBoundingClientRect()
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width))
    const to = ratio * duration
    video.currentTime = to
    setCurrentTime(to)
  }

  function handleSeekKey(e: React.KeyboardEvent<HTMLDivElement>) {
    const video = videoRef.current
    if (!video) return
    if (e.key === ' ') {
      e.preventDefault()
      e.stopPropagation()
      togglePlay()
      return
    }
    const to = seekTo(e.key, video.currentTime, duration)
    if (to === null) return
    e.preventDefault()
    e.stopPropagation()
    video.currentTime = to
    setCurrentTime(to)
  }

  function handleLoadedMetadata() {
    const video = videoRef.current
    if (!video) return
    setDuration(video.duration || 0)
    if (video.videoWidth > 0 && video.videoHeight > 0) {
      setVideoSize({ width: video.videoWidth, height: video.videoHeight })
    }
  }

  if (!url) return null
  if (failed && blob && filename) return <UnsupportedPreview blob={blob} filename={filename} />

  return (
    <div ref={containerRef} className="flex h-full w-full items-center justify-center">
      <div
        className="relative overflow-hidden rounded-md bg-black"
        style={{
          width: hasMeasuredContainer ? frameFit.width : '100%',
          height: hasMeasuredContainer ? frameFit.height : '100%',
          maxWidth: '100%',
          maxHeight: '100%',
          aspectRatio: frameFit.aspectRatio,
          boxShadow: '0 20px 60px -10px rgba(0,0,0,0.4)',
        }}
      >
        <video
          ref={setVideo}
          src={url}
          preload={src ? 'metadata' : undefined}
          autoPlay={autoPlay}
          className="h-full w-full object-contain"
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onTimeUpdate={() => setCurrentTime(videoRef.current?.currentTime ?? 0)}
          onLoadedMetadata={handleLoadedMetadata}
          onError={() => {
            if (src) return // streaming: the hook decides
            if (onUnplayable) onUnplayable()
            else setFailed(true)
          }}
          onClick={togglePlay}
        />

        {/* Streaming pill: buffering / stalled (LD-0001 PR-B) */}
        {overlay && (
          <div className="pointer-events-none absolute left-1/2 top-3 -translate-x-1/2 rounded-full border border-line bg-paper/90 px-3 py-1.5 text-[11px] font-medium text-ink-2 shadow-1">
            {overlay}
          </div>
        )}

        {/* Play button overlay */}
        {!playing && (
          <button
            type="button"
            onClick={togglePlay}
            aria-label="Play"
            className="absolute left-1/2 top-1/2 flex h-16 w-16 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border-[1.5px] border-white/80 bg-black/50 backdrop-blur-sm transition-transform hover:scale-105"
          >
            <div
              className="ml-1"
              style={{
                width: 0,
                height: 0,
                borderTop: '12px solid transparent',
                borderBottom: '12px solid transparent',
                borderLeft: '18px solid white',
              }}
            />
          </button>
        )}

        {/* Controls bar */}
        <div
          className="absolute inset-x-0 bottom-0 p-3.5"
          style={{
            background: 'linear-gradient(0deg, rgba(0,0,0,0.7), transparent)',
          }}
        >
          {/* Seek bar */}
          <div
            className="mb-2 flex cursor-pointer items-center gap-1 rounded-sm focus-visible:ring-2 focus-visible:ring-amber outline-none"
            onClick={handleSeek}
            onKeyDown={handleSeekKey}
            role="slider"
            aria-label="Seek"
            aria-valuenow={Math.round(currentTime)}
            aria-valuemin={0}
            aria-valuemax={Math.round(duration)}
            aria-valuetext={`${formatTime(currentTime)} of ${formatTime(duration)}`}
            tabIndex={0}
          >
            <div className="relative h-[3px] flex-1 rounded-sm bg-white/20">
              <div
                className="absolute inset-y-0 left-0 rounded-sm bg-amber"
                style={{ width: `${progress}%` }}
              />
              <div
                className="absolute top-1/2 h-[11px] w-[11px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-amber"
                style={{ left: `${progress}%` }}
              />
            </div>
          </div>

          {/* Time display */}
          <div className="flex items-center gap-2.5 text-paper">
            <span className="font-mono text-[11px]">
              {formatTime(currentTime)} / {formatTime(duration)}
            </span>
          </div>
        </div>
      </div>
    </div>
  )
}
