import { beforeEach, describe, expect, test } from 'bun:test'
import { mockModuleScoped } from './helpers/scoped-module-mock'

const EMAIL = 'someone@example.com'
const NEW = 'new-password-123'
const OLD = 'old-password-123'

type FinishResult = { message: Uint8Array; sessionKey: Uint8Array; exportKey: Uint8Array }

let finishFor: (password: string) => Promise<FinishResult> = async () => {
  throw new Error('no password fits')
}
let serverStartFor: (email: string, clientMessage: string) => Promise<{ server_message: string; server_state: string; ksf_version: number }> =
  async (_email, clientMessage) => ({
    server_message: clientMessage,
    server_state: 'server-state',
    ksf_version: 1,
  })
const asked: string[] = []
const wiped: Uint8Array[] = []
const madeKeys: { sessionKey: Uint8Array; exportKey: Uint8Array }[] = []
let loginFinishCalls = 0

await mockModuleScoped('../src/lib/crypto', import.meta.dir, {
  opaqueLoginStart: async (password: string) => ({
    message: new TextEncoder().encode(password),
    state: new Uint8Array([7]),
  }),
  opaqueLoginFinish: async (_state: Uint8Array, password: string, _server: Uint8Array, _ksf: number) =>
    finishFor(password),
  zeroize: (buf: Uint8Array) => {
    wiped.push(buf)
    buf.fill(0)
  },
})

await mockModuleScoped('../src/lib/api-auth-opaque', import.meta.dir, {
  opaqueLoginStart: async (email: string, clientMessage: string) => {
    asked.push(atob(clientMessage))
    return serverStartFor(email, clientMessage)
  },
  opaqueLoginFinish: async () => {
    loginFinishCalls += 1
    throw new Error('login-finish must never be sent')
  },
})

const { passwordNow } = await import('../src/lib/account-password-check')

function fitsOnly(...passwords: string[]): void {
  finishFor = async (password: string) => {
    if (!passwords.includes(password)) throw new Error('wrong password')
    const result = {
      message: new Uint8Array([1]),
      sessionKey: new Uint8Array([2, 2, 2]),
      exportKey: new Uint8Array([3, 3, 3]),
    }
    madeKeys.push(result)
    return result
  }
}

beforeEach(() => {
  finishFor = async () => {
    throw new Error('no password fits')
  }
  serverStartFor = async (_email, clientMessage) => ({
    server_message: clientMessage,
    server_state: 'server-state',
    ksf_version: 1,
  })
  asked.length = 0
  wiped.length = 0
  madeKeys.length = 0
  loginFinishCalls = 0
})

describe('passwordNow', () => {
  test('the new password fits: new', async () => {
    fitsOnly(NEW)
    expect(await passwordNow(EMAIL, NEW, OLD)).toBe('new')
    expect(asked).toEqual([NEW])
    expect(loginFinishCalls).toBe(0)
    expect(wiped.length).toBe(2)
    expect(madeKeys[0].exportKey).toEqual(new Uint8Array([0, 0, 0]))
    expect(madeKeys[0].sessionKey).toEqual(new Uint8Array([0, 0, 0]))
  })

  test('the new one fails and the old one fits: old', async () => {
    fitsOnly(OLD)
    expect(await passwordNow(EMAIL, NEW, OLD)).toBe('old')
    expect(asked).toEqual([NEW, OLD])
    expect(loginFinishCalls).toBe(0)
    expect(wiped.length).toBe(2)
    expect(madeKeys[0].exportKey).toEqual(new Uint8Array([0, 0, 0]))
    expect(madeKeys[0].sessionKey).toEqual(new Uint8Array([0, 0, 0]))
  })

  test('neither fits: unknown', async () => {
    expect(await passwordNow(EMAIL, NEW, OLD)).toBe('unknown')
    expect(asked).toEqual([NEW, OLD])
    expect(loginFinishCalls).toBe(0)
    expect(wiped.length).toBe(0)
  })

  test('no answer at the first question: unknown after one ask', async () => {
    serverStartFor = async () => {
      throw new TypeError('Failed to fetch')
    }
    expect(await passwordNow(EMAIL, NEW, OLD)).toBe('unknown')
    expect(asked).toEqual([NEW])
    expect(loginFinishCalls).toBe(0)
  })

  test('no answer at the second question: unknown', async () => {
    let calls = 0
    serverStartFor = async (_email, clientMessage) => {
      calls += 1
      if (calls === 2) throw new TypeError('Failed to fetch')
      return { server_message: clientMessage, server_state: 'server-state', ksf_version: 1 }
    }
    expect(await passwordNow(EMAIL, NEW, OLD)).toBe('unknown')
    expect(asked).toEqual([NEW, OLD])
    expect(loginFinishCalls).toBe(0)
  })

  test('login-finish is never called', async () => {
    fitsOnly(NEW)
    await passwordNow(EMAIL, NEW, OLD)
    fitsOnly(OLD)
    await passwordNow(EMAIL, NEW, OLD)
    await passwordNow(EMAIL, NEW, OLD)
    expect(loginFinishCalls).toBe(0)
  })
})
