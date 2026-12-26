// ─── Search index context (B4, task 0871) ─────────────────────────────────
//
// ONE owned core-backed `CoreSearchIndex` for the whole app, exposed via React
// context so the command palette, the /search page, and the drive surfaces all
// query the SAME index instead of each fetching + decrypting their own copy
// (the pre-B4 three-load-site shape). The index lives on core's unified sharded
// primitive (`search-index-core.ts`); all crypto runs in core.
//
// DATA-COMPAT (A+B+D, blueprint §3): the search index is a derived cache, fully
// rebuildable on-device, so there is NO data loss. On first post-migration
// unlock the shard manifest is empty for every existing user; we:
//   (A) REBUILD shards from the live decrypted file tree (driven by
//       `reconcileFromTree`, called from drive-layout once the tree settles),
//   (B) keep the legacy `/api/v1/index` blob readable as a seed/fallback, and
//   (D) answer queries from that OLD blob WHILE the rebuild runs, so there is no
//       visible empty-search window. Queries flip to shard-backed once the core
//       index is populated (`shardReady`).

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { useKeys } from './key-context'
import type { SyncNode } from '@beebeeb/shared'
import { clearNameCache, nameCacheEpoch } from './name-cache'
import { CoreSearchIndex } from './search-index-core'
import {
  applyIndexDiff,
  createRemoveCoalescer,
  planIndexDiff,
  type IndexNameCacheEntry,
  type RemoveCoalescer,
} from './search-index-diff'
// Legacy blob path — retained ONLY for the rebuild-window fallback/seed (B/D).
import {
  fetchIndex,
  searchIndex as scoreLegacyIndex,
  type SearchIndex as LegacyIndex,
} from './search-index'

/** Window that batches cross-client delete/trash unindex events (review S3). */
const UNINDEX_COALESCE_MS = 1500

/** Plaintext names by node id (decrypt + cache lives in the caller); a node it cannot read now is left out. */
export type NodeNamesResolver = (nodes: SyncNode[]) => Promise<Map<string, string>>

/**
 * The legacy `SearchIndexEntry` shape. Kept so drive.tsx's `indexFile` /
 * `reindexFields` call sites compile unchanged — the core index only consumes
 * `name`, the rest of the metadata now comes from the live sync tree at query
 * time (it is no longer stored in the index).
 */
export interface SearchIndexEntry {
  name: string
  path: string
  type: string
  size: number
  parent: string | null
  starred: boolean
  created: string
  modified: string
  tags: string[]
}

export interface SearchIndexContextValue {
  /** Add or update a file in the search index (only `entry.name` is used). */
  indexFile: (fileId: string, entry: SearchIndexEntry) => Promise<void>
  /** Patch an indexed entry's name (rename); move/path changes are no-ops now. */
  reindexFields: (fileId: string, fields: Partial<SearchIndexEntry>) => Promise<void>
  /** Remove a file from the index. */
  unindexFile: (fileId: string) => Promise<void>
  /** Remove multiple files in one pass. */
  unindexFiles: (fileIds: string[]) => Promise<void>
  /** Backfill from the full vault tree; ALSO the rebuild-on-empty entry point. */
  reconcileFromTree: (nodes: SyncNode[], resolveName: NodeNamesResolver) => Promise<void>
  /**
   * Query the index → matching file_ids. Uses the shard-backed core index once
   * ready; falls back to the legacy blob during the first-unlock rebuild window
   * (so there is no empty-search gap). Returns `[]` when nothing is loaded yet.
   */
  query: (term: string) => Promise<string[]>
  /**
   * `true` once the core shard index is populated (queries are shard-backed).
   * `false` during the initial rebuild window (queries fall back to the blob).
   * Surfaces can subscribe to this to re-run an active query when it flips.
   */
  shardReady: boolean
  /** Monotonic tick bumped on any index mutation/rebuild — surfaces re-query. */
  version: number
}

const SearchIndexContext = createContext<SearchIndexContextValue | null>(null)

export function SearchIndexProvider({ children }: { children: ReactNode }) {
  const value = useProvideSearchIndex()
  return <SearchIndexContext.Provider value={value}>{children}</SearchIndexContext.Provider>
}

function useProvideSearchIndex(): SearchIndexContextValue {
  const { isUnlocked, getMasterKey } = useKeys()

  // The single owned core index for the session.
  const indexRef = useRef<CoreSearchIndex | null>(null)
  // A short-lived promise so concurrent callers (mutation racing the unlock
  // load) all await the SAME index init instead of building several.
  const initRef = useRef<Promise<CoreSearchIndex | null> | null>(null)
  // Legacy blob fallback for the rebuild window (D).
  const fallbackRef = useRef<LegacyIndex | null>(null)
  // True once we've REBUILT/loaded a populated core index → flip queries to core.
  const [shardReady, setShardReady] = useState(false)
  const shardReadyRef = useRef(false)
  const setReady = useCallback((v: boolean) => {
    shardReadyRef.current = v
    setShardReady(v)
  }, [])
  // Bumped on every mutation so query surfaces re-run their active query.
  const [version, setVersion] = useState(0)
  const bump = useCallback(() => setVersion((v) => v + 1), [])
  // True while a from-scratch rebuild is in flight (so a second reconcile pass
  // doesn't kick off a duplicate rebuild while the first is uploading).
  const rebuildingRef = useRef(false)
  // Ids whose prune arrived before the index was ready — flushed once it loads.
  const pendingPrunesRef = useRef<Set<string>>(new Set())
  /**
   * Task 1700 name cache: last resolved plaintext name per id, alongside the
   * ciphertext it was decrypted from. An unchanged ciphertext means the name
   * is unchanged — no decrypt, no upsert, no dirty bucket, no shard PUT.
   */
  const nameCacheRef = useRef<Map<string, IndexNameCacheEntry>>(new Map())
  /** Rows whose name did not open in a whole pass, by the text that did not open: these are tried once per pass. */
  const unreadRef = useRef<Map<string, string>>(new Map())
  /** Ids written to the index this session — the prune set for the diff. */
  const indexedIdsRef = useRef<Set<string>>(new Set())
  /** The vault session (`nameCacheEpoch`) the index in `indexRef` was loaded in. */
  const indexEpochRef = useRef(-1)
  /**
   * Single-flight queue: reconcile passes serialize; a pass requested while
   * one is running queues behind it instead of interleaving (task 1700).
   */
  const reconcileQueueRef = useRef<Promise<void>>(Promise.resolve())
  /**
   * Bounded retry after a failed shard push (PR #130 review): the diff stays
   * dirty and is retried without waiting for an unrelated mutation.
   */
  const reconcileRetryRef = useRef<{
    timer: ReturnType<typeof setTimeout> | null
    attempts: number
  }>({ timer: null, attempts: 0 })

  // ── Coalesced unindex queue (review S3) ───────────────────────────────────
  // Foreign delete/trash WS events previously ran remove+pushBuckets per
  // event; batch them into one window so a bulk delete storm pushes once.
  const flushRemovesRef = useRef<(ids: string[]) => void>(() => {})
  const removeCoalescerRef = useRef<RemoveCoalescer | null>(null)
  if (!removeCoalescerRef.current) {
    removeCoalescerRef.current = createRemoveCoalescer({
      windowMs: UNINDEX_COALESCE_MS,
      onFlush: (ids) => flushRemovesRef.current(ids),
    })
  }
  const removeCoalescer = removeCoalescerRef.current

  const flushQueuedRemoves = useCallback(
    async (ids: string[]) => {
      if (!isUnlocked || ids.length === 0) return
      let masterKey: Uint8Array
      try {
        masterKey = getMasterKey()
      } catch {
        return
      }
      const idx = indexRef.current
      if (!idx) {
        for (const id of ids) pendingPrunesRef.current.add(id)
        return
      }
      const { dirtyCount, pushed } = await applyIndexDiff(idx, masterKey, { upserts: [], prunes: ids })
      if (!pushed) {
        // Keep the ids queued for a retry in a later window (PR #130 review).
        for (const id of ids) removeCoalescer.add(id)
        return
      }
      for (const id of ids) {
        indexedIdsRef.current.delete(id)
        nameCacheRef.current.delete(id)
      }
      if (dirtyCount > 0) bump()
    },
    [isUnlocked, getMasterKey, bump, removeCoalescer],
  )

  useEffect(() => {
    flushRemovesRef.current = (ids) => { void flushQueuedRemoves(ids) }
  }, [flushQueuedRemoves])

  useEffect(() => () => removeCoalescer.cancel(), [removeCoalescer])

  useEffect(() => () => {
    if (reconcileRetryRef.current.timer) clearTimeout(reconcileRetryRef.current.timer)
  }, [])

  // ── Unlock / lock lifecycle ──────────────────────────────────────────────
  useEffect(() => {
    const forgetIndex = () => {
      // Free the worker-side WASM instance and reset everything.
      const idx = indexRef.current
      indexRef.current = null
      initRef.current = null
      fallbackRef.current = null
      pendingPrunesRef.current.clear()
      rebuildingRef.current = false
      nameCacheRef.current.clear()
      unreadRef.current.clear()
      clearNameCache()
      indexedIdsRef.current.clear()
      reconcileQueueRef.current = Promise.resolve()
      if (reconcileRetryRef.current.timer) clearTimeout(reconcileRetryRef.current.timer)
      reconcileRetryRef.current = { timer: null, attempts: 0 }
      removeCoalescer.cancel()
      setReady(false)
      if (idx) void idx.dispose()
    }
    if (!isUnlocked) {
      forgetIndex()
      return
    }
    if (indexRef.current) {
      // Same vault session: a new `getMasterKey` (the profile was read again) is no reason to load the index again.
      if (indexEpochRef.current === nameCacheEpoch()) return
      forgetIndex()
    }
    // After forgetIndex(), which begins a new epoch.
    indexEpochRef.current = nameCacheEpoch()

    let cancelled = false
    async function load() {
      let masterKey: Uint8Array
      try {
        masterKey = getMasterKey()
      } catch {
        return
      }
      try {
        // Reconstruct from the server's shards. Empty manifest → empty index +
        // the rebuild signal (reconcileFromTree will populate it).
        const { index, manifest } = await CoreSearchIndex.fromShards(masterKey)
        if (cancelled) {
          void index.dispose()
          return
        }
        indexRef.current = index
        if (manifest.length > 0) {
          // Existing user already on shards (a returning device) → query core.
          setReady(true)
          flushPendingPrunes(masterKey)
          bump()
        } else {
          // First unlock after migration: shards empty. Seed the legacy blob as
          // the fallback so queries answer during the upcoming rebuild (D).
          setReady(false)
          const legacy = await fetchIndex(masterKey).catch(() => null)
          // Not `cancelled`: a new `getMasterKey` in the same vault session keeps this index, and so its fallback.
          if (indexRef.current !== index) return
          fallbackRef.current = legacy
          bump()
        }
      } catch {
        // Shard load failed (network/decrypt). Fall back to the legacy blob so
        // search still works; reconcileFromTree will later build core shards.
        if (cancelled) return
        const legacy = await fetchIndex(masterKey).catch(() => null)
        const empty = await CoreSearchIndex.empty().catch(() => null)
        if (cancelled) {
          void empty?.dispose()
          return
        }
        fallbackRef.current = legacy
        indexRef.current = empty
        setReady(false)
        bump()
      }
    }

    function flushPendingPrunes(masterKey: Uint8Array) {
      const pending = pendingPrunesRef.current
      const idx = indexRef.current
      if (pending.size === 0 || !idx) return
      const ids = [...pending]
      pending.clear()
      void (async () => {
        const { dirtyCount, pushed } = await applyIndexDiff(idx, masterKey, {
          upserts: [],
          prunes: ids,
        })
        if (!pushed) {
          // Keep the ids pending so a later flush/reconcile removes them
          // (PR #130 review: do not mark failed pushes as reconciled).
          for (const id of ids) pendingPrunesRef.current.add(id)
          return
        }
        for (const id of ids) {
          indexedIdsRef.current.delete(id)
          nameCacheRef.current.delete(id)
        }
        if (dirtyCount > 0) bump()
      })()
    }

    // Whoever needs the index meanwhile waits for this load (ensureIndex) and makes no second one beside it.
    const loading = load().then(() => indexRef.current)
    initRef.current = loading
    void loading.then(() => { if (initRef.current === loading) initRef.current = null })
    return () => {
      cancelled = true
    }
  }, [isUnlocked, getMasterKey, bump, setReady, removeCoalescer])

  /** Ensure an index exists (lazily create an empty one if the load hasn't run). */
  const ensureIndex = useCallback(async (): Promise<CoreSearchIndex | null> => {
    if (indexRef.current) return indexRef.current
    if (initRef.current) return initRef.current
    const epoch = nameCacheEpoch()
    const init = (async () => {
      try {
        const idx = await CoreSearchIndex.empty()
        if (nameCacheEpoch() !== epoch) {
          void idx.dispose()
          return null
        }
        indexRef.current = idx
        return idx
      } catch {
        return null
      } finally {
        if (nameCacheEpoch() === epoch) initRef.current = null
      }
    })()
    initRef.current = init
    return init
  }, [])

  // ── Mutations ─────────────────────────────────────────────────────────────
  const indexFile = useCallback(
    async (fileId: string, entry: SearchIndexEntry) => {
      if (!isUnlocked) return
      let masterKey: Uint8Array
      try {
        masterKey = getMasterKey()
      } catch {
        return
      }
      const epoch = nameCacheEpoch()
      const idx = await ensureIndex()
      if (!idx || nameCacheEpoch() !== epoch) return
      const dirty = await idx.upsert(fileId, entry.name)
      try { await idx.pushBuckets(masterKey, dirty) }
      catch { bump(); return }
      if (nameCacheEpoch() !== epoch) return
      indexedIdsRef.current.add(fileId)
      nameCacheRef.current.set(fileId, { cipher: '', name: entry.name })
      bump()
    },
    [isUnlocked, getMasterKey, ensureIndex, bump],
  )

  const reindexFields = useCallback(
    async (fileId: string, fields: Partial<SearchIndexEntry>) => {
      if (!isUnlocked) return
      // The core index only stores names, so only a rename matters here. A
      // move/path-only change is a no-op (the path is derived from the live tree
      // at query time, never stored). Without a new name there is nothing to do.
      if (typeof fields.name !== 'string') return
      let masterKey: Uint8Array
      try {
        masterKey = getMasterKey()
      } catch {
        return
      }
      const epoch = nameCacheEpoch()
      const idx = indexRef.current
      if (!idx) return
      // upsert is insert-or-update; a rename of an indexed id updates in place.
      const dirty = await idx.upsert(fileId, fields.name)
      try { await idx.pushBuckets(masterKey, dirty) }
      catch { bump(); return }
      if (nameCacheEpoch() !== epoch) return
      indexedIdsRef.current.add(fileId)
      nameCacheRef.current.set(fileId, { cipher: '', name: fields.name })
      bump()
    },
    [isUnlocked, getMasterKey, bump],
  )

  const unindexFile = useCallback(
    async (fileId: string) => {
      if (!isUnlocked) return
      const idx = indexRef.current
      if (!idx) {
        // Index still loading — queue so the load's flush drops it.
        pendingPrunesRef.current.add(fileId)
        return
      }
      // Coalesced (review S3): a foreign delete/trash storm flushes as one
      // remove+push, not one per event.
      removeCoalescer.add(fileId)
    },
    [isUnlocked, removeCoalescer],
  )

  const unindexFiles = useCallback(
    async (fileIds: string[]) => {
      if (fileIds.length === 0 || !isUnlocked) return
      let masterKey: Uint8Array
      try {
        masterKey = getMasterKey()
      } catch {
        return
      }
      const idx = indexRef.current
      if (!idx) {
        for (const id of fileIds) pendingPrunesRef.current.add(id)
        return
      }
      const dirty = await idx.apply([], fileIds)
      for (const id of fileIds) {
        indexedIdsRef.current.delete(id)
        nameCacheRef.current.delete(id)
      }
      if (dirty.length === 0) return
      await idx.pushBuckets(masterKey, dirty).catch(() => {})
      bump()
    },
    [isUnlocked, getMasterKey, bump],
  )

  // ── Backfill + rebuild-on-empty (A) + cross-client self-heal ───────────────
  const reconcileFromTree = useCallback(
    (nodes: SyncNode[], resolveName: NodeNamesResolver): Promise<void> => {
      // Single-flight (task 1700): reconcile passes serialize. A treeVersion
      // burst queues at most one follow-up pass behind the running one instead
      // of interleaving decrypts and pushes.
      //
      // A lock begins a new epoch: then nothing this pass read may be indexed,
      // sent or kept, also when it was still waiting behind another pass.
      const epoch = nameCacheEpoch()
      const run = async (): Promise<void> => {
        if (!isUnlocked || nodes.length === 0 || nameCacheEpoch() !== epoch) return
        let masterKey: Uint8Array
        try {
          masterKey = getMasterKey()
        } catch {
          return
        }

        const liveNodes = nodes.filter((n) => !n.is_trashed)
        const byId = new Map<string, SyncNode>(nodes.map((n) => [n.id, n]))

        // Reuse already-decrypted names while a node's ciphertext is unchanged;
        // only new/renamed nodes are decrypted this pass (task 1700).
        const resolvedNames = new Map<string, string>()
        const cache = nameCacheRef.current
        let pending: SyncNode[] = []
        for (const node of liveNodes) {
          const cached = cache.get(node.id)
          if (cached && cached.cipher === node.name_encrypted) {
            resolvedNames.set(node.id, cached.name)
          } else {
            pending.push(node)
          }
        }

        // Resolve fresh names with the warm-up retry passes (the crypto worker
        // / key cache is still warming on a cold rebuild, so a chunk of decrypts
        // transiently fail). Only cache SUCCESSES so a transient failure is
        // re-attempted, never memoized as null.
        const MAX_PASSES = 5
        const unread = unreadRef.current
        for (let pass = 0; pass < MAX_PASSES && pending.length > 0; pass++) {
          if (pass > 0) {
            if (pending.every((node) => unread.get(node.id) === node.name_encrypted)) break
            await new Promise((r) => setTimeout(r, 300 * pass))
          }
          let names = new Map<string, string>()
          try {
            names = await resolveName(pending)
          } catch {
            // Every node of this pass stays pending for the next one.
          }
          if (nameCacheEpoch() !== epoch) return
          const stillPending: SyncNode[] = []
          for (const node of pending) {
            const name = names.get(node.id)
            if (name) resolvedNames.set(node.id, name)
            else stillPending.push(node)
          }
          pending = stillPending
        }
        for (const node of pending) unread.set(node.id, node.name_encrypted)

        const idx = await ensureIndex()
        if (nameCacheEpoch() !== epoch) return
        if (!idx) return

        // ── Rebuild-on-empty (first unlock after migration) ──────────────────
        // If the core index is empty AND we have resolved names, do a full BUILD +
        // push-all-shards once. Guarded so two reconcile passes don't both rebuild.
        const fileCount = await idx.fileCount()
        if (nameCacheEpoch() !== epoch) return
        if (fileCount === 0 && resolvedNames.size > 0 && !shardReadyRef.current) {
          if (rebuildingRef.current) return
          rebuildingRef.current = true
          try {
            const entries = liveNodes
              .map((n) => ({ fileId: n.id, name: resolvedNames.get(n.id) }))
              .filter((e): e is { fileId: string; name: string } => typeof e.name === 'string')
            // Rebuild a fresh index and publish ALL shards.
            const rebuilt = await CoreSearchIndex.buildFrom(entries)
            if (nameCacheEpoch() !== epoch) {
              void rebuilt.dispose()
              return
            }
            const previous = indexRef.current
            indexRef.current = rebuilt
            if (previous && previous !== rebuilt) void previous.dispose()
            await rebuilt.pushAllShards(masterKey).catch(() => {
              /* best-effort: a failed publish self-heals on the next reconcile */
            })
            if (nameCacheEpoch() !== epoch) return
            // The replaced instance contained exactly these entries; reset the
            // session tracking to match it.
            indexedIdsRef.current = new Set(entries.map((e) => e.fileId))
            for (const e of entries) {
              const node = byId.get(e.fileId)
              cache.set(e.fileId, { cipher: node?.name_encrypted ?? '', name: e.name })
            }
            // Shards now populated → queries flip to core; drop the blob fallback.
            fallbackRef.current = null
            setReady(true)
            bump()
            window.dispatchEvent(new Event('beebeeb:search-index-updated'))
          } finally {
            if (nameCacheEpoch() === epoch) rebuildingRef.current = false
          }
          return
        }

        // ── Incremental self-heal (already-populated index) ──────────────────
        // Diff against the cipher-keyed name cache: unchanged nodes perform
        // zero upserts, an unchanged pass performs ZERO putShards (task 1700).
        // The first pass after a load upserts every node; the buckets whose
        // entries were as they are stay unpublished (`searchIndexApply`).
        const plan = planIndexDiff({
          nodes,
          resolved: resolvedNames,
          indexedIds: indexedIdsRef.current,
          cachedNames: cache,
        })
        const { dirtyCount, pushed } = await applyIndexDiff(idx, masterKey, plan)
        if (nameCacheEpoch() !== epoch) return

        if (!pushed) {
          // The push failed: keep indexedIds/name cache dirty so the SAME diff
          // is produced again, and schedule a bounded retry instead of waiting
          // for an unrelated mutation (PR #130 review).
          const retry = reconcileRetryRef.current
          if (!retry.timer) {
            const delay = Math.min(1500 * 2 ** retry.attempts, 10_000)
            retry.attempts += 1
            retry.timer = setTimeout(() => {
              retry.timer = null
              void reconcileFromTree(nodes, resolveName)
            }, delay)
          }
          return
        }
        // Push landed (or nothing to push): reset the retry backoff.
        if (reconcileRetryRef.current.timer) {
          clearTimeout(reconcileRetryRef.current.timer)
          reconcileRetryRef.current.timer = null
        }
        reconcileRetryRef.current.attempts = 0

        for (const u of plan.upserts) indexedIdsRef.current.add(u.id)
        for (const id of plan.prunes) indexedIdsRef.current.delete(id)
        // Refresh the cipher-keyed cache for everything decrypted this pass;
        // pruned ids drop out entirely.
        for (const [id, name] of resolvedNames) {
          const node = byId.get(id)
          if (node) cache.set(id, { cipher: node.name_encrypted, name })
        }
        for (const id of plan.prunes) cache.delete(id)

        // Once we've reconciled with resolved names, the core index is the source
        // of truth → flip to shard-backed and drop the legacy fallback.
        if (!shardReadyRef.current && resolvedNames.size > 0) {
          fallbackRef.current = null
          setReady(true)
        }

        if (dirtyCount === 0) {
          // Nothing changed: no push, no bump, no re-query event.
          return
        }
        bump()
        window.dispatchEvent(new Event('beebeeb:search-index-updated'))
      }

      const next = reconcileQueueRef.current.then(run, run)
      reconcileQueueRef.current = next.catch(() => {})
      return next
    },
    [isUnlocked, getMasterKey, ensureIndex, bump, setReady],
  )

  // ── Query (core when ready, legacy blob fallback during rebuild) ──────────
  const query = useCallback(async (term: string): Promise<string[]> => {
    if (!term.trim()) return []
    const idx = indexRef.current
    if (idx && shardReadyRef.current) {
      try {
        return await idx.query(term)
      } catch {
        return []
      }
    }
    // Fallback: score the legacy blob (D) so there is no empty-search window.
    const fb = fallbackRef.current
    if (fb) {
      return scoreLegacyIndex(fb, term).map((r) => r.id)
    }
    // Last resort: query whatever the core index has even if not flagged ready
    // (e.g. mid-rebuild). Better a partial result than none.
    if (idx) {
      try {
        return await idx.query(term)
      } catch {
        return []
      }
    }
    return []
  }, [])

  return useMemo(() => ({
    indexFile,
    reindexFields,
    unindexFile,
    unindexFiles,
    reconcileFromTree,
    query,
    shardReady,
    version,
  }), [indexFile, reindexFields, unindexFile, unindexFiles, reconcileFromTree, query, shardReady, version])
}

/**
 * Consume the shared search index. Throws if used outside `SearchIndexProvider`
 * — every authenticated surface is wrapped by it in `app.tsx`.
 */
export function useSearchIndex(): SearchIndexContextValue {
  const ctx = useContext(SearchIndexContext)
  if (!ctx) throw new Error('useSearchIndex must be used within a SearchIndexProvider')
  return ctx
}
