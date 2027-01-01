// ─── CRDT sync client ───────────────────────────────
// SSE + op-log client for the Beebeeb sync engine. See
// docs/superpowers/specs/2026-05-02-crdt-sync-engine-design.md for the
// protocol. The server is the source of truth; clients send ops, the
// server assigns seq_ids and broadcasts via SSE.

import { SyncQueue } from './sync/queue'
import type { PendingOp } from './sync/queue'
import {
  COVERAGE_RESYNC_BACKOFF,
  GAP_FILL_BACKOFF,
  RECONNECT_BACKOFF,
  SyncBackoff,
} from './sync/backoff'
import { SNAPSHOT_TIMEOUT_MAX_MS, SNAPSHOT_TIMEOUT_MS, SYNC_REQUEST_TIMEOUT_MS, SyncTransport } from './sync/transport'
import { classifyStreamFrame, nodeOfRow, opOrderKey, userSeqOf } from './sync/protocol'
import type { StreamFrame } from './sync/protocol'
import { getDeviceId, loadLastSeq, saveLastSeq, uuid } from './sync/cursor-store'
import { SYNC_OPS_PAGE_CAP, coverageComplete } from './sync/coverage'
import { locateOrphanedPending } from './sync/orphans'
import { NodeTree } from './sync/node-tree'
import { StarOrder } from './sync/star-order'
import { applyOpToTree } from './sync/tree-ops'
import { FILE_LIST_HARD_CAP } from './api'
import type { SyncNode, SyncOp, SyncSnapshot, UserSeqSyncOp, UserSeqSyncSnapshot } from './api'
import { clearSavedTree, readSavedTree, saveTree, type SavedTree } from './sync/saved-tree'
import { isSealedName } from './sealed-name'
import { getOfflineCacheScope } from './offline-cache'

/** Upper bound on out-of-order ops held while a gap is filled. */
const REORDER_BUFFER_MAX = 500
/**
 * Task 1973: most `?since_user_seq=` pages one catch-up walks (server page =
 * 1,000 ops) before a snapshot is the cheaper way to cover the backlog.
 */
const USER_SEQ_CATCHUP_MAX_PAGES = 20
/**
 * Upper bound on stream frames held while a snapshot fetch is in flight. A
 * fetch is time-bounded, so this only guards against pathological storms.
 */
const DEFERRED_FRAMES_MAX = 10_000
/**
 * Most unknown rows asked one by one before one whole list is the cheaper way.
 * A small wait gathers the rows a burst of ops names before anything is asked.
 */
const ROWS_ASKED_ONE_BY_ONE = 25
const ROW_ASK_WAIT_MS = 100
/** Most the start waits for this browser's copy of the tree. */
const START_READ_TIMEOUT_MS = 1_500
/** A copy is wanted after this many changes since the last one. */
const SAVE_AFTER_OPS = 200
/** A wanted copy is written this long after the last change. */
const SAVE_QUIET_MS = 5_000
/** A wanted copy waits no longer than this. */
const SAVE_LATEST_MS = 600_000
/** At most one copy in this long. */
const SAVE_GAP_MS = 300_000
/** A bigger tree than this gets no copy. */
const SAVE_MOST_NODES = 200_000
/** How long a start from the copy waits for the list of stars. */
const STARS_FIRST_WAIT_MS = 2_000
const DAY_MS = 24 * 60 * 60 * 1000
const DAILY_AFTER_OPEN_MS = 30_000
const DAILY_RETRY_HIDDEN_MS = 60_000
export type ConnectionStatus = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'disconnected'

interface SyncEvent {
  /** `tree` = the tree changed outside the sequenced op log (e.g. a star). */
  type: 'snapshot' | 'op' | 'tree' | 'status' | 'error' | 'coverage'
  status?: ConnectionStatus
  error?: Error
  op?: SyncOp
  /** Set on `coverage`: true once a snapshot merged and the stream is contiguous. */
  complete?: boolean
}

type Listener = (event: SyncEvent) => void

/**
 * A change this tab submitted, already done by the server: what the caller
 * wants written into the tree now, without waiting for its stream echo.
 */
export interface OwnChange {
  opType: string
  payload: Record<string, unknown>
  /** The time the server gave it. */
  at?: string
}

/** Outcome of one user_seq catch-up (task 1973). */
type UserSeqCatchUp =
  /** The cursor reached the server head and no held op is left. */
  | 'complete'
  /** The page contradicts what this tab saw, or made no progress below head. */
  | 'contradiction'
  /** Walked USER_SEQ_CATCHUP_MAX_PAGES and is still behind. */
  | 'truncated'
  /** A snapshot fetch or mode switch started meanwhile; it owns coverage now. */
  | 'aborted'
  /** The catch-up request failed; the stream asks again when it opens. */
  | 'unreachable'

/**
 * SyncClient owns the in-memory tree, the SSE connection, and the
 * pending-ops queue. UI layers subscribe via `subscribe()` to be notified
 * of tree changes.
 *
 * Lifecycle:
 *   const c = new SyncClient()
 *   await c.start()        // boot: snapshot or catch-up + open stream
 *   c.stop()               // close stream, keep last_seq in storage
 */
export class SyncClient {
  private tree = new NodeTree()
  /**
   * Global `seq_id` cursor. It orders ops while the server does not number
   * them per user (an older server). In user_seq mode it is only kept as a
   * forward-only floor (persisted, so a rollback to an older server resumes
   * correctly); contiguity is never checked on it there.
   */
  private lastSeq = loadLastSeq()
  /**
   * Task 1973 (scale audit R3): true once a snapshot carried a numeric
   * `user_seq`, i.e. the server numbers this user's ops 1, 2, 3, ... with no
   * gaps. Ops are then ordered and checked for holes on `user_seq`: another
   * user's op consumes a global `seq_id`, never one of ours, so it can no
   * longer look like a missed op. Decided per snapshot, so a server upgrade or
   * rollback switches mode only through one snapshot merge.
   */
  private userSeqMode = false
  /**
   * Task 1973: last applied `user_seq`. In memory only and seeded ONLY from a
   * snapshot: the persisted `bb_sync_last_seq` is a global cursor and is never
   * read as a user_seq, and every boot merges a snapshot first anyway (task
   * 1700), so a persisted per-user value would add nothing but a stale floor
   * (the storage key is not per account).
   */
  private lastUserSeq = 0
  /** The ops this tab is waiting on: persisted, confirmed by position or identity. */
  private readonly queue: SyncQueue
  /** The live pending-op array (`queue.ops`), kept under its pre-split name. */
  private get pendingOps(): PendingOp[] {
    return this.queue.ops
  }
  /** The global cursor this tab booted with: the lookup floor for old entries. */
  private readonly bootLastSeq = this.lastSeq
  private deviceId = getDeviceId()
  private eventSource: EventSource | null = null
  private status: ConnectionStatus = 'idle'
  /** Reconnect delays: 1.5s doubling to 30s. */
  private readonly reconnectBackoff = new SyncBackoff(RECONNECT_BACKOFF)
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private listeners = new Set<Listener>()
  private started = false
  private destroyed = false
  /** True once `establishCoverage()` succeeded; until then no stream opens. */
  private covered = false
  /**
   * Tree coverage (task 1700). True once a full snapshot has merged and the
   * sequenced stream has been contiguous since (no known hole). While false,
   * consumers must not treat an empty `children()` result as authoritative —
   * that is how a partial tree produced the false EmptyDrive.
   */
  private treeComplete = false
  /** True after a snapshot merge in this process; gates the coverage flag. */
  private coverageSnapshotMerged = false
  /** Out-of-order ops held by seq_id until the hole below them fills. */
  private reorderBuffer = new Map<number, SyncOp>()
  private gapFillTimer: ReturnType<typeof setTimeout> | null = null
  private gapFillInFlight: Promise<void> | null = null
  /** Gap-fill delays: 30ms doubling to 5s. */
  private readonly gapFillBackoff = new SyncBackoff(GAP_FILL_BACKOFF)
  private resyncTimer: ReturnType<typeof setTimeout> | null = null
  private resyncInFlight: Promise<void> | null = null
  private resyncQueued = false
  /** Coverage-resync delays: 100ms doubling to 10s. */
  private readonly resyncBackoff = new SyncBackoff(COVERAGE_RESYNC_BACKOFF)
  /** Ops whose node is missing at schedule time (resolved after the resync). */
  private pendingMissingIds = new Set<string>()
  /**
   * Ids a completed snapshot confirmed absent server-side. Repeat missing-node
   * ops for such an id must not trigger resync after resync (task 1700) — only
   * a genuinely unknown id (or a reconnect) retries.
   */
  private knownAbsentIds = new Set<string>()
  /** Changes whose row the tree does not know yet: id to how often it was named. */
  private wantedRows = new Map<string, number>()
  private wantedTimer: ReturnType<typeof setTimeout> | null = null
  private wantedAsking = false
  /** Counts ops applied in order and the last count each row was touched at. */
  private applied = 0
  private touched = new Map<string, number>()
  /** Own changes written while a whole list was being fetched, re-applied after its merge. */
  private ownDuringFetch: OwnChange[] = []
  /** Star ordering state (task 1577, PR #115 review). */
  private readonly starOrder = new StarOrder()
  /** True when stars may have changed while no stream was open. */
  private starsUnsure = false
  /** Ids whose star this tab set or heard while a star question is running. */
  private starsHeard: Set<string> | null = null
  /**
   * In-flight single snapshot merge, shared by every resync caller (review
   * S1) — overlapping merges can never land out of order.
   */
  private snapshotInFlight: Promise<void> | null = null
  /** True while the snapshot HTTP fetch is outstanding — stream frames are held. */
  private snapshotFetchInFlight = false
  /** Frames held during a snapshot fetch, replayed right after the merge. */
  private deferredStreamFrames: StreamFrame[] = []
  /** Snapshot fetch bound; overridable so tests can exercise the timeout. */
  private readonly snapshotTimeoutMs: number
  /** Failed list downloads since the last good one: each doubles the time the next one gets. */
  private snapshotFailures = 0
  /** True while the tree on the screen is this browser's copy, not the server's whole list. */
  private fromCopy = false
  /** When the last whole list merged (for a copy and the daily quiet read). */
  private fullAt = 0
  /** Copy writing: wanted, due at the latest, last written, and changes since. */
  private saveWanted = false
  private saveDueBy = 0
  private lastSaveAt = -Infinity
  private opsSinceSave = 0
  private saveTimer: ReturnType<typeof setTimeout> | null = null
  private dailyTimer: ReturnType<typeof setTimeout> | null = null
  /** Every network call the client makes. */
  private readonly transport = new SyncTransport()

  constructor(options?: { snapshotTimeoutMs?: number }) {
    this.snapshotTimeoutMs = options?.snapshotTimeoutMs ?? SNAPSHOT_TIMEOUT_MS
    this.queue = new SyncQueue(this.bootLastSeq)
  }

  getStatus(): ConnectionStatus {
    return this.status
  }

  getLastSeq(): number {
    return this.lastSeq
  }

  /** Task 1973: the user_seq cursor, or null against a server without user_seq. */
  getLastUserSeq(): number | null {
    return this.userSeqMode ? this.lastUserSeq : null
  }

  /** The cursor contiguity is checked against: user_seq, or the global seq. */
  private cursor(): number {
    return this.userSeqMode ? this.lastUserSeq : this.lastSeq
  }

  getNode(id: string): SyncNode | undefined {
    return this.tree.get(id)
  }

  getAllNodes(): SyncNode[] {
    return Array.from(this.tree.values())
  }

  /** Children of a folder. `null`/`undefined` returns root nodes. */
  getChildren(parentId: string | null | undefined): SyncNode[] {
    return this.tree.childrenOf(parentId ?? null)
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emit(event: SyncEvent): void {
    if (event.type === 'op' || event.type === 'tree') this.noteChange()
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch (err) {
        console.error('[SyncClient] Listener error:', err)
      }
    }
  }

  private setStatus(status: ConnectionStatus): void {
    if (this.status === status) return
    this.status = status
    this.emit({ type: 'status', status })
  }

  /**
   * True once a snapshot has merged and the op stream has been contiguous
   * since (task 1700). UI layers use this to avoid treating a partial tree as
   * an empty vault. Exposed as a method so the sync context can mirror it.
   */
  isCoverageComplete(): boolean {
    return this.treeComplete
  }

  private setTreeComplete(complete: boolean): void {
    if (this.treeComplete === complete) return
    this.treeComplete = complete
    if (complete && this.saveWanted) this.armSaveTimer()
    this.emit({ type: 'coverage', complete })
  }

  /** Recompute the coverage flag from the current buffering state. */
  private refreshCoverageFlag(): void {
    if (
      coverageComplete({
        snapshotMerged: this.coverageSnapshotMerged,
        reorderDepth: this.reorderBuffer.size,
        gapFillPending: Boolean(this.gapFillTimer || this.gapFillInFlight),
        resyncPending: Boolean(
          this.resyncTimer || this.resyncInFlight || this.resyncQueued || this.wantedRows.size > 0,
        ),
      })
    ) {
      this.setTreeComplete(true)
    }
  }

  /**
   * Boot. Idempotent — calling twice is a no-op. Rejects when the first list
   * load fails, and keeps trying in the background until it is there or
   * `stop()` is called.
   */
  async start(): Promise<void> {
    if (this.started || this.destroyed) return
    this.started = true
    this.setStatus('connecting')

    try {
      if (this.queue.size === 0) {
        await this.readSavedTreeBounded()
        if (this.destroyed) return
      }
      // Always establish full coverage from a snapshot (task 1700). The old
      // `tree.size === 0` heuristic trusted a catch-up that silently dropped
      // ops for unknown nodes, leaving root-level nodes missing — which the
      // drive read as an empty vault.
      await this.establishCoverage()
      if (this.destroyed) return

      void this.openStream()

      // Flush any locally-queued ops from a prior session.
      if (this.queue.size > 0) {
        void this.flushPending()
      }
    } catch (err) {
      if (!this.destroyed) {
        this.emit({ type: 'error', error: err instanceof Error ? err : new Error(String(err)) })
        this.scheduleReconnect()
      }
      throw err
    }
  }

  /**
   * Merge a full snapshot, then apply the op tail AFTER the snapshot position.
   * Merge-only + idempotent: the tree is never cleared, so a snapshot can
   * never turn a populated vault into an empty one. `lastSeq` only ever moves
   * forward, to `max(stream, snapshot)`.
   *
   * Review B1: the persisted op position can be thousands of ops behind the
   * snapshot. Replaying that window over the newer snapshot would clobber its
   * state (a stale rename/size/parent/trash inside the first LIMIT-1000 page
   * would win), so the snapshot advances `lastSeq` BEFORE any catch-up and the
   * tail is fetched from the snapshot position.
   */
  private async establishCoverage(): Promise<void> {
    // A reconnect/first boot may see nodes the last snapshot confirmed absent.
    this.knownAbsentIds.clear()
    // After a break, a server that numbers this user's ops is asked only for
    // the changes since the cursor; the stream asks again once it is open.
    if (this.userSeqMode && (this.fromCopy || (this.covered && this.coverageSnapshotMerged))) {
      let outcome: UserSeqCatchUp
      // The copy can hold old stars: their list is read next to the changes, so the first complete list has them right.
      const heard = new Set<string>()
      const stars = this.fromCopy ? this.starsSoon() : null
      if (stars) this.starsHeard = heard
      try {
        outcome = await this.catchUpByUserSeq()
        const ids = outcome === 'complete' ? await stars : null
        if (ids && ids.length < FILE_LIST_HARD_CAP && !this.destroyed) this.putStars(ids, heard)
      } catch (err) {
        if (!this.covered) throw err
        outcome = 'unreachable'
      } finally {
        if (this.starsHeard === heard) this.starsHeard = null
      }
      if (this.destroyed) return
      if (outcome !== 'contradiction' && outcome !== 'truncated') {
        this.starsUnsure = true
        if (this.fromCopy) {
          this.fromCopy = false
          this.coverageSnapshotMerged = true
          this.covered = true
        }
        this.refreshCoverageFlag()
        return
      }
      if (outcome === 'contradiction') this.forgetNumbers()
      this.fromCopy = false
      this.coverageSnapshotMerged = false
    }
    this.setTreeComplete(false)
    this.pendingMissingIds.clear()
    await this.resyncSnapshot()
    if (this.destroyed) return
    try {
      const { truncated } = await this.catchUpOps()
      if (this.destroyed) return
      if (truncated) {
        // The tail itself exceeds one server page — merge a newer snapshot
        // rather than silently skipping the rest of it.
        await this.resyncSnapshot()
      }
    } catch (err) {
      // The snapshot already covers everything up to its seq_id; the op tail
      // is best-effort and a buffered hole re-triggers a gap fill on its own.
      console.warn('[SyncClient] op catch-up after snapshot failed', err)
    }
    if (this.destroyed) return
    this.covered = true
    if (this.reorderBuffer.size > 0) this.scheduleGapFill()
    this.refreshCoverageFlag()
  }

  /** Apply the op tail after the cursor; report a server-truncated backlog. */
  private async catchUpOps(): Promise<{ truncated: boolean }> {
    if (this.userSeqMode) {
      const outcome = await this.catchUpByUserSeq()
      return { truncated: outcome === 'contradiction' || outcome === 'truncated' }
    }
    const ops = await this.transport.opsSince(this.lastSeq)
    if (this.destroyed) return { truncated: false }
    for (const op of ops) {
      this.applyRemoteOp(op)
    }
    return { truncated: ops.length >= SYNC_OPS_PAGE_CAP }
  }

  /**
   * Merge snapshot nodes into the tree (task 1700), then reconcile absence.
   *
   * - A pending-target node is preserved ONLY when the tree actually holds its
   *   optimistic state: a persisted pending op on a fresh page load starts
   *   from an empty tree, and skipping its target would leave the file absent
   *   forever (the echo confirms without mutating the tree). PR #130 review.
   * - Nodes absent from the snapshot are pruned unless trashed (the server
   *   snapshot excludes trashed items — absence is not a deletion signal for
   *   them) or the target of a pending op. Coverage is marked complete only
   *   after this prune, by the caller. PR #130 review.
   * - Persisted pending ops whose optimistic state is not in the tree are
   *   re-applied over the snapshot so the echo stays a pure confirmation.
   *   PR #130 review.
   * - Task 1973 r2: FIRST, every pending op this snapshot already holds (its
   *   recorded server position is at or below the snapshot's) is confirmed.
   *   Its target then takes the snapshot's node, and the op is neither
   *   re-applied over it nor resubmitted.
   */
  private mergeSnapshot(snap: SyncSnapshot): void {
    this.queue.confirmCoveredBy(snap)
    const pendingTargets = new Set<string>()
    for (const p of this.pendingOps) {
      if (p.target_id) pendingTargets.add(p.target_id)
    }
    const snapshotIds = new Set<string>()
    for (const node of snap.nodes) {
      snapshotIds.add(node.id)
      if (pendingTargets.has(node.id) && this.tree.has(node.id)) continue
      this.tree.set(node.id, node)
    }
    for (const [id, node] of this.tree) {
      if (snapshotIds.has(id)) continue
      if (node.is_trashed) continue
      if (pendingTargets.has(id)) continue
      this.tree.delete(id)
    }
    for (const p of this.pendingOps) {
      applyOpToTree(this.tree, this.knownAbsentIds, p.op_type, p.payload)
    }
    this.starsUnsure = false
    this.emit({ type: 'snapshot' })
  }

  private dropBufferedThrough(seq: number): void {
    for (const [buffered, op] of this.reorderBuffer) {
      if (buffered > seq) continue
      this.reorderBuffer.delete(buffered)
      // Covered by the snapshot: a server-applied op of ours is confirmed.
      this.queue.confirm(op.client_op_id)
    }
  }

  /** Tear down. Stream closed, last_seq persisted, pending ops kept. */
  stop(): void {
    this.destroyed = true
    this.started = false
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.gapFillTimer) {
      clearTimeout(this.gapFillTimer)
      this.gapFillTimer = null
    }
    if (this.resyncTimer) {
      clearTimeout(this.resyncTimer)
      this.resyncTimer = null
    }
    if (this.wantedTimer) {
      clearTimeout(this.wantedTimer)
      this.wantedTimer = null
    }
    if (this.saveTimer) {
      clearTimeout(this.saveTimer)
      this.saveTimer = null
    }
    if (this.dailyTimer) {
      clearTimeout(this.dailyTimer)
      this.dailyTimer = null
    }
    if (this.eventSource) {
      this.eventSource.close()
      this.eventSource = null
    }
    // Round-3 hygiene: drop held frames and snapshot state. In-flight
    // continuations are gated by `destroyed`, so this only releases memory.
    this.deferredStreamFrames.length = 0
    this.snapshotInFlight = null
    this.snapshotFetchInFlight = false
    this.ownDuringFetch.length = 0
    this.touched.clear()
    this.wantedRows.clear()
    this.starsHeard = null
    this.setStatus('idle')
    this.listeners.clear()
  }

  private async openStream(): Promise<void> {
    if (this.destroyed) return
    if (this.eventSource) {
      this.eventSource.close()
      this.eventSource = null
    }

    let token: string
    try {
      token = await this.transport.streamToken()
    } catch (err) {
      if (this.destroyed) return
      this.scheduleReconnect()
      this.emit({ type: 'error', error: err instanceof Error ? err : new Error(String(err)) })
      return
    }

    if (this.destroyed) return

    const url = this.transport.streamUrl(token)
    // Echoes published while no stream was open are gone for good; waiting
    // for them would swallow the next genuine frame for that file.
    this.starOrder.clear()
    const es = new EventSource(url)
    this.eventSource = es

    es.onopen = () => {
      this.setStatus('connected')
      // A timer stands still while the computer sleeps: each opening looks again after 30 s,
      // and runDailyResync plans the rest of the day itself.
      if (this.dailyTimer) { clearTimeout(this.dailyTimer); this.dailyTimer = null }
      this.armDailyResync()
      void this.askWhatWasMissed(es)
    }

    es.onmessage = (msg: MessageEvent<string>) => {
      this.ingestStreamFrame(msg.data)
    }

    es.onerror = () => {
      // The browser auto-reconnects EventSource, but we want our own
      // backoff + token refresh so we manage it explicitly.
      es.close()
      this.eventSource = null
      if (this.destroyed) return
      this.scheduleReconnect()
    }
  }

  private scheduleReconnect(): void {
    if (this.destroyed) return
    if (this.reconnectTimer) return
    this.setStatus('reconnecting')
    const delay = this.reconnectBackoff.next()
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      void this.reconnect()
    }, delay)
  }

  private async reconnect(): Promise<void> {
    if (this.destroyed) return
    // A server that numbers this user's ops is asked only for the changes
    // missed; when that question cannot be answered the stream opens anyway
    // and asks again (askWhatWasMissed). A first boot, an older server, or a
    // contradiction takes the whole list.
    const firstCoverage = !this.covered
    try {
      await this.establishCoverage()
    } catch (err) {
      if (this.destroyed) return
      console.warn('[SyncClient] reconnect coverage failed', err)
      if (!this.covered) {
        // No list yet: a stream over an empty tree says nothing. Try again.
        this.scheduleReconnect()
        return
      }
    }
    if (this.destroyed) return
    void this.openStream()
    // The boot failed before it could send the ops of a prior session.
    if (firstCoverage && this.queue.size > 0) void this.flushPending()
  }

  /**
   * What was recorded between the last answer and this open stream came over
   * neither: ask once more before trusting the stream. An answer that fails
   * closes the stream and reconnects, without starting the wait over, so a
   * server that keeps refusing is asked less and less often.
   */
  private async askWhatWasMissed(es: EventSource): Promise<void> {
    if (this.destroyed) return
    if (!this.coverageSnapshotMerged) {
      this.reconnectBackoff.reset()
      this.scheduleCoverageResync()
      return
    }
    if (!this.userSeqMode) {
      this.reconnectBackoff.reset()
      return
    }
    if (this.snapshotInFlight) {
      // A whole list is on its way: it can miss what changed while no stream was open, so the changes after it are asked too.
      const unsure = this.starsUnsure
      await this.snapshotInFlight.catch(() => {})
      if (this.destroyed || this.eventSource !== es) return
      if (unsure) this.starsUnsure = true
    }
    if (!this.gapFillInFlight && !this.snapshotFetchInFlight) {
      let outcome: UserSeqCatchUp
      try {
        outcome = await this.catchUpByUserSeq()
      } catch {
        if (this.destroyed || this.eventSource !== es) return
        es.close()
        this.eventSource = null
        this.scheduleReconnect()
        return
      }
      if (this.destroyed || this.eventSource !== es) return
      this.reconnectBackoff.reset()
      if (outcome === 'contradiction' || outcome === 'truncated') {
        if (outcome === 'contradiction') this.forgetNumbers()
        this.coverageSnapshotMerged = false
        this.setTreeComplete(false)
        this.scheduleCoverageResync()
      } else {
        this.refreshCoverageFlag()
      }
    }
    if (this.starsUnsure) void this.refreshStars(es)
  }

  /**
   * Stars are no part of the numbered changes, so after a break they are read
   * once the stream is open. An id whose star this tab set or heard while the
   * question ran keeps that value.
   */
  private async refreshStars(es: EventSource): Promise<void> {
    if (this.destroyed) return
    const heard = new Set<string>()
    this.starsHeard = heard
    try {
      const ids = await this.transport.starredIds()
      if (this.destroyed || this.eventSource !== es) return
      if (ids.length >= FILE_LIST_HARD_CAP) return
      this.putStars(ids, heard)
      this.starsUnsure = false
    } catch {
      // The next connection asks again.
    } finally {
      if (this.starsHeard === heard) this.starsHeard = null
    }
  }

  /** The server's stars, or null when they do not come within the wait. */
  private starsSoon(): Promise<string[] | null> {
    return Promise.race([
      this.transport.starredIds().catch(() => null),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), STARS_FIRST_WAIT_MS)),
    ])
  }

  /** Puts the server's stars in the tree, except for the ids in `heard`. */
  private putStars(ids: string[], heard: ReadonlySet<string>): void {
    const starred = new Set(ids)
    let changed = false
    for (const [id, node] of this.tree) {
      if (node.is_trashed || heard.has(id)) continue
      const value = starred.has(id)
      if (Boolean(node.is_starred) === value) continue
      this.tree.set(id, { ...node, is_starred: value })
      changed = true
    }
    if (!changed) return
    this.emit({ type: 'tree' })
    this.markSaveWanted()
  }

  /** Back to the global numbering; the next snapshot sets the real number. */
  private forgetNumbers(): void {
    // The copy in this browser has a number from before; it would stop the next one from being written.
    void clearSavedTree()
    this.userSeqMode = false
    this.lastUserSeq = 0
    this.rekeyReorderBuffer()
  }

  /**
   * Handle one raw frame from `/sync/stream`.
   *
   * The server's SSE stream forwards EVERY message on the user's event bus —
   * both sequenced sync ops (`{ seq_id, op_type, payload }`) and the realtime
   * events the WebSocket also carries (`{ type: 'file.starred', data }`, …).
   * Before task 1577 every frame was treated as a sync op: a realtime event
   * fell through `applyOpToTree`'s default branch, overwrote `lastSeq` with
   * `undefined`, and still emitted a tree change. The drive re-derived its
   * rows from a tree that had never learned the star → the row reverted to
   * "Star" whenever that frame landed after the PATCH response.
   *
   * Exposed (not private) so unit tests can feed frames without an
   * EventSource.
   */
  ingestStreamFrame(raw: string): void {
    let frame: StreamFrame
    try {
      frame = classifyStreamFrame(JSON.parse(raw))
    } catch (err) {
      console.error('[SyncClient] Failed to parse SSE message', err)
      return
    }
    if (this.snapshotFetchInFlight && (frame.kind === 'op' || frame.kind === 'starred')) {
      // A snapshot fetched before this frame landed would overwrite its tree
      // state — hold the frame and replay it right after the merge (review S1).
      if (this.deferredStreamFrames.length >= DEFERRED_FRAMES_MAX) {
        // Never grow without bound. `lastSeq` does not advance for dropped
        // frames, so a fresh coverage resync supersedes them; schedule one so
        // a failed in-flight fetch can't leave treeComplete=false until
        // reconnect (round-3 hardening).
        this.deferredStreamFrames.length = 0
        this.coverageSnapshotMerged = false
        this.setTreeComplete(false)
        this.scheduleCoverageResync()
      }
      this.deferredStreamFrames.push(frame)
      return
    }
    this.dispatchStreamFrame(frame)
  }

  private dispatchStreamFrame(frame: StreamFrame): void {
    switch (frame.kind) {
      case 'op':
        this.applyRemoteOp(frame.op)
        break
      case 'starred':
        this.applyStarredFrame(frame.id, frame.isStarred, frame.at)
        break
      case 'ignore':
        // A realtime event with no tree-state effect: leave lastSeq and the
        // tree alone, and do not bump listeners (a bump with an unchanged tree
        // just makes every consumer re-derive for nothing).
        break
    }
  }

  /** Replay frames held while a snapshot fetch was in flight. */
  private replayDeferredFrames(): void {
    if (this.deferredStreamFrames.length === 0) return
    const frames = this.deferredStreamFrames
    this.deferredStreamFrames = []
    for (const frame of frames) this.dispatchStreamFrame(frame)
  }

  /**
   * Record this client's own star write — the authoritative
   * `PATCH /files/:id/star` response — in the tree, so a later tree-driven
   * re-derive keeps it instead of reverting it. The server publishes exactly
   * one `file.starred` frame per PATCH; that echo is counted as outstanding
   * so a frame from an OLDER write (star → unstar, the star's frame delayed
   * past the unstar's response) cannot restore the superseded value.
   * Stars are not sequenced sync ops, so this never touches `lastSeq`.
   */
  setNodeStarred(id: string, isStarred: boolean): void {
    this.starsHeard?.add(id)
    this.starOrder.noteLocalWrite(id)
    this.writeStarred(id, isStarred)
  }

  /**
   * Apply a `file.starred` frame from `/sync/stream`. The SSE stream is the
   * ONLY realtime source allowed to write star state into the tree (the drive
   * WebSocket handler no longer does): one ordered connection, so two
   * deliveries of the same event can never be reordered against each other.
   * On top of that ordering:
   * 1. a frame whose server timestamp is older than the newest applied for
   *    this file is dropped (publishes from different API nodes reach the
   *    stream via the bridge and are not guaranteed to be in commit order);
   * 2. every frame consumes one outstanding local echo — the oldest — and is
   *    applied only when no newer local write is still waiting for its echo.
   * Every PATCH yields exactly one frame, so once the echoes drain the tree
   * holds the value of the last frame the server published: eventually
   * correct even when another device toggles concurrently.
   */
  private applyStarredFrame(id: string, isStarred: boolean, at: number | undefined): void {
    this.starsHeard?.add(id)
    if (!this.starOrder.applyFrame(id, at)) return
    this.writeStarred(id, isStarred)
  }

  /** Write a star value into the tree; emits a tree change only on a move. */
  private writeStarred(id: string, isStarred: boolean): void {
    const existing = this.tree.get(id)
    if (!existing || Boolean(existing.is_starred) === isStarred) return
    this.tree.set(id, { ...existing, is_starred: isStarred })
    this.emit({ type: 'tree' })
    this.markSaveWanted()
  }

  /**
   * Apply a remote op (from SSE or catch-up) to the tree. Ops must arrive in
   * seq order: a future op is held in a bounded reorder buffer until the hole
   * below it is filled (task 1700), instead of the old drop-with-advance that
   * silently lost updates. If the op was originally submitted by this client
   * (echo), the optimistic update is already in place — we just confirm it.
   */
  private applyRemoteOp(op: SyncOp): void {
    // Task 1973: against a server that numbers ops per user, order and detect
    // holes on `user_seq`; otherwise on the global `seq_id` exactly as before.
    const key = opOrderKey(op, this.userSeqMode)
    if (key === null) {
      this.applyUnnumberedOp(op)
      return
    }
    const cursor = this.cursor()
    if (key <= cursor) {
      // Already in the tree (a duplicate, an old op, or one a snapshot holds).
      // An op of ours is still confirmed by identity (task 1973 r2).
      this.queue.confirm(op.client_op_id)
      return
    }

    if (key === cursor + 1) {
      this.applyOpNow(op)
      this.drainReorderBuffer()
      if (this.reorderBuffer.size > 0) {
        this.setTreeComplete(false)
        this.scheduleGapFill()
      } else {
        this.refreshCoverageFlag()
      }
      return
    }

    // Future op: hold it until the hole below it is filled.
    this.reorderBuffer.set(key, op)
    if (this.reorderBuffer.size > REORDER_BUFFER_MAX) {
      // Buffer exhausted — a snapshot merge is the bounded fallback, routed
      // through the single-flight/retry path (review S1). The held ops were
      // all applied server-side, so ours among them are confirmed (1973 r2).
      for (const held of this.reorderBuffer.values()) this.queue.confirm(held.client_op_id)
      this.reorderBuffer.clear()
      this.coverageSnapshotMerged = false
      this.setTreeComplete(false)
      this.scheduleCoverageResync()
      return
    }
    this.setTreeComplete(false)
    this.scheduleGapFill()
  }

  /** Apply every buffered op that is now contiguous with the cursor. */
  private drainReorderBuffer(): void {
    for (;;) {
      const key = this.cursor() + 1
      const next = this.reorderBuffer.get(key)
      if (!next) break
      this.reorderBuffer.delete(key)
      this.applyOpNow(next)
    }
  }

  /**
   * Task 1973: an op without a `user_seq` while in user_seq mode. The server
   * only sends one from a node that predates server#233 (a rolling deploy):
   * the database numbered it, the frame just does not say so. Apply it now
   * (deduplicated on the global seq, as before) so the change shows; the user
   * cursor does not move, so the next numbered op shows a hole and one
   * `?since_user_seq=` page re-delivers this op with its number, in order.
   */
  private applyUnnumberedOp(op: SyncOp): void {
    if (op.seq_id <= this.lastSeq) {
      this.queue.confirm(op.client_op_id) // by identity (task 1973 r2)
      return
    }
    this.applyOpNow(op)
  }

  /** Record `op` as applied: move the cursor(s) and persist the global one. */
  private advanceCursor(op: SyncOp): void {
    if (this.userSeqMode) {
      const userSeq = userSeqOf(op as UserSeqSyncOp)
      if (userSeq !== null && userSeq > this.lastUserSeq) this.lastUserSeq = userSeq
      // The global seq stays a forward-only floor; it never gates anything here.
      if (op.seq_id > this.lastSeq) {
        this.lastSeq = op.seq_id
        saveLastSeq(this.lastSeq)
      }
      return
    }
    this.lastSeq = op.seq_id
    saveLastSeq(this.lastSeq)
  }

  /**
   * Apply one in-order op, preserving the original echo/pending-op semantics:
   * a locally submitted op already applied optimistically is only confirmed
   * here. A missing-node op schedules a debounced coverage resync instead of
   * being silently dropped (task 1700).
   */
  private applyOpNow(op: SyncOp): void {
    const id = op.payload.id as string | undefined
    if (id) {
      if (this.touched.size > 5000) this.touched.clear()
      this.touched.set(id, ++this.applied)
      if (op.op_type === 'file_restore') this.knownAbsentIds.delete(id)
      if (this.wantedRows.has(id)) this.wantRow(id)
    }
    // Echo suppression.
    if (this.queue.confirm(op.client_op_id)) {
      // Tree already reflects the change locally — only update seq.
      this.advanceCursor(op)
      this.emit({ type: 'op', op })
      return
    }

    const applied = applyOpToTree(this.tree, this.knownAbsentIds, op.op_type, op.payload, op.created_at)
    this.advanceCursor(op)
    this.emit({ type: 'op', op })

    if (applied === 'missing-node') {
      // The op targets a node the tree has never seen (restore/rename/move/
      // update/trash). The full snapshot is the only authoritative backfill —
      // do not fabricate node fields (task 1700).
      if (id && this.knownAbsentIds.has(id)) {
        // A completed snapshot already confirmed this id is absent
        // server-side — do not resync again for every repeat op.
        return
      }
      if (id && this.userSeqMode) {
        this.wantRow(id)
        return
      }
      if (id) this.pendingMissingIds.add(id)
      this.coverageSnapshotMerged = false
      this.setTreeComplete(false)
      this.scheduleCoverageResync()
    }
  }

  /** Count this mark: share and own changes at or before it are already in the tree. */
  mark(): number {
    return this.applied
  }

  /**
   * Write changes the server says it has done into the tree at once. A row the
   * stream already told something newer about (touched after `mark`) is left
   * to the stream. While a whole list is fetching, the changes are written
   * now and again right after its merge.
   */
  applyOwn(changes: readonly OwnChange[], mark: number): void {
    if (this.destroyed) return
    const kept = changes.filter((c) => {
      const id = c.payload.id as string | undefined
      return id === undefined || (this.touched.get(id) ?? 0) <= mark
    })
    if (this.snapshotFetchInFlight) this.ownDuringFetch.push(...kept)
    this.writeOwn(kept)
    this.emit({ type: 'tree' })
  }

  private writeOwn(changes: readonly OwnChange[]): void {
    for (const change of changes) {
      const id = change.payload.id as string | undefined
      if (change.opType === 'folder_create' && id && this.tree.has(id)) continue
      if (
        (change.opType === 'file_trash' || change.opType === 'file_delete') &&
        id
      ) {
        const below: string[] = []
        const seen = new Set<string>([id])
        const queue = this.tree.childrenOf(id).map((n) => n.id)
        while (queue.length > 0) {
          const next = queue.shift() as string
          if (seen.has(next)) continue
          seen.add(next)
          below.push(next)
          for (const child of this.tree.childrenOf(next)) queue.push(child.id)
        }
        applyOpToTree(this.tree, this.knownAbsentIds, change.opType, change.payload, change.at)
        for (const childId of below) {
          applyOpToTree(this.tree, this.knownAbsentIds, change.opType, { id: childId }, change.at)
        }
        continue
      }
      applyOpToTree(this.tree, this.knownAbsentIds, change.opType, change.payload, change.at)
    }
  }

  /** Ask for one row the tree does not know, after a short wait for others. */
  private wantRow(id: string): void {
    this.wantedRows.set(id, (this.wantedRows.get(id) ?? 0) + 1)
    this.setTreeComplete(false)
    if (!this.wantedTimer && !this.wantedAsking) this.armWantedTimer()
  }

  private armWantedTimer(): void {
    if (this.wantedTimer) return
    this.wantedTimer = setTimeout(() => {
      this.wantedTimer = null
      void this.askWantedRows()
    }, ROW_ASK_WAIT_MS)
  }

  private async askWantedRows(): Promise<void> {
    if (this.destroyed || this.wantedAsking || this.wantedRows.size === 0) return
    if (this.wantedRows.size > ROWS_ASKED_ONE_BY_ONE) {
      this.askWholeListInstead()
      return
    }
    const before = Array.from(this.wantedRows.entries())
    this.wantedAsking = true
    try {
      const results = await Promise.allSettled(before.map(([id]) => this.transport.row(id)))
      if (this.destroyed) return
      let came = false
      for (let i = 0; i < before.length; i++) {
        const [id, count] = before[i]
        const result = results[i]
        if (result.status === 'rejected') {
          this.askWholeListInstead()
          return
        }
        if (this.snapshotFetchInFlight || this.wantedRows.get(id) !== count) continue
        const row = result.value
        if (row) {
          this.tree.set(id, nodeOfRow(row))
          this.knownAbsentIds.delete(id)
          if (row.is_starred === undefined) this.starsUnsure = true
          came = true
        } else {
          this.knownAbsentIds.add(id)
        }
        this.wantedRows.delete(id)
      }
      if (came) this.emit({ type: 'tree' })
    } finally {
      this.wantedAsking = false
      if (!this.destroyed && this.wantedRows.size > 0 && !this.wantedTimer) this.armWantedTimer()
    }
    if (this.destroyed) return
    this.refreshCoverageFlag()
    if (this.starsUnsure && this.eventSource) void this.refreshStars(this.eventSource)
  }

  /** One whole list instead of rows asked one by one. */
  private askWholeListInstead(): void {
    for (const id of this.wantedRows.keys()) this.pendingMissingIds.add(id)
    this.wantedRows.clear()
    if (this.wantedTimer) {
      clearTimeout(this.wantedTimer)
      this.wantedTimer = null
    }
    this.coverageSnapshotMerged = false
    this.setTreeComplete(false)
    this.scheduleCoverageResync()
  }

  // ─── Coverage recovery (task 1700) ─────────────────────────────────────
  // A seq gap is filled from the op log; if that errors, times out, or hits
  // the server page cap, a snapshot merge is the bounded fallback. Both paths
  // are single-flight and time-bounded so coverage can never stall forever.

  private scheduleGapFill(): void {
    if (this.destroyed || this.gapFillTimer || this.gapFillInFlight) return
    if (this.reorderBuffer.size === 0) return
    // Back off across failed attempts (capped): a persistently
    // failing server must not be hammered by the recovery path (task 1700).
    const delay = this.gapFillBackoff.next()
    this.gapFillTimer = setTimeout(() => {
      this.gapFillTimer = null
      void this.runGapFill()
    }, delay)
  }

  private async runGapFill(): Promise<void> {
    if (this.destroyed || this.gapFillInFlight || this.reorderBuffer.size === 0) return
    if (this.snapshotFetchInFlight) {
      // Round-3 review: a snapshot merge is in flight. Applying op-log results
      // now would let the pending (older) snapshot overwrite them afterwards.
      // Leave the buffer intact — resyncSnapshot's finally re-arms this fill.
      return
    }
    const run = (async () => {
      try {
        if (this.userSeqMode) {
          // Task 1973: a hole in the user's own sequence is a real missed op.
          // Page it in by user_seq; only a failed or contradictory catch-up
          // costs a snapshot.
          const outcome = await this.catchUpByUserSeq()
          if (outcome !== 'complete' && outcome !== 'aborted') {
            await this.resyncSnapshot()
          }
          return
        }
        const ops = await this.transport.opsSince(this.lastSeq, SYNC_REQUEST_TIMEOUT_MS)
        if (this.snapshotFetchInFlight) {
          // A coverage resync started while the op page was in flight: the
          // same hold applies. Do NOT apply anything an older snapshot would
          // overwrite; the finally below re-arms once the merge settles.
          return
        }
        if (ops.length >= SYNC_OPS_PAGE_CAP) {
          // Truncated backlog — the snapshot merges the whole thing.
          await this.resyncSnapshot()
          return
        }
        for (const op of ops) {
          this.applyRemoteOp(op)
        }
        if (this.reorderBuffer.size > 0) {
          // The op log no longer reaches the hole (purged server-side).
          await this.resyncSnapshot()
        }
      } catch (err) {
        console.warn('[SyncClient] gap-fill failed, falling back to snapshot', err)
        await this.resyncSnapshot().catch(() => {})
      } finally {
        this.gapFillInFlight = null
        if (this.reorderBuffer.size > 0) {
          this.scheduleGapFill()
        } else {
          this.gapFillBackoff.reset()
          this.refreshCoverageFlag()
        }
      }
    })()
    this.gapFillInFlight = run
    await run
  }

  /** Debounced single-flight snapshot merge for missing-node ops. */
  private scheduleCoverageResync(): void {
    if (this.destroyed) return
    if (this.resyncInFlight || this.snapshotInFlight) {
      // A snapshot merge is already running; queue exactly one follow-up so a
      // coverage hole (missing node, dropped held frames) cannot be masked by
      // the in-flight fetch. resyncSnapshot's wrapper runs it as a FRESH fetch.
      this.resyncQueued = true
      return
    }
    if (this.resyncTimer) return
    // Retries back off (capped) after a failed snapshot fetch.
    const delay = this.resyncBackoff.next()
    this.resyncTimer = setTimeout(() => {
      this.resyncTimer = null
      void this.runCoverageResync()
    }, delay)
  }

  private async runCoverageResync(): Promise<void> {
    if (this.destroyed || this.resyncInFlight) return
    let ok = false
    this.resyncInFlight = (async () => {
      try {
        await this.resyncSnapshot()
        ok = true
      } catch (err) {
        console.warn('[SyncClient] coverage resync failed', err)
      } finally {
        this.resyncInFlight = null
        if (this.resyncQueued) {
          this.resyncQueued = false
          this.resyncBackoff.reset()
          this.scheduleCoverageResync()
        } else if (!ok && !this.destroyed) {
          // Retry with backoff — a transient failure must not leave coverage
          // incomplete forever, and a persistent one must not spin.
          this.scheduleCoverageResync()
        } else {
          this.resyncBackoff.reset()
          this.refreshCoverageFlag()
        }
      }
    })()
    await this.resyncInFlight
  }

  /**
   * Merge a fresh snapshot once — single-flight across ALL callers (boot,
   * reconnect, gap-cap, gap-error, missing-node, overflow) and time-bounded
   * (review S1). Stream frames arriving during the fetch are held and replayed
   * after the merge, and gap-fill refuses to apply op-log results while a
   * fetch is in flight (round-3 review) — every op-application path is either
   * before this fetch started or replayed after the merge, so an older
   * snapshot cannot overwrite newer op state.
   */
  private resyncSnapshot(quiet = false): Promise<void> {
    if (this.destroyed) return Promise.resolve()
    if (this.snapshotInFlight) return this.snapshotInFlight
    const run = (async () => {
      if (!quiet) this.setTreeComplete(false)
      this.snapshotFetchInFlight = true
      for (const id of this.wantedRows.keys()) this.pendingMissingIds.add(id)
      this.wantedRows.clear()
      if (this.wantedTimer) {
        clearTimeout(this.wantedTimer)
        this.wantedTimer = null
      }
      let snap: SyncSnapshot
      try {
        const bound = Math.min(this.snapshotTimeoutMs * 2 ** this.snapshotFailures, SNAPSHOT_TIMEOUT_MAX_MS)
        try {
          snap = await this.transport.snapshot(bound)
          this.snapshotFailures = 0
        } catch (err) {
          this.snapshotFailures += 1
          throw err
        }
        // Task 1973 r2: still holding stream frames, find orphaned pending ops
        // the server recorded, so the merge confirms them instead of
        // re-applying them over the snapshot.
        await locateOrphanedPending(this.transport, this.queue, snap)
      } finally {
        this.snapshotFetchInFlight = false
      }
      if (this.destroyed) return
      this.mergeSnapshot(snap)
      this.fromCopy = false
      this.fullAt = Date.now()
      this.markSaveWanted()
      this.writeOwn(this.ownDuringFetch.splice(0))
      this.adoptSnapshotCursors(snap)
      // Snapshot is authoritative for the missing ids that scheduled it: a
      // node that is still absent is genuinely gone — never resync for it
      // again until a reconnect or a create brings it back (task 1700).
      for (const id of this.pendingMissingIds) {
        if (this.tree.has(id)) this.knownAbsentIds.delete(id)
        else this.knownAbsentIds.add(id)
      }
      this.pendingMissingIds.clear()
      this.coverageSnapshotMerged = true
    })()
    const wrapped = (async () => {
      try {
        await run
      } finally {
        this.snapshotInFlight = null
        this.ownDuringFetch.length = 0
        this.replayDeferredFrames()
        if (this.resyncQueued && !this.resyncInFlight) {
          // A resync was requested while this fetch ran (dropped held frames)
          // and needs a FRESH fetch — the settled snapshot may predate the
          // frames that requested it (round-3 hardening).
          this.resyncQueued = false
          this.resyncBackoff.reset()
          void this.runCoverageResync()
        }
        if (this.reorderBuffer.size > 0) this.scheduleGapFill()
        this.refreshCoverageFlag()
      }
    })()
    this.snapshotInFlight = wrapped
    return wrapped
  }

  /**
   * Move the cursors to a merged snapshot (task 1973 feature detection).
   *
   * - A numeric `user_seq` means the server numbers this user's ops. The first
   *   such snapshot switches to user_seq mode and starts the user cursor AT
   *   that snapshot (never from the global cursor); later ones only move it
   *   forward.
   * - No numeric `user_seq` (an older server, or a rollback to one) means
   *   today's global-seq ordering.
   * - The global cursor moves forward to the snapshot's `seq_id` either way.
   *
   * Held ops are re-keyed on a mode switch, and every op at or below the new
   * cursor is dropped: the snapshot already contains it.
   */
  private adoptSnapshotCursors(snap: SyncSnapshot): void {
    if (snap.seq_id > this.lastSeq) {
      this.lastSeq = snap.seq_id
      saveLastSeq(this.lastSeq)
    }
    const snapUserSeq = userSeqOf(snap as UserSeqSyncSnapshot)
    if (snapUserSeq !== null) {
      if (!this.userSeqMode) {
        this.userSeqMode = true
        this.lastUserSeq = snapUserSeq
        this.rekeyReorderBuffer()
      } else if (snapUserSeq > this.lastUserSeq) {
        this.lastUserSeq = snapUserSeq
      }
    } else if (this.userSeqMode) {
      this.userSeqMode = false
      this.lastUserSeq = 0
      this.rekeyReorderBuffer()
    }
    this.dropBufferedThrough(this.cursor())
  }

  /** Re-key held ops after a mode switch; an op the new mode cannot order is dropped. */
  private rekeyReorderBuffer(): void {
    if (this.reorderBuffer.size === 0) return
    const held = Array.from(this.reorderBuffer.values())
    this.reorderBuffer.clear()
    for (const op of held) {
      const key = opOrderKey(op, this.userSeqMode)
      if (key !== null) this.reorderBuffer.set(key, op)
      // Held before this snapshot was fetched, so the snapshot holds it.
      else this.queue.confirm(op.client_op_id)
    }
  }

  /**
   * Task 1973: page this user's ops in by `user_seq` until the cursor reaches
   * the server's `head_user_seq` (each page reports it from the same database
   * snapshot as its ops). The cost is the number of missed ops, never the size
   * of the vault.
   *
   * Contradiction, for which the caller merges a snapshot instead:
   * - the page has no numeric `head_user_seq` (an older node answered and
   *   ignored `since_user_seq`);
   * - `head_user_seq` is below the cursor, or below an op this tab already
   *   held when the request went out (the server publishes an op only after
   *   it committed, so the head must include it);
   * - the page leaves the cursor where it was although the head is above it.
   * Ops that arrive on the stream during the request may sit above the head;
   * the next page fetches them.
   */
  private async catchUpByUserSeq(): Promise<UserSeqCatchUp> {
    for (let page = 0; page < USER_SEQ_CATCHUP_MAX_PAGES; page++) {
      const since = this.lastUserSeq
      let heldBefore = 0
      for (const key of this.reorderBuffer.keys()) if (key > heldBefore) heldBefore = key
      const res = await this.transport.opsSinceUserSeq(since, SYNC_REQUEST_TIMEOUT_MS)
      if (this.destroyed || !this.userSeqMode || this.snapshotFetchInFlight) return 'aborted'
      const head = res.head_user_seq
      if (typeof head !== 'number' || !Number.isFinite(head) || head < since) return 'contradiction'
      for (const op of res.ops) this.applyRemoteOp(op)
      if (!this.userSeqMode) return 'aborted'
      if (heldBefore > head) return 'contradiction'
      if (this.lastUserSeq >= head) {
        if (this.reorderBuffer.size === 0) return 'complete'
        continue // newer ops arrived on the stream meanwhile: fetch them too
      }
      if (this.lastUserSeq === since) return 'contradiction'
    }
    return 'truncated'
  }

  /**
   * Submit a local op. Applies optimistically, queues for the server,
   * rolls back on rejection.
   */
  async submitOp(opType: string, payload: Record<string, unknown>): Promise<{
    accepted: boolean
    reason?: string
  }> {
    const clientOpId = uuid()
    const targetId = (payload.id as string | undefined) ?? null
    const rollback = targetId ? this.tree.get(targetId) ?? null : null

    // Optimistic local apply.
    applyOpToTree(this.tree, this.knownAbsentIds, opType, payload)

    const pending: PendingOp = {
      client_op_id: clientOpId,
      op_type: opType,
      payload,
      rollback,
      target_id: targetId ?? undefined,
      submitted_after_seq: this.lastSeq,
    }
    this.queue.add(pending)
    this.emit({ type: 'op' })

    try {
      const result = await this.transport.submit([
        {
          client_op_id: clientOpId,
          op_type: opType,
          payload,
          device_id: this.deviceId,
        },
      ])

      const rejected = result.rejected.find((r) => r.client_op_id === clientOpId)
      if (rejected) {
        // Remove from pending and roll back the local change.
        if (this.queue.remove(clientOpId)) this.queue.persist()
        if (targetId) {
          if (rollback) this.tree.set(targetId, rollback)
          else this.tree.delete(targetId)
        }
        // Apply the winning op if present.
        if (rejected.winning_op) {
          applyOpToTree(this.tree, this.knownAbsentIds, rejected.winning_op.op_type, rejected.winning_op.payload)
        }
        this.emit({ type: 'op' })
        return { accepted: false, reason: rejected.reason ?? 'rejected' }
      }
      // Accepted ops stay in pending until the tree is known to hold them:
      // the stream echo, a covering snapshot, or (task 1973) the response's
      // `user_seq` in order. See adoptApplied.
      this.adoptApplied(result.applied, [pending])
      return { accepted: true }
    } catch (err) {
      // Network error — leave it in pending; we'll flush on reconnect. The
      // server may still have recorded it (the answer was lost), so the next
      // snapshot looks it up first (task 1973 r2).
      if (this.queue.has(clientOpId)) this.queue.markOrphaned(clientOpId)
      this.emit({ type: 'error', error: err instanceof Error ? err : new Error(String(err)) })
      return { accepted: true } // optimistic state stays
    }
  }
  /**
   * `POST /sync/ops` answered these ops as applied.
   *
   * Task 1973 r2, both modes: the answer records each op's server position on
   * its pending entry (persisted), so a snapshot that covers it confirms it,
   * also the first snapshot after a reload.
   *
   * Task 1973, user_seq mode: feed the op through the same ordered path its
   * stream echo takes, so the cursor advances without waiting for the echo: a
   * contiguous one is confirmed now (echo suppression drops it from pending;
   * the later echo is an old user_seq and only confirms by identity), a future
   * one is held until the hole below it fills, and one at or below the cursor
   * (a snapshot overtook the answer) is confirmed by identity. A held stream
   * echo is never replaced (it carries the server's own payload).
   *
   * Legacy (global seq) mode: an op above the cursor waits for its echo, as
   * before. One at or below it is already in the tree (a snapshot or the
   * ordered stream passed it, and its echo may have been dropped as old), so
   * it is confirmed now (task 1973 r2).
   */
  private adoptApplied(
    applied: ReadonlyArray<{ client_op_id: string; seq_id: number; user_seq?: number | null }> | undefined,
    submitted: ReadonlyArray<{ client_op_id: string; op_type: string; payload: Record<string, unknown> }>,
  ): void {
    if (!applied) return
    let recorded = false
    for (const entry of applied) {
      recorded = this.queue.recordPosition(entry.client_op_id, entry.seq_id, userSeqOf(entry)) || recorded
    }
    if (recorded) this.queue.persist()
    if (!this.userSeqMode) {
      // While a snapshot fetch is in flight the cursor is about to move; the
      // merge confirms the covered ones from the recorded positions.
      if (this.snapshotFetchInFlight) return
      for (const entry of applied) {
        if (entry.seq_id <= this.lastSeq) this.queue.confirm(entry.client_op_id)
      }
      return
    }
    for (const entry of applied) {
      const userSeq = userSeqOf(entry)
      if (userSeq === null || this.reorderBuffer.has(userSeq)) continue
      const sent = submitted.find((s) => s.client_op_id === entry.client_op_id)
      if (!sent) continue
      const op: UserSeqSyncOp = {
        seq_id: entry.seq_id,
        user_seq: userSeq,
        op_type: sent.op_type,
        client_op_id: entry.client_op_id,
        payload: sent.payload,
        device_id: this.deviceId,
        created_at: new Date().toISOString(),
      }
      if (this.snapshotFetchInFlight) {
        // Same hold as a stream frame: a snapshot fetched before this op must
        // not overwrite it, so it is replayed right after the merge.
        this.deferredStreamFrames.push({ kind: 'op', op })
        continue
      }
      this.applyRemoteOp(op)
    }
  }

  private async flushPending(): Promise<void> {
    // Task 1973 r2: an op with a recorded server position was applied; it
    // waits for its echo or a covering snapshot and is never resubmitted (the
    // server would execute it a second time).
    const unsent = this.queue.unsent()
    if (unsent.length === 0) return
    const batch = unsent.map((p) => ({
      client_op_id: p.client_op_id,
      op_type: p.op_type,
      payload: p.payload,
      device_id: this.deviceId,
    }))
    try {
      const result = await this.transport.submit(batch)
      for (const rej of result.rejected) {
        const removed = this.queue.remove(rej.client_op_id)
        if (!removed) continue
        if (removed.target_id) {
          if (removed.rollback) this.tree.set(removed.target_id, removed.rollback)
          else this.tree.delete(removed.target_id)
        }
        if (rej.winning_op) {
          applyOpToTree(this.tree, this.knownAbsentIds, rej.winning_op.op_type, rej.winning_op.payload)
        }
      }
      this.queue.persist()
      this.adoptApplied(result.applied, batch)
      this.emit({ type: 'op' })
    } catch (err) {
      // The answer may be lost after the server recorded them (task 1973 r2).
      for (const op of batch) {
        if (this.queue.has(op.client_op_id)) this.queue.markOrphaned(op.client_op_id)
      }
      console.warn('[SyncClient] Failed to flush pending ops', err)
    }
  }

  /** This browser's copy, at most 1.5 s: a store that does not answer holds nothing. */
  private async readSavedTreeBounded(): Promise<SavedTree | null> {
    let timer: ReturnType<typeof setTimeout> | null = null
    try {
      const read = readSavedTree()
      const timeout = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), START_READ_TIMEOUT_MS)
      })
      const saved = await Promise.race([read, timeout])
      if (saved && this.destroyed) return null
      if (saved) {
        for (const node of saved.nodes) this.tree.set(node.id, node)
        this.userSeqMode = true
        this.lastUserSeq = saved.userSeq
        this.lastSeq = Math.max(this.lastSeq, saved.seqId)
        this.fullAt = saved.fullAt
        this.fromCopy = true
        this.starsUnsure = true
        this.emit({ type: 'snapshot' })
      }
      return saved
    } catch {
      return null
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  /** One change: a copy that is wanted is set back, and 200 changes want one. */
  private noteChange(): void {
    this.opsSinceSave += 1
    if (this.saveWanted) this.armSaveTimer()
    if (this.opsSinceSave >= SAVE_AFTER_OPS) this.markSaveWanted()
  }

  private markSaveWanted(): void {
    if (this.destroyed) return
    if (!this.saveWanted) {
      this.saveWanted = true
      this.saveDueBy = Date.now() + SAVE_LATEST_MS
    }
    this.armSaveTimer()
  }

  private armSaveTimer(): void {
    if (this.destroyed || !this.saveWanted) return
    if (this.saveTimer) clearTimeout(this.saveTimer)
    const now = Date.now()
    const at = Math.max(Math.min(now + SAVE_QUIET_MS, this.saveDueBy), this.lastSaveAt + SAVE_GAP_MS)
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null
      this.writeSavedTreeNow()
    }, Math.max(0, at - now))
  }

  private writeSavedTreeNow(): void {
    if (this.destroyed || !this.saveWanted) return
    if (!this.treeComplete || !this.userSeqMode || this.queue.size !== 0) return
    const scope = getOfflineCacheScope()
    const userSeq = this.lastUserSeq
    const seqId = this.lastSeq
    const nodes: SyncNode[] = []
    let ok = true
    for (const node of this.tree.values()) {
      if (node.is_trashed) continue
      if (nodes.length >= SAVE_MOST_NODES || !isSealedName(node.name_encrypted)) {
        ok = false
        break
      }
      nodes.push(node)
    }
    this.saveWanted = false
    this.opsSinceSave = 0
    this.lastSaveAt = Date.now()
    if (!ok) {
      void clearSavedTree()
      return
    }
    void saveTree({ nodes, userSeq, seqId, fullAt: this.fullAt }, scope)
  }

  /** Once a day, 30 s after the stream opens and the tab is in sight, one quiet read of the whole list. */
  private armDailyResync(ms: number = DAILY_AFTER_OPEN_MS): void {
    if (this.destroyed || this.dailyTimer) return
    this.dailyTimer = setTimeout(() => {
      this.dailyTimer = null
      this.runDailyResync()
    }, Math.min(ms, DAY_MS))
  }

  private runDailyResync(): void {
    if (this.destroyed) return
    // A full read that is younger than a day plans the next one when it is due; it is not dropped.
    const wait = this.fullAt + DAY_MS - Date.now()
    if (wait > 0) {
      this.armDailyResync(wait)
      return
    }
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      this.armDailyResync(DAILY_RETRY_HIDDEN_MS)
      return
    }
    // The token call names the account of the key: the list is read only when it is still the signed-in one.
    void this.transport.streamToken()
      .then(() => (this.destroyed ? undefined : this.resyncSnapshot(true)))
      .catch(() => {})
      .finally(() => {
        if (this.destroyed) return
        // A quiet read sets fullAt: the next one is planned a day later.
        const next = this.fullAt + DAY_MS - Date.now()
        this.armDailyResync(next > 0 ? next : DAY_MS)
      })
  }
}

// The public surface of the sync module: the client, its stream-frame
// classifier, and the pending-op predicates the tests rely on.
export { SyncQueue, hasRecordedPosition, pendingCoveredBy } from './sync/queue'
export type { PendingOp } from './sync/queue'
export { SyncTransport } from './sync/transport'
export { SyncBackoff, RECONNECT_BACKOFF, GAP_FILL_BACKOFF, COVERAGE_RESYNC_BACKOFF } from './sync/backoff'
export type { BackoffPolicy } from './sync/backoff'
export { classifyStreamFrame } from './sync/protocol'
export type { StreamFrame } from './sync/protocol'
