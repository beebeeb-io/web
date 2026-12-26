/** The scheduled deletion the app shows: what the server's answer means, whose it is, and how it is stopped. */
import { describe, expect, test } from 'bun:test'
import { ApiError, registerErrorNotifier } from '@beebeeb/shared'
import { cancelAccountDeletion, getAccountDeletion } from '../src/lib/api-account'
import { alreadyScheduledText, createDeletionStore, keepRefusal, LOOK_EVERY_MS, parseDeletion, parseRequested, scheduledText } from '../src/lib/account-deletion'
import { formatDay } from '../src/lib/coupon'
import { formatDue } from '../src/lib/erase-request'

const BODY = { state: 'scheduled', shred_after: '2027-01-21T14:05:00Z', cancel_until: '2027-01-21T13:05:00Z' }
const SCHEDULED = { shredAfter: BODY.shred_after, cancelUntil: BODY.cancel_until }
const REQUESTED = { state: 'requested', link_expires_at: '2026-12-26T10:00:00Z' }
const BEFORE = Date.parse('2027-01-10T00:00:00Z')

describe('reading it', () => {
  test('maps every answer', () => {
    expect(parseDeletion(BODY)).toEqual(SCHEDULED)
    expect(parseDeletion({ ...BODY, store_subscription_active: false })).toEqual({ ...SCHEDULED, storeRenews: [] })
    for (const other of [null, 'true', 1]) expect(parseDeletion({ ...BODY, store_subscription_active: other })).toEqual(SCHEDULED)
    expect(parseDeletion({ ...BODY, store_subscription_active: true })).toEqual({ ...SCHEDULED, storeRenews: ['apple'] })
    expect(parseDeletion({ ...BODY, store_subscription_active: true, store_subscriptions: ['google_play'] })).toEqual({ ...SCHEDULED, storeRenews: ['google_play'] })
    expect(parseDeletion({ state: 'none' })).toBeNull()
    expect(parseDeletion({ state: 'requested', link_expires_at: BODY.cancel_until })).toBeNull()
    for (const unclear of [null, {}, { state: 'scheduled' }]) expect(parseDeletion(unclear)).toBeUndefined()
  })

  test('belongs to one account, and a failed read keeps what was known', async () => {
    let answer: () => Promise<unknown> = async () => BODY
    const store = createDeletionStore(() => answer())
    await store.refresh('a')
    expect(store.get('a')).toEqual(SCHEDULED)
    expect(store.get('b')).toBeNull()
    expect(store.get(undefined)).toBeNull()
    answer = async () => {
      throw new TypeError('network')
    }
    expect(await store.refresh('a')).toBeUndefined()
    expect(store.get('a')).toEqual(SCHEDULED)
  })

  test('a link that is out is read only with the date until which it works', () => {
    expect(parseRequested(REQUESTED)).toEqual({ linkExpiresAt: REQUESTED.link_expires_at })
    for (const other of [null, {}, BODY, { state: 'none' }, { state: 'requested' }, { ...REQUESTED, link_expires_at: 'soon' }, { ...REQUESTED, state: 'scheduled' }]) {
      expect(parseRequested(other)).toBeNull()
    }
  })

  test('only a clear yes puts it on hold', () => {
    expect(parseDeletion({ ...BODY, on_hold: true })).toEqual({ ...SCHEDULED, onHold: true })
    for (const other of [false, null, 'true', 1]) expect(parseDeletion({ ...BODY, on_hold: other })).toEqual(SCHEDULED)
  })

  test('a request belongs to one account, a failed read keeps it, and the same answer stays the same object', async () => {
    let answer: () => Promise<unknown> = async () => REQUESTED
    const store = createDeletionStore(() => answer())
    expect(await store.refresh('a')).toBeNull()
    const requested = store.getRequested('a')
    expect(requested).toEqual({ linkExpiresAt: REQUESTED.link_expires_at })
    expect(store.getRequested('b')).toBeNull()
    expect(store.getRequested(undefined)).toBeNull()
    await store.refresh('a')
    expect(store.getRequested('a')).toBe(requested)
    answer = async () => {
      throw new TypeError('network')
    }
    expect(await store.refresh('a')).toBeUndefined()
    expect(store.getRequested('a')).toBe(requested)
    answer = async () => BODY
    const scheduled = await store.refresh('a')
    expect(scheduled).toEqual(SCHEDULED)
    expect(store.getRequested('a')).toBeNull()
    const shown = store.get('a')
    await store.refresh('a')
    expect(store.get('a')).toBe(shown)
  })

  test('a keep clears what was scheduled and what was asked for', async () => {
    let body: unknown = BODY
    const store = createDeletionStore(async () => body)
    for (body of [BODY, REQUESTED]) {
      await store.refresh('a')
      store.kept('a')
      expect(store.get('a')).toBeNull()
      expect(store.getRequested('a')).toBeNull()
    }
  })

  test('the notice waits a minute after every read, also one that failed, and per account', async () => {
    const store = createDeletionStore(async () => {
      throw new TypeError('network')
    })
    expect(store.lookIn('a')).toBe(0)
    const before = Date.now()
    await store.refresh('a')
    expect(store.lookIn('a', before)).toBeGreaterThanOrEqual(LOOK_EVERY_MS)
    expect(store.lookIn('a', Date.now() + LOOK_EVERY_MS)).toBe(0)
    expect(store.lookIn('b')).toBe(0)
  })

  test('the read shows no message when it fails', async () => {
    const shown: string[] = []
    registerErrorNotifier((message) => shown.push(message))
    try {
      const down = (async () => {
        throw new TypeError('network')
      }) as unknown as typeof fetch
      const refused = (async () => new Response('{}', { status: 500 })) as unknown as typeof fetch
      for (const fetchImpl of [down, refused]) {
        await expect(getAccountDeletion({ fetchImpl, apiUrl: 'http://test.local', token: null })).rejects.toThrow()
      }
      expect(shown).toEqual([])
    } finally {
      registerErrorNotifier(null as unknown as (message: string) => void)
    }
  })

  test('a read from before a keep does not bring the notice back', async () => {
    let settle: (body: unknown) => void = () => {}
    const store = createDeletionStore(() => new Promise((resolve) => (settle = resolve)))
    const late = store.refresh('a')
    store.kept('a')
    settle(BODY)
    expect(await late).toBeUndefined()
    expect(store.get('a')).toBeNull()
  })
})

describe('stopping it', () => {
  const answering = (status: number, body: unknown) => {
    const calls: Array<{ url: string; init: RequestInit }> = []
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({ url, init })
      return new Response(JSON.stringify(body), { status })
    }) as unknown as typeof fetch
    return { calls, deps: { fetchImpl, apiUrl: 'http://test.local', token: null, extraHeaders: {}, afterAuthFailure: async () => {} } }
  }

  test('one POST with the confirm token and no link token', async () => {
    const { calls, deps } = answering(200, { cancelled: true, not_restored: [] })
    await cancelAccountDeletion('tok', deps)
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe('http://test.local/api/v1/auth/account/delete-cancel')
    expect((calls[0].init.headers as Record<string, string>)['X-Confirm-Token']).toBe('tok')
    expect(JSON.parse(String(calls[0].init.body))).toEqual({})
  })

  test('an answer that does not say it is cancelled is not a success', async () => {
    await expect(cancelAccountDeletion('tok', answering(200, {}).deps)).rejects.toMatchObject({ status: 0 })
  })

  test('every refusal has its words, and a lost answer claims nothing', () => {
    expect(keepRefusal(new ApiError('x', 403, 'confirmation_required')).askAgain).toBe(true)
    expect(keepRefusal(new ApiError('x', 404, 'delete_not_scheduled')).message).toContain('support@beebeeb.io')
    expect(keepRefusal(new ApiError('x', 429)).message).toContain('nothing changed')
    for (const err of [new ApiError('x', 0), new ApiError('x', 502), new Error('x')]) {
      expect(keepRefusal(err).message).toContain('we do not know whether the deletion was stopped')
    }
  })
})

test('the texts name both dates, and offer to keep the account only while that works', () => {
  expect(scheduledText(SCHEDULED, BEFORE)).toContain(formatDay(SCHEDULED.shredAfter))
  expect(scheduledText(SCHEDULED, BEFORE)).toContain(formatDue(SCHEDULED.cancelUntil))
  expect(alreadyScheduledText(SCHEDULED, BEFORE)).toContain('Press Keep my account')
  const after = Date.parse(SCHEDULED.cancelUntil)
  expect(scheduledText(SCHEDULED, after)).toContain('The time to keep it has passed')
  expect(alreadyScheduledText(SCHEDULED, after)).not.toContain('Keep my account')
})

test('well past the day, the texts say it has not happened and what to do', () => {
  const day = Date.parse(SCHEDULED.shredAfter)
  expect(scheduledText(SCHEDULED, day)).toContain('The time to keep it has passed')
  const late = day + 3 * 60 * 60 * 1000
  for (const text of [scheduledText(SCHEDULED, late), alreadyScheduledText(SCHEDULED, late)]) {
    expect(text).toContain(`was due to be deleted on ${formatDay(SCHEDULED.shredAfter)}, but that has not happened yet`)
    expect(text).toContain('also through Apple')
    expect(text).toContain('support@beebeeb.io')
    expect(text).not.toContain('is scheduled for deletion')
  }
  // A server that says whether a plan renews through Apple does not wait for it.
  for (const storeRenews of [['apple'], []] as const) {
    const text = scheduledText({ ...SCHEDULED, storeRenews }, late)
    expect(text).toContain('subscription with us')
    expect(text).not.toContain('Apple')
  }
})

test('on hold, the texts say that nothing is deleted for now, also well past the day', () => {
  const held = { ...SCHEDULED, onHold: true as const }
  const rest = 'account is scheduled for deletion, but we have put it on hold, so nothing is deleted for now. Questions? Write to support@beebeeb.io.'
  const keep = ' You can still keep your account.'
  expect(scheduledText(held, BEFORE)).toBe(`Your ${rest}${keep}`)
  expect(alreadyScheduledText(held, BEFORE)).toBe(`You do not have to ask again: your ${rest}${keep}`)
  const late = Date.parse(SCHEDULED.shredAfter) + 3 * 60 * 60 * 1000
  expect(scheduledText(held, late)).toBe(`Your ${rest}`)
  expect(alreadyScheduledText(held, late)).toBe(`You do not have to ask again: your ${rest}`)
})
