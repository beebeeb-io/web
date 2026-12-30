// The account's file tree as the server sent it (IndexedDB `beebeeb_tree`): the rows with their sealed names, one
// account at a time, so Drive is on the screen from this browser's own copy before the server answers. The copy
// stays at a lock and goes at a sign-out, like the rest of the browser's copy. Without a store (a private window, a
// full disk) Drive works as before and reads the whole list every visit.

import { getOfflineCacheScope, isCurrentOfflineCacheScope } from '../offline-cache'
import { isSealedName } from '../sealed-name'
import type { SyncNode } from '../api'

const DB_NAME = 'beebeeb_tree'
const DB_VERSION = 1
const META_STORE = 'meta'
const BLOCK_STORE = 'blocks'
const META_KEY = 'tree'
/** Rows per block: short transactions and no single long task. */
export const SAVED_TREE_BLOCK_SIZE = 2_000

export interface SavedTree {
  nodes: SyncNode[]
  userSeq: number
  seqId: number
  fullAt: number
}

interface MetaRecord {
  key: string
  schema: number
  ownerId: string
  userSeq: number
  seqId: number
  fullAt: number
  savedAt: number
  blocks: number
  count: number
}

interface BlockRecord {
  key: string
  nodes: SyncNode[]
}

function openDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(META_STORE)) db.createObjectStore(META_STORE, { keyPath: 'key' })
      if (!db.objectStoreNames.contains(BLOCK_STORE)) db.createObjectStore(BLOCK_STORE, { keyPath: 'key' })
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

function idbReq<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

function blockKey(index: number): string {
  return String(index).padStart(4, '0')
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve) => {
    let settled = false
    const done = () => {
      if (settled) return
      settled = true
      resolve()
    }
    tx.oncomplete = done
    tx.onabort = done
    tx.onerror = done
  })
}

/** The copy, or null when it is not current or has no use. One readonly transaction over both stores. */
export async function readSavedTree(): Promise<SavedTree | null> {
  const scope = getOfflineCacheScope()
  if (!isCurrentOfflineCacheScope(scope)) return null
  const ownerId = scope.stamp.userId!
  try {
    const db = await openDB()
    try {
      const tx = db.transaction([META_STORE, BLOCK_STORE], 'readonly')
      const metaStore = tx.objectStore(META_STORE)
      const blockStore = tx.objectStore(BLOCK_STORE)
      const meta = (await idbReq(metaStore.get(META_KEY))) as MetaRecord | undefined
      if (!meta || meta.key !== META_KEY || meta.schema !== 1) return null
      if (meta.ownerId !== ownerId) {
        void clearSavedTree()
        return null
      }
      const nodes: SyncNode[] = []
      for (let i = 0; i < meta.blocks; i++) {
        if (!isCurrentOfflineCacheScope(scope)) return null
        const block = (await idbReq(blockStore.get(blockKey(i)))) as BlockRecord | undefined
        if (!block || !Array.isArray(block.nodes)) return null
        for (const node of block.nodes) {
          if (nodes.length >= meta.count) return null
          nodes.push(node)
        }
      }
      if (nodes.length !== meta.count) return null
      if (!isCurrentOfflineCacheScope(scope)) return null
      return { nodes, userSeq: meta.userSeq, seqId: meta.seqId, fullAt: meta.fullAt }
    } finally {
      db.close()
    }
  } catch {
    // No store in this browser, or a lock in the middle: the server brings the list.
    return null
  }
}

/**
 * Writes the copy in ONE readwrite transaction: the old copy stays whole when the tab closes, the disk is full or
 * the vault locks halfway. Does nothing when another tab already saved a newer cursor of the same account.
 */
export async function saveTree(tree: SavedTree, scope = getOfflineCacheScope()): Promise<void> {
  if (!isCurrentOfflineCacheScope(scope)) return
  const ownerId = scope.stamp.userId!
  for (const node of tree.nodes) {
    if (!isSealedName(node.name_encrypted)) return
  }
  try {
    const db = await openDB()
    try {
      if (!isCurrentOfflineCacheScope(scope)) return
      const tx = db.transaction([META_STORE, BLOCK_STORE], 'readwrite')
      const done = txDone(tx)
      let aborted = false
      const abort = () => {
        aborted = true
        try {
          tx.abort()
        } catch {
          // Already finished: nothing to abort.
        }
      }
      try {
        const metaStore = tx.objectStore(META_STORE)
        const blockStore = tx.objectStore(BLOCK_STORE)
        const previous = (await idbReq(metaStore.get(META_KEY))) as MetaRecord | undefined
        if (!isCurrentOfflineCacheScope(scope)) {
          abort()
          await done
          return
        }
        if (previous && previous.ownerId === ownerId && previous.userSeq > tree.userSeq) {
          await done
          return
        }
        await idbReq(blockStore.clear())
        const blocks = Math.ceil(tree.nodes.length / SAVED_TREE_BLOCK_SIZE)
        for (let i = 0; i < blocks; i++) {
          if (!isCurrentOfflineCacheScope(scope)) {
            abort()
            break
          }
          const record: BlockRecord = {
            key: blockKey(i),
            nodes: tree.nodes.slice(i * SAVED_TREE_BLOCK_SIZE, (i + 1) * SAVED_TREE_BLOCK_SIZE),
          }
          await idbReq(blockStore.put(record))
        }
        if (!aborted) {
          if (!isCurrentOfflineCacheScope(scope)) {
            abort()
          } else {
            const meta: MetaRecord = {
              key: META_KEY,
              schema: 1,
              ownerId,
              userSeq: tree.userSeq,
              seqId: tree.seqId,
              fullAt: tree.fullAt,
              savedAt: Date.now(),
              blocks,
              count: tree.nodes.length,
            }
            await idbReq(metaStore.put(meta))
          }
        }
        await done
      } catch {
        abort()
        await done
      }
    } finally {
      db.close()
    }
  } catch {
    // No store in this browser, or it is full: the next visit reads the whole list.
  }
}

/** Signing out, or another account's copy: nothing of it stays in this browser. Never throws. */
export async function clearSavedTree(): Promise<void> {
  try {
    const db = await openDB()
    try {
      const tx = db.transaction([META_STORE, BLOCK_STORE], 'readwrite')
      const done = txDone(tx)
      tx.objectStore(META_STORE).clear()
      tx.objectStore(BLOCK_STORE).clear()
      await done
    } finally {
      db.close()
    }
  } catch {
    // Storage may be unavailable; it never blocks signing out.
  }
}
