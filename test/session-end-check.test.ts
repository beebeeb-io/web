/** The one question to the server before a tab ends its session. */
import { describe, expect, test } from 'bun:test'
import { checkSessionEnd, endSessionWhenOver, type SessionEndDeps } from '../src/lib/session-end-check'

function setup(over: Partial<SessionEndDeps> = {}) {
  const calls = { signIn: 0, ended: 0 }
  const deps: SessionEndDeps = {
    ask: () => Promise.reject(new Error('Session expired')),
    currentUserId: () => 'user-a',
    held: () => false,
    pathname: () => '/',
    toSignIn: () => { calls.signIn++ },
    endSession: () => { calls.ended++ },
    ...over,
  }
  return { calls, deps }
}

describe('checkSessionEnd', () => {
  test('the same account answers: alive', async () => {
    expect(await checkSessionEnd(async () => ({ user_id: 'user-a' }), 'user-a')).toBe('alive')
  })

  test('another account, a refusal or no answer: ended', async () => {
    expect(await checkSessionEnd(async () => ({ user_id: 'user-b' }), 'user-a')).toBe('ended')
    expect(await checkSessionEnd(() => Promise.reject(new Error('refused')), 'user-a')).toBe('ended')
    expect(await checkSessionEnd(() => { throw new Error('no answer') }, 'user-a')).toBe('ended')
  })

  test('two at once ask once, and a later call asks again', async () => {
    let asked = 0
    const ask = async () => {
      asked++
      return { user_id: 'user-a' }
    }
    const first = checkSessionEnd(ask, 'user-a')
    const second = checkSessionEnd(ask, 'user-a')
    expect(second).toBe(first)
    expect(await first).toBe('alive')
    expect(asked).toBe(1)
    await checkSessionEnd(ask, 'user-a')
    expect(asked).toBe(2)
  })

  test('a report that comes out of the question itself does not ask again', async () => {
    let asked = 0
    const inner: Promise<'alive' | 'ended'>[] = []
    const ask = async (): Promise<{ user_id: string }> => {
      asked++
      if (asked === 1) inner.push(checkSessionEnd(ask, 'user-a'))
      throw new Error('Session expired')
    }
    const outer = checkSessionEnd(ask, 'user-a')
    expect(await outer).toBe('ended')
    expect(inner[0]).toBe(outer)
    expect(asked).toBe(1)
  })

  test('another account asks its own question', async () => {
    const a = checkSessionEnd(() => Promise.reject(new Error('refused')), 'user-a')
    const b = checkSessionEnd(async () => ({ user_id: 'user-b' }), 'user-b')
    expect(await a).toBe('ended')
    expect(await b).toBe('alive')
  })
})

describe('endSessionWhenOver', () => {
  test('alive: nothing happens', async () => {
    const { calls, deps } = setup({ ask: async () => ({ user_id: 'user-a' }) })
    await endSessionWhenOver('user-a', deps)
    expect(calls).toEqual({ signIn: 0, ended: 0 })
  })

  test('ended: the session ends in this tab', async () => {
    const { calls, deps } = setup()
    await endSessionWhenOver('user-a', deps)
    expect(calls).toEqual({ signIn: 0, ended: 1 })
  })

  test('ended on the sign-in page: it stays there', async () => {
    const { calls, deps } = setup({ pathname: () => '/login' })
    await endSessionWhenOver('user-a', deps)
    expect(calls).toEqual({ signIn: 1, ended: 0 })
  })

  test('another account came in meanwhile: it is left alone', async () => {
    let current = 'user-a'
    const { calls, deps } = setup({
      ask: async () => {
        current = 'user-b'
        throw new Error('Session expired')
      },
      currentUserId: () => current,
    })
    await endSessionWhenOver('user-a', deps)
    expect(calls).toEqual({ signIn: 0, ended: 0 })
  })

  test('a password change that began meanwhile keeps the end for itself', async () => {
    const { calls, deps } = setup({ held: () => true })
    await endSessionWhenOver('user-a', deps)
    expect(calls).toEqual({ signIn: 0, ended: 0 })
  })

  test('on a public address the key closes and the address stays', async () => {
    const { calls, deps } = setup({ pathname: () => '/s/some-link' })
    await endSessionWhenOver('user-a', deps)
    expect(calls).toEqual({ signIn: 0, ended: 1 })
  })
})
