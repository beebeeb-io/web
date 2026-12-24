// The keys of the app in this browser: the open holder in this tab, and the sealed copy in IndexedDB with the 32 random bytes that open it
// in localStorage. The 0-minute choice stores nothing and removes what stood there.
import type { AccountCore, CoreProductKeys } from '../core'
import type { ProductKeyNeed } from '../product'
import { AccountLockedError, type AccountKeys, type StayUnlocked } from '../types'
import type { KeyHolder, StoredKeyHolder } from './inner'
import { createKeyDb, ls, type KeyEntry } from './key-db'
export type { StoredKeyHolder } from './inner'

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
  /** Another tab took the keys away: a write that is under way here does not land, and one that just landed goes. */
  invalidate(): void
}

const STAY_VALUES: readonly StayUnlocked[] = [0, 15, 30, 60]
const MINUTE = 60_000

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
  let generation = 0
  let timer: ReturnType<typeof setTimeout> | null = null
  let lastTouch = 0
  let savedAt = 0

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

  const db = createKeyDb(DB, SEAL, () => generation)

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
    savedAt = 0
    try {
      ls()?.removeItem(SEAL)
    } catch {
      // storage blocked: nothing was kept
    }
    await db.deleteEntry()
  }

  async function checkExpired(): Promise<void> {
    const stay = readStay()
    if (stay === 0) {
      await clear()
      return
    }
    const { entry } = await db.getPair()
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
    const put = await db.putPair(entry, sealHex, gen)
    if (!put || gen !== generation) {
      await clear()
      return
    }
    savedAt = now
    lastTouch = now
    const finalStay = readStay()
    if (finalStay === 0) {
      await clear()
      return
    }
    armTimer(finalStay * MINUTE)
  }

  async function restore(core: AccountCore, slug: string, userId: string, withDrive: boolean): Promise<StoredKeyHolder | null> {
    const stay = readStay()
    if (stay === 0) {
      await clear()
      return null
    }
    const gen = generation
    let again = false
    for (;;) {
      const { entry, hex } = await db.getPair()
      if (!entry || !hex || !/^[0-9a-f]{64}$/.test(hex) || entry.userId !== userId || gen !== generation) return null
      const stayMs = stay * MINUTE
      const elapsed = Date.now() - entry.lastActivityAt
      if (elapsed >= stayMs) break
      const sealKey = fromHex(hex)
      let sealed: Uint8Array | null = null
      try {
        sealed = new Uint8Array(entry.sealed)
        const keys = core.WasmProductKeys.open(sealed, sealKey, slug, userId)
        lastTouch = entry.lastActivityAt
        armTimer(stayMs - elapsed)
        return createKeyHolder(keys, userId, withDrive)
      } catch {
        // Another tab may be saving at this moment: look once more.
        if (again) break
        again = true
      } finally {
        sealed?.fill(0)
        sealKey.fill(0)
      }
      await new Promise((resolve) => setTimeout(resolve, 150))
    }
    await clear()
    return null
  }

  function touch(): void {
    const stay = readStay()
    if (stay === 0) return
    const now = Date.now()
    if (now - lastTouch < MINUTE) return
    lastTouch = now
    const gen = generation
    void (async () => {
      if (!(await db.moveForward(now, stay * MINUTE, gen)) || gen !== generation) return
      const current = readStay()
      if (current === 0) {
        await clear()
        return
      }
      armTimer(current * MINUTE)
    })()
  }

  function invalidate(): void {
    generation += 1
    disarm()
    lastTouch = 0
    if (Date.now() - savedAt < 5_000) void clear()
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
    invalidate,
  }
}

/** `account.keys`, over the holder that is open at that moment. */
export const accountKeys = (need: ProductKeyNeed, open: () => KeyHolder): AccountKeys => ({
  productKey: () => open().productKey(),
  recordsKey: () => open().recordsKey(),
  async withDriveKey<T>(use: (key: Uint8Array) => Promise<T>): Promise<T> {
    if (need !== 'own-and-drive') throw new AccountLockedError('drive')
    const key = open().driveKey()
    try {
      return await use(key)
    } finally {
      key.fill(0)
    }
  },
})
