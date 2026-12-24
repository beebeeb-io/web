// The keys of the app in this browser: the open holder in this tab, and the sealed copy in IndexedDB with the 32 random bytes that open it
// in localStorage. The 0-minute choice stores nothing and removes what stood there.
import type { AccountCore, CoreProductKeys } from '../core'
import { AccountLockedError, type StayUnlocked } from '../types'
import type { KeyHolder } from './inner'

/** The open keys of one account in this tab, and how to seal them for the browser. */
export interface StoredKeyHolder extends KeyHolder {
  /** Seals a copy for this browser with 32 random bytes; only while the holder is open. */
  sealForStore(sealKey: Uint8Array): Uint8Array
}

export function createKeyHolder(keys: CoreProductKeys, userId: string, withDrive: boolean): StoredKeyHolder {
  let closed = false
  const live = () => {
    if (closed) throw new AccountLockedError()
  }
  return {
    userId,
    productKey() {
      live()
      return keys.productKey()
    },
    recordsKey() {
      live()
      return keys.recordsKey()
    },
    driveKey() {
      live()
      if (!withDrive) throw new AccountLockedError('drive')
      try {
        return keys.driveKey()
      } catch (e) {
        if (/drive_not_asked/.test(String((e as Error)?.message))) throw new AccountLockedError('drive')
        throw e
      }
    },
    sealForStore(sealKey) {
      live()
      return keys.seal(sealKey)
    },
    close() {
      if (closed) return
      closed = true
      try {
        keys.free()
      } catch {
        // already free
      }
    },
  }
}

interface KeyEntry {
  id: 'keys'
  sealed: Uint8Array
  userId: string
  createdAt: number
  lastActivityAt: number
}

export interface KeyStore {
  readonly stayKeyName: string
  readStay(): StayUnlocked
  writeStay(minutes: StayUnlocked): void
  /** Seals and keeps the open keys. Nothing is kept with 0 minutes. */
  save(holder: StoredKeyHolder, userId: string): Promise<void>
  /** Opens what is kept for this account; null when there is nothing, it is old, or it is for another account. */
  restore(core: AccountCore, slug: string, userId: string, withDrive: boolean): Promise<StoredKeyHolder | null>
  /** Moves the last-use time forward, at most once a minute. */
  touch(): void
  checkExpired(): Promise<void>
  /** Removes the sealed copy and its bytes; bumps the counter against a late write. */
  clear(): Promise<void>
}

const STAY_VALUES: readonly StayUnlocked[] = [0, 15, 30, 60]
const MINUTE = 60_000

function ls(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

function toHex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
}

function fromHex(h: string): Uint8Array {
  const out = new Uint8Array(h.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16)
  return out
}

export function createKeyStore(productId: string): KeyStore {
  const prefix = `bb-account-${productId}-`
  const SEAL = `${prefix}keys-seal`
  const STAY = `${prefix}stay`
  const DB = `bb-account-${productId}`
  const STORE = 'keys'
  let generation = 0
  let timer: ReturnType<typeof setTimeout> | null = null
  let lastTouch = 0
  let dbPromise: Promise<IDBDatabase | null> | null = null

  function readStay(): StayUnlocked {
    let raw: string | null = null
    try {
      raw = ls()?.getItem(STAY) ?? null
    } catch {
      raw = null
    }
    if (raw === null || raw === '') return 30
    const n = Number(raw)
    return STAY_VALUES.find((v) => v === n) ?? 30
  }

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

  async function getEntry(): Promise<KeyEntry | null> {
    const db = await openDb()
    if (!db) return null
    return new Promise((resolve) => {
      try {
        const req = db.transaction(STORE, 'readonly').objectStore(STORE).get('keys')
        req.onsuccess = () => {
          const v = req.result as KeyEntry | undefined
          resolve(v && typeof v === 'object' ? v : null)
        }
        req.onerror = () => resolve(null)
      } catch {
        resolve(null)
      }
    })
  }

  async function putEntry(entry: KeyEntry): Promise<boolean> {
    const db = await openDb()
    if (!db) return false
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE, 'readwrite')
        tx.objectStore(STORE).put(entry)
        tx.oncomplete = () => resolve(true)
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

  function disarm(): void {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  function armTimer(ms: number): void {
    disarm()
    timer = setTimeout(() => {
      timer = null
      void checkExpired()
    }, Math.max(0, ms))
  }

  async function clear(): Promise<void> {
    generation += 1
    disarm()
    lastTouch = 0
    try {
      ls()?.removeItem(SEAL)
    } catch {
      // storage blocked: nothing was kept
    }
    await deleteEntry()
  }

  async function checkExpired(): Promise<void> {
    const stay = readStay()
    if (stay === 0) {
      await clear()
      return
    }
    const entry = await getEntry()
    if (!entry) {
      disarm()
      return
    }
    const elapsed = Date.now() - entry.lastActivityAt
    const stayMs = stay * MINUTE
    if (elapsed >= stayMs) {
      await clear()
      return
    }
    armTimer(stayMs - elapsed)
  }

  async function save(holder: StoredKeyHolder, userId: string): Promise<void> {
    const stay = readStay()
    if (stay === 0) {
      await clear()
      return
    }
    const gen = generation
    const sealKey = crypto.getRandomValues(new Uint8Array(32))
    const sealHex = toHex(sealKey)
    let sealed: Uint8Array
    try {
      sealed = holder.sealForStore(sealKey)
    } catch {
      return
    } finally {
      sealKey.fill(0)
    }
    if (gen !== generation || readStay() === 0) {
      await clear()
      return
    }
    const now = Date.now()
    const entry: KeyEntry = { id: 'keys', sealed, userId, createdAt: now, lastActivityAt: now }
    const put = await putEntry(entry)
    if (!put) return
    if (gen !== generation || readStay() === 0) {
      await clear()
      return
    }
    try {
      ls()?.setItem(SEAL, sealHex)
    } catch {
      await clear()
      return
    }
    if (gen !== generation) {
      await clear()
      return
    }
    lastTouch = now
    armTimer(stay * MINUTE)
  }

  async function restore(core: AccountCore, slug: string, userId: string, withDrive: boolean): Promise<StoredKeyHolder | null> {
    const stay = readStay()
    if (stay === 0) {
      await clear()
      return null
    }
    let hex: string | null = null
    try {
      hex = ls()?.getItem(SEAL) ?? null
    } catch {
      hex = null
    }
    if (!hex || !/^[0-9a-f]{64}$/.test(hex)) return null
    const entry = await getEntry()
    if (!entry) return null
    if (entry.userId !== userId) return null
    const stayMs = stay * MINUTE
    const elapsed = Date.now() - entry.lastActivityAt
    if (elapsed >= stayMs) {
      await clear()
      return null
    }
    let sealed: Uint8Array
    try {
      sealed = entry.sealed instanceof Uint8Array ? new Uint8Array(entry.sealed) : new Uint8Array(entry.sealed as ArrayBuffer)
    } catch {
      await clear()
      return null
    }
    const sealKey = fromHex(hex)
    let keys: CoreProductKeys
    try {
      keys = core.WasmProductKeys.open(sealed, sealKey, slug, userId)
    } catch {
      sealed.fill(0)
      sealKey.fill(0)
      await clear()
      return null
    }
    sealed.fill(0)
    sealKey.fill(0)
    lastTouch = entry.lastActivityAt
    armTimer(stayMs - elapsed)
    return createKeyHolder(keys, userId, withDrive)
  }

  function touch(): void {
    const stay = readStay()
    if (stay === 0) return
    const now = Date.now()
    if (now - lastTouch < MINUTE) return
    lastTouch = now
    const gen = generation
    void (async () => {
      const entry = await getEntry()
      if (!entry || gen !== generation) return
      if (now - entry.lastActivityAt >= stay * MINUTE) return
      const put = await putEntry({ ...entry, lastActivityAt: now })
      if (!put || gen !== generation) return
      armTimer(stay * MINUTE)
    })()
  }

  function writeStay(minutes: StayUnlocked): void {
    try {
      ls()?.setItem(STAY, String(minutes))
    } catch {
      // storage blocked: this tab keeps the choice
    }
    if (minutes === 0) {
      void clear()
      return
    }
    void checkExpired()
  }

  return {
    stayKeyName: STAY,
    readStay,
    writeStay,
    save,
    restore,
    touch,
    checkExpired,
    clear,
  }
}
