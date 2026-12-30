// ─── Sync context ───────────────────────────────────
// Provides the in-memory file tree + op submission to React components.
// The underlying SyncClient owns the SSE connection and pending-ops queue;
// this context is a thin React adapter that re-renders subscribers on
// every tree-affecting event.

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { ReactNode } from 'react'
import { SyncClient, type ConnectionStatus, type OwnChange } from './sync-client'
import type { SyncNode } from './api'
import { useAuth } from './auth-context'
import { useKeys } from './key-context'

interface SyncContextValue {
  /** Connection state — `connected` once SSE handshake succeeds. */
  status: ConnectionStatus
  /** True before the initial snapshot/catch-up resolves. */
  loading: boolean
  /** Last error from the engine (snapshot fetch, stream open, op submit). */
  error: Error | null
  /** True when sync is actively backing the UI (snapshot loaded). */
  ready: boolean
  /**
   * True once the underlying SyncClient has full tree coverage: a snapshot
   * merged and the op stream has been contiguous since (task 1700). While
   * false, an empty `children()` result is NOT evidence of an empty vault.
   */
  treeComplete: boolean
  /**
   * Monotonic counter bumped on every op-induced tree mutation. Include in
   * effect deps to re-derive UI state when the tree changes.
   */
  treeVersion: number
  /** All nodes belonging to a folder. */
  children: (parentId: string | null | undefined) => SyncNode[]
  /** Look up a single node by id. */
  getNode: (id: string) => SyncNode | undefined
  /** All nodes — useful for search indexing. */
  allNodes: () => SyncNode[]
  /**
   * Mirror an authoritative star state (the `PATCH /files/:id/star` response)
   * into the tree, so a later tree-driven re-derive keeps it (task 1577).
   */
  setNodeStarred: (id: string, isStarred: boolean) => void
  /**
   * A mark taken before a request goes out: own changes at or before it are
   * written into the tree at once, ones the stream already superseded are not.
   */
  mark: () => number
  /** Write changes the server says it has done into the tree at once. */
  applyOwn: (changes: readonly OwnChange[], mark: number) => void
  /** Submit a local op (optimistic apply + POST). */
  submitOp: (
    opType: string,
    payload: Record<string, unknown>,
  ) => Promise<{ accepted: boolean; reason?: string }>
}

/** Changes from the stream redraw the list at most once per this many ms. */
const STREAM_REDRAW_MS = 250

const SyncContext = createContext<SyncContextValue | null>(null)

export function SyncProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth()
  const { isUnlocked } = useKeys()
  // The list is the whole account, and nothing can read it without the key: it
  // loads for an open vault only, never behind the sign-in or the 12 words. By
  // account id, not by the user object: that one is new after every refresh.
  const openVaultOf = isUnlocked ? (user?.user_id ?? null) : null
  const clientRef = useRef<SyncClient | null>(null)
  const [treeVersion, setTreeVersion] = useState(0)
  const [status, setStatus] = useState<ConnectionStatus>('idle')
  const [loading, setLoading] = useState(true)
  const [ready, setReady] = useState(false)
  const [treeComplete, setTreeComplete] = useState(false)
  const [error, setError] = useState<Error | null>(null)

  useEffect(() => {
    if (!openVaultOf) {
      // Signed out or locked — tear down any active client.
      clientRef.current?.stop()
      clientRef.current = null
      setStatus('idle')
      setLoading(true)
      setReady(false)
      setTreeComplete(false)
      return
    }

    const client = new SyncClient()
    clientRef.current = client
    setLoading(true)
    setReady(false)
    setTreeComplete(false)
    setError(null)

    // A burst of changes from elsewhere is drawn once per STREAM_REDRAW_MS;
    // what this person does is drawn at once.
    let lastRaise = -Infinity
    let raiseTimer: ReturnType<typeof setTimeout> | null = null
    const raiseNow = () => {
      if (raiseTimer) {
        clearTimeout(raiseTimer)
        raiseTimer = null
      }
      lastRaise = performance.now()
      setTreeVersion((n) => n + 1)
    }
    const raiseForStream = () => {
      if (raiseTimer) return
      const wait = lastRaise + STREAM_REDRAW_MS - performance.now()
      if (wait <= 0) raiseNow()
      else raiseTimer = setTimeout(raiseNow, wait)
    }

    const unsubscribe = client.subscribe((event) => {
      if (event.type === 'status' && event.status) {
        setStatus(event.status)
      } else if (event.type === 'snapshot') {
        setReady(true)
        setLoading(false)
        setError(null)
        raiseNow()
      } else if (event.type === 'coverage') {
        setTreeComplete(!!event.complete)
      } else if (event.type === 'op' && event.op) {
        raiseForStream()
      } else if (event.type === 'op' || event.type === 'tree') {
        raiseNow()
      } else if (event.type === 'error' && event.error) {
        setError(event.error)
      }
    })

    client
      .start()
      .then(() => {
        if (clientRef.current !== client) return
        // Snapshot/catch-up complete — for catch-up the snapshot event
        // doesn't fire, so flip ready here too.
        setReady(true)
        setTreeComplete(client.isCoverageComplete())
        setLoading(false)
      })
      .catch((err) => {
        if (clientRef.current !== client) return
        // The first list load failed: the app falls back to legacy listing
        // while the client keeps trying. Its 'snapshot' event clears this.
        setError(err instanceof Error ? err : new Error(String(err)))
        setLoading(false)
      })

    return () => {
      unsubscribe()
      if (raiseTimer) clearTimeout(raiseTimer)
      client.stop()
      clientRef.current = null
    }
  }, [openVaultOf])

  const children_ = useCallback(
    (parentId: string | null | undefined): SyncNode[] => {
      return clientRef.current?.getChildren(parentId) ?? []
    },
    [],
  )

  const getNode = useCallback((id: string): SyncNode | undefined => {
    return clientRef.current?.getNode(id)
  }, [])

  const allNodes = useCallback((): SyncNode[] => {
    return clientRef.current?.getAllNodes() ?? []
  }, [])

  const setNodeStarred = useCallback((id: string, isStarred: boolean): void => {
    clientRef.current?.setNodeStarred(id, isStarred)
  }, [])

  const mark = useCallback((): number => {
    return clientRef.current?.mark() ?? 0
  }, [])

  const applyOwn = useCallback((changes: readonly OwnChange[], at: number): void => {
    clientRef.current?.applyOwn(changes, at)
  }, [])

  const submitOp = useCallback(
    async (
      opType: string,
      payload: Record<string, unknown>,
    ): Promise<{ accepted: boolean; reason?: string }> => {
      if (!clientRef.current) {
        return { accepted: false, reason: 'sync_not_started' }
      }
      return clientRef.current.submitOp(opType, payload)
    },
    [],
  )

  const value = useMemo<SyncContextValue>(
    () => ({
      status,
      loading,
      error,
      ready,
      treeComplete,
      treeVersion,
      children: children_,
      getNode,
      allNodes,
      setNodeStarred,
      mark,
      applyOwn,
      submitOp,
    }),
    [status, loading, error, ready, treeComplete, treeVersion, children_, getNode, allNodes, setNodeStarred, mark, applyOwn, submitOp],
  )

  return <SyncContext.Provider value={value}>{children}</SyncContext.Provider>
}

/** The sync context, or null outside a SyncProvider (components shared by pages with and without one). */
export function useOptionalSync(): SyncContextValue | null {
  return useContext(SyncContext)
}

export function useSync(): SyncContextValue {
  const ctx = useContext(SyncContext)
  if (!ctx) {
    throw new Error('useSync must be used within a SyncProvider')
  }
  return ctx
}

/** Optional variant — returns null when no provider is mounted. */
export function useSyncOptional(): SyncContextValue | null {
  return useContext(SyncContext)
}
