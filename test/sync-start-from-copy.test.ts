import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test'
import { setAuthIdentity } from '@beebeeb/shared/api'
import type { SyncNode, SyncOp, SyncSnapshot } from '../src/lib/api'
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

type WireOp = SyncOp & { user_seq?: number | null }
type WireSnapshot = SyncSnapshot & { user_seq?: number }

const server = {
  nodes: [] as SyncNode[],
  seq_id: 0,
  user_seq: 0,
  snapshotCalls: 0,
  snapshotOverride: null as (() => Promise<WireSnapshot>) | null,
  userSeqOverride: null as ((since: number) => Promise<{ ops: WireOp[]; head_seq: number; head_user_seq: number }>) | null,
  userSeqCalls: [] as number[],
}

await mockModuleScoped('../src/lib/api', import.meta.dir, {
  getSnapshot: async () => {
    server.snapshotCalls += 1
    if (server.snapshotOverride) return server.snapshotOverride()
    return { seq_id: server.seq_id, user_seq: server.user_seq, nodes: server.nodes }
  },
  getSyncOps: async () => [],
  getSyncOpsSinceUserSeq: async (since: number) => {
    server.userSeqCalls.push(since)
    if (server.userSeqOverride) return server.userSeqOverride(since)
    return { ops: [], head_seq: server.seq_id, head_user_seq: server.user_seq }
  },
  getStreamToken: async () => ({ stream_token: 'test-token' }),
  submitSyncOps: async () => ({ applied: [], rejected: [] }),
  getFile: async () => {
    throw new Error('not found')
  },
  listAllFiles: async () => [],
})

const { setOfflineCacheAccessCheck } = await import('../src/lib/offline-cache')
const { readSavedTree, saveTree } = await import('../src/lib/sync/saved-tree')
const { SyncClient } = await import('../src/lib/sync-client')

const ACCOUNT = '0b9f0d5e-6a0c-4f3e-9a53-0d1f5c7b2e11'
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function waitFor(pred: () => boolean, label: string, ms = 5000): Promise<void> {
  const start = Date.now()
  while (!pred()) {
    if (Date.now() - start > ms) throw new Error(`waitFor timeout: ${label}`)
    await sleep(10)
  }
}

function node(id: string, extra: Partial<SyncNode> = {}): SyncNode {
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
    ...extra,
  }
}

const originalIDB = globalThis.indexedDB
const device = installFakeIndexedDB()
const clients: InstanceType<typeof SyncClient>[] = []

beforeEach(() => {
  device.reset()
  setAuthIdentity(ACCOUNT)
  setOfflineCacheAccessCheck(() => true)
  server.nodes = []
  server.seq_id = 10
  server.user_seq = 10
  server.snapshotCalls = 0
  server.snapshotOverride = null
  server.userSeqOverride = null
  server.userSeqCalls = []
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

test('rows and ready are there before any answer, treeComplete after the catch-up, no whole list', async () => {
  await saveTree({
    nodes: [node('a'), node('b', { is_folder: true })],
    userSeq: 10,
    seqId: 10,
    fullAt: 1_700_000_000_000,
  })
  const client = new SyncClient()
  clients.push(client)
  let snapshots = 0
  let readyAtSnapshot = false
  client.subscribe((e) => {
    if (e.type === 'snapshot') {
      snapshots += 1
      readyAtSnapshot = client.getNode('a') !== undefined && server.snapshotCalls === 0
    }
  })
  await client.start()
  expect(snapshots).toBe(1)
  expect(readyAtSnapshot).toBe(true)
  expect(client.getNode('b')?.is_folder).toBe(true)
  expect(client.isCoverageComplete()).toBe(true)
  expect(server.snapshotCalls).toBe(0)
  expect(server.userSeqCalls).toEqual([10])
})

test('a contradiction asks the whole list once and takes its number', async () => {
  await saveTree({ nodes: [node('a')], userSeq: 10, seqId: 10, fullAt: 1_700_000_000_000 })
  server.seq_id = 20
  server.user_seq = 20
  server.nodes = [node('a'), node('c')]
  // The numbers of the copy do not fit; those of the whole list do.
  server.userSeqOverride = async (since) => ({ ops: [], head_seq: 20, head_user_seq: since === 10 ? 9 : 20 })
  const client = new SyncClient()
  clients.push(client)
  await client.start()
  expect(server.snapshotCalls).toBe(1)
  expect(client.getNode('c')).toBeDefined()
  expect(client.getLastUserSeq()).toBe(20)
  expect(client.isCoverageComplete()).toBe(true)
})

test('no connection keeps the rows and tries again', async () => {
  await saveTree({ nodes: [node('a')], userSeq: 10, seqId: 10, fullAt: 1_700_000_000_000 })
  server.userSeqOverride = async () => {
    throw new Error('offline')
  }
  const client = new SyncClient()
  clients.push(client)
  let errors = 0
  client.subscribe((e) => {
    if (e.type === 'error') errors += 1
  })
  await expect(client.start()).rejects.toThrow('offline')
  expect(errors).toBe(1)
  expect(client.getNode('a')).toBeDefined()
  expect(client.isCoverageComplete()).toBe(false)
  server.userSeqOverride = null
  await waitFor(() => client.isCoverageComplete(), 'retry from copy')
  expect(client.getNode('a')).toBeDefined()
  expect(server.snapshotCalls).toBe(0)
})

test('a store that does not answer holds the start for 1.5 s at most', async () => {
  const open = indexedDB.open
  indexedDB.open = () => {
    const req = { result: undefined, error: null, onsuccess: null, onerror: null, onupgradeneeded: null } as unknown as IDBOpenDBRequest
    return req
  }
  const started = Date.now()
  const client = new SyncClient()
  clients.push(client)
  try {
    const running = client.start()
    await waitFor(() => server.snapshotCalls === 1, 'whole list after the wait', 4000)
    await running
  } finally {
    indexedDB.open = open
  }
  const elapsed = Date.now() - started
  expect(elapsed).toBeGreaterThanOrEqual(1400)
  expect(elapsed).toBeLessThan(3000)
})

test('rows in the Trash are not saved', async () => {
  server.nodes = [node('a'), node('trashed', { is_trashed: true })]
  const client = new SyncClient()
  clients.push(client)
  await client.start()
  expect(client.isCoverageComplete()).toBe(true)
  await sleep(5500)
  const saved = await readSavedTree()
  expect(saved?.nodes.map((n) => n.id)).toEqual(['a'])
  expect(saved?.userSeq).toBe(10)
}, 10_000)
