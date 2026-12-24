// Where the sealed keys stand: the entry in IndexedDB and, in localStorage, the bytes that open it. The two always change together.
export interface KeyEntry {
  id: 'keys'
  sealed: Uint8Array
  userId: string
  createdAt: number
  lastActivityAt: number
}

const STORE = 'keys'

export function ls(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

/** `generation` counts in this tab: a write that began before it changed does not land. */
export function createKeyDb(DB: string, SEAL: string, generation: () => number) {
  let dbPromise: Promise<IDBDatabase | null> | null = null

  function openDb(): Promise<IDBDatabase | null> {
    if (dbPromise) return dbPromise
    dbPromise = new Promise((resolve) => {
      if (typeof indexedDB === 'undefined') {
        resolve(null)
        return
      }
      let req: IDBOpenDBRequest
      try {
        req = indexedDB.open(DB, 1)
      } catch {
        resolve(null)
        return
      }
      req.onupgradeneeded = () => {
        const db = req.result
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'id' })
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => resolve(null)
      req.onblocked = () => resolve(null)
    })
    return dbPromise
  }

  /** The entry and the bytes that open it, read in one transaction. */
  async function getPair(): Promise<{ entry: KeyEntry | null; hex: string | null }> {
    const none = { entry: null, hex: null }
    const db = await openDb()
    if (!db) return none
    return new Promise((resolve) => {
      try {
        const req = db.transaction(STORE, 'readonly').objectStore(STORE).get('keys')
        req.onsuccess = () => {
          const v = req.result as KeyEntry | undefined
          let hex: string | null = null
          try {
            hex = ls()?.getItem(SEAL) ?? null
          } catch {
            hex = null
          }
          resolve({ entry: v && typeof v === 'object' ? v : null, hex })
        }
        req.onerror = () => resolve(none)
      } catch {
        resolve(none)
      }
    })
  }

  /** The entry and its bytes go in together, inside one transaction: two tabs that save at once leave one whole pair. */
  async function putPair(entry: KeyEntry, sealHex: string, gen: number): Promise<boolean> {
    const db = await openDb()
    if (!db) return false
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE, 'readwrite')
        const req = tx.objectStore(STORE).put(entry)
        req.onsuccess = () => {
          try {
            const l = ls()
            if (!l || gen !== generation()) tx.abort()
            else l.setItem(SEAL, sealHex)
          } catch {
            tx.abort()
          }
        }
        tx.oncomplete = () => resolve(true)
        tx.onerror = () => resolve(false)
        tx.onabort = () => resolve(false)
      } catch {
        resolve(false)
      }
    })
  }

  /** Moves the time of last use forward in one transaction, so that it never puts an older entry back. */
  async function moveForward(now: number, stayMs: number, gen: number): Promise<boolean> {
    const db = await openDb()
    if (!db) return false
    return new Promise((resolve) => {
      let moved = false
      try {
        const tx = db.transaction(STORE, 'readwrite')
        const store = tx.objectStore(STORE)
        const req = store.get('keys')
        req.onsuccess = () => {
          const entry = req.result as KeyEntry | undefined
          if (!entry || gen !== generation() || now - entry.lastActivityAt >= stayMs) return
          store.put({ ...entry, lastActivityAt: now })
          moved = true
        }
        tx.oncomplete = () => resolve(moved)
        tx.onerror = () => resolve(false)
        tx.onabort = () => resolve(false)
      } catch {
        resolve(false)
      }
    })
  }

  async function deleteEntry(): Promise<void> {
    const db = await openDb()
    if (!db) return
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE, 'readwrite')
        tx.objectStore(STORE).delete('keys')
        tx.oncomplete = () => resolve()
        tx.onerror = () => resolve()
        tx.onabort = () => resolve()
      } catch {
        resolve()
      }
    })
  }

  return { getPair, putPair, moveForward, deleteEntry }
}
