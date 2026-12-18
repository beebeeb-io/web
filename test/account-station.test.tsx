// Epic account-signin, task 21: approving a Station asks for a password step-up token that names
// purpose device_approval and the lookup's request_id (server 19 answers 403 confirmation_required without).
import { afterEach, expect, mock, test } from 'bun:test'

// The OPAQUE handshake needs the wasm; the plaintext fallback below is the same body fields.
mock.module('../src/lib/crypto', () => ({
  opaqueLoginStart: async () => ({ message: new Uint8Array(), state: new Uint8Array() }),
  opaqueLoginFinish: async () => ({}),
  fromBase64: () => new Uint8Array(),
  toBase64: () => '',
  zeroize: () => {},
}))
const { confirmPassword } = await import('../src/account/confirm')
const { STATION_SCOPES } = await import('../src/account/pages/review')

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

test('station step-up sends purpose and request_id', async () => {
  const bodies: Record<string, unknown>[] = []
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const u = String(url)
    if (u.endsWith('/confirm-opaque-start')) {
      return new Response(JSON.stringify({ opaque_unavailable: true }), { status: 409 })
    }
    bodies.push(JSON.parse(String(init?.body)))
    return new Response(JSON.stringify({ confirmation_token: 't', expires_at: 'x' }), { status: 200 })
  }) as unknown as typeof fetch
  const out = await confirmPassword('pw', { purpose: 'device_approval', requestId: '5d1c0000-0000-4000-8000-000000000000' })
  expect(out.confirmation_token).toBe('t')
  expect(bodies[0]).toEqual({ password: 'pw', purpose: 'device_approval', request_id: '5d1c0000-0000-4000-8000-000000000000' })
})

test('an ordinary step-up carries neither', async () => {
  const bodies: Record<string, unknown>[] = []
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (String(url).endsWith('/confirm-opaque-start')) return new Response(JSON.stringify({ opaque_unavailable: true }), { status: 409 })
    bodies.push(JSON.parse(String(init?.body)))
    return new Response(JSON.stringify({ confirmation_token: 't', expires_at: 'x' }), { status: 200 })
  }) as unknown as typeof fetch
  await confirmPassword('pw')
  expect(bodies[0]).toEqual({ password: 'pw' })
})

test('every v1 Station scope has a plain label', () => {
  for (const s of ['account:device', 'app:status', 'app:alerts']) expect(STATION_SCOPES[s]?.title).toBeTruthy()
})
