/** Asking for the account-deletion email: what is sent, once, and what each answer says. */
import { describe, expect, test } from 'bun:test'
import { ApiError } from '@beebeeb/shared'
import { requestAccountDeletion, resendAccountDeletion } from '../src/lib/api-account'
import { GOOGLE_RENEWAL_TEXT, STORE_RENEWAL_TEXT } from '../src/lib/account-delete-link'
import { codeStillWorks, confirmationStillWorks, deleteRefusal, isPlausibleSecondFactorCode, storeOfRefusal } from '../src/lib/delete-second-factor'

function recorder(status: number, body: unknown) {
  const calls: Array<{ url: string; init: RequestInit }> = []
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    if (status === 0) throw new TypeError('network')
    return new Response(JSON.stringify(body), { status })
  }) as unknown as typeof fetch
  return { calls, deps: { fetchImpl, apiUrl: 'http://test.local', token: null, extraHeaders: {}, afterAuthFailure: async () => {} } }
}
const SENT = { email_link_sent: true, link_expires_at: '2027-01-01T10:00:00Z', scheduled: false }

describe('requestAccountDeletion', () => {
  test('posts to delete-request with the confirm token and the trimmed code', async () => {
    const { calls, deps } = recorder(200, SENT)
    expect(await requestAccountDeletion('tok', ' 123456 ', false, deps)).toEqual({ linkExpiresAt: SENT.link_expires_at })
    expect(calls.length).toBe(1)
    expect(calls[0].url).toBe('http://test.local/api/v1/auth/account/delete-request')
    expect(calls[0].init.method).toBe('POST')
    expect((calls[0].init.headers as Record<string, string>)['X-Confirm-Token']).toBe('tok')
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ code: '123456' })
  })

  test('no code field without a second factor', async () => {
    const { calls, deps } = recorder(200, SENT)
    await requestAccountDeletion('tok', undefined, false, deps)
    expect(JSON.parse(String(calls[0].init.body))).toEqual({})
  })

  test('says that the Apple renewal is known only once the person read it', async () => {
    const { calls, deps } = recorder(200, SENT)
    await requestAccountDeletion('tok', '123456', true, deps)
    await requestAccountDeletion('tok', undefined, true, deps)
    expect(calls.map((c) => JSON.parse(String(c.init.body)))).toEqual([
      { code: '123456', store_renewal_known: true },
      { store_renewal_known: true },
    ])
  })

  test('a lost answer is not sent again, and an answer without the email is not a success', async () => {
    const lost = recorder(0, null)
    await expect(requestAccountDeletion('tok', undefined, false, lost.deps)).rejects.toMatchObject({ status: 0 })
    expect(lost.calls.length).toBe(1)
    await expect(requestAccountDeletion('tok', undefined, false, recorder(200, {}).deps)).rejects.toMatchObject({ status: 0 })
  })
})

describe('resendAccountDeletion', () => {
  test('one POST to delete-resend, without a confirm token or a code', async () => {
    const { calls, deps } = recorder(200, SENT)
    expect(await resendAccountDeletion(deps)).toEqual({ linkExpiresAt: SENT.link_expires_at })
    expect(calls.length).toBe(1)
    expect(calls[0].url).toBe('http://test.local/api/v1/auth/account/delete-resend')
    expect('X-Confirm-Token' in (calls[0].init.headers as Record<string, string>)).toBe(false)
    expect(JSON.parse(String(calls[0].init.body))).toEqual({})
  })

  test('a lost answer is not sent again', async () => {
    const lost = recorder(0, null)
    await expect(resendAccountDeletion(lost.deps)).rejects.toMatchObject({ status: 0 })
    expect(lost.calls.length).toBe(1)
  })
})

describe('deleteRefusal', () => {
  const of = (status: number, code?: string) => deleteRefusal(new ApiError('x', status, code))

  test('accepts 6 and 8 digit codes only', () => {
    expect(['123456', '12345678', ' 123456 '].filter(isPlausibleSecondFactorCode).length).toBe(3)
    expect(['', '12345', '1234567', 'abcdef', '123 456'].filter(isPlausibleSecondFactorCode).length).toBe(0)
  })

  test('a spent confirmation starts over from the password', () => {
    expect(of(400, 'invalid_totp_code').askAgain).toBe(true)
    expect(of(403, 'confirmation_required').askAgain).toBe(true)
    expect(of(403, 'second_factor_required')).toMatchObject({ askAgain: true, needsCode: true })
  })

  test('the other refusals stay on the page with their own words', () => {
    expect(of(409, 'delete_subscription_active')).toMatchObject({ billing: true })
    expect(of(409, 'delete_already_scheduled')).toMatchObject({ scheduled: true })
    expect(of(409, 'delete_already_scheduled').message).toContain('Keep my account')
    expect(of(429, 'delete_request_rate_limited').message).toContain('less than a minute ago')
    expect(of(429, 'too_many_requests').message).toContain('no email was sent')
    for (const r of [of(409, 'delete_subscription_active'), of(429, 'delete_request_rate_limited')]) expect(r.askAgain).toBeUndefined()
  })

  test('an account on hold: no email was sent, and support can help', () => {
    const refusal = of(403, 'account_frozen')
    expect(refusal.message).toBe("Your account is on hold, so it can't be deleted now and no email was sent. Write to support@beebeeb.io.")
    expect(refusal.askAgain).toBeUndefined()
  })

  test('a refused email says what is true about the link sent before', () => {
    const failed = new ApiError('x', 502, 'delete_email_failed')
    expect(deleteRefusal(failed).message).toContain('If we sent you a link before, it does not work any more.')
    expect(deleteRefusal(failed, true).message).toContain('The link we sent before still works.')
  })

  test('only a link that is gone leads from a resend to a full ask', () => {
    expect(deleteRefusal(new ApiError('x', 404, 'delete_link_invalid'), true).linkGone).toBe(true)
    for (const [status, code] of [[429, 'delete_request_rate_limited'], [502, 'delete_email_failed'], [404, undefined], [0, undefined]] as const) {
      expect(deleteRefusal(new ApiError('x', status, code), true).linkGone).toBeUndefined()
    }
  })

  test('no text asks for a password somebody may not have, except after a code', () => {
    expect(of(403, 'confirmation_required').message).not.toContain('password')
  })

  test('a confirmation is used again only while the server still takes it', () => {
    expect(confirmationStillWorks(1000, 240_999)).toBe(true)
    expect(confirmationStillWorks(1000, 241_000)).toBe(false)
  })

  test('a plan through Apple shows the notice and does not start over', () => {
    const refusal = of(409, 'managed_by_apple')
    expect(refusal.storeRenews).toBe(true)
    expect(refusal.askAgain).toBeUndefined()
    expect(refusal.billing).toBeUndefined()
    expect(refusal.message).toContain(STORE_RENEWAL_TEXT)
  })

  test('a plan through Google Play says so and names its store', () => {
    const refusal = of(409, 'managed_by_google')
    expect(refusal.storeRenews).toBe(true)
    expect(refusal.message).toContain(GOOGLE_RENEWAL_TEXT)
    expect(refusal.message).not.toContain(STORE_RENEWAL_TEXT)
    expect(storeOfRefusal(new ApiError('x', 409, 'managed_by_google'))).toBe('google_play')
    expect(storeOfRefusal(new ApiError('x', 409, 'managed_by_apple'))).toBe('apple')
    expect(storeOfRefusal(new ApiError('x', 409, 'delete_subscription_active'))).toBe('apple')
  })

  test('a code typed before the notice is sent again only while it works; a backup code always', () => {
    expect(codeStillWorks('123456', 1000, 25_999)).toBe(true)
    expect(codeStillWorks('123456', 1000, 26_000)).toBe(false)
    expect(codeStillWorks('12345678', 1000, 600_000)).toBe(true)
  })

  test('no clear answer never claims that nothing was sent', () => {
    for (const r of [of(0), of(500), of(504), deleteRefusal(new Error('boom'))]) {
      expect(r.message).toContain('we do not know whether the email was sent')
    }
  })
})
