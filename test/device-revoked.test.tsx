/** `401 device_revoked` on any API answer: the app hears it with the login it was sent under. */
import { afterEach, describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { bumpAuthGeneration, isCurrentAuthStamp, type AuthStamp } from '@beebeeb/shared'
import { SignedOutInactiveNotice } from '../src/components/account-inactive'
import { clearSignedOutInactive, isSignedOutInactive, markSignedOut } from '../src/lib/account-inactive'
import { DEVICE_REVOKED_NOTICE, registerDeviceRevokedHandler, withDeviceRevokedWatch } from '../src/lib/device-revoked'

const API = 'http://test.local'
const answering = (status: number, body: string) =>
  withDeviceRevokedWatch((async () => new Response(body, { status })) as unknown as typeof fetch, API)
const REVOKED = JSON.stringify({ error: 'device_revoked', message: 'x' })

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
