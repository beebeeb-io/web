import { afterAll, beforeEach, expect, test } from 'bun:test'
import { setAuthIdentity } from '@beebeeb/shared/api'
import type { SyncNode } from '../src/lib/api'
import { installFakeIndexedDB } from './helpers/fake-indexeddb'

const { clearOfflineCaches, setOfflineCacheAccessCheck } = await import('../src/lib/offline-cache')
const { clearSavedTree, readSavedTree, saveTree } = await import('../src/lib/sync/saved-tree')

const ACCOUNT_A = '0b9f0d5e-6a0c-4f3e-9a53-0d1f5c7b2e11'
const ACCOUNT_B = '0b9f0d5e-6a0c-4f3e-9a53-0d1f5c7b2e12'

function node(id: string, extra: Partial<SyncNode> = {}): SyncNode {
  return {
    id,
    name_encrypted: '{"v":1,"n":"sealed"}',
    parent_id: null,
    is_folder: false,
    size_bytes: 12,
    mime_type: 'text/plain',
    content_hash: null,
    version_number: 1,
    has_thumbnail: false,
    has_large_thumbnail: false,
    storage_pool_id: null,
    is_trashed: false,
    is_starred: false,
    created_at: '2026-12-30T00:00:00Z',
    updated_at: '2026-12-30T00:00:00Z',
    ...extra,
  }
}

const tree = (nodes: SyncNode[], userSeq = 5, seqId = 9, fullAt = 1_700_000_000_000) => ({
  nodes,
  userSeq,
  seqId,
  fullAt,
})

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

test('a copy written is read back with its rows and cursors', async () => {
  const nodes = [node('a', { is_folder: true }), node('b')]
  await saveTree(tree(nodes))
  const read = await readSavedTree()
  expect(read).toEqual(tree(nodes))
})

test('another account gets nothing and the copy is removed', async () => {
  await saveTree(tree([node('a')]))
  setAuthIdentity(ACCOUNT_B)
  expect(await readSavedTree()).toBeNull()
  setAuthIdentity(ACCOUNT_A)
  expect(await readSavedTree()).toBeNull()
})

test('it stays at a lock, and is not read during one', async () => {
  await saveTree(tree([node('a')]))
  setOfflineCacheAccessCheck(() => false)
  await clearOfflineCaches()
  expect(await readSavedTree()).toBeNull()
  setOfflineCacheAccessCheck(() => true)
  expect((await readSavedTree())?.nodes.length).toBe(1)
})

test('a save that began before a lock leaves the old copy', async () => {
  await saveTree(tree([node('old')], 5))
  const save = saveTree(tree([node('new')], 6))
  await clearOfflineCaches()
  await save
  expect((await readSavedTree())?.nodes.map((n) => n.id)).toEqual(['old'])
})

test('a lower userSeq does not replace a higher one', async () => {
  await saveTree(tree([node('a')], 10))
  await saveTree(tree([node('b')], 9))
  const read = await readSavedTree()
  expect(read?.nodes.map((n) => n.id)).toEqual(['a'])
  expect(read?.userSeq).toBe(10)
  await saveTree(tree([node('c')], 11))
  expect((await readSavedTree())?.nodes.map((n) => n.id)).toEqual(['c'])
})

test('a missing block is no copy', async () => {
  const many = Array.from({ length: 2_001 }, (_, i) => node(`n${i}`))
  await saveTree(tree(many))
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open('beebeeb_tree', 1)
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction('blocks', 'readwrite')
    tx.objectStore('blocks').delete('0001')
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
  })
  db.close()
  expect(await readSavedTree()).toBeNull()
})

test('signing out removes it and lock does not, read from the source', async () => {
  await saveTree(tree([node('a')]))
  await clearSavedTree()
  expect(await readSavedTree()).toBeNull()

  const keys = await Bun.file(new URL('../src/lib/key-context.tsx', import.meta.url)).text()
  const lock = keys.slice(keys.indexOf('const lock ='), keys.indexOf('const discardStalePasswordVault'))
  const logout = keys.slice(keys.indexOf('const fullLogout ='), keys.indexOf('// Full clear on explicit logout'))
  expect(logout).toContain('clearSavedTree()')
  expect(lock).not.toContain('clearSavedTree()')
})

test('a browser without a store works without it', async () => {
  const open = indexedDB.open
  indexedDB.open = () => {
    throw new Error('not in a private window')
  }
  try {
    await saveTree(tree([node('a')]))
    expect(await readSavedTree()).toBeNull()
    await clearSavedTree()
  } finally {
    indexedDB.open = open
  }
})
