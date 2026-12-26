/** `401 device_revoked` on any API answer: the app hears it with the login it was sent under. */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import { bumpAuthGeneration, isCurrentAuthStamp, type AuthStamp } from '@beebeeb/shared'
import { SignedOutInactiveNotice } from '../src/components/account-inactive'
import { clearSignedOutInactive, isSignedOutInactive, markSignedOut } from '../src/lib/account-inactive'
import { DEVICE_REVOKED_NOTICE, registerDeviceRevokedHandler, SUPPORT_ENDED_NOTICE, withDeviceRevokedWatch } from '../src/lib/device-revoked'
import { isSupportSession, noteSupportSession } from '../src/lib/impersonation-context'

const API = 'http://test.local'
const answering = (status: number, body: string) =>
  withDeviceRevokedWatch((async () => new Response(body, { status })) as unknown as typeof fetch, API)
const REVOKED = JSON.stringify({ error: 'device_revoked', message: 'x' })

// Another file of the same run may have left its own signed-out note behind.
beforeEach(clearSignedOutInactive)
afterEach(() => {
  registerDeviceRevokedHandler(null)
  clearSignedOutInactive()
})

describe('withDeviceRevokedWatch', () => {
  test('tells the handler, and passes the answer on readable', async () => {
    const seen: AuthStamp[] = []
    registerDeviceRevokedHandler((s) => seen.push(s))
    const res = await answering(401, REVOKED)(`${API}/api/v1/files/1/thumbnail`)
    expect(seen.length).toBe(1)
    expect(isCurrentAuthStamp(seen[0])).toBe(true)
    expect(((await res.json()) as { error: string }).error).toBe('device_revoked')
  })

  test('another 401, another status, another origin and a body that is no JSON say nothing', async () => {
    let fired = 0
    registerDeviceRevokedHandler(() => fired++)
    await answering(401, JSON.stringify({ error: 'unauthorized' }))(`${API}/x`)
    await answering(403, REVOKED)(`${API}/x`)
    await answering(401, REVOKED)('http://elsewhere.local/x')
    await answering(401, '<html>')(`${API}/x`)
    expect(fired).toBe(0)
  })

  test('a login that changed while the request was out makes the stamp stale', async () => {
    const seen: AuthStamp[] = []
    registerDeviceRevokedHandler((s) => seen.push(s))
    const watched = withDeviceRevokedWatch((async () => {
      bumpAuthGeneration()
      return new Response(REVOKED, { status: 401 })
    }) as unknown as typeof fetch, API)
    await watched(`${API}/x`)
    expect(isCurrentAuthStamp(seen[0])).toBe(false)
  })
})

describe('the notice', () => {
  test('is shown on the sign-in card, and is not the inactive-account screen', () => {
    expect(renderToStaticMarkup(<SignedOutInactiveNotice />)).toBe('')
    markSignedOut('device_revoked')
    expect(isSignedOutInactive()).toBe(false)
    const html = renderToStaticMarkup(<SignedOutInactiveNotice />)
    expect(html).toContain('data-testid="device-revoked-notice"')
    expect(html).toContain(DEVICE_REVOKED_NOTICE)
    clearSignedOutInactive()
    expect(renderToStaticMarkup(<SignedOutInactiveNotice />)).toBe('')
  })
})

describe('a support view that ended', () => {
  test('has its own words and does not ask for the 12 words', () => {
    markSignedOut('support_ended')
    const html = renderToStaticMarkup(<SignedOutInactiveNotice />)
    expect(html).toContain(SUPPORT_ENDED_NOTICE)
    expect(html).not.toContain('master key')
  })

  test('is remembered for the browser until another login is confirmed', () => {
    const g = globalThis as { localStorage?: unknown }
    const before = Object.getOwnPropertyDescriptor(g, 'localStorage')
    const store = new Map<string, string>()
    Object.defineProperty(g, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, v),
        removeItem: (k: string) => void store.delete(k),
      },
    })
    try {
      expect(isSupportSession()).toBe(false)
      noteSupportSession(true)
      expect(isSupportSession()).toBe(true)
      noteSupportSession(false)
      expect(isSupportSession()).toBe(false)
    } finally {
      if (before) Object.defineProperty(g, 'localStorage', before)
      else delete g.localStorage
    }
  })

  test('leaves the keys and the vault of this browser alone; every other ended login still clears them', () => {
    const src = readFileSync(path.resolve(import.meta.dir, '../src/lib/auth-context.tsx'), 'utf8')
    expect(src).toContain('logoutCleanup: () => clearThisBrowser()')
    expect(src.split('support ? clearSupportView() : onLogoutCallback?.()')).toHaveLength(2)
    expect(src.split('await clearThisBrowser(support)')).toHaveLength(3)
    // A tab that shows the colleague's own account signs that one out, also while the browser still has the mark.
    expect(src).toContain('if (tabShowsSupportView !== null) return tabShowsSupportView')
    // One that does not know its account asks; without an answer everything goes.
    expect(src).toContain('(await getMe().catch(() => null))?.is_impersonation === true')
    expect(src).toContain("postMessage({ type: 'logout', support }")
    // Once more after the server's sign-out, in this tab and in one that hears it.
    expect(src.match(/await endServerSession\(\)\s*\} catch \{[^}]*\}\s*clearSupportViewAfterServer\(\)\s*setUser\(null\)/g)).toHaveLength(2)
    // The key's account is not named when a support view signs out: the server would refuse it.
    expect(src).toContain('if (!isSupportSession()) return apiLogout()')
    expect(src).not.toContain('expectedUserHeaders')
    expect(src).toContain('if (u) noteSupportSession(u.is_impersonation === true)')
  })
  test('the exit button ends the session on the server before the marker goes, and leaves the mark for other tabs', () => {
    const src = readFileSync(path.resolve(import.meta.dir, '../src/lib/impersonation-context.tsx'), 'utf8')
    const exit = src.slice(src.indexOf('const stopImpersonation'), src.indexOf('const value = useMemo'))
    const ends = exit.indexOf('await endSupportSession()')
    expect(ends).toBeGreaterThan(-1)
    expect(ends).toBeLessThan(exit.indexOf('sessionStorage.removeItem(IMPERSONATING_EMAIL_KEY)'))
    expect(exit).not.toContain('noteSupportSession(')
  })

  test('the expiry dialog signs out the whole browser, like the menu does', () => {
    const src = readFileSync(path.resolve(import.meta.dir, '../src/components/session-timeout-warning.tsx'), 'utf8')
    expect(src).toContain('await logout()')
    expect(src).not.toContain('apiLogout')
  })
})
