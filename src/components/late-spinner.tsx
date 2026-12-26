// The full-page wait: a spinner that comes only when the wait can be noticed.
import { useEffect, useState } from 'react'

const SHOW_AFTER_MS = 300
/** Two waits closer together than this are one wait to the person. */
const SAME_WAIT_MS = 100

/** The wait that ended last: the session, the plan and the page's code follow each other, each with its own spinner. */
let lastWait = { since: 0, until: Number.NEGATIVE_INFINITY }

function waitingSince(): number {
  const now = performance.now()
  return now - lastWait.until < SAME_WAIT_MS ? lastWait.since : now
}

export function LateSpinner() {
  const [since] = useState(waitingSince)
  const [shown, setShown] = useState(() => performance.now() - since >= SHOW_AFTER_MS)

  useEffect(() => {
    return () => { lastWait = { since, until: performance.now() } }
  }, [since])

  useEffect(() => {
    if (shown) return
    const timer = setTimeout(() => setShown(true), Math.max(0, SHOW_AFTER_MS - (performance.now() - since)))
    return () => clearTimeout(timer)
  }, [shown, since])

  return (
    <div className="flex items-center justify-center min-h-screen" aria-busy="true">
      {shown && <div className="h-6 w-6 animate-spin rounded-full border-2 border-line border-t-amber" />}
    </div>
  )
}
