// Pages whose code is a file of its own: fetched ahead where that helps, and shown at once when it is here.
import { lazy, useEffect, useState, type ComponentType } from 'react'
import { LateSpinner } from '../components/late-spinner'

export interface LazyPage {
  (): React.JSX.Element
  /** Fetches the code ahead. The page then opens in the same frame. */
  fetchCode: () => Promise<void>
}

/** When this tab last loaded itself again for code that was gone, so that it never does so in a circle. */
const RELOADED_AT = 'bb_code_reload_at'
const RELOAD_AGAIN_MS = 60_000

export function reloadForCode(): boolean {
  try {
    if (Date.now() - Number(sessionStorage.getItem(RELOADED_AT) ?? 0) < RELOAD_AGAIN_MS) return false
    sessionStorage.setItem(RELOADED_AT, String(Date.now()))
  } catch {
    return false // nowhere to note it: once could become always
  }
  window.location.reload()
  return true
}

function online(): Promise<void> {
  if (navigator.onLine) return Promise.resolve()
  return new Promise((resolve) => window.addEventListener('online', () => resolve(), { once: true }))
}

/** True once a page of this kind has been on the screen. */
let onePageShown = false

/**
 * `factory` gives the page's component. A tab that stayed open while a new version came out asks for a file
 * that is gone: then the address, which is already the new page's, is loaded again. Without a connection the
 * page opens when that is back.
 */
export function lazyPage(factory: () => Promise<ComponentType>): LazyPage {
  let loaded: ComponentType | null = null

  const load = async (): Promise<ComponentType> => (loaded ??= await factory())
  const open = (): Promise<ComponentType> =>
    load().catch(async () => {
      await online()
      return load().catch((error: unknown) => {
        if (reloadForCode()) return new Promise<never>(() => { /* the tab is on its way out */ })
        throw error
      })
    })

  const Later = lazy(() => open().then((page) => ({ default: page })))

  /**
   * The first page of a visit. Behind a Suspense placeholder React holds back what arrives for 0.3 s, so
   * this one waits by itself. From then on `Later` does it: the page one leaves stays until the next is ready.
   */
  function First() {
    const [Ready, setReady] = useState<ComponentType | null>(null)
    const [failure, setFailure] = useState<{ error: unknown } | null>(null)
    useEffect(() => {
      let here = true
      open().then(
        (page) => { if (here) setReady(() => page) },
        (error: unknown) => { if (here) setFailure({ error }) },
      )
      return () => { here = false }
    }, [])
    if (failure) throw failure.error
    return Ready ? <Ready /> : <LateSpinner />
  }

  function Page() {
    // Chosen once for each time the page opens, so that it is never taken down halfway.
    const [Shown] = useState<ComponentType>(() => loaded ?? (onePageShown ? Later : First))
    useEffect(() => { onePageShown = true }, [])
    return <Shown />
  }

  return Object.assign(Page, { fetchCode: () => load().then(() => undefined) })
}
