// ─── Sync transport ─────────────────────────────────
// The sync client's only door to the network: one bounded request per call, so
// coverage recovery can never hang indefinitely and every caller reports the
// same error kinds (a timeout is an `Error`, exactly as before).

import { ApiError } from '@beebeeb/shared'
import {
  getApiUrl,
  getFile,
  getSnapshot,
  getStreamToken,
  getSyncOps,
  getSyncOpsSinceUserSeq,
  listAllFiles,
  submitSyncOps,
} from '../api'
import type {
  DriveFile,
  SyncNode,
  StreamTokenResponse,
  SubmittedSyncOp,
  SyncOp,
  SyncOpsResult,
  SyncSnapshot,
  UserSeqSyncOpsPage,
  UserSeqSyncSnapshot,
} from '../api'

/**
 * A gap-fill request that never answers must not stall coverage (task 1700):
 * every op-log and catch-up request is bounded by this.
 */
export const SYNC_REQUEST_TIMEOUT_MS = 10_000
/**
 * Bound on a full-snapshot fetch: a hung request must never stall coverage. It
 * carries the whole account, so a large one on a slow line gets a minute.
 */
export const SNAPSHOT_TIMEOUT_MS = 60_000
/** The bound grows to this after each failed try; the server ends its answer after 300 s. */
export const SNAPSHOT_TIMEOUT_MAX_MS = 300_000
/** Rows per snapshot page. */
export const SNAPSHOT_PAGE_LIMIT = 5_000

type SnapshotPage = UserSeqSyncSnapshot & { next_cursor?: string | null }

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Bound a sync request so coverage recovery can never hang indefinitely. */
export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`sync request timed out after ${ms}ms`))
    }, ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      },
    )
  })
}

/**
 * The sync protocol's HTTP calls. Holds no state but the default request
 * bound; every other collaborator asks this class, never the api module, so a
 * test can substitute one seam.
 */
export class SyncTransport {
  private readonly defaultTimeoutMs: number

  constructor(options: { defaultTimeoutMs?: number } = {}) {
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? SYNC_REQUEST_TIMEOUT_MS
  }

  /**
   * A full snapshot: the tree, authoritative up to its `seq_id`. Read in pages
   * of 5,000 rows; the first page fails at once, a later one is tried 3 times.
   * A server that does not page sends the whole list in one answer.
   */
  async snapshot(timeoutMs = SNAPSHOT_TIMEOUT_MS): Promise<SyncSnapshot> {
    const first = await this.snapshotPage(undefined, timeoutMs)
    const nodes: SyncNode[] = []
    const push = (list: SyncNode[] | undefined) => {
      if (!list) return
      for (const node of list) nodes.push(node)
    }
    push(first.nodes)
    let cursor = first.next_cursor ?? null
    const seen = new Set<string>()
    if (cursor) seen.add(cursor)
    while (cursor) {
      let page: SnapshotPage | null = null
      let lastErr: unknown = null
      for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt > 0) await sleep(attempt === 1 ? 1_000 : 3_000)
        try {
          page = await this.snapshotPage(cursor, timeoutMs)
          break
        } catch (err) {
          lastErr = err
        }
      }
      if (!page) throw lastErr instanceof Error ? lastErr : new Error(String(lastErr))
      push(page.nodes)
      const next = page.next_cursor ?? null
      if (next && seen.has(next)) throw new Error('snapshot cursor repeated')
      if (next) seen.add(next)
      cursor = next
    }
    return { seq_id: first.seq_id, nodes, ...(first.user_seq !== undefined ? { user_seq: first.user_seq } : {}) } as UserSeqSyncSnapshot
  }

  private async snapshotPage(cursor: string | undefined, timeoutMs: number): Promise<SnapshotPage> {
    const controller = new AbortController()
    try {
      return await withTimeout(
        getSnapshot(controller.signal, { limit: SNAPSHOT_PAGE_LIMIT, ...(cursor ? { cursor } : {}) }),
        timeoutMs,
      )
    } catch (err) {
      controller.abort() // a download nobody waits for any more must not keep the line
      throw err
    }
  }

  /** The op tail after a global cursor, at most one server page. */
  opsSince(seq: number, timeoutMs = this.defaultTimeoutMs): Promise<SyncOp[]> {
    return withTimeout(getSyncOps(seq), timeoutMs)
  }

  /** This user's ops after a `user_seq` cursor, plus the head it read. */
  opsSinceUserSeq(sinceUserSeq: number, timeoutMs = this.defaultTimeoutMs): Promise<UserSeqSyncOpsPage> {
    return withTimeout(getSyncOpsSinceUserSeq(sinceUserSeq), timeoutMs)
  }

  /** Submit ops. Not time-bounded: the caller keeps its optimistic state. */
  submit(ops: SubmittedSyncOp[]): Promise<SyncOpsResult> {
    return submitSyncOps(ops)
  }

  /** One row by its id; null when the server has no such row for this account. */
  async row(id: string): Promise<DriveFile | null> {
    try {
      return await withTimeout(getFile(id), this.defaultTimeoutMs)
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) return null
      throw err
    }
  }

  /** The ids of the files this account starred. */
  async starredIds(): Promise<string[]> {
    const files = await withTimeout(listAllFiles(undefined, { starred: true }), SNAPSHOT_TIMEOUT_MS)
    return files.map((f) => f.id)
  }

  /** A fresh token for the stream (it expires, so it is fetched per connect). */
  async streamToken(): Promise<string> {
    const response: StreamTokenResponse = await getStreamToken()
    return response.stream_token
  }

  /** The stream endpoint for a token. */
  streamUrl(token: string): string {
    return `${getApiUrl()}/api/v1/sync/stream?token=${encodeURIComponent(token)}`
  }
}
