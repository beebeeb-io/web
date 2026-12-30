/** One folder list at a time: the newest wish counts, and a list asked before a change asks again. */
const SILENT_MS = 30_000

export function createListingLine(now: () => number = Date.now) {
  let running: { scope: string; stop: AbortController; again: boolean; heardAt: number } | null = null
  let changes = 0
  return {
    changed(): void { changes += 1 },
    stop(): void { running?.stop.abort(); running = null },
    busy: (): boolean => running !== null,
    async run(scope: string, ask: (signal: AbortSignal, current: () => boolean) => Promise<void>): Promise<void> {
      if (running && running.scope === scope && now() - running.heardAt < SILENT_MS) { running.again = true; return }
      running?.stop.abort()
      const mine = { scope, stop: new AbortController(), again: false, heardAt: now() }
      running = mine
      do {
        mine.again = false
        mine.heardAt = now()
        const asked = changes
        await ask(mine.stop.signal, () => {
          mine.heardAt = now()
          if (running !== mine) return false
          if (asked === changes) return true
          mine.again = true
          return false
        })
      } while (running === mine && mine.again)
      if (running === mine) running = null
    },
  }
}
