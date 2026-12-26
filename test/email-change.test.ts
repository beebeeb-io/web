// The change of the sign-in address in Drive's settings: it counts only once the server has the
// code, and what goes wrong is said in the account page's words.
import { beforeEach, describe, expect, test } from 'bun:test'
import { ApiError, IncorrectPasswordError } from '@beebeeb/shared'
import { mockModuleScoped } from './helpers/scoped-module-mock'

const NEW = 'new@example.com'
let verify: (code: string) => Promise<{ email: string; email_changed: boolean }>
let accountEmail = 'old@example.com'
const codes: string[] = []

await mockModuleScoped('../src/lib/api', import.meta.dir, {
  emailChangeVerify: (code: string) => {
    codes.push(code)
    return verify(code)
  },
  getMe: async () => ({ email: accountEmail }),
})

const { emailChangeError, finishEmailChange, waitingEmailChange } = await import('../src/lib/email-change')
const { forgetKnown, knownEpoch, remember } = await import('../src/lib/account-known')

const wait = (until: number) => remember(knownEpoch(), 'email-change', { email: NEW, until })

beforeEach(() => {
  accountEmail = 'old@example.com'
  codes.length = 0
  forgetKnown()
})

describe('the code', () => {
  test('the right code changes the address and nothing waits any more', async () => {
    wait(Date.now() + 60_000)
    verify = async () => ({ email: NEW, email_changed: true })
    expect(await finishEmailChange('40217693', NEW)).toBe(NEW)
    expect(codes).toEqual(['40217693'])
    expect(waitingEmailChange()).toBeNull()
  })

  test('a wrong code is an error, and the change still waits', async () => {
    wait(Date.now() + 60_000)
    const wrong = new ApiError('invalid or expired code', 400, 'invalid or expired code')
    verify = async () => { throw wrong }
    await expect(finishEmailChange('00000000', NEW)).rejects.toBe(wrong)
    expect(waitingEmailChange()).toBe(NEW)
  })

  test('an answer that got lost: the account already has the new address', async () => {
    verify = async () => { throw new ApiError('invalid or expired code', 400) }
    accountEmail = 'New@example.com'
    expect(await finishEmailChange('40217693', NEW)).toBe('New@example.com')
  })

  test('a refused change starts at the beginning again', async () => {
    wait(Date.now() + 60_000)
    verify = async () => { throw new ApiError('email already in use', 409, 'email already in use') }
    await expect(finishEmailChange('40217693', NEW)).rejects.toBeInstanceOf(ApiError)
    expect(waitingEmailChange()).toBeNull()
  })

  test('a code that is over is not asked for', () => {
    wait(Date.now() - 1)
    expect(waitingEmailChange()).toBeNull()
  })
})

describe('the words', () => {
  const cases: [string, unknown, string][] = [
    ['wrong code', new ApiError('invalid or expired code', 400), 'That code did not work, or it has expired. Check it, or choose Use a different address to get a new one.'],
    ['bad address', new ApiError('invalid email format', 400), 'That is not a valid email address.'],
    ['taken', new ApiError('email already in use', 409), 'This email is already in use.'],
    ['too many', new ApiError('rate limited', 429), 'Too many attempts. Wait a minute and try again.'],
    ['wrong password', new IncorrectPasswordError(), 'Your password is incorrect.'],
    ['no answer', new ApiError('Network error', 0), 'Could not reach Beebeeb. Check your connection and try again.'],
    ['no answer to the password', new TypeError('Failed to fetch'), 'Could not reach Beebeeb. Check your connection and try again.'],
    ['anything else', new ApiError('invalid or expired email change token', 400), 'Could not change your email right now. Try again in a moment.'],
  ]
  for (const [name, err, words] of cases) {
    test(name, () => expect(emailChangeError(err)).toBe(words))
  }
})
