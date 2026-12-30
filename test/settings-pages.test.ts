import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { preserveGlobals, setGlobal } from './helpers/scoped-global'
import { SETTINGS_PAGES_AHEAD, fetchSettingsPage, fetchSettingsPagesAhead } from '../src/lib/settings-pages'

// Other files of the same run can leave no `navigator` behind.
preserveGlobals('navigator')

const shell = readFileSync(new URL('../src/components/settings-shell.tsx', import.meta.url), 'utf8')

describe('settings pages are fetched ahead from the menu', () => {
  test('every menu address except /settings/profile is in the ahead list', () => {
    const hrefs = [...shell.matchAll(/href:\s*'([^']+)'/g)].map((m) => m[1])
    expect(hrefs.length).toBeGreaterThan(0)
    for (const href of hrefs) {
      if (href === '/settings/profile') continue
      expect(SETTINGS_PAGES_AHEAD).toContain(href)
    }
  })
  test('an address that is not in the table succeeds without fetching', async () => {
    expect(await fetchSettingsPage('/settings/unknown')).toBe(true)
  })
  test('saveData fetches nothing', () => {
    if (typeof navigator === 'undefined') setGlobal('navigator', {})
    const previous = Object.getOwnPropertyDescriptor(navigator, 'connection')
    Object.defineProperty(navigator, 'connection', { value: { saveData: true }, configurable: true, writable: true })
    const original = globalThis.setTimeout
    let timers = 0
    globalThis.setTimeout = ((...args: unknown[]) => {
      timers += 1
      return (original as (...a: unknown[]) => unknown)(...args)
    }) as typeof setTimeout
    try {
      const stop = fetchSettingsPagesAhead()
      stop()
      expect(timers).toBe(0)
    } finally {
      globalThis.setTimeout = original
      if (previous) Object.defineProperty(navigator, 'connection', previous)
      else delete (navigator as Navigator & { connection?: unknown }).connection
    }
  })
})
