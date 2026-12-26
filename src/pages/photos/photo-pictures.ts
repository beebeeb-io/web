// Loads the small pictures of the grid: those on the screen first, then the others, and none for a cell that left.
import type { DriveFile } from '../../lib/api'

/** How many are on their way together: few, so that the first ones are there soon on a slow line too. */
const AT_ONCE = 12
/** One that is off the screen only joins while there are fewer than this. */
const OFF_SCREEN_AT_ONCE = 6

/** A cell that waits for its picture. */
export interface Wish {
  file: DriveFile
  /** Asked again each time: the page scrolls while the picture waits. */
  isOnScreen: () => boolean
  show: (url: string) => void
}

/** A wish until its cell leaves the page: then `left` is aborted. */
type Waiting = Wish & { left: AbortSignal }

export class PhotoPictures {
  private readonly waiting = new Set<Waiting>()
  private readonly loading = new Set<Waiting>()
  /** Their picture could not be had; `askAgain` is for these. */
  private readonly without = new Set<Waiting>()
  private readonly waitForScreen = new Set<() => void>()
  private planned = false

  constructor(private readonly load: (file: DriveFile, signal: AbortSignal) => Promise<string | null>) {}

  /** For a cell that came into the page. The function it gives back is for when the cell leaves. */
  want(cell: Wish): () => void {
    const leave = new AbortController()
    const wish = { ...cell, left: leave.signal }
    this.waiting.add(wish)
    this.plan()
    return () => {
      leave.abort()
      this.waiting.delete(wish)
      this.loading.delete(wish)
      this.without.delete(wish)
      this.plan()
    }
  }

  /** The connection is back: what could not be loaded gets another try. */
  askAgain(): void {
    for (const wish of this.without) this.waiting.add(wish)
    this.without.clear()
    this.plan()
  }

  /** Settles when no picture on the screen is missing any more, at the latest after `limitMs`. */
  screenIsFilled(limitMs: number): Promise<void> {
    if (!this.screenMisses()) return Promise.resolve()
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(limit)
        this.waitForScreen.delete(done)
        resolve()
      }
      const limit = setTimeout(done, limitMs)
      this.waitForScreen.add(done)
    })
  }

  private screenMisses(): boolean {
    for (const wish of this.waiting) if (wish.isOnScreen()) return true
    for (const wish of this.loading) if (wish.isOnScreen()) return true
    return false
  }

  /** The cells of a row come and go together: once for all of them. */
  private plan(): void {
    if (this.planned) return
    this.planned = true
    queueMicrotask(() => {
      this.planned = false
      this.next()
    })
  }

  private next(): void {
    if (this.waiting.size > 0 && this.loading.size < AT_ONCE) {
      const offScreen: Waiting[] = []
      for (const wish of [...this.waiting]) {
        if (this.loading.size >= AT_ONCE) break
        if (wish.isOnScreen()) this.start(wish)
        else offScreen.push(wish)
      }
      for (const wish of offScreen) {
        if (this.loading.size >= OFF_SCREEN_AT_ONCE) break
        this.start(wish)
      }
    }
    if (this.waitForScreen.size > 0 && !this.screenMisses()) for (const done of [...this.waitForScreen]) done()
  }

  private start(wish: Waiting): void {
    this.waiting.delete(wish)
    this.loading.add(wish)
    void this.load(wish.file, wish.left).catch(() => null).then((url) => {
      if (wish.left.aborted) return
      this.loading.delete(wish)
      // Without one the cell keeps its placeholder.
      if (url) wish.show(url)
      else this.without.add(wish)
      this.plan()
    })
  }
}
