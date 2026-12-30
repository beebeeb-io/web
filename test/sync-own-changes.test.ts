import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import type { SyncNode, SyncOp, SyncSnapshot } from '../src/lib/api'
import { mockModuleScoped } from './helpers/scoped-module-mock'

/**
 * A change this tab made itself is put in the tree at once once the server
 * says it is done, without waiting for its stream echo.
 */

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
  static instances: FakeEventSource[] = []
  onopen: (() => void) | null = null
  onmessage: ((msg: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  constructor(public url: string) {
    FakeEventSource.instances.push(this)
  }
  close(): void {}
}
;(globalThis as { EventSource?: unknown }).EventSource = FakeEventSource

type WireOp = SyncOp & { user_seq?: number | null }
type WireSnapshot = SyncSnapshot & { user_seq?: number }

class FakeServer {
  ops: WireOp[] = []
  nodes = new Map<string, SyncNode>()
  userHead = 0
  globalSeq = 0
  snapshotCalls = 0
  userSeqCalls: number[] = []
  snapshotOverride: (() => Promise<WireSnapshot>) | null = null

  record(op_type: string, payload: Record<string, unknown>, created_at = '2026-10-18T00:00:00.000Z'): WireOp {
    this.globalSeq += 1
    this.userHead += 1
    const op: WireOp = { seq_id: this.globalSeq, user_seq: this.userHead, op_type, payload, created_at }
    this.ops.push(op)
    return op
  }

  snapshot(): WireSnapshot {
    this.snapshotCalls += 1
    return { seq_id: this.globalSeq, user_seq: this.userHead, nodes: Array.from(this.nodes.values()) }
  }

  async snapshotPage(): Promise<WireSnapshot> {
    if (this.snapshotOverride) return this.snapshotOverride()
    return this.snapshot()
  }

  async userSeqPage(since: number): Promise<{ ops: WireOp[]; head_seq: number; head_user_seq: number }> {
    this.userSeqCalls.push(since)
    const ops = this.ops.filter((o) => (o.user_seq ?? 0) > since)
    return { ops, head_seq: this.globalSeq, head_user_seq: this.userHead }
  }
}

let server = new FakeServer()

await mockModuleScoped('../src/lib/api', import.meta.dir, {
  getSnapshot: () => server.snapshotPage(),
  getSyncOps: async () => [],
  getSyncOpsSinceUserSeq: (since: number) => server.userSeqPage(since),
  getStreamToken: async () => ({ stream_token: 'test-token' }),
  submitSyncOps: async () => ({ applied: [], rejected: [] }),
  getFile: async () => {
    throw new Error('unexpected getFile')
  },
  listAllFiles: async () => [],
})

const { SyncClient } = await import('../src/lib/sync-client')
type Client = InstanceType<typeof SyncClient>

function node(id: string, overrides: Partial<SyncNode> = {}): SyncNode {
  return {
    id,
    name_encrypted: `enc-${id}`,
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
    created_at: '2026-10-01T00:00:00.000Z',
    updated_at: '2026-10-01T00:00:00.000Z',
    ...overrides,
  }
}

const FOLDER = '10000000-0000-4000-8000-000000000001'
const CHILD = '10000000-0000-4000-8000-000000000002'
const GRANDCHILD = '10000000-0000-4000-8000-000000000003'
const OTHER = '10000000-0000-4000-8000-000000000004'
const NEWFOLDER = '10000000-0000-4000-8000-000000000005'
const AT = '2026-09-01T10:00:00.000Z'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function waitFor(pred: () => boolean, label: string, ms = 2000): Promise<void> {
  const start = Date.now()
  while (!pred()) {
    if (Date.now() - start > ms) throw new Error(`waitFor timeout: ${label}`)
    await sleep(10)
  }
}

beforeEach(() => {
  ;(globalThis as { localStorage: MemoryStorage }).localStorage.clear()
  FakeEventSource.instances = []
  server = new FakeServer()
  server.nodes.set(FOLDER, node(FOLDER, { is_folder: true }))
  server.nodes.set(CHILD, node(CHILD, { parent_id: FOLDER }))
  server.nodes.set(GRANDCHILD, node(GRANDCHILD, { parent_id: CHILD }))
  server.nodes.set(OTHER, node(OTHER))
})

const liveClients: Client[] = []
afterEach(() => {
  for (const c of liveClients.splice(0)) c.stop()
})

async function start(): Promise<Client> {
  const client = new SyncClient()
  liveClients.push(client)
  await client.start()
  return client
}

function feed(client: Client, op: WireOp): void {
  client.ingestStreamFrame(JSON.stringify(op))
}

describe('own changes written at once', () => {
  test('trash of a folder takes what is below it', async () => {
    const client = await start()
    client.applyOwn([{ opType: 'file_trash', payload: { id: FOLDER }, at: AT }], client.mark())
    expect(client.getNode(FOLDER)?.is_trashed).toBe(true)
    expect(client.getNode(CHILD)?.is_trashed).toBe(true)
    expect(client.getNode(GRANDCHILD)?.is_trashed).toBe(true)
    expect(client.getNode(OTHER)?.is_trashed).toBe(false)
  })

  test('rename, move and new folder show at once, with the op time', async () => {
    const client = await start()
    const mark = client.mark()
    client.applyOwn(
      [
        { opType: 'file_rename', payload: { id: CHILD, new_name_encrypted: 'renamed' }, at: AT },
        { opType: 'file_move', payload: { id: OTHER, new_parent_id: FOLDER }, at: AT },
        { opType: 'folder_create', payload: { id: NEWFOLDER, name_encrypted: 'new', parent_id: null }, at: AT },
      ],
      mark,
    )
    expect(client.getNode(CHILD)?.name_encrypted).toBe('renamed')
    expect(client.getNode(CHILD)?.updated_at).toBe(AT)
    expect(client.getNode(OTHER)?.parent_id).toBe(FOLDER)
    expect(client.getChildren(FOLDER).map((n) => n.id).sort()).toEqual([CHILD, OTHER].sort())
    expect(client.getNode(NEWFOLDER)?.is_folder).toBe(true)
    expect(client.getNode(NEWFOLDER)?.created_at).toBe(AT)
  })

  test('twice the same gives the same', async () => {
    const client = await start()
    const mark = client.mark()
    const change = { opType: 'file_rename', payload: { id: CHILD, new_name_encrypted: 'renamed' }, at: AT }
    client.applyOwn([change], mark)
    const afterFirst = client.getNode(CHILD)
    client.applyOwn([change], mark)
    expect(client.getNode(CHILD)).toEqual(afterFirst)
    client.applyOwn([{ opType: 'folder_create', payload: { id: NEWFOLDER, parent_id: null } }, { opType: 'folder_create', payload: { id: NEWFOLDER, parent_id: null } }], mark)
    expect(client.getAllNodes().filter((n) => n.id === NEWFOLDER)).toHaveLength(1)
  })

  test('a newer op that came before the answer wins', async () => {
    const client = await start()
    const mark = client.mark()
    const newer = server.record('file_rename', { id: CHILD, new_name_encrypted: 'newer' })
    feed(client, newer)
    expect(client.getNode(CHILD)?.name_encrypted).toBe('newer')
    client.applyOwn([{ opType: 'file_rename', payload: { id: CHILD, new_name_encrypted: 'older' }, at: AT }], mark)
    expect(client.getNode(CHILD)?.name_encrypted).toBe('newer')
  })

  test('a change made during a running whole list is still there after the merge', async () => {
    const client = await start()
    let resolveSnap: ((snap: WireSnapshot) => void) | null = null
    let started = false
    server.snapshotOverride = () => {
      started = true
      return new Promise<WireSnapshot>((resolve) => {
        resolveSnap = resolve
      })
    }
    const c = client as unknown as { resyncSnapshot: () => Promise<void> }
    const done = c.resyncSnapshot()
    await waitFor(() => started, 'snapshot fetch started')
    const mark = client.mark()
    client.applyOwn([{ opType: 'file_rename', payload: { id: CHILD, new_name_encrypted: 'during' }, at: AT }], mark)
    expect(client.getNode(CHILD)?.name_encrypted).toBe('during')
    resolveSnap?.({
      seq_id: server.globalSeq,
      user_seq: server.userHead,
      nodes: [
        node(FOLDER, { is_folder: true }),
        node(CHILD, { parent_id: FOLDER, name_encrypted: 'from-list' }),
        node(GRANDCHILD, { parent_id: CHILD }),
        node(OTHER),
      ],
    })
    await done
    expect(client.getNode(CHILD)?.name_encrypted).toBe('during')
    expect(client.getNode(CHILD)?.updated_at).toBe(AT)
  })

  test('nothing after stop()', async () => {
    const client = await start()
    const mark = client.mark()
    client.stop()
    client.applyOwn([{ opType: 'file_rename', payload: { id: CHILD, new_name_encrypted: 'after' }, at: AT }], mark)
    expect(client.getNode(CHILD)?.name_encrypted).toBe('enc-' + CHILD)
  })
})
