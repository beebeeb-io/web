// Who is signed in at the start: asked until the server answers, without locking or emptying this browser.
import { ApiError } from '@beebeeb/shared'

export type StartProblem = 'offline' | 'server'

/** What a failed answer means. Null: the server said nobody is signed in here, or the account can't be used. */
export function startProblemOf(err: unknown): StartProblem | null {
  if (!(err instanceof ApiError)) return 'offline'
  if (err.status === 0) return 'offline'
  if (err.status === 429 || err.status >= 500) return 'server'
  return null
}

/** The waits between two tries; the last one repeats. */
export const START_WAITS_MS = [1_000, 3_000, 8_000, 15_000, 30_000]

export type StartAnswer<T> = { user: T } | { user: null; error: unknown }

export async function askWhoIsSignedIn<T>(deps: {
  ask: () => Promise<T>
  /** Ends early when somebody presses the button or the browser is back online. */
  wait: (ms: number) => Promise<void>
  onProblem: (problem: StartProblem | null) => void
  /** False: this page load no longer wants the answer. */
  wanted: () => boolean
}): Promise<StartAnswer<T> | null> {
  const { ask, wait, onProblem, wanted } = deps
  let told: StartProblem | null = null
  for (let n = 0; ; n++) {
    if (!wanted()) return null
    try {
      const user = await ask()
      if (!wanted()) return null
      if (told !== null) onProblem(null)
      return { user }
    } catch (err) {
      if (!wanted()) return null
      const problem = startProblemOf(err)
      if (problem === null) {
        if (told !== null) onProblem(null)
        return { user: null, error: err }
      }
      if (n >= 1) {
        told = problem
        onProblem(problem)
      }
      await wait(START_WAITS_MS[Math.min(n, START_WAITS_MS.length - 1)])
      if (!wanted()) return null
    }
  }
}
