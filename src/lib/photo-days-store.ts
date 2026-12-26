// The index of Photos in this browser (IndexedDB): one sealed row per account, so that the page is in the right order
// before the names are read. Core seals it with a key made from the account's key, so it stays at a lock; signing out
// removes it. Without a store (a private window, a full disk) Photos works the same and makes the index at every visit.

import { openPhotoDays, sealPhotoDays, zeroize } from './crypto'
import { getOfflineCacheScope, isCurrentOfflineCacheScope } from './offline-cache'
import { decodeDays, encodeDays, type PhotoDays } from './photo-days'

const DB_NAME = 'beebeeb_photo_days'
const DB_VERSION = 1
const STORE = 'photoDays'

interface PhotoDaysRecord {
  ownerId: string
  sealed: Uint8Array
  savedAt: number
}

function openDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'ownerId' })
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

/** Opens the database for one piece of work and closes it after. */
async function withDB<T>(work: (db: IDBDatabase) => Promise<T>): Promise<T> {
  const db = await openDB()
  try {
    return await work(db)
  } finally {
    db.close()
  }
}

/** `getMasterKey` gives a copy: it is wiped after the one trip it is for. */
async function withKey<T>(getMasterKey: () => Uint8Array, use: (key: Uint8Array) => Promise<T>): Promise<T> {
  const key = getMasterKey()
  try {
    return await use(key)
  } finally {
    zeroize(key)
  }
}

/** The index of the account that is signed in; empty when there is none, or while the vault is locked. */
export async function readPhotoDays(getMasterKey: () => Uint8Array): Promise<PhotoDays> {
  const scope = getOfflineCacheScope()
  if (!isCurrentOfflineCacheScope(scope)) return new Map()
  const ownerId = scope.stamp.userId!
  try {
    const record = await withDB(
      (db) => idbReq(db.transaction(STORE, 'readonly').objectStore(STORE).get(ownerId)) as Promise<PhotoDaysRecord | undefined>,
    )
    if (!record || record.ownerId !== ownerId || !isCurrentOfflineCacheScope(scope)) return new Map()
    const packed = await withKey(getMasterKey, (key) => openPhotoDays(key, ownerId, record.sealed).catch(() => null))
    if (!isCurrentOfflineCacheScope(scope)) return new Map()
    if (packed) return decodeDays(packed)
    // It doesn't open, so it is of no use: it is made again from the names.
    await withDB(async (db) => {
      if (!isCurrentOfflineCacheScope(scope)) return
      await idbReq(db.transaction(STORE, 'readwrite').objectStore(STORE).delete(ownerId))
    })
  } catch {
    // No store in this browser, or a lock in the middle: the names bring the days.
  }
  return new Map()
}

/** Writes the index. Does nothing when the vault was locked or another account signed in since `scope` was taken. */
export async function savePhotoDays(
  getMasterKey: () => Uint8Array,
  days: PhotoDays,
  scope = getOfflineCacheScope(),
): Promise<void> {
  if (!isCurrentOfflineCacheScope(scope)) return
  const ownerId = scope.stamp.userId!
  try {
    const sealed = await withKey(getMasterKey, (key) => sealPhotoDays(key, ownerId, encodeDays(days)))
    if (!isCurrentOfflineCacheScope(scope)) return
    const record: PhotoDaysRecord = { ownerId, sealed, savedAt: Date.now() }
    await withDB(async (db) => {
      if (!isCurrentOfflineCacheScope(scope)) return
      await idbReq(db.transaction(STORE, 'readwrite').objectStore(STORE).put(record))
    })
  } catch {
    // No store in this browser, or it is full: the next visit reads the names again.
  }
}

const SAVE_GAP_MS = 5000
let lastSaveAt = -Infinity
let toSave: { getMasterKey: () => Uint8Array; days: PhotoDays; scope: ReturnType<typeof getOfflineCacheScope> } | null = null

/** Keeps the index for the next visit: at most once per 5 seconds, with the last one given. Leaving the page doesn't stop it. */
export function keepPhotoDays(getMasterKey: () => Uint8Array, days: PhotoDays): void {
  const planned = toSave !== null
  toSave = { getMasterKey, days, scope: getOfflineCacheScope() }
  if (planned) return
  setTimeout(() => {
    const save = toSave
    toSave = null
    lastSaveAt = performance.now()
    if (save) void savePhotoDays(save.getMasterKey, save.days, save.scope)
  }, Math.max(0, lastSaveAt + SAVE_GAP_MS - performance.now()))
}

/** Signing out: nothing of it stays in this browser. */
export async function clearPhotoDays(): Promise<void> {
  try {
    await withDB((db) => idbReq(db.transaction(STORE, 'readwrite').objectStore(STORE).clear()))
  } catch {
    // Storage may be unavailable; it never blocks signing out.
  }
}
