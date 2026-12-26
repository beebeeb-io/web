/**
 * What a tab keeps of the "Set up this device" step (src/lib/provision-resume.ts):
 * the account and the kind of step, for that account only, and nothing else.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  forgetProvision,
  provisionKind,
  rememberProvision,
  type ProvisionKind,
} from '../src/lib/provision-resume'

const KEY = 'beebeeb_setting_up_device'
const ACCOUNT = 'user-target0-0000-0000-0000-000000000000'
const OTHER = 'user-other00-0000-0000-0000-000000000000'

class FakeSessionStorage {
  store = new Map<string, string>()
  getItem(k: string): string | null { return this.store.get(k) ?? null }
  setItem(k: string, v: string): void { this.store.set(k, v) }
  removeItem(k: string): void { this.store.delete(k) }
}

function denied(): never {
  throw new Error('storage denied')
}

function installStorage(value: unknown): void {
  Object.defineProperty(globalThis, 'sessionStorage', { value, configurable: true, writable: true })
}

let storage: FakeSessionStorage
let original: PropertyDescriptor | undefined

beforeEach(() => {
  original = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
  storage = new FakeSessionStorage()
  installStorage(storage)
})

afterEach(() => {
  if (original) Object.defineProperty(globalThis, 'sessionStorage', original)
  else delete (globalThis as Record<string, unknown>).sessionStorage
})

describe('provision-resume', () => {
  for (const kind of ['new', 'stale', 'reset'] satisfies ProvisionKind[]) {
    test(`'${kind}' comes back for its own account and no other`, () => {
      rememberProvision(ACCOUNT, kind)
      expect(provisionKind(ACCOUNT)).toBe(kind)
      expect(provisionKind(OTHER)).toBeNull()
    })
  }

  test("without a kind it is 'new'", () => {
    rememberProvision(ACCOUNT)
    expect(provisionKind(ACCOUNT)).toBe('new')
  })

  test("a value that is only the id counts as 'new'", () => {
    storage.setItem(KEY, ACCOUNT)
    expect(provisionKind(ACCOUNT)).toBe('new')
    expect(provisionKind(OTHER)).toBeNull()
  })

  test('an unknown kind is null', () => {
    storage.setItem(KEY, 'x|other')
    expect(provisionKind('x')).toBeNull()
  })

  test('no id or no value is null', () => {
    expect(provisionKind(ACCOUNT)).toBeNull()
    rememberProvision(ACCOUNT, 'stale')
    expect(provisionKind(null)).toBeNull()
    expect(provisionKind(undefined)).toBeNull()
    expect(provisionKind('')).toBeNull()
  })

  test('forgotten is null', () => {
    rememberProvision(ACCOUNT, 'reset')
    forgetProvision()
    expect(provisionKind(ACCOUNT)).toBeNull()
    expect(storage.store.size).toBe(0)
  })

  test('storage that throws gives null and never an error', () => {
    installStorage({ getItem: denied, setItem: denied, removeItem: denied })
    expect(() => rememberProvision(ACCOUNT, 'stale')).not.toThrow()
    expect(provisionKind(ACCOUNT)).toBeNull()
    expect(() => forgetProvision()).not.toThrow()
  })

  test('the stored text holds only the id and the kind', () => {
    rememberProvision(ACCOUNT, 'stale')
    expect([...storage.store.entries()]).toEqual([[KEY, `${ACCOUNT}|stale`]])
  })
})
