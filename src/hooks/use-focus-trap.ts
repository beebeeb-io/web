// Traps focus inside an open dialog and restores it on close.
import { useEffect, useRef, useState } from 'react'

const FOCUSABLE =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'

/** One opening: who had focus before it, and what had it inside when the effect was last torn down. */
function snapshot() {
  return { opener: document.activeElement as HTMLElement | null, inside: null as HTMLElement | null }
}

/**
 * Traps focus within a container when `active` is true.
 * On activation, moves focus to the first focusable element, unless it is already inside (autoFocus).
 * On deactivation, returns focus to whatever was focused before.
 */
export function useFocusTrap<T extends HTMLElement>(active: boolean) {
  const containerRef = useRef<T>(null)
  // Read while rendering the change to open: autoFocus has moved the focus before any effect runs.
  const [wasActive, setWasActive] = useState(active)
  const [opening, setOpening] = useState(() => (active ? snapshot() : null))
  if (active !== wasActive) {
    setWasActive(active)
    if (active) setOpening(snapshot())
  }

  useEffect(() => {
    if (!active || !opening) return

    const container = containerRef.current
    if (!container) return

    // The opener can be gone already (a button of a dialog that closed in the same step):
    // then return to whatever has the focus now.
    const now = document.activeElement as HTMLElement | null
    const returnTo = opening.opener?.isConnected ? opening.opener : container.contains(now) ? null : now

    // StrictMode runs this twice; the teardown in between took the focus out of the dialog.
    if (opening.inside && !container.contains(now)) opening.inside.focus()

    // Move focus into the container after a frame so the DOM is painted
    const raf = requestAnimationFrame(() => {
      if (container.contains(document.activeElement)) return
      container.querySelector<HTMLElement>(FOCUSABLE)?.focus()
    })

    function handleKeyDown(e: KeyboardEvent) {
      if (e.key !== 'Tab' || !container) return

      const focusable = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE))
      if (focusable.length === 0) {
        e.preventDefault()
        return
      }

      const first = focusable[0]
      const last = focusable[focusable.length - 1]

      if (e.shiftKey) {
        if (document.activeElement === first) {
          e.preventDefault()
          last.focus()
        }
      } else {
        if (document.activeElement === last) {
          e.preventDefault()
          first.focus()
        }
      }
    }

    document.addEventListener('keydown', handleKeyDown)

    return () => {
      cancelAnimationFrame(raf)
      document.removeEventListener('keydown', handleKeyDown)
      const focused = document.activeElement as HTMLElement | null
      if (container.contains(focused)) opening.inside = focused
      // Return focus to the element that had it before
      if (returnTo?.isConnected) returnTo.focus()
    }
  }, [active, opening])

  return containerRef
}
