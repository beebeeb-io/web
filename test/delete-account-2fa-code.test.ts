/** Asking for the account-deletion email: what is sent, once, and what each answer says. */
import { describe, expect, test } from 'bun:test'
import { ApiError } from '@beebeeb/shared'
import { requestAccountDeletion } from '../src/lib/api-account'
import { deleteRefusal, isPlausibleSecondFactorCode } from '../src/lib/delete-second-factor'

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
    expect(await requestAccountDeletion('tok', ' 123456 ', deps)).toEqual({ linkExpiresAt: SENT.link_expires_at })
    expect(calls.length).toBe(1)
    expect(calls[0].url).toBe('http://test.local/api/v1/auth/account/delete-request')
    expect(calls[0].init.method).toBe('POST')
    expect((calls[0].init.headers as Record<string, string>)['X-Confirm-Token']).toBe('tok')
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ code: '123456' })
  })

  test('no code field without a second factor', async () => {
    const { calls, deps } = recorder(200, SENT)
    await requestAccountDeletion('tok', undefined, deps)
    expect(JSON.parse(String(calls[0].init.body))).toEqual({})
  })

  test('a lost answer is not sent again, and an answer without the email is not a success', async () => {
    const lost = recorder(0, null)
    await expect(requestAccountDeletion('tok', undefined, lost.deps)).rejects.toMatchObject({ status: 0 })
    expect(lost.calls.length).toBe(1)
    await expect(requestAccountDeletion('tok', undefined, recorder(200, {}).deps)).rejects.toMatchObject({ status: 0 })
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
    expect(of(409, 'managed_by_apple').message).toContain('Apple subscription settings')
    expect(of(409, 'managed_by_apple').billing).toBeUndefined()
    expect(of(429, 'delete_request_rate_limited').message).toContain('less than a minute ago')
    expect(of(429, 'too_many_requests').message).toContain('no email was sent')
    expect(of(502, 'delete_email_failed').message).toContain('Nothing changed')
    for (const r of [of(409, 'delete_subscription_active'), of(429, 'delete_request_rate_limited')]) expect(r.askAgain).toBeUndefined()
  })

  test('no clear answer never claims that nothing was sent', () => {
    for (const r of [of(0), of(500), of(504), deleteRefusal(new Error('boom'))]) {
      expect(r.message).toContain('we do not know whether the email was sent')
    }
  })
})
