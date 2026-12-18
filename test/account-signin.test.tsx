// Drive web signs in at the account page (task 25): the pure parts that cost a session if they break.
import { afterEach, describe, expect, test } from 'bun:test'
import { accountPageUrl, clearTrip, describeBrowser, groupCode, isAccountAuthorizeUrl, legacyLoginEnabled } from '../src/lib/account-signin'
import { sanitizeRedirect } from '../src/lib/safe-redirect'

class Mem {
  m = new Map<string, string>()
  getItem(k: string) { return this.m.get(k) ?? null }
  setItem(k: string, v: string) { this.m.set(k, v) }
  removeItem(k: string) { this.m.delete(k) }
}

afterEach(() => {
  delete (globalThis as { sessionStorage?: unknown }).sessionStorage
  delete (globalThis as { localStorage?: unknown }).localStorage
})

describe('account sign-in (Drive web)', () => {
  test('the old form is off unless the build flag is 1', () => {
    expect(legacyLoginEnabled()).toBe(false)
  })

  test('only the account page /authorize address is followed', () => {
    const ok = accountPageUrl('/authorize') + '?request=ab#qr'
    expect(isAccountAuthorizeUrl(ok)).toBe(true)
    expect(isAccountAuthorizeUrl('https://evil.example/authorize?request=ab#qr')).toBe(false)
    expect(isAccountAuthorizeUrl(accountPageUrl('/device'))).toBe(false)
    expect(isAccountAuthorizeUrl('javascript:alert(1)')).toBe(false)
  })

  test('clearTrip removes the sealed blob, its key and the next target', () => {
    const s = new Mem()
    const l = new Mem()
    ;(globalThis as { sessionStorage?: unknown }).sessionStorage = s
    ;(globalThis as { localStorage?: unknown }).localStorage = l
    s.setItem('bb-signin-blob', 'x')
    s.setItem('bb-signin-next', '/')
    l.setItem('bb-signin-seal', 'y')
    clearTrip()
    expect(s.m.size + l.m.size).toBe(0)
  })

  test('a deep link survives: /login keeps its next target through the allowlist', () => {
    expect(sanitizeRedirect('/?folder=abc123')).toBe('/?folder=abc123')
    expect(sanitizeRedirect('https://evil.example/')).toBeNull()
    expect(sanitizeRedirect('//evil.example')).toBeNull()
  })

  test('names and codes read as people read them', () => {
    expect(describeBrowser('Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0')).toBe('Firefox on Linux')
    expect(groupCode('k7qm4wtd9hxp')).toBe('K7QM-4WTD-9HXP')
  })
})
