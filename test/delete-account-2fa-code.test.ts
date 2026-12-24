import { afterEach, describe, expect, test } from 'bun:test'
import { ApiError } from '@beebeeb/shared'
import { deleteAccountPermanently } from '../src/lib/api-account'
import { classifyDeleteError, codeStillWorks, isPlausibleSecondFactorCode, storeOfRefusal, storeRenewalAsksFirst } from '../src/lib/delete-second-factor'

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

function captureBody(): { bodies: string[]; headers: Record<string, string>[] } {
  const seen = { bodies: [] as string[], headers: [] as Record<string, string>[] }
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    seen.bodies.push(String(init?.body ?? ''))
    seen.headers.push({ ...(init?.headers as Record<string, string>) })
    return new Response(JSON.stringify({ message: 'ok', shred_after: 'x' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
  return seen
}

describe('deleteAccountPermanently request body', () => {
  test('sends the trimmed code next to the confirmation', async () => {
    const seen = captureBody()
    await deleteAccountPermanently('DELETE', 'tok', ' 123456 ')
    expect(seen.bodies.length).toBe(1)
    expect(JSON.parse(seen.bodies[0])).toEqual({ confirmation: 'DELETE', code: '123456' })
  })

  test('sends no code field for an account without 2FA', async () => {
    const seen = captureBody()
    await deleteAccountPermanently('DELETE', 'tok')
    expect(seen.bodies.length).toBe(1)
    expect(JSON.parse(seen.bodies[0])).toEqual({ confirmation: 'DELETE' })
  })
})

describe('a plan that renews through Apple', () => {
  test('the request says that it is known only when told to', async () => {
    const seen = captureBody()
    await deleteAccountPermanently('DELETE', 'tok', '123456', true)
    await deleteAccountPermanently('DELETE', 'tok', undefined, true)
    expect(seen.bodies.map((b) => JSON.parse(b))).toEqual([
      { confirmation: 'DELETE', code: '123456', store_renewal_known: true },
      { confirmation: 'DELETE', store_renewal_known: true },
    ])
  })

  test('the notice comes only when the server lets the person go on', async () => {
    const refused = async (body: object) => {
      globalThis.fetch = (async () => new Response(JSON.stringify(body), { status: 409 })) as unknown as typeof fetch
      return deleteAccountPermanently('DELETE', 'tok').catch((e: unknown) => e)
    }
    const apple = { error: 'managed_by_apple', message: 'x', store_subscription_active: true }
    expect(storeRenewalAsksFirst(await refused({ ...apple, can_continue: true }))).toBe(true)
    expect(storeRenewalAsksFirst(await refused(apple))).toBe(false)
    expect(storeRenewalAsksFirst(new ApiError('x', 409, 'delete_subscription_active'))).toBe(false)
    const google = { error: 'managed_by_google', message: 'x', store_subscription_active: true }
    expect(storeRenewalAsksFirst(await refused({ ...google, can_continue: true }))).toBe(true)
    expect(storeRenewalAsksFirst(await refused(google))).toBe(false)
  })

  test('the refusal names its store, Apple unless the server says Google', async () => {
    const refused = async (body: object) => {
      globalThis.fetch = (async () => new Response(JSON.stringify(body), { status: 409 })) as unknown as typeof fetch
      return deleteAccountPermanently('DELETE', 'tok').catch((e: unknown) => e)
    }
    expect(storeOfRefusal(await refused({ error: 'managed_by_google', message: 'x', can_continue: true }))).toBe('google_play')
    expect(storeOfRefusal(await refused({ error: 'managed_by_apple', message: 'x', can_continue: true }))).toBe('apple')
    expect(storeOfRefusal(new ApiError('x', 409, 'delete_subscription_active'))).toBe('apple')
  })
})

describe('delete error handling', () => {
  test('a code typed before the notice is sent again only while it works; a backup code always', () => {
    expect(codeStillWorks('123456', 1000, 25_999)).toBe(true)
    expect(codeStillWorks('123456', 1000, 26_000)).toBe(false)
    expect(codeStillWorks('12345678', 1000, 600_000)).toBe(true)
  })

  test('accepts 6 and 8 digit codes only', () => {
    const accepted = ['123456', '12345678', ' 123456 '].filter(isPlausibleSecondFactorCode)
    const refused = ['', '12345', '1234567', 'abcdef', '123 456'].filter(isPlausibleSecondFactorCode)
    expect(accepted.length).toBe(3)
    expect(refused.length).toBe(0)
  })

  test('a wrong code is retyped; an expired step-up starts over', () => {
    expect(classifyDeleteError(400, 'invalid_totp_code', 'Invalid code').restartStepUp).toBe(false)
    expect(classifyDeleteError(403, 'second_factor_required', 'x').restartStepUp).toBe(false)
    expect(classifyDeleteError(403, 'confirmation_required', 'x').restartStepUp).toBe(true)
  })

  test('a wrong code starts over with the password and says why; never "expired"', () => {
    const v = classifyDeleteError(400, 'invalid_totp_code', 'Invalid code', true)
    expect(v.restartStepUp).toBe(true)
    expect(v.message).toBe("That code didn't work. Confirm your password again to try once more.")
    expect(v.serverMessage).toBe('Invalid code')
    expect(v.message).not.toContain('expired')
    // No code was sent: a 400 is not a wrong-code case.
    expect(classifyDeleteError(400, 'x', 'Bad', false).restartStepUp).toBe(false)
  })
})
