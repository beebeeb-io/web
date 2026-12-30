import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test'
import { setAuthIdentity } from '@beebeeb/shared/api'
import type { SyncNode } from '../src/lib/api'
import { mockModuleScoped } from './helpers/scoped-module-mock'
import { installFakeIndexedDB } from './helpers/fake-indexeddb'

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
;(globalThis as { localStorage?: unknown }).localStorage = new MemoryStorage()

class FakeEventSource {
  onopen: (() => void) | null = null
  onmessage: ((msg: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  constructor(public url: string) {}
  close(): void {}
}
;(globalThis as { EventSource?: unknown }).EventSource = FakeEventSource

type Page = { seq_id: number; nodes: SyncNode[]; user_seq?: number; next_cursor?: string | null }
type PageCall = { limit: number; cursor?: string }

const server = {
  calls: [] as PageCall[],
  page: null as ((page: PageCall) => Promise<Page>) | null,
}

await mockModuleScoped('../src/lib/api', import.meta.dir, {
  getSnapshot: async (_signal: AbortSignal | undefined, page: PageCall) => {
    server.calls.push(page)
    if (!server.page) throw new Error('no page set')
    return server.page(page)
  },
  getSyncOps: async () => [],
  getSyncOpsSinceUserSeq: async () => ({ ops: [], head_seq: 0, head_user_seq: 0 }),
  getStreamToken: async () => ({ stream_token: 'test-token' }),
  submitSyncOps: async () => ({ applied: [], rejected: [] }),
  listAllFiles: async () => [],
  getFile: async () => ({ id: 'x' }),
})

const { setOfflineCacheAccessCheck } = await import('../src/lib/offline-cache')
const { SyncTransport } = await import('../src/lib/sync/transport')
const { SyncClient } = await import('../src/lib/sync-client')

const ACCOUNT = '0b9f0d5e-6a0c-4f3e-9a53-0d1f5c7b2e11'

function node(id: string): SyncNode {
  return {
    id,
    name_encrypted: '{"v":1,"n":"sealed"}',
    parent_id: null,
    is_folder: false,
    size_bytes: 1,
    mime_type: null,
    content_hash: null,
    version_number: 1,
    has_thumbnail: false,
    has_large_thumbnail: false,
    storage_pool_id: null,
    is_trashed: false,
    is_starred: false,
    created_at: '2026-12-30T00:00:00.000Z',
    updated_at: '2026-12-30T00:00:00.000Z',
  }
}

const originalIDB = globalThis.indexedDB
const device = installFakeIndexedDB()
const clients: InstanceType<typeof SyncClient>[] = []

beforeEach(() => {
  device.reset()
  setAuthIdentity(ACCOUNT)
  setOfflineCacheAccessCheck(() => true)
  server.calls = []
  server.page = null
  ;(globalThis as { localStorage: MemoryStorage }).localStorage.clear()
})
afterEach(() => {
  for (const c of clients.splice(0)) c.stop()
})
afterAll(() => {
  globalThis.indexedDB = originalIDB
  setAuthIdentity(null)
  setOfflineCacheAccessCheck(() => false)
})

test('three pages are one list, numbers from the first page', async () => {
  server.page = async (p) => {
    if (!p.cursor) return { seq_id: 30, user_seq: 30, nodes: [node('a'), node('b')], next_cursor: 'c1' }
    if (p.cursor === 'c1') return { seq_id: 31, user_seq: 31, nodes: [node('c')], next_cursor: 'c2' }
    return { seq_id: 32, user_seq: 32, nodes: [node('d')], next_cursor: null }
  }
  const snap = await new SyncTransport().snapshot()
  expect(snap.nodes.map((n) => n.id)).toEqual(['a', 'b', 'c', 'd'])
  expect(snap.seq_id).toBe(30)
  expect((snap as { user_seq?: number }).user_seq).toBe(30)
  expect(server.calls).toEqual([
    { limit: 5000 },
    { limit: 5000, cursor: 'c1' },
    { limit: 5000, cursor: 'c2' },
  ])
})

test('an answer without next_cursor is the end', async () => {
  server.page = async () => ({ seq_id: 5, nodes: [node('a')] })
  const snap = await new SyncTransport().snapshot()
  expect(snap.nodes.map((n) => n.id)).toEqual(['a'])
  expect(server.calls.length).toBe(1)
})

test('a page that fails twice is tried again', async () => {
  let fails = 0
  server.page = async (p) => {
    if (!p.cursor) return { seq_id: 9, nodes: [node('a')], next_cursor: 'c1' }
    if (fails < 2) {
      fails += 1
      throw new Error('flaky')
    }
    return { seq_id: 9, nodes: [node('b')], next_cursor: null }
  }
  const snap = await new SyncTransport().snapshot()
  expect(snap.nodes.map((n) => n.id)).toEqual(['a', 'b'])
  expect(fails).toBe(2)
}, 10_000)

test('a walk that fails leaves the tree as it was', async () => {
  server.page = async (p) => {
    if (!p.cursor) return { seq_id: 9, user_seq: 9, nodes: [node('a')], next_cursor: 'c1' }
    throw new Error('broken')
  }
  const client = new SyncClient()
  clients.push(client)
  await expect(client.start()).rejects.toThrow('broken')
  expect(client.getNode('a')).toBeUndefined()
  expect(client.isCoverageComplete()).toBe(false)
}, 10_000)
