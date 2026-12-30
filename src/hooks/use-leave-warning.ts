// Asks before the tab closes while something is still being sent.
import { useEffect } from 'react'

/** How many things are being sent, or wait for an answer, now. */
let unfinished = 0

/** Asks from now on; the returned function stops it. For work that outlives the page that started it. */
export function startLeaveWarning(): () => void {
  const handler = (e: BeforeUnloadEvent) => {
    e.preventDefault()
    e.returnValue = ''
  }
  window.addEventListener('beforeunload', handler)
  unfinished++
  return () => {
    window.removeEventListener('beforeunload', handler)
    unfinished--
  }
}

/** Signing out stops what is still being sent, so the person is asked first. True when they may go on. */
export function maySignOut(): boolean {
  return unfinished === 0 || window.confirm('Something here is not saved or sent yet. Signing out loses it. Sign out anyway?')
}

export function useLeaveWarning(active: boolean): void {
  useEffect(() => (active ? startLeaveWarning() : undefined), [active])
}
