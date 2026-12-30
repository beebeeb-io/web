import { describe, expect, test } from 'bun:test'
import { ApiError } from '@beebeeb/shared'
import { signInErrorMessage } from '../src/lib/sign-in-errors'

const WRONG_PASSWORD = "That email address and password don't go together. Check both and try again."
const REFUSED = "That email address and password don't go together."
const UNREACHABLE = 'We could not reach Beebeeb. Check your connection and try again.'
const TOO_MANY_TRIES = 'Too many tries. Wait a minute and try again.'
const PAGE_FAILED = 'Something went wrong on this page. Reload it and try again.'

describe('signInErrorMessage', () => {
  test('a wrong password says both may be off', () => {
    expect(signInErrorMessage(new ApiError('unauthorized', 401), true)).toBe(WRONG_PASSWORD)
    expect(signInErrorMessage(new Error('boom'), true)).toBe(WRONG_PASSWORD)
  })

  test('no connection: status 0 or a failed fetch', () => {
    expect(signInErrorMessage(new ApiError('Could not reach the server', 0), false)).toBe(UNREACHABLE)
    expect(signInErrorMessage(new TypeError('Failed to fetch'), false)).toBe(UNREACHABLE)
  })

  test('too many tries: 429 without policy and not banned', () => {
    expect(signInErrorMessage(new ApiError('rate limited', 429), false)).toBe(TOO_MANY_TRIES)
    expect(signInErrorMessage(new ApiError('rate limited', 429, 'rate_limited'), false)).toBe(TOO_MANY_TRIES)
  })

  test('a 429 with policy or banned keeps the server side sentence', () => {
    expect(signInErrorMessage(new ApiError('limited', 429, undefined, { policy: true }), false)).toBe(
      'Request limit reached. Try again in a few minutes.',
    )
    expect(signInErrorMessage(new ApiError('blocked', 429, 'banned'), false)).toBe(
      'Access from this network is temporarily blocked. Try again later.',
    )
  })

  test('a 401 without a code of its own gives the neutral first sentence', () => {
    expect(signInErrorMessage(new ApiError('unauthorized', 401), false)).toBe(REFUSED)
    expect(signInErrorMessage(new ApiError('unauthorized', 401, 'unauthorized'), false)).toBe(REFUSED)
    expect(signInErrorMessage(new ApiError('Session expired', 401), false)).toBe(REFUSED)
    expect(REFUSED).toBe(WRONG_PASSWORD.split('. ')[0] + '.')
  })

  test('other ApiErrors go through userFriendlyError', () => {
    expect(signInErrorMessage(new ApiError('Something went wrong.', 500), false)).toBe(
      'Beebeeb is having trouble. Try again in a moment.',
    )
    expect(signInErrorMessage(new ApiError('opaque_ksf_outdated', 401, 'opaque_ksf_outdated'), false)).toBe(
      'Your session expired. Sign in again.',
    )
  })

  test('anything else says the page failed', () => {
    expect(signInErrorMessage(new Error('boom'), false)).toBe(PAGE_FAILED)
    expect(signInErrorMessage('x', false)).toBe(PAGE_FAILED)
    expect(signInErrorMessage(null, false)).toBe(PAGE_FAILED)
  })
})
