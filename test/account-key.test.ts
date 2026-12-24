// Task 08 (epic account-signin, I8): the account page's key is freed on approve, sign-out, leave,
// hide, after ten minutes and on any error while opening, and nothing goes to storage. The rule:
// "The key lives in page memory from sign-in to approval, at most 10 minutes, and is freed on
// approve, leave, sign-out and hide. Nothing is written to storage."
// Runs over the committed account WASM (initSync below), with fetch stubbed: no network.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { WasmAccountKey, initSync } from 'beebeeb-wasm-account'
import { setApiUrl } from '@beebeeb/shared'
import {
  ACCOUNT_KEY_MAX_MS,
  AccountKeyError,
  __clock,
  accountKeyMsLeft,
  approveWithAccountKey,
  dropAccountKey,
  heldAccountKey,
  onRouteChange,
  openAccountKey,
} from '../src/account/key'
import { signOut } from '../src/account/api'

// The account page's own WASM package (Drive's preload inits only beebeeb-wasm).
initSync({
  module: readFileSync(fileURLToPath(new URL('../packages/beebeeb-wasm-account/beebeeb_account_wasm_bg.wasm', import.meta.url))),
})

// core-vectors recovery_phrase_roundtrip: a valid 12-word phrase.
const PHRASE = 'hockey shallow swim case minimum artist refuse beauty party twelve swap small'

type Answer = { status: number; body?: unknown }
let answers: Record<string, Answer> = {}
const calls: string[] = []
const storageWrites: string[] = []

const g = globalThis as Record<string, unknown>
const saved: Record<string, unknown> = {}
const clockSaved = { ...__clock }

function fakeStorage(name: string) {
  return {
    getItem: () => null,
    setItem: (k: string) => void storageWrites.push(`${name}.setItem(${k})`),
    removeItem: () => {},
    clear: () => {},
    key: () => null,
    length: 0,
  }
}

const fakeDocument = Object.assign(new EventTarget(), { visibilityState: 'visible' as string })

beforeAll(() => {
  for (const k of ['window', 'document', 'location', 'localStorage', 'sessionStorage', 'fetch']) saved[k] = g[k]
  g.window = new EventTarget()
  g.document = fakeDocument
  g.location = { pathname: '/sign-in' }
  g.localStorage = fakeStorage('localStorage')
  g.sessionStorage = fakeStorage('sessionStorage')
  g.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    const key = `${init?.method ?? 'GET'} ${url.pathname}`
    calls.push(key)
    const a = answers[key] ?? { status: 404, body: { error: 'not_found' } }
    return new Response(a.body === undefined ? null : JSON.stringify(a.body), {
      status: a.status,
      headers: { 'Content-Type': 'application/json' },
    })
  }
  setApiUrl('http://127.0.0.1:9')
})

afterAll(() => {
  dropAccountKey()
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete g[k]
    else g[k] = v
  }
})

beforeEach(() => {
  answers = {}
  calls.length = 0
  fakeDocument.visibilityState = 'visible'
  Object.assign(__clock, clockSaved)
})

afterEach(() => {
  dropAccountKey()
  expect(storageWrites).toEqual([])
})

function isFreed(key: WasmAccountKey): boolean {
  try {
    key.msLeft()
    return false
  } catch {
    return true
  }
}

async function open(): Promise<WasmAccountKey> {
  const key = await openAccountKey({ phrase: PHRASE })
  expect(heldAccountKey()).toBe(key)
  expect(key.msLeft()).toBeGreaterThan(0)
  return key
}

describe('the account key is freed', () => {
  test('on approve: the approval gets the key, then it is freed at once', async () => {
    const key = await open()
    let seen: WasmAccountKey | null = null
    const req = approveWithAccountKey({ approve: (k: WasmAccountKey, id: string) => ((seen = k), `req:${id}`) }, 'acct-1')
    expect(req).toBe('req:acct-1')
    expect(seen).toBe(key)
    expect(heldAccountKey()).toBeNull()
    expect(isFreed(key)).toBe(true)
  })

  test('on approve that throws, too', async () => {
    const key = await open()
    expect(() =>
      approveWithAccountKey({ approve: () => { throw new Error('wrong_state') } }, 'acct-1'),
    ).toThrow(AccountKeyError)
    expect(isFreed(key)).toBe(true)
  })

  test('approving without a key refuses', () => {
    expect(() => approveWithAccountKey({ approve: () => 'x' }, 'a')).toThrow('no_key')
  })

  test('on sign-out, before the API answers and whatever it answers', async () => {
    const key = await open()
    answers['POST /api/v1/auth/logout'] = { status: 500, body: { error: 'boom' } }
    await signOut().catch(() => {})
    expect(calls).toContain('POST /api/v1/auth/logout')
    expect(heldAccountKey()).toBeNull()
    expect(isFreed(key)).toBe(true)
  })

  test('on leave: pagehide', async () => {
    const key = await open()
    ;(g.window as EventTarget).dispatchEvent(new Event('pagehide'))
    expect(isFreed(key)).toBe(true)
  })

  test('on leave: beforeunload', async () => {
    const key = await open()
    ;(g.window as EventTarget).dispatchEvent(new Event('beforeunload'))
    expect(isFreed(key)).toBe(true)
  })

  test('on leave: a route outside the sign-in flow; the flow routes keep it', async () => {
    const key = await open()
    onRouteChange('/device')
    onRouteChange('/authorize')
    onRouteChange('/sign-in')
    expect(heldAccountKey()).toBe(key)
    onRouteChange('/security')
    expect(isFreed(key)).toBe(true)
  })

  test('on leave: back or forward to a route outside the flow', async () => {
    const key = await open()
    ;(g.location as { pathname: string }).pathname = '/sessions'
    ;(g.window as EventTarget).dispatchEvent(new Event('popstate'))
    expect(isFreed(key)).toBe(true)
    ;(g.location as { pathname: string }).pathname = '/sign-in'
  })

  test('on hide', async () => {
    const key = await open()
    fakeDocument.dispatchEvent(new Event('visibilitychange'))
    expect(heldAccountKey()).toBe(key) // still visible
    fakeDocument.visibilityState = 'hidden'
    fakeDocument.dispatchEvent(new Event('visibilitychange'))
    expect(isFreed(key)).toBe(true)
  })

  test('ten minutes after it was opened, by the timer', async () => {
    let fire: (() => void) | null = null
    let ms = 0
    __clock.setTimeout = (fn, delay) => ((fire = fn), (ms = delay), 1)
    __clock.clearTimeout = () => {}
    const key = await open()
    expect(ms).toBe(ACCOUNT_KEY_MAX_MS)
    expect(ms).toBe(600_000)
    fire!()
    expect(heldAccountKey()).toBeNull()
    expect(isFreed(key)).toBe(true)
  })

  test('ten minutes after it was opened, absolute: use does not extend it, and a late timer does not either', async () => {
    let now = 1_000_000
    __clock.now = () => now
    __clock.setTimeout = () => 1 // a background tab that never runs the timer
    __clock.clearTimeout = () => {}
    const key = await open()
    now += ACCOUNT_KEY_MAX_MS - 1
    expect(heldAccountKey()).toBe(key) // used just before the end...
    expect(accountKeyMsLeft()).toBe(1)
    now += 1
    expect(heldAccountKey()).toBeNull() // ...still ends ten minutes after opening
    expect(isFreed(key)).toBe(true)
  })

  test('on any error in open: a wrong phrase frees the key held before', async () => {
    const before = await open()
    const err = await openAccountKey({ phrase: 'not twelve real words' }).catch((e) => e)
    expect(err).toBeInstanceOf(AccountKeyError)
    expect((err as AccountKeyError).code).toBe('invalid_phrase')
    expect(heldAccountKey()).toBeNull()
    expect(isFreed(before)).toBe(true)
  })

  test('on any error in open: a network error frees it too', async () => {
    const before = await open()
    g.fetch = Object.assign(async () => { throw new TypeError('offline') }, { saved: g.fetch })
    const source = { password: 'pw-123', accountId: 'acct-1' }
    await expect(openAccountKey(source)).rejects.toBeDefined()
    g.fetch = (g.fetch as unknown as { saved: unknown }).saved
    expect(isFreed(before)).toBe(true)
    expect(source.password).toBe('')
  })
})

describe('the sources', () => {
  test('password copy: opens with the password, which is dropped at once', async () => {
    const maker = WasmAccountKey.fromPhrase(PHRASE)
    const wrap = maker.toPasswordCopy('correct horse', 'acct-1')
    maker.free()
    answers['GET /api/v1/auth/password-wrap'] = {
      status: 200,
      body: { stored: true, password_counter: 3, password_wrap: Buffer.from(wrap).toString('base64') },
    }
    const source = { password: 'correct horse', accountId: 'ACCT-1' }
    const key = await openAccountKey(source)
    expect(source.password).toBe('')
    expect(heldAccountKey()).toBe(key)
  })

  test('password copy: a wrong password is wrong_password, holds nothing and drops the password', async () => {
    const maker = WasmAccountKey.fromPhrase(PHRASE)
    const wrap = maker.toPasswordCopy('correct horse', 'acct-1')
    maker.free()
    answers['GET /api/v1/auth/password-wrap'] = {
      status: 200,
      body: { stored: true, password_counter: 3, password_wrap: Buffer.from(wrap).toString('base64') },
    }
    const source = { password: 'wrong', accountId: 'acct-1' }
    const err = await openAccountKey(source).catch((e) => e)
    expect((err as AccountKeyError).code).toBe('wrong_password')
    expect(source.password).toBe('')
    expect(heldAccountKey()).toBeNull()
  })

  test('password copy: none stored asks for another device or the words; not fresh says so', async () => {
    answers['GET /api/v1/auth/password-wrap'] = { status: 200, body: { stored: false, password_counter: 1 } }
    expect(((await openAccountKey({ password: 'pw', accountId: 'a' }).catch((e) => e)) as AccountKeyError).code).toBe('no_copy')
    answers['GET /api/v1/auth/password-wrap'] = { status: 200, body: { stored: true, password_counter: 1 } }
    expect(((await openAccountKey({ password: 'pw', accountId: 'a' }).catch((e) => e)) as AccountKeyError).code).toBe('copy_not_fresh')
  })

  test('passkey: the PRF output and the copy are zeroed whether or not it opens', async () => {
    const prfOutput = new Uint8Array(32).fill(7)
    const copy = new Uint8Array(60).fill(9)
    const err = await openAccountKey({ passkey: { prfOutput, copy } }).catch((e) => e)
    expect((err as AccountKeyError).code).toBe('passkey_did_not_open')
    expect(prfOutput.every((b) => b === 0)).toBe(true)
    expect(copy.every((b) => b === 0)).toBe(true)
    expect(heldAccountKey()).toBeNull()
  })

  test('another device: the handoff key is held, and the sign-in hands it over once', async () => {
    const handed = WasmAccountKey.fromPhrase(PHRASE)
    let taken = 0
    const key = await openAccountKey({ handoff: { takeAccountKey: () => (taken++, handed) } })
    expect(taken).toBe(1)
    expect(key).toBe(handed)
    expect(heldAccountKey()).toBe(handed)
  })

  test('one key at a time: a second open frees the first', async () => {
    const first = await open()
    const second = await open()
    expect(isFreed(first)).toBe(true)
    expect(heldAccountKey()).toBe(second)
  })
})
