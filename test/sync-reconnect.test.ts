import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import type { DriveFile, SyncNode, SyncOp, SyncSnapshot } from '../src/lib/api'
import { ApiError } from '../src/lib/api'
import { mockModuleScoped } from './helpers/scoped-module-mock'

/**
 * After a break in the line only the missed changes are asked for, the stream
 * asks once more when it opens, stars are read after it, and a row the tree
 * does not know is asked alone.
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
  closed = false
  constructor(public url: string) {
    FakeEventSource.instances.push(this)
  }
  close(): void {
    this.closed = true
  }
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
  userSeqPageOverride: ((since: number) => Promise<{ ops: WireOp[]; head_seq: number; head_user_seq: number }>) | null = null
  rowCalls: string[] = []
  rowOverride: ((id: string) => Promise<DriveFile>) | null = null
  starred: string[] = []
  starredCalls = 0
  starredOverride: (() => Promise<DriveFile[]>) | null = null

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

  async userSeqPage(since: number): Promise<{ ops: WireOp[]; head_seq: number; head_user_seq: number }> {
    this.userSeqCalls.push(since)
    if (this.userSeqPageOverride) return this.userSeqPageOverride(since)
    const ops = this.ops.filter((o) => (o.user_seq ?? 0) > since)
    return { ops, head_seq: this.globalSeq, head_user_seq: this.userHead }
  }
}

let server = new FakeServer()

await mockModuleScoped('../src/lib/api', import.meta.dir, {
  getSnapshot: async () => server.snapshot(),
  getSyncOps: async () => [],
  getSyncOpsSinceUserSeq: (since: number) => server.userSeqPage(since),
  getStreamToken: async () => ({ stream_token: 'test-token' }),
  submitSyncOps: async () => ({ applied: [], rejected: [] }),
  getFile: (id: string) => {
    server.rowCalls.push(id)
    if (server.rowOverride) return server.rowOverride(id)
    throw new ApiError('not found', 404)
  },
  listAllFiles: async (_parent?: string, options?: { starred?: boolean }) => {
    if (options?.starred) {
      server.starredCalls += 1
      if (server.starredOverride) return server.starredOverride()
      return server.starred.map((id) => row(id))
    }
    return []
  },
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

function row(id: string, overrides: Partial<DriveFile> = {}): DriveFile {
  return {
    id,
    name_encrypted: `row-${id}`,
    mime_type: null,
    size_bytes: 10,
    is_folder: false,
    is_trashed: false,
    parent_id: null,
    chunk_count: 1,
    is_starred: false,
    version_number: 1,
    created_at: '2026-10-01T00:00:00.000Z',
    updated_at: '2026-10-02T00:00:00.000Z',
    ...overrides,
  }
}

function fileId(n: number): string {
  return `20000000-0000-4000-8000-${String(n).padStart(12, '0')}`
}

function create(n: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: fileId(n), name_encrypted: `name-${n}`, parent_id: null, size_bytes: 1, ...extra }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function waitFor(pred: () => boolean, label: string, ms = 3000): Promise<void> {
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
  server.nodes.set(fileId(1), node(fileId(1)))
})

const liveClients: Client[] = []
afterEach(() => {
  for (const c of liveClients.splice(0)) c.stop()
})

async function start(): Promise<{ client: Client; c: Record<string, unknown> }> {
  const client = new SyncClient()
  liveClients.push(client)
  await client.start()
  await waitFor(() => FakeEventSource.instances.length >= 1, 'stream opened')
  server.userSeqCalls = []
  return { client, c: client as unknown as Record<string, unknown> }
}

function latestEs(): FakeEventSource {
  return FakeEventSource.instances[FakeEventSource.instances.length - 1]
}

function feed(client: Client, op: WireOp): void {
  client.ingestStreamFrame(JSON.stringify(op))
}

describe('reconnect asks only the missed changes', () => {
  test('three missed ops: one page, no whole list, treeComplete never goes false', async () => {
    const { client, c } = await start()
    const snapshotsBefore = server.snapshotCalls
    const completeFlags: boolean[] = []
    client.subscribe((e) => {
      if (e.type === 'coverage') completeFlags.push(!!e.complete)
    })
    server.record('file_create', create(2))
    server.record('file_create', create(3))
    server.record('file_update', { id: fileId(1), size_bytes: 99 })
    await (c.reconnect as () => Promise<void>)()
    await waitFor(() => client.getNode(fileId(3)) !== undefined && client.getNode(fileId(1))?.size_bytes === 99, 'missed ops applied')
    expect(server.userSeqCalls).toEqual([0])
    expect(server.snapshotCalls).toBe(snapshotsBefore)
    expect(completeFlags).not.toContain(false)
    expect(client.isCoverageComplete()).toBe(true)
  })

  test('a head below the cursor asks the whole list once and takes its number', async () => {
    const { client, c } = await start()
    const snapshotsBefore = server.snapshotCalls
    server.record('file_create', create(2))
    server.record('file_create', create(3))
    server.userSeqPageOverride = async () => {
      server.userSeqPageOverride = null
      return { ops: [], head_seq: server.globalSeq, head_user_seq: 1 }
    }
    await (c.reconnect as () => Promise<void>)()
    await waitFor(() => server.snapshotCalls === snapshotsBefore + 1, 'whole list')
    await sleep(200)
    expect(server.snapshotCalls).toBe(snapshotsBefore + 1)
    // Still in user_seq mode, with the number the list really has.
    expect(client.getLastUserSeq()).toBe(server.userHead)
    expect(client.isCoverageComplete()).toBe(true)
  })
})

describe('the question at onopen', () => {
  test('asks the missed changes when the stream opens', async () => {
    const { client } = await start()
    const es = latestEs()
    server.record('file_create', create(5))
    const callsBefore = server.userSeqCalls.length
    es.onopen?.()
    await waitFor(() => client.getNode(fileId(5)) !== undefined, 'missed op applied at open')
    expect(server.userSeqCalls.length).toBe(callsBefore + 1)
    expect(server.userSeqCalls[server.userSeqCalls.length - 1]).toBe(0)
  })

  test('an error closes the stream and keeps the wait growing', async () => {
    const { client, c } = await start()
    const es = latestEs()
    server.userSeqPageOverride = async () => {
      throw new Error('503')
    }
    es.onopen?.()
    await waitFor(() => es.closed, 'stream closed on refusal')
    expect(client.getStatus()).toBe('reconnecting')
    expect((c.eventSource as FakeEventSource | null)).toBeNull()
    expect(((c.reconnectBackoff as { failedAttempts: number }).failedAttempts)).toBe(1)
    // The next try connects again and the same refusal makes the wait longer.
    const instancesBefore = FakeEventSource.instances.length
    await waitFor(() => FakeEventSource.instances.length > instancesBefore, 'second stream', 4000)
    const es2 = latestEs()
    es2.onopen?.()
    await waitFor(() => es2.closed, 'second stream closed')
    expect(((c.reconnectBackoff as { failedAttempts: number }).failedAttempts)).toBe(2)
  })
})

describe('stars after a break', () => {
  test('stars set and taken off meanwhile are read; one touched here during the question stays', async () => {
    server.nodes.set(fileId(2), node(fileId(2), { is_starred: true }))
    server.nodes.set(fileId(3), node(fileId(3)))
    const { client, c } = await start()
    // After the break: file 2 was unstarred elsewhere, file 3 starred elsewhere.
    server.starred = [fileId(3)]
    let resolveStars: ((rows: DriveFile[]) => void) | null = null
    server.starredOverride = () =>
      new Promise<DriveFile[]>((resolve) => {
        resolveStars = resolve
      })
    const instancesBefore = FakeEventSource.instances.length
    await (c.reconnect as () => Promise<void>)()
    await waitFor(() => FakeEventSource.instances.length > instancesBefore, 'reconnected stream')
    const es = latestEs()
    es.onopen?.()
    await waitFor(() => resolveStars !== null, 'star question started')
    // Meanwhile this tab stars file 1 and a frame takes file 3's star off.
    client.setNodeStarred(fileId(1), true)
    client.ingestStreamFrame(JSON.stringify({ type: 'file.starred', data: { id: fileId(3), is_starred: false } }))
    resolveStars?.([row(fileId(3), { is_starred: true })])
    await waitFor(() => client.getNode(fileId(2))?.is_starred === false, 'star taken off applied')
    await sleep(50)
    expect(client.getNode(fileId(2))?.is_starred).toBe(false)
    expect(client.getNode(fileId(1))?.is_starred).toBe(true)
    expect(client.getNode(fileId(3))?.is_starred).toBe(false)
    expect(server.starredCalls).toBe(1)
  })
})

describe('one unknown row asked alone', () => {
  test('an unknown id in a file_restore asks one row', async () => {
    const { client } = await start()
    const snapshotsBefore = server.snapshotCalls
    server.rowOverride = async (id) => row(id, { is_starred: true })
    feed(client, { seq_id: server.globalSeq + 1, user_seq: server.userHead + 1, op_type: 'file_restore', payload: { id: fileId(9) }, created_at: '2026-10-18T00:00:00.000Z' })
    await waitFor(() => client.getNode(fileId(9)) !== undefined, 'row asked')
    expect(server.rowCalls).toEqual([fileId(9)])
    expect(client.getNode(fileId(9))?.is_starred).toBe(true)
    expect(client.getNode(fileId(9))?.storage_pool_id).toBe('row:' + fileId(9))
    expect(server.snapshotCalls).toBe(snapshotsBefore)
    expect(client.isCoverageComplete()).toBe(true)
  })

  test('404 is not asked again', async () => {
    const { client } = await start()
    const snapshotsBefore = server.snapshotCalls
    server.rowOverride = async () => {
      throw new ApiError('not found', 404)
    }
    const base = server.userHead
    feed(client, { seq_id: server.globalSeq + 1, user_seq: base + 1, op_type: 'file_restore', payload: { id: fileId(9) }, created_at: '' })
    await waitFor(() => server.rowCalls.length === 1, 'first ask')
    await sleep(250)
    expect(server.rowCalls).toEqual([fileId(9)])
    feed(client, { seq_id: server.globalSeq + 2, user_seq: base + 2, op_type: 'file_rename', payload: { id: fileId(9), new_name_encrypted: 'n' }, created_at: '' })
    await sleep(250)
    expect(server.rowCalls).toEqual([fileId(9)])
    expect(server.snapshotCalls).toBe(snapshotsBefore)
    expect(client.getNode(fileId(9))).toBeUndefined()
  })

  test('26 unknown ids ask the whole list', async () => {
    const { client } = await start()
    const snapshotsBefore = server.snapshotCalls
    const base = server.userHead
    let seq = server.globalSeq
    for (let i = 0; i < 26; i++) {
      seq += 1
      feed(client, { seq_id: seq, user_seq: base + i + 1, op_type: 'file_restore', payload: { id: fileId(100 + i) }, created_at: '' })
    }
    await waitFor(() => server.snapshotCalls === snapshotsBefore + 1, 'whole list asked')
    expect(server.rowCalls).toEqual([])
  })

  test('an id named again during its question is asked again', async () => {
    const { client } = await start()
    let calls = 0
    let release: (() => void) | null = null
    server.rowOverride = async (id) => {
      calls += 1
      if (calls === 1) {
        await new Promise<void>((resolve) => {
          release = resolve
        })
      }
      return row(id)
    }
    const base = server.userHead
    feed(client, { seq_id: server.globalSeq + 1, user_seq: base + 1, op_type: 'file_restore', payload: { id: fileId(9) }, created_at: '' })
    await waitFor(() => release !== null, 'first ask pending')
    feed(client, { seq_id: server.globalSeq + 2, user_seq: base + 2, op_type: 'file_rename', payload: { id: fileId(9), new_name_encrypted: 'n' }, created_at: '' })
    release?.()
    await waitFor(() => server.rowCalls.length === 2 && client.getNode(fileId(9))?.name_encrypted === 'row-' + fileId(9), 'asked again')
    expect(server.rowCalls).toEqual([fileId(9), fileId(9)])
  })

  test('updated_at is the op’s own time', async () => {
    const { client } = await start()
    const AT = '2026-08-01T12:00:00.000Z'
    feed(client, { seq_id: server.globalSeq + 1, user_seq: server.userHead + 1, op_type: 'file_rename', payload: { id: fileId(1), new_name_encrypted: 'old-name' }, created_at: AT })
    expect(client.getNode(fileId(1))?.name_encrypted).toBe('old-name')
    expect(client.getNode(fileId(1))?.updated_at).toBe(AT)
  })
})
