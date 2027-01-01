import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { setApiUrl } from '@beebeeb/shared'
import { askDocumentEarly, takeEarlyDocument } from '../src/lib/onboarding/early-document'
import { fetchOnboardingDocument } from '../src/lib/onboarding/client'
import { fixtureJson } from './helpers/onboarding-fixtures'

const originalFetch = globalThis.fetch
const originalNow = Date.now
let now = 1_000_000
let calls = 0

function answer(handler: () => Response | Promise<Response>) {
  globalThis.fetch = (async (url: string) => {
    calls += 1
    if (String(url).includes('/api/v1/onboarding')) return handler()
    return new Response('{}', { status: 404 })
  }) as unknown as typeof fetch
}

beforeEach(() => {
  calls = 0
  now = 1_000_000
  Date.now = () => now
  setApiUrl('https://api.beebeeb.test')
  // Use up whatever an earlier test left behind.
  takeEarlyDocument()
})

afterEach(() => {
  globalThis.fetch = originalFetch
  Date.now = originalNow
  takeEarlyDocument()
})

describe('early onboarding document', () => {
  test('asked once, taken once', async () => {
    const doc = fixtureJson('pre_account.web.json')
    answer(() => new Response(JSON.stringify(doc), { status: 200, headers: { 'content-type': 'application/json' } }))
    askDocumentEarly()
    const first = takeEarlyDocument()
    expect(first).not.toBeNull()
    expect(takeEarlyDocument()).toBeNull()
    expect(await first).toEqual(doc)
    expect(calls).toBe(1)
  })

  test('an answer older than 20 s is not taken', async () => {
    const doc = fixtureJson('pre_account.web.json')
    answer(() => new Response(JSON.stringify(doc), { status: 200, headers: { 'content-type': 'application/json' } }))
    askDocumentEarly()
    now += 20_001
    expect(takeEarlyDocument()).toBeNull()
    await fetchOnboardingDocument()
    expect(calls).toBe(2)
  })

  test('a failed early question with status 0 is asked again by the fetch', async () => {
    const doc = fixtureJson('pre_account.web.json')
    let n = 0
    answer(() => {
      n += 1
      if (n <= 2) throw new Error('offline')
      return new Response(JSON.stringify(doc), { status: 200, headers: { 'content-type': 'application/json' } })
    })
    askDocumentEarly()
    const out = await fetchOnboardingDocument()
    expect(out.kind).toBe('document')
    expect(calls).toBe(3)
  })

  test('a second fetch asks the server anew', async () => {
    const doc = fixtureJson('pre_account.web.json')
    answer(() => new Response(JSON.stringify(doc), { status: 200, headers: { 'content-type': 'application/json' } }))
    askDocumentEarly()
    const first = await fetchOnboardingDocument()
    expect(first.kind).toBe('document')
    expect(calls).toBe(1)
    const second = await fetchOnboardingDocument()
    expect(second.kind).toBe('document')
    expect(calls).toBe(2)
  })
})
