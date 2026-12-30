// The grid of Photos: a heading per day with its photos under it, newest first. Only the days and rows near the screen
// are in the page, so a library of any size opens and scrolls the same; the rest is empty space of the right height.
import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { DriveFile } from '../../lib/api'
import type { PhotoPlace } from '../../lib/last-visit'
import type { ReadName } from '../../lib/name-cache'
import { isRequestUpload } from '../../lib/request-row'
import { isSealedName } from '../../lib/sealed-name'
import { dayAt, layoutDays, photoAt, rowsBetween, topOfPhoto, type GridSizes } from './grid-layout'
import { PhotoCell } from './photo-cell'
import type { PhotoPictures } from './photo-pictures'

const VIDEO_EXTENSIONS = new Set(['mp4', 'mov', 'avi', 'mkv', 'webm', 'm4v', '3gp', '3g2'])

const HEAD = 'flex items-baseline mb-2.5 gap-2.5'
const GRID = 'grid gap-1 grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5'

export interface PhotoDay {
  /** Midnight at its start; no two days have the same. */
  startMs: number
  /** The date as its heading says it. */
  date: string
  files: DriveFile[]
}

function displayName(file: DriveFile, read: ReadName | undefined): string {
  if (read) return read.name
  // Only a plain name from before names were sealed is itself; core decides about the name of a request row.
  const plain = file.name_encrypted && !isSealedName(file.name_encrypted) && !isRequestUpload(file)
  return plain ? file.name_encrypted : 'Encrypted file'
}

function isVideoFile(name: string, mimeType: string | null | undefined): boolean {
  if (VIDEO_EXTENSIONS.has(name.split('.').pop()?.toLowerCase() ?? '')) return true
  return mimeType?.startsWith('video/') ?? false
}

function DayHead({ date, count }: { date: string; count: number }) {
  return (
    <div className={HEAD}>
      <span className="min-w-0 truncate text-[13px] font-semibold text-ink">{date}</span>
      <span className="shrink-0 whitespace-nowrap font-mono text-[11px] text-ink-4 ml-auto">
        {count} item{count !== 1 ? 's' : ''}
      </span>
    </div>
  )
}

/** The real sizes, from one day with one cell that nobody sees. Null while the page has no width. */
function measure(sample: HTMLElement): GridSizes | null {
  const [head, grid] = sample.children as unknown as [HTMLElement, HTMLElement]
  const cell = grid.children[0].getBoundingClientRect()
  if (cell.width === 0 || cell.height === 0) return null
  const px = (value: string) => Number.parseFloat(value) || 0
  const gap = px(getComputedStyle(grid).rowGap)
  return {
    columns: Math.max(1, Math.round((grid.getBoundingClientRect().width + gap) / (cell.width + gap))),
    cell: cell.height,
    gap,
    head: head.getBoundingClientRect().height + px(getComputedStyle(head).marginBottom),
    after: px(getComputedStyle(sample).marginBottom),
  }
}

const sameSizes = (a: GridSizes, b: GridSizes) =>
  a.columns === b.columns && a.cell === b.cell && a.gap === b.gap && a.head === b.head && a.after === b.after

interface PhotoGridProps {
  /** At least one, each with at least one photo. */
  days: PhotoDay[]
  names: Map<string, ReadName>
  pictures: PhotoPictures
  /** The element that scrolls the grid. */
  scroller: HTMLElement
  /** Where the person is in it; one from the last visit is where it opens. */
  place: PhotoPlace
  onOpen: (file: DriveFile) => void
}

export const PhotoGrid = memo(function PhotoGrid({ days, names, pictures, scroller, place, onOpen }: PhotoGridProps) {
  const listRef = useRef<HTMLDivElement>(null)
  const sampleRef = useRef<HTMLDivElement>(null)
  const aboveRef = useRef<HTMLDivElement>(null)
  const belowRef = useRef<HTMLDivElement>(null)
  const [sizes, setSizes] = useState<GridSizes | null>(null)
  /** The part of the list that is in the page: the screen, and a screen above and under it. */
  const [near, setNear] = useState({ from: 0, to: 0 })

  const layout = useMemo(() => sizes && layoutDays(days.map((day) => day.files.length), sizes), [days, sizes])

  useLayoutEffect(() => {
    const sample = sampleRef.current
    if (!sample) return
    const look = () => {
      const next = measure(sample)
      if (next) setSizes((now) => (now && sameSizes(now, next) ? now : next))
    }
    look()
    const observer = new ResizeObserver(look)
    for (const part of sample.children) observer.observe(part)
    return () => observer.disconnect()
  }, [])

  useLayoutEffect(() => {
    const list = listRef.current
    if (!layout || !list) return
    /** How much of the list is above the upper edge of the screen. */
    const edge = () => scroller.getBoundingClientRect().top - list.getBoundingClientRect().top
    const look = () => {
      const y = edge()
      const height = scroller.clientHeight
      // In steps of half a screen, so that most of the scrolling draws nothing again.
      const step = Math.max(100, height / 2)
      const from = Math.floor(y / step) * step - height
      const to = Math.ceil((y + height) / step) * step + height
      setNear((now) => (now.from === from && now.to === to ? now : { from, to }))
      if (y <= 0) {
        place.first = null
        return
      }
      const { day, index } = photoAt(layout, y)
      place.first = { id: days[day].files[index].id, offset: topOfPhoto(layout, day, index) - y }
    }

    // Another order, another width or back on the page: who scrolled keeps the first photo of the screen where it was.
    const { first } = place
    if (first) {
      for (let day = 0; day < days.length; day++) {
        const index = days[day].files.findIndex((file) => file.id === first.id)
        if (index < 0) continue
        const moved = topOfPhoto(layout, day, index) - first.offset - edge()
        if (Math.abs(moved) >= 1) scroller.scrollTop += moved
        break
      }
    }
    look()

    scroller.addEventListener('scroll', look, { passive: true })
    // Something above the grid came or went, or the window grew: no empty space on the screen.
    const observer = new IntersectionObserver(look, { root: scroller, rootMargin: '50% 0px' })
    if (aboveRef.current) observer.observe(aboveRef.current)
    if (belowRef.current) observer.observe(belowRef.current)
    const grown = new ResizeObserver(look)
    grown.observe(scroller)
    return () => {
      scroller.removeEventListener('scroll', look)
      observer.disconnect()
      grown.disconnect()
    }
  }, [layout, days, scroller, place])

  const firstDay = layout ? dayAt(layout, near.from) : 0
  const lastDay = layout ? dayAt(layout, near.to) : -1

  return (
    <div ref={listRef} className="animate-fade-in">
      <div className="h-0 overflow-hidden invisible" aria-hidden="true">
        <div ref={sampleRef} className="mb-6">
          <DayHead date="0" count={0} />
          <div className={GRID}><div style={{ aspectRatio: '1' }} /></div>
        </div>
      </div>
      {layout && (
        <>
          <div ref={aboveRef} style={{ height: layout.tops[firstDay] }} />
          {days.slice(firstDay, lastDay + 1).map((day, i) => {
            const { first, end } = rowsBetween(layout, firstDay + i, near.from, near.to)
            return (
              <DaySection
                key={day.startMs}
                day={day}
                height={layout.tops[firstDay + i + 1] - layout.tops[firstDay + i]}
                space={first * (layout.sizes.cell + layout.sizes.gap)}
                first={first * layout.sizes.columns}
                end={end * layout.sizes.columns}
                names={names}
                pictures={pictures}
                onOpen={onOpen}
              />
            )
          })}
          <div ref={belowRef} style={{ height: layout.tops[days.length] - layout.tops[lastDay + 1] }} />
        </>
      )}
    </div>
  )
})

interface DaySectionProps {
  day: PhotoDay
  height: number
  /** In place of the rows above the first one that is in the page. */
  space: number
  first: number
  end: number
  names: Map<string, ReadName>
  pictures: PhotoPictures
  onOpen: (file: DriveFile) => void
}

const DaySection = memo(function DaySection({ day, height, space, first, end, names, pictures, onOpen }: DaySectionProps) {
  return (
    <div style={{ height }}>
      <DayHead date={day.date} count={day.files.length} />
      <div className={GRID} style={{ paddingTop: space }}>
        {day.files.slice(first, end).map((file, i) => {
          const read = names.get(file.id)
          const name = displayName(file, read)
          return (
            <PhotoCell
              key={file.id}
              file={file}
              name={name}
              isVideo={isVideoFile(name, read?.mimeType ?? file.mime_type)}
              index={first + i}
              pictures={pictures}
              onOpen={onOpen}
            />
          )
        })}
      </div>
    </div>
  )
})
