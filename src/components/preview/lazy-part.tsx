// A part of the preview whose code comes when it is needed, with a way on when that code does not come.
import { createElement, useEffect, useState, type ComponentType } from 'react'
import { BBButton } from '@beebeeb/shared'
import { reloadForCode } from '../../lib/lazy-page'

export function lazyPart<P extends object>(factory: () => Promise<ComponentType<P>>) {
  let loaded: ComponentType<P> | null = null
  const load = async (): Promise<ComponentType<P>> => (loaded ??= await factory())

  function Part(props: P) {
    const [Shown, setShown] = useState<ComponentType<P> | null>(() => loaded)
    const [state, setState] = useState<'early' | 'late' | 'failed'>('early')
    const [round, setRound] = useState(0)
    useEffect(() => {
      let here = true
      setState('early')
      const timer = setTimeout(() => setState('late'), 300)
      load().then(
        (part) => { if (here) setShown(() => part) },
        () => {
          clearTimeout(timer)
          // Asked twice and still not there: a new version came out, and its page is loaded.
          if (here && !(round > 0 && navigator.onLine && reloadForCode())) setState('failed')
        },
      )
      return () => { here = false; clearTimeout(timer) }
    }, [round])
    if (Shown) return createElement(Shown, props)
    return (
      <div className="flex h-full w-full flex-col items-center justify-center gap-3 text-center">
        {state === 'late' && <div role="status" aria-label="Loading" className="h-8 w-8 animate-spin rounded-full border-2 border-line border-t-amber" />}
        {state === 'failed' && <p className="text-sm text-ink-2">This part could not be loaded.</p>}
        {state === 'failed' && <BBButton variant="default" size="sm" onClick={() => setRound((n) => n + 1)}>Try again</BBButton>}
      </div>
    )
  }
  return Object.assign(Part, { fetchCode: () => load().then(() => undefined) })
}
