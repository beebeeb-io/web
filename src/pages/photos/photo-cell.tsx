// One photo or video in the grid of Photos.
import { memo, useEffect, useRef, useState } from 'react'
import { Icon } from '@beebeeb/shared'
import type { DriveFile } from '../../lib/api'
import { listedPictureBytes, openThumbnail } from '../../lib/thumbnail'
import type { PhotoPictures } from './photo-pictures'

/** A warm gradient by the place of the cell, until its picture is there. */
function placeholderGradient(index: number): string {
  const hues = [55, 65, 42, 75, 50, 60, 48, 70, 58, 44]
  const chromas = [0.14, 0.16, 0.18, 0.12, 0.15, 0.17, 0.13, 0.19, 0.14, 0.16]
  const lightA = [0.88, 0.84, 0.86, 0.90, 0.82, 0.87, 0.85, 0.89, 0.83, 0.86]
  const lightB = [0.72, 0.68, 0.70, 0.74, 0.66, 0.71, 0.69, 0.73, 0.67, 0.70]
  const i = index % 10
  return `linear-gradient(135deg, oklch(${lightA[i]} ${chromas[i]} ${hues[i]}), oklch(${lightB[i]} ${chromas[(i + 3) % 10]} ${hues[(i + 5) % 10]}))`
}

interface PhotoCellProps {
  file: DriveFile
  name: string
  isVideo: boolean
  /** Its place in the day. */
  index: number
  pictures: PhotoPictures
  onOpen: (file: DriveFile) => void
}

export const PhotoCell = memo(function PhotoCell({ file, name, isVideo, index, pictures, onOpen }: PhotoCellProps) {
  const cellRef = useRef<HTMLButtonElement>(null)
  const fileRef = useRef(file)
  fileRef.current = file
  /** Another length is another picture: the photo got a new version. */
  const listed = listedPictureBytes(file)
  const [url, setUrl] = useState(() => openThumbnail(file.id, listed))

  useEffect(() => {
    if (!file.has_thumbnail) return
    const open = openThumbnail(file.id, listed)
    if (open) {
      setUrl(open)
      return
    }
    const isOnScreen = () => {
      const box = cellRef.current?.getBoundingClientRect()
      return !!box && box.bottom > 0 && box.top < window.innerHeight
    }
    return pictures.want({ file: fileRef.current, isOnScreen, show: setUrl })
  }, [pictures, file.id, file.has_thumbnail, listed])

  return (
    <button
      type="button"
      ref={cellRef}
      data-photo-id={file.id}
      onClick={() => onOpen(file)}
      aria-label={`Open ${name}`}
      className="relative overflow-hidden rounded-sm cursor-pointer group/cell focus:outline-none focus:ring-2 focus:ring-amber"
      style={{
        aspectRatio: '1',
        background: url ? `url(${url}) center/cover` : placeholderGradient(index),
        opacity: file.is_starred ? 1 : 0.85,
      }}
    >
      {!url && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-1 p-1.5">
          <Icon name={isVideo ? 'play' : 'image'} size={20} className="text-ink/30" />
          <span className="text-[8px] leading-tight text-ink/40 font-medium text-center line-clamp-2 max-w-full break-all">
            {name}
          </span>
        </div>
      )}

      {/* Video play icon overlay — visible on all videos regardless of thumbnail */}
      {isVideo && (
        <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
          <div
            className="flex items-center justify-center"
            style={{
              width: 32,
              height: 32,
              borderRadius: 999,
              background: 'rgba(0,0,0,0.50)',
              boxShadow: '0 1px 4px rgba(0,0,0,0.3)',
            }}
          >
            <Icon name="play" size={14} className="text-white ml-0.5" />
          </div>
        </div>
      )}

      {/* Hover overlay */}
      <div className="absolute inset-0 bg-ink/0 group-hover/cell:bg-ink/10 transition-colors" />

      {/* Starred badge */}
      {file.is_starred && (
        <div
          className="absolute right-1 top-1 flex items-center justify-center"
          style={{ width: 16, height: 16, borderRadius: 999, background: 'rgba(0,0,0,0.35)' }}
        >
          <Icon name="star" size={9} className="text-white" />
        </div>
      )}

      {/* Video badge */}
      {isVideo && (
        <div
          className="absolute left-1 bottom-1 flex items-center gap-1 px-1.5 py-0.5 rounded"
          style={{ background: 'rgba(0,0,0,0.55)', fontSize: 10, color: 'white', fontFamily: 'var(--font-mono)' }}
        >
          Video
        </div>
      )}
    </button>
  )
})
