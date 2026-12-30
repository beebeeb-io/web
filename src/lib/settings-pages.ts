/**
 * The settings pages behind the menu: their code is fetched ahead, one by one, in a quiet moment,
 * so that the next settings page is there before the click.
 */
const IMPORTS: Record<string, () => Promise<unknown>> = {
  '/settings/billing': () => import('../pages/billing'),
  '/settings/privacy': () => import('../pages/settings/privacy'),
  '/settings/security': () => import('../pages/settings/security'),
  '/settings/activity': () => import('../pages/settings/activity'),
  '/settings/data-residency': () => import('../pages/settings/data-residency'),
  '/settings/import': () => import('../pages/settings/import'),
  '/settings/notifications': () => import('../pages/settings/notifications'),
  '/settings/appearance': () => import('../pages/settings/appearance'),
  '/settings/support': () => import('../pages/settings/support'),
}

export const SETTINGS_PAGES_AHEAD: readonly string[] = Object.keys(IMPORTS)

const loaded = new Set<string>()

/** Fetches one settings page. A failure gives false and is silent; the next call asks again. */
export function fetchSettingsPage(href: string): Promise<boolean> {
  const load = IMPORTS[href]
  if (!load) return Promise.resolve(true)
  if (loaded.has(href)) return Promise.resolve(true)
  return load().then(
    () => {
      loaded.add(href)
      return true
    },
    () => false,
  )
}

/** A line that is slow or counted: nothing is fetched ahead. */
function slowLine(): boolean {
  const line = typeof navigator === 'undefined'
    ? undefined
    : (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection
  return Boolean(line?.saveData || line?.effectiveType?.endsWith('2g'))
}

/** A quiet moment. Safari has no `requestIdleCallback`. */
function whenQuiet(run: () => void): void {
  if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') window.requestIdleCallback(run)
  else setTimeout(run, 200)
}

/** Starts fetching the settings pages after a second, one by one; returns the function that stops it. */
export function fetchSettingsPagesAhead(): () => void {
  if (slowLine()) return () => {}
  let stopped = false
  const fetchFrom = (i: number) => {
    if (stopped || i >= SETTINGS_PAGES_AHEAD.length) return
    whenQuiet(() => {
      if (stopped) return
      void fetchSettingsPage(SETTINGS_PAGES_AHEAD[i]).then((ok) => {
        if (ok) fetchFrom(i + 1)
      })
    })
  }
  const timer = setTimeout(() => fetchFrom(0), 1_000)
  return () => {
    stopped = true
    clearTimeout(timer)
  }
}
