import { afterEach, describe, expect, test } from 'bun:test'
import { opaqueRegisterFinish } from '../src/lib/api'
import { fetchTermsVersion, termsVersionToSend } from '../src/lib/onboarding/client'
import { buildOnboardingState } from '../src/lib/signup-pilot-gate'
import { fixtureJson } from './helpers/onboarding-fixtures'

/**
 * Production fix: with BB_SIGNUP_EMAIL_CODE=1 the server answers 400
 * terms_version_required to a register-finish without terms_version. The legacy
 * sign-up (src/pages/signup.tsx -> onboarding.tsx) must send the same version the
 * document flow sends (policy.terms.version of GET /api/v1/onboarding).
 */

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

function answer(status: number, body: unknown, seen?: { url: string; body: any }[]) {
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    seen?.push({ url: String(url), body: init?.body ? JSON.parse(init.body as string) : undefined })
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof fetch
}

describe('legacy register-finish sends terms_version', () => {
  test('opaqueRegisterFinish puts terms_version in the body when given', async () => {
    const seen: { url: string; body: any }[] = []
    answer(200, { user_id: 'u1', session_token: 't' }, seen)
    await opaqueRegisterFinish('a@beebeeb.io', 'bXNn', 'eA==', 'cmM=', undefined, undefined, undefined, undefined, 'tkt', '2026-01-01')
    expect(seen[0].url).toContain('/api/v1/opaque/register-finish')
    expect(seen[0].body.terms_version).toBe('2026-01-01')
    expect(seen[0].body.signup_ticket).toBe('tkt')
  })

  test('without a version (old server, no document) the field is omitted, not empty', async () => {
    const seen: { url: string; body: any }[] = []
    answer(200, { user_id: 'u1', session_token: 't' }, seen)
    await opaqueRegisterFinish('a@beebeeb.io', 'bXNn', 'eA==', 'cmM=', undefined, undefined, undefined, undefined, undefined, null)
    expect('terms_version' in seen[0].body).toBe(false)
  })
})

describe('fetchTermsVersion() reads the document flow source', () => {
  test('returns policy.terms.version of the onboarding document', async () => {
    const doc = fixtureJson('pre_account.web.json')
    answer(200, doc)
    expect(await fetchTermsVersion()).toBe(doc.policy.terms.version)
  })

  test('404, malformed and network failure give null (legacy fallback sends none)', async () => {
    answer(404, { error: 'nope' })
    expect(await fetchTermsVersion()).toBeNull()
    answer(200, { garbage: true })
    expect(await fetchTermsVersion()).toBeNull()
    globalThis.fetch = (async () => {
      throw new Error('offline')
    }) as unknown as typeof fetch
    expect(await fetchTermsVersion()).toBeNull()
  })
})

describe('the version /signup showed is the one sent', () => {
  test('buildOnboardingState carries the shown version, and omits it when none', () => {
    expect(buildOnboardingState('a@b.io', '', '2026-01-01')).toEqual({ email: 'a@b.io', termsVersion: '2026-01-01' })
    expect(buildOnboardingState('a@b.io', '', null)).toEqual({ email: 'a@b.io' })
  })

  test('a shown version is sent as-is and no second fetch happens', async () => {
    let fetches = 0
    const v = await termsVersionToSend('2026-01-01', async () => {
      fetches++
      return '2026-02-02'
    })
    expect(v).toBe('2026-01-01')
    expect(fetches).toBe(0)
  })

  test('with no shown version it fetches exactly once', async () => {
    let fetches = 0
    const v = await termsVersionToSend(undefined, async () => {
      fetches++
      return '2026-02-02'
    })
    expect(v).toBe('2026-02-02')
    expect(fetches).toBe(1)
  })
})
