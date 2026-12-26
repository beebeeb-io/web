/**
 * The thumbnails of the folder a guest is looking at: the ones in view, a few
 * at a time, shown as they come and kept while the guest scrolls, pages on or
 * the list is read again. Leaving the folder lets them all go.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { fetchFolderThumbnail } from '../../lib/folder-link-public'
import type { Proof } from '../../lib/folder-link-types'
import { decryptThumbnailBlob } from '../../lib/thumbnail'
import type { GuestNode } from './use-guest-listing'

const THUMBNAILS_AT_ONCE = 6
/** What came in within this time is drawn together. */
const DRAW_TOGETHER_MS = 80
/** Rows this far outside the window count as in view, so a scroll finds them ready. */
const IN_VIEW_MARGIN = '400px'

type Shown = ReadonlyMap<string, string>
const NONE: Shown = new Map()

function openThumbnails(token: string, proof: Proof | null, inView: ReadonlySet<string>, show: (urls: Shown) => void) {
  const left = new AbortController()
  /** Per item: the version that was asked for, and its picture once it is here. */
  const held = new Map<string, { version: number; url: string | null }>()
  let rows: ReadonlyMap<string, GuestNode> = new Map()
  let lanes = 0
  let drawing: ReturnType<typeof setTimeout> | undefined

  const draw = () => {
    drawing = undefined
    const urls = new Map<string, string>()
    for (const [id, { url }] of held) if (url) urls.set(id, url)
    show(urls)
  }

  const nextInView = (): GuestNode | undefined => {
    for (const id of inView) {
      const node = rows.get(id)
      if (node?.item.has_thumbnail && node.fileKey && held.get(id)?.version !== node.item.version_number) return node
    }
  }

  async function lane(): Promise<void> {
    lanes += 1
    for (let node = nextInView(); node && !left.signal.aborted; node = nextInView()) {
      const { item, fileKey } = node
      const mine = { version: item.version_number, url: held.get(item.id)?.url ?? null }
      held.set(item.id, mine)
      try {
        const sealed = await fetchFolderThumbnail(token, item.id, proof, 'small', left.signal)
        const plain = sealed ? await decryptThumbnailBlob(sealed, fileKey as Uint8Array) : null
        if (left.signal.aborted) return
        if (mine.url) URL.revokeObjectURL(mine.url)
        mine.url = plain && URL.createObjectURL(new Blob([plain]))
        drawing ??= setTimeout(draw, DRAW_TOGETHER_MS)
      } catch {
        // The row keeps its icon.
      }
    }
    lanes -= 1
  }

  const go = () => {
    while (lanes < THUMBNAILS_AT_ONCE && !left.signal.aborted && nextInView()) void lane()
  }

  return {
    go,
    want(nodes: readonly GuestNode[]) {
      rows = new Map(nodes.map((node) => [node.item.id, node]))
      go()
    },
    leave() {
      left.abort()
      if (drawing !== undefined) clearTimeout(drawing)
      for (const { url } of held.values()) if (url) URL.revokeObjectURL(url)
      held.clear()
      show(NONE)
    },
  }
}

export function useGuestThumbnails(args: {
  token: string
  proof: Proof | null
  parentId: string | null
  nodes: readonly GuestNode[]
}): {
  thumbnails: Shown
  /** The `ref` of each row's element, which carries the item's id in `data-item`. */
  watch: (row: HTMLElement | null) => (() => void) | undefined
} {
  const { token, proof, parentId, nodes } = args
  const [thumbnails, setThumbnails] = useState<Shown>(NONE)
  const folder = useRef<ReturnType<typeof openThumbnails> | null>(null)
  const inView = useRef(new Set<string>())
  const observer = useRef<IntersectionObserver | null>(null)

  useEffect(() => {
    const mine = openThumbnails(token, proof, inView.current, setThumbnails)
    folder.current = mine
    return () => mine.leave()
  }, [token, proof, parentId])

  useEffect(() => {
    folder.current?.want(nodes)
  }, [token, proof, parentId, nodes])

  const watch = useCallback((row: HTMLElement | null) => {
    const id = row?.dataset.item
    if (!row || !id) return
    observer.current ??= new IntersectionObserver((entries) => {
      for (const { target, isIntersecting } of entries) {
        const seen = (target as HTMLElement).dataset.item
        if (seen && isIntersecting) inView.current.add(seen)
        else if (seen) inView.current.delete(seen)
      }
      folder.current?.go()
    }, { rootMargin: IN_VIEW_MARGIN })
    const watching = observer.current
    watching.observe(row)
    return () => {
      watching.unobserve(row)
      inView.current.delete(id)
    }
  }, [])

  return { thumbnails, watch }
}
