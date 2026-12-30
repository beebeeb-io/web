// Asks before a click in the menu, a search result or Back takes somebody away from text that is not saved.
import { useContext, useEffect, useRef } from 'react'
import { UNSAFE_NavigationContext } from 'react-router-dom'

/** Where this page stands in the browser's history, as the router counts it. */
const placeNow = (): number | null => (window.history.state as { idx?: number } | null)?.idx ?? null

/** While `active`, `ask` is called in place of leaving; calling its argument leaves after all. */
export function useStayQuestion(active: boolean, ask: (leave: () => void) => void): void {
  const { navigator } = useContext(UNSAFE_NavigationContext)
  const askRef = useRef(ask)
  useEffect(() => { askRef.current = ask })

  useEffect(() => {
    if (!active) return
    const path = window.location.pathname
    let place = placeNow()

    const push = navigator.push
    const asking: typeof push = (to, state, options) => {
      const next = typeof to === 'string' ? new URL(to, window.location.href).pathname : to.pathname ?? path
      if (next !== path) {
        askRef.current(() => push(to, state, options))
        return
      }
      push(to, state, options)
      place = placeNow()
    }
    navigator.push = asking

    let returning = false
    let leaving = false
    const onPop = (e: PopStateEvent) => {
      if (leaving) return
      if (returning) {
        returning = false
        e.stopImmediatePropagation()
        return
      }
      const now = placeNow()
      if (place === null || now === null || now === place || window.location.pathname === path) {
        place = now
        return
      }
      // The router does not hear of this step: the page goes back to where it was, and asks.
      e.stopImmediatePropagation()
      const steps = now - place
      returning = true
      window.history.go(-steps)
      askRef.current(() => {
        leaving = true
        window.history.go(steps)
      })
    }
    window.addEventListener('popstate', onPop, true)
    return () => {
      if (navigator.push === asking) navigator.push = push
      window.removeEventListener('popstate', onPop, true)
    }
  }, [active, navigator])
}
