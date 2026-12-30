// Rows of a long list, drawn only where the person looks.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'

/** The height used before the scroller is measured: enough for the first screen of a phone. */
const FIRST_SCREEN_PX = 800

const useIsoLayoutEffect = typeof document === 'undefined' ? useEffect : useLayoutEffect

export function WindowedRows<T>({ rows, keyOf, scrollRef, estimate, children }: {
  rows: readonly T[]
  keyOf: (row: T) => string
  /** The element that scrolls; the rows may have something above them in it. */
  scrollRef: RefObject<HTMLElement | null>
  estimate: number
  children: (row: T, index: number, last: boolean) => ReactNode
}) {
  const spacerRef = useRef<HTMLDivElement>(null)
  const [scrollMargin, setScrollMargin] = useState(0)
  const keyOfRef = useRef(keyOf)
  keyOfRef.current = keyOf

  // One function per list: a new one makes the virtualizer measure every row again.
  const getItemKey = useCallback((index: number) => {
    const row = rows[index]
    return row === undefined ? String(index) : keyOfRef.current(row)
  }, [rows])

  // Where the first row stands in the scroller: the rows may have lines of their own above them.
  useIsoLayoutEffect(() => {
    const spacer = spacerRef.current
    const scroller = scrollRef.current
    if (!spacer || !scroller) return
    const top = spacer.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop
    setScrollMargin((prev) => (prev === top ? prev : top))
  }, [rows, scrollRef])

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => estimate,
    overscan: 12,
    getItemKey,
    scrollMargin,
    initialRect: { width: 0, height: FIRST_SCREEN_PX },
  })

  return (
    <div
      ref={spacerRef}
      style={{
        height: `${virtualizer.getTotalSize()}px`,
        width: '100%',
        position: 'relative',
      }}
    >
      {virtualizer.getVirtualItems().map((item) => {
        const row = rows[item.index]
        if (row === undefined) return null
        return (
          <div
            key={item.key}
            data-index={item.index}
            ref={virtualizer.measureElement}
            style={{
              position: 'absolute',
              top: 0,
              left: 0,
              width: '100%',
              transform: `translateY(${item.start - scrollMargin}px)`,
            }}
          >
            {children(row, item.index, item.index === rows.length - 1)}
          </div>
        )
      })}
    </div>
  )
}
