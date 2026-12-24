// What wakes the client up: a use of the app, the network that is back, and the start that got no answer.
export interface WakeDeps {
  /** The start has no answer yet. */
  waiting(): boolean
  ask(): Promise<void>
  /** The app was used: a pointer, a key, or the tab going out of sight. */
  used(): void
  stayKey: string
  stayChanged(): void
}

const LONGEST_MS = 30_000

export function createWake(deps: WakeDeps) {
  let timer: ReturnType<typeof setTimeout> | null = null
  const ask = async (next: number): Promise<void> => {
    await deps.ask()
    askAgain(next)
  }
  /** Asks again, later and later, for as long as the start waits for an answer. */
  function askAgain(wait = 2_000): void {
    if (timer !== null || !deps.waiting()) return
    timer = setTimeout(() => {
      timer = null
      void ask(Math.min(wait * 2, LONGEST_MS))
    }, wait)
  }
  function listen(): void {
    if (typeof window !== 'undefined') {
      window.addEventListener('storage', (e) => { if (e.key === deps.stayKey) deps.stayChanged() })
      window.addEventListener('pointerdown', deps.used, { capture: true, passive: true })
      window.addEventListener('keydown', deps.used, { capture: true, passive: true })
      window.addEventListener('online', () => {
        if (timer === null) return
        clearTimeout(timer)
        timer = null
        void ask(2_000)
      })
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') deps.used() }, { passive: true })
    }
  }
  return { askAgain, listen }
}
