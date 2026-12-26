const KEEP_MS = 60_000
let clearing: ReturnType<typeof setTimeout> | undefined

/**
 * Empty the clipboard a minute after a link (its key is part of it) or a
 * password was copied. There is one clock: the next copy starts the minute
 * again, so a password copied after its link stays for its own minute.
 */
export function emptyClipboardLater(): void {
  clearTimeout(clearing)
  clearing = setTimeout(() => { navigator.clipboard.writeText('').catch(() => {}) }, KEEP_MS)
}
