import { afterAll, beforeEach, expect, test } from 'bun:test'
import { setAuthIdentity } from '@beebeeb/shared/api'
import type { PhotoDays } from '../src/lib/photo-days'
import { installFakeIndexedDB } from './helpers/fake-indexeddb'
import { mockModuleScoped } from './helpers/scoped-module-mock'
import { loadWasm } from './helpers/wasm-crypto-mirror'

// The worker cannot load under bun: the two calls go to the same core in process.
const wasm = loadWasm()
await mockModuleScoped('../src/lib/crypto', import.meta.dir, {
  sealPhotoDays: async (key: Uint8Array, account: string, plain: Uint8Array) => wasm.sealPhotoDays(key, account, plain),
  openPhotoDays: async (key: Uint8Array, account: string, sealed: Uint8Array) => wasm.openPhotoDays(key, account, sealed),
})
const { clearOfflineCaches, setOfflineCacheAccessCheck } = await import('../src/lib/offline-cache')
const { clearPhotoDays, readPhotoDays, savePhotoDays } = await import('../src/lib/photo-days-store')

const ACCOUNT_A = '0b9f0d5e-6a0c-4f3e-9a53-0d1f5c7b2e11'
const ACCOUNT_B = '0b9f0d5e-6a0c-4f3e-9a53-0d1f5c7b2e12'
const PHOTO = '3b9f0d5e-6a0c-4f3e-9a53-0d1f5c7b2e13'

const index = (): PhotoDays => new Map([[PHOTO, { hash: '0123456789abcdef', takenMs: 1_750_000_000_000 }]])
const keyOf = (byte: number) => () => new Uint8Array(32).fill(byte)

const originalIDB = globalThis.indexedDB
const device = installFakeIndexedDB()
beforeEach(() => {
  device.reset()
  setAuthIdentity(ACCOUNT_A)
  setOfflineCacheAccessCheck(() => true)
})
afterAll(() => {
  globalThis.indexedDB = originalIDB
  setAuthIdentity(null)
  setOfflineCacheAccessCheck(() => false)
})

test('an account reads its own index back, another account gets an empty one', async () => {
  await savePhotoDays(keyOf(7), index())
  expect([...(await readPhotoDays(keyOf(7)))]).toEqual([...index()])
  setAuthIdentity(ACCOUNT_B)
  expect((await readPhotoDays(keyOf(8))).size).toBe(0)
  setAuthIdentity(ACCOUNT_A)
  expect((await readPhotoDays(keyOf(7))).size).toBe(1)
})

test('it stays at a lock, and is not read during one', async () => {
  await savePhotoDays(keyOf(7), index())
  setOfflineCacheAccessCheck(() => false)
  await clearOfflineCaches()
  expect((await readPhotoDays(keyOf(7))).size).toBe(0)
  setOfflineCacheAccessCheck(() => true)
  expect((await readPhotoDays(keyOf(7))).size).toBe(1)
})

test('a save that began before a lock writes nothing after it', async () => {
  const save = savePhotoDays(keyOf(7), index())
  await clearOfflineCaches()
  await save
  expect((await readPhotoDays(keyOf(7))).size).toBe(0)
})

test('one that does not open is deleted', async () => {
  await savePhotoDays(keyOf(7), index())
  expect((await readPhotoDays(keyOf(8))).size).toBe(0)
  expect((await readPhotoDays(keyOf(7))).size).toBe(0)
})

test('a key that cannot be had now deletes nothing', async () => {
  await savePhotoDays(keyOf(7), index())
  expect((await readPhotoDays(() => { throw new Error('locked') })).size).toBe(0)
  expect((await readPhotoDays(keyOf(7))).size).toBe(1)
})

test('signing out removes it', async () => {
  await savePhotoDays(keyOf(7), index())
  await clearPhotoDays()
  expect((await readPhotoDays(keyOf(7))).size).toBe(0)

  const keys = await Bun.file(new URL('../src/lib/key-context.tsx', import.meta.url)).text()
  const lock = keys.slice(keys.indexOf('const lock ='), keys.indexOf('const discardStalePasswordVault'))
  const logout = keys.slice(keys.indexOf('const fullLogout ='), keys.indexOf('// Full clear on explicit logout'))
  expect(logout).toContain('clearPhotoDays()')
  expect(lock).not.toContain('clearPhotoDays()')
})

test('a browser without a store works without it', async () => {
  const open = indexedDB.open
  indexedDB.open = () => { throw new Error('not in a private window') }
  try {
    await savePhotoDays(keyOf(7), index())
    expect((await readPhotoDays(keyOf(7))).size).toBe(0)
    await clearPhotoDays()
  } finally {
    indexedDB.open = open
  }
})

test('the copy of the key is wiped after its trip', async () => {
  const copies: Uint8Array[] = []
  const copy = () => {
    const key = new Uint8Array(32).fill(7)
    copies.push(key)
    return key
  }
  await savePhotoDays(copy, index())
  await readPhotoDays(copy)
  expect(copies.length).toBe(2)
  for (const key of copies) expect(key.every((byte) => byte === 0)).toBe(true)
})
