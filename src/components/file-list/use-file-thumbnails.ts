// Loads and decrypts thumbnails for visible file rows.
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import type { DriveFile } from '../../lib/api'
import { useKeys } from '../../lib/key-context'
import { isRequestContentSource } from '../../lib/request-row'
import { fetchAndDecryptThumbnail, listedPictureBytes } from '../../lib/thumbnail'

export interface FileThumbnails {
  thumbnails: Record<string, string>
  /** Ref callback for a row's icon slot; the observer starts loading on view. */
  setThumbRef(file: DriveFile, el: HTMLElement | null): void
}

/** This many pictures at a time; the row that came on screen last goes first. */
const PARALLEL = 6
/** lib/thumbnail lets go of a picture after 200 newer ones: a row lets go of it before that. */
const KEPT = 150
/** A picture that did not come is asked for again when its row comes back, but not for ever. */
const MAX_TRIES = 3

/**
 * Lazily decrypts drive thumbnails as their rows scroll into view (moved out of
 * `FileList` by W-P2-4). One IntersectionObserver serves every row. A row that
 * was only scrolled past loads nothing.
 */
export function useFileThumbnails(isUnlocked: boolean, scroller: RefObject<HTMLElement | null>): FileThumbnails {
  const { getFileKeyForFile } = useKeys()
  const [thumbnails, setThumbnails] = useState<Record<string, string>>({})
  const thumbnailsRef = useRef(thumbnails)
  useEffect(() => { thumbnailsRef.current = thumbnails }, [thumbnails])

  const wanted = useRef(new Map<string, DriveFile>())
  const running = useRef(new Set<string>())
  const tries = useRef(new Map<string, number>())
  const nodes = useRef(new Map<string, { file: DriveFile; el: HTMLElement }>())
  const observerRef = useRef<IntersectionObserver | null>(null)

  const loadRef = useRef<(file: DriveFile) => Promise<void>>(async () => {})
  loadRef.current = async (file) => {
    try {
      const fileKey = await getFileKeyForFile(file)
      // No key bytes for such a row, so no thumbnail.
      if (isRequestContentSource(fileKey)) return
      const url = await fetchAndDecryptThumbnail(file.id, fileKey, { listed: listedPictureBytes(file) })
      if (!url) return
      setThumbnails((prev) => {
        const next = { ...prev }
        delete next[file.id]
        next[file.id] = url
        const ids = Object.keys(next)
        for (const old of ids.slice(0, Math.max(0, ids.length - KEPT))) delete next[old]
        return next
      })
    } catch { /* the row keeps its icon */ }
  }

  const loadNext = useCallback(() => {
    while (running.current.size < PARALLEL && wanted.current.size > 0) {
      const [id, file] = [...wanted.current].pop()!
      wanted.current.delete(id)
      running.current.add(id)
      tries.current.set(id, (tries.current.get(id) ?? 0) + 1)
      void loadRef.current(file).finally(() => {
        running.current.delete(id)
        loadNext()
      })
    }
  }, [])

  useEffect(() => {
    if (!isUnlocked) {
      // A lock lets go of every picture: none of them opens after it.
      wanted.current.clear()
      tries.current.clear()
      setThumbnails((prev) => (Object.keys(prev).length > 0 ? {} : prev))
      return
    }
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const id = (entry.target as HTMLElement).dataset.fileId
          if (!id) continue
          const row = nodes.current.get(id)
          if (!entry.isIntersecting || !row) wanted.current.delete(id)
          else if (!thumbnailsRef.current[id] && !running.current.has(id) && (tries.current.get(id) ?? 0) < MAX_TRIES) {
            wanted.current.set(id, row.file)
          }
        }
        loadNext()
      },
      // The list scrolls, not the page: rows just outside it get their picture before they show.
      { root: scroller.current, rootMargin: '300px 0px' },
    )
    observerRef.current = observer
    for (const { el } of nodes.current.values()) observer.observe(el)
    return () => {
      observer.disconnect()
      observerRef.current = null
    }
  }, [isUnlocked, loadNext, scroller])

  useEffect(() => {
    const queue = wanted.current
    return () => queue.clear()
  }, [])

  const setThumbRef = useCallback((file: DriveFile, el: HTMLElement | null) => {
    const known = nodes.current.get(file.id)
    if (el) {
      nodes.current.set(file.id, { file, el })
      observerRef.current?.observe(el)
    } else if (known) {
      observerRef.current?.unobserve(known.el)
      nodes.current.delete(file.id)
      wanted.current.delete(file.id)
    }
  }, [])

  return { thumbnails, setThumbRef }
}
