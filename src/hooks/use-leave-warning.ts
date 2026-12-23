// Asks before the tab closes while something is still being sent.
import { useEffect } from 'react'

/** Asks from now on; the returned function stops it. For work that outlives the page that started it. */
export function startLeaveWarning(): () => void {
  const handler = (e: BeforeUnloadEvent) => {
    e.preventDefault()
    e.returnValue = ''
  }
  window.addEventListener('beforeunload', handler)
  return () => window.removeEventListener('beforeunload', handler)
}

export function useLeaveWarning(active: boolean): void {
  useEffect(() => (active ? startLeaveWarning() : undefined), [active])
}
