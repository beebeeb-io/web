// The daily quiet read of the whole list comes every day: a full read younger
// than a day plans the next one when it is due instead of dropping it. Time is
// faked (bun `jest.useFakeTimers`).
import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test'
import type { SyncSnapshot } from '../src/lib/api'
import { mockModuleScoped } from './helpers/scoped-module-mock'

class MemoryStorage {
  private store = new Map<string, string>()
  getItem(key: string): string | null { return this.store.get(key) ?? null }
  setItem(key: string, value: string): void { this.store.set(key, value) }
  removeItem(key: string): void { this.store.delete(key) }
  clear(): void { this.store.clear() }
}
;(globalThis as { localStorage?: unknown }).localStorage = new MemoryStorage()

class FakeEventSource {
  static instances: FakeEventSource[] = []
  onopen: (() => void) | null = null
  onmessage: ((msg: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  constructor(public url: string) { FakeEventSource.instances.push(this) }
  close(): void {}
}
;(globalThis as { EventSource?: unknown }).EventSource = FakeEventSource

let snapshotImpl: () => Promise<SyncSnapshot> = async () => ({ seq_id: 0, nodes: [] })

await mockModuleScoped('../src/lib/api', import.meta.dir, {
  getSyncOps: async () => [],
  getSnapshot: () => snapshotImpl(),
  getStreamToken: async () => ({ stream_token: 'test-token' }),
  submitSyncOps: async () => ({ applied: [], rejected: [] }),
  listAllFiles: async () => [],
})

const { SyncClient } = await import('../src/lib/sync-client')

const HOUR = 60 * 60 * 1000
const storage = (globalThis as { localStorage: MemoryStorage }).localStorage

async function flush(times = 40): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve()
}

/** Advance the fake clock in small steps, letting promises settle between them. */
async function advance(ms: number, step = 10 * 60 * 1000): Promise<void> {
  for (let left = ms; left > 0; left -= step) {
    jest.advanceTimersByTime(Math.min(step, left))
    await flush()
  }
}

async function startConnected(client: InstanceType<typeof SyncClient>): Promise<void> {
  await client.start()
  await flush()
  const es = FakeEventSource.instances[FakeEventSource.instances.length - 1]
  expect(es).toBeDefined()
  es.onopen?.()
  await flush()
}

beforeEach(() => {
  jest.useFakeTimers()
  storage.clear()
  FakeEventSource.instances = []
  snapshotImpl = async () => ({ seq_id: 0, nodes: [] })
})
afterEach(() => {
  jest.useRealTimers()
})

describe('daily quiet read', () => {
  test('26 hours connected gives one read', async () => {
    const client = new SyncClient()
    try {
      await startConnected(client)
      let reads = 0
      snapshotImpl = async () => { reads += 1; return { seq_id: 0, nodes: [] } }
      await advance(26 * HOUR)
      expect(reads).toBe(1)
    } finally {
      client.stop()
    }
  })

  test('50 hours connected gives two reads', async () => {
    const client = new SyncClient()
    try {
      await startConnected(client)
      let reads = 0
      snapshotImpl = async () => { reads += 1; return { seq_id: 0, nodes: [] } }
      await advance(50 * HOUR)
      expect(reads).toBe(2)
    } finally {
      client.stop()
    }
  })

  test('stop ends the timer: no read comes after it', async () => {
    const client = new SyncClient()
    await startConnected(client)
    let reads = 0
    snapshotImpl = async () => { reads += 1; return { seq_id: 0, nodes: [] } }
    client.stop()
    await advance(50 * HOUR)
    expect(reads).toBe(0)
  })
})
