import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

class MemoryStorage {
  private store = new Map<string, string>()
  getItem(key: string): string | null {
    return this.store.has(key) ? this.store.get(key)! : null
  }
  setItem(key: string, value: string): void {
    this.store.set(key, value)
  }
  removeItem(key: string): void {
    this.store.delete(key)
  }
  clear(): void {
    this.store.clear()
  }
}

const realStorage = (globalThis as { localStorage?: unknown }).localStorage
;(globalThis as { localStorage?: unknown }).localStorage = new MemoryStorage()

const { gateWasOpenFor, rememberGate } = await import('../src/lib/plan-gate-memory')

beforeEach(() => {
  ;(globalThis.localStorage as unknown as MemoryStorage).clear()
})

afterEach(() => {
  ;(globalThis as { localStorage?: unknown }).localStorage = realStorage
})

describe('the plan gate memory', () => {
  test('kept and read back', () => {
    expect(gateWasOpenFor()).toBeNull()
    rememberGate('user-a')
    expect(gateWasOpenFor()).toBe('user-a')
  })

  test('forgotten', () => {
    rememberGate('user-a')
    rememberGate(null)
    expect(gateWasOpenFor()).toBeNull()
  })

  test('a browser without localStorage reads none and keeps none', () => {
    ;(globalThis as { localStorage?: unknown }).localStorage = undefined
    try {
      expect(gateWasOpenFor()).toBeNull()
      expect(() => rememberGate('user-a')).not.toThrow()
      expect(() => rememberGate(null)).not.toThrow()
    } finally {
      ;(globalThis as { localStorage?: unknown }).localStorage = new MemoryStorage()
    }
  })
})
