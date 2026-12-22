/**
 * Pure helpers behind the recovery-phrase export actions (task 1815).
 * Shared by the legacy onboarding page and the document-driven phrase step
 * through components/recovery-phrase-export.tsx, so they cannot drift apart.
 */

export const PHRASE_FILENAME = 'beebeeb-recovery-phrase.txt'
export const CLIPBOARD_CLEAR_MS = 60_000
/** How long after the copy a refused wipe is still retried. */
const CLIPBOARD_RETRY_MS = 5 * 60_000

/** "01  word" per line, one line per word. */
export function phraseToText(words: string[]): string {
  return words.map((w, i) => `${String(i + 1).padStart(2, '0')}  ${w}`).join('\n')
}

/** Spread pasted text over `count` word fields: lowercase, whitespace-split, at most `count`. Null when it is not a multi-word paste. */
export function spreadPastedPhrase(text: string, count: number): string[] | null {
  const parts = text.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (parts.length < 2) return null
  return Array.from({ length: count }, (_, i) => parts[i] ?? '')
}

export interface ClipboardLike {
  writeText(text: string): Promise<void>
}

export type Scheduler = (fn: () => void, ms: number) => unknown

/**
 * Copy the phrase and schedule a best-effort wipe of the clipboard after 60 s,
 * to limit how long the phrase sits where other apps can read it. A browser may
 * refuse a write nobody asked for; the wipe then waits for the next use of the page.
 */
export async function copyPhraseWithAutoClear(
  phrase: string,
  clipboard: ClipboardLike,
  schedule: Scheduler = (fn, ms) => setTimeout(fn, ms),
): Promise<void> {
  await clipboard.writeText(phrase)
  const retryUntil = Date.now() + CLIPBOARD_RETRY_MS
  schedule(() => { clipboard.writeText('').catch(() => clearOnNextUse(clipboard, retryUntil)) }, CLIPBOARD_CLEAR_MS)
}

function clearOnNextUse(clipboard: ClipboardLike, until: number): void {
  if (typeof window === 'undefined') return
  const retry = (e: Event) => {
    // Not on a shortcut: the person may be copying something else right now.
    if (e instanceof KeyboardEvent && (e.ctrlKey || e.metaKey)) return
    clipboard.writeText('').then(stop, () => {})
  }
  const stop = () => {
    window.removeEventListener('click', retry, true)
    window.removeEventListener('keydown', retry, true)
  }
  window.addEventListener('click', retry, true)
  window.addEventListener('keydown', retry, true)
  setTimeout(stop, until - Date.now())
}

export function downloadPhraseTxt(words: string[]): void {
  const blob = new Blob([phraseToText(words)], { type: 'text/plain' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = PHRASE_FILENAME
  a.click()
  URL.revokeObjectURL(url)
}
