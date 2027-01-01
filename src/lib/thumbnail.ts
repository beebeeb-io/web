// Generates, encrypts, uploads, and decrypts file thumbnails.
import { decrypt_thumbnail, encrypt_thumbnail } from 'beebeeb-wasm'
import { getToken, getApiUrl, uploadThumbnail, uploadThumbnailLarge } from './api'
import { forgetVisits } from './last-visit'
import { getOfflineCacheScope, isCurrentOfflineCacheScope } from './offline-cache'
import {
  ensureThumbnailWasm,
  fitWithin,
  thumbnailBudgetFor,
  thumbnailFormatFor,
  thumbnailMime,
  thumbnailPolicyFor,
  type ThumbnailVariant,
} from './thumbnail-policy'

// Stored ciphertext carries no format of its own (the encoder lives outside the
// wire), and the browser is always the `web` platform, so decrypted thumbnails
// keep the WebP type the encoder produces here.
const THUMB_FORMAT = 'image/webp'
const CACHE_NAME = 'beebeeb-thumbnails-encrypted-v3'
const LEGACY_CACHE_NAME = 'beebeeb-thumbnails-v2'
/** With a stored picture: the length the list gave for it, when its own is another. */
const LISTED_BYTES = 'X-Listed-Bytes'
let thumbnailEpoch = 0
const MAX_CACHE_ENTRIES = 10000
const MAX_MEMORY_THUMBS = 300
const MAX_MEMORY_LARGE = 12
/** A large picture that nobody waits for goes on this long: the preview that opens next may want it. */
const LARGE_LINGER_MS = 300

/** The last `limit` that were used, by key; `drop` gets each one that goes. */
class LRU<T> {
  private readonly map = new Map<string, T>()
  constructor(private readonly limit: number, private readonly drop: (value: T) => void = () => {}) {}

  get(key: string): T | undefined {
    const value = this.take(key)
    // Back at the end: the map keeps the order of use.
    if (value !== undefined) this.map.set(key, value)
    return value
  }

  /** Out of here, and not dropped. */
  take(key: string): T | undefined {
    const value = this.map.get(key)
    this.map.delete(key)
    return value
  }

  set(key: string, value: T): void {
    this.map.delete(key)
    this.map.set(key, value)
    for (const [oldest, dropped] of this.map) {
      if (this.map.size <= this.limit) break
      this.map.delete(oldest)
      this.drop(dropped)
    }
  }

  /** Out of here, each one dropped once. */
  deleteWhere(matches: (key: string) => boolean): void {
    for (const [key, value] of [...this.map.entries()]) {
      if (!matches(key)) continue
      this.map.delete(key)
      this.drop(value)
    }
  }

  clear(): void {
    for (const value of this.map.values()) this.drop(value)
    this.map.clear()
  }
}

/** A sealed picture: `length` is its own, `listed` the one the list gave when it was fetched. */
interface Size {
  length: number
  listed?: number
}

/** The list says how long the picture of a file is: another length is another picture. */
const isListed = (size: Size, listed: number | undefined): boolean =>
  listed === undefined || size.length === listed || size.listed === listed

function revoke(url: string): void {
  try { URL.revokeObjectURL(url) } catch { /* noop */ }
}

/** Open small pictures, as object URLs. One that goes is revoked, so that its bytes go too. */
const thumbnailCache = new LRU<Size & { url: string }>(MAX_MEMORY_THUMBS, ({ url }) => revoke(url))
/** Those that a newer picture took the place of: a page may still show them, so they stay until the lock. */
const replacedUrls: string[] = []
const largeCache = new LRU<Blob>(MAX_MEMORY_LARGE)

type Scope = ReturnType<typeof getOfflineCacheScope>
type LargePictureOf = { id: string; size_bytes: number }

const memoryKeyOf = (scope: Scope, fileId: string): string => `${scope.stamp.userId}:${fileId}`
/** Another size is another version of the file, with another picture. */
const largeKeyOf = (scope: Scope, file: LargePictureOf): string => `${memoryKeyOf(scope, file.id)}:${file.size_bytes}`

function replaceOpen(key: string): void {
  const before = thumbnailCache.take(key)
  if (before) replacedUrls.push(before.url)
}

interface Load<T> {
  waiting: number
  end: AbortController
  result: Promise<T | null>
}

/** One request per picture, however many wait for it. It ends when the last one stopped waiting. */
class SharedLoads<T> {
  private readonly loads = new Map<string, Load<T>>()
  constructor(private readonly lingerMs: number) {}

  join(key: string, start: (ended: AbortSignal) => Promise<T | null>, signal?: AbortSignal): Promise<T | null> {
    if (signal?.aborted) return Promise.resolve(null)
    const load = this.loads.get(key) ?? this.begin(key, start)
    load.waiting++
    if (!signal) return load.result
    return new Promise((resolve) => {
      const leave = () => {
        load.waiting--
        resolve(null)
        if (this.lingerMs === 0) this.endUnwanted(key, load)
        else setTimeout(() => this.endUnwanted(key, load), this.lingerMs)
      }
      signal.addEventListener('abort', leave, { once: true })
      void load.result.then((value) => {
        signal.removeEventListener('abort', leave)
        resolve(value)
      })
    })
  }

  clear(): void {
    for (const { end } of this.loads.values()) end.abort()
    this.loads.clear()
  }

  private begin(key: string, start: (ended: AbortSignal) => Promise<T | null>): Load<T> {
    const end = new AbortController()
    const load: Load<T> = { waiting: 0, end, result: start(end.signal).catch(() => null) }
    this.loads.set(key, load)
    void load.result.then(() => this.forget(key, load))
    return load
  }

  private endUnwanted(key: string, load: Load<T>): void {
    if (load.waiting > 0) return
    this.forget(key, load)
    load.end.abort()
  }

  private forget(key: string, load: Load<T>): void {
    if (this.loads.get(key) === load) this.loads.delete(key)
  }
}

const smallLoads = new SharedLoads<string>(0)
const largeLoads = new SharedLoads<Blob>(LARGE_LINGER_MS)

const IMAGE_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/heic',
  'image/heif',
])

export function isImageType(mimeType: string | null | undefined): boolean {
  return !!mimeType && IMAGE_TYPES.has(mimeType)
}

async function encodeVariantFromBitmap(
  bitmap: ImageBitmap,
  variant: ThumbnailVariant,
): Promise<Blob | null> {
  try {
    await ensureThumbnailWasm()
    const policy = thumbnailPolicyFor(variant)
    const mime = thumbnailMime(thumbnailFormatFor(variant, 'web'))

    let best: Blob | null = null
    for (const step of policy.steps) {
      const size = fitWithin(bitmap.width, bitmap.height, step.maxDimension)
      if (!size) return null

      const canvas = new OffscreenCanvas(size.width, size.height)
      const ctx = canvas.getContext('2d')
      if (!ctx) continue

      ctx.drawImage(bitmap, 0, 0, size.width, size.height)
      const blob = await canvas.convertToBlob({ type: mime, quality: step.quality / 100 })
      best = blob
      const verdict = thumbnailBudgetFor(variant, blob.size)
      if (verdict === 'target') return blob
    }
    return best
  } catch {
    return null
  }
}

/**
 * Both pictures of an image file from one decoded bitmap. A failure of one
 * leaves the other; a value of null means that picture could not be made.
 */
export async function generateThumbnails(
  file: File,
): Promise<{ medium: Blob | null; large: Blob | null }> {
  if (!isImageType(file.type)) return { medium: null, large: null }
  let bitmap: ImageBitmap
  try {
    await ensureThumbnailWasm()
    bitmap = await createImageBitmap(file)
  } catch {
    return { medium: null, large: null }
  }
  try {
    const medium = await encodeVariantFromBitmap(bitmap, 'medium')
    const large = await encodeVariantFromBitmap(bitmap, 'large')
    return { medium, large }
  } finally {
    bitmap.close()
  }
}

/**
 * Seal already-encoded thumbnail bytes with core, under the thumbnail subkey of
 * the 32-byte `fileKey`. Wire format: nonce(12) || ciphertext (includes the
 * 16-byte GCM tag), no AAD. Exported (K3) so a KAT test can exercise the
 * real production encrypt path directly instead of reimplementing it.
 */
export async function encryptThumbnailBlob(
  thumbnailBlob: Blob,
  fileKey: Uint8Array,
): Promise<Uint8Array> {
  await ensureThumbnailWasm()
  return encrypt_thumbnail(fileKey, new Uint8Array(await thumbnailBlob.arrayBuffer()))
}

/**
 * Decrypt a thumbnail blob previously produced by `encryptThumbnailBlob`.
 * `encrypted` is the wire format above: nonce(12) || ciphertext. Core tries the
 * thumbnail subkey first and then the raw file key of older thumbnails. Both
 * sizes and the folder link page call this, so they can never drift, and a KAT
 * test can exercise the real production decrypt path directly.
 */
export async function decryptThumbnailBlob(
  encrypted: Uint8Array,
  fileKey: Uint8Array,
): Promise<ArrayBuffer> {
  await ensureThumbnailWasm()
  const plain = decrypt_thumbnail(fileKey, encrypted)
  return plain.buffer.slice(plain.byteOffset, plain.byteOffset + plain.byteLength) as ArrayBuffer
}

export async function encryptAndUploadThumbnail(
  fileId: string,
  thumbnailBlob: Blob,
  fileKey: Uint8Array,
  version?: number,
): Promise<void> {
  const scope = getOfflineCacheScope()
  const encrypted = await encryptThumbnailBlob(thumbnailBlob, fileKey)
  await uploadThumbnail(fileId, new Blob([encrypted.buffer as ArrayBuffer]), version)
  // It takes the place of the picture that this browser has of the file.
  if (!isCurrentOfflineCacheScope(scope)) return
  replaceOpen(memoryKeyOf(scope, fileId))
  void putStored(fileId, encrypted, undefined, scope)
}

export async function encryptAndUploadLargeThumbnail(
  fileId: string,
  thumbnailBlob: Blob,
  fileKey: Uint8Array,
  version?: number,
): Promise<void> {
  const encrypted = await encryptThumbnailBlob(thumbnailBlob, fileKey)
  await uploadThumbnailLarge(fileId, new Blob([encrypted.buffer as ArrayBuffer]), version)
}

/** How long the sealed small picture of a list row is, when the list says it. */
export function listedPictureBytes(file: object): number | undefined {
  return (file as { thumbnail_bytes?: number | null }).thumbnail_bytes || undefined
}

async function downloadPicture(path: string, signal: AbortSignal, cache: RequestCache): Promise<Uint8Array | null> {
  // No header of our own: with one, the browser asks the server for leave first, for every picture again.
  const token = getToken()
  const res = await fetch(`${getApiUrl()}/api/v1/files/${path}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    credentials: 'include',
    signal,
    cache,
  })
  if (!res.ok) return null
  const encrypted = new Uint8Array(await res.arrayBuffer())
  return encrypted.length < 13 ? null : encrypted
}

/** The opened picture; null when the vault was locked or another account signed in since `scope` and `epoch`. */
async function openPicture(encrypted: Uint8Array, fileKey: Uint8Array, scope: Scope, epoch: number): Promise<Blob | null> {
  const plainBytes = await decryptThumbnailBlob(encrypted, fileKey)
  const blob =
    epoch === thumbnailEpoch && isCurrentOfflineCacheScope(scope) ? new Blob([plainBytes], { type: THUMB_FORMAT }) : null
  new Uint8Array(plainBytes).fill(0)
  return blob
}

/** The large picture of a file when this tab still has it open. */
export function openLargePicture(file: LargePictureOf): Blob | undefined {
  const scope = getOfflineCacheScope()
  return isCurrentOfflineCacheScope(scope) ? largeCache.get(largeKeyOf(scope, file)) : undefined
}

export async function fetchAndDecryptLargeThumbnail(
  file: LargePictureOf,
  fileKey: Uint8Array,
  signal?: AbortSignal,
): Promise<Blob | null> {
  const epoch = thumbnailEpoch
  const scope = getOfflineCacheScope()
  const open = openLargePicture(file)
  if (open || !isCurrentOfflineCacheScope(scope)) return open ?? null
  const key = largeKeyOf(scope, file)
  return largeLoads.join(key, async (ended) => {
    // The browser keeps the answer for an hour and a new version has the same address: always ask whether it still holds.
    const encrypted = await downloadPicture(`${file.id}/thumbnail/large`, ended, 'no-cache')
    const blob = encrypted && (await openPicture(encrypted, fileKey, scope, epoch))
    if (blob) largeCache.set(key, blob)
    return blob
  }, signal)
}

async function getStored(fileId: string): Promise<(Size & { data: Uint8Array }) | null> {
  try {
    const resp = await (await caches.open(CACHE_NAME)).match(`/thumb/${fileId}`)
    if (!resp) return null
    const data = new Uint8Array(await resp.arrayBuffer())
    return { data, length: data.length, listed: Number(resp.headers.get(LISTED_BYTES)) || undefined }
  } catch {
    return null
  }
}

/** Counted once per tab: listing 10,000 entries takes longer than fetching a picture. */
let storedCount: Promise<number> | null = null

async function putStored(fileId: string, data: Uint8Array, listed: number | undefined, scope: Scope): Promise<void> {
  try {
    const cache = await caches.open(CACHE_NAME)
    storedCount ??= cache.keys().then((keys) => keys.length)
    if ((await storedCount) >= MAX_CACHE_ENTRIES) {
      const keys = await cache.keys()
      storedCount = Promise.resolve(Math.min(keys.length, MAX_CACHE_ENTRIES - 100))
      await Promise.all(keys.slice(0, Math.max(0, keys.length - MAX_CACHE_ENTRIES + 100)).map((k) => cache.delete(k)))
    }
    if (!isCurrentOfflineCacheScope(scope)) return
    const headers: Record<string, string> = { 'Content-Type': 'application/octet-stream' }
    if (listed !== undefined && listed !== data.length) headers[LISTED_BYTES] = String(listed)
    await cache.put(`/thumb/${fileId}`, new Response(data as Uint8Array<ArrayBuffer>, { headers }))
    storedCount = storedCount.then((count) => count + 1)
  } catch {
    // Cache write is best-effort
    storedCount = null
  }
}

/** The small picture of a file when this tab still has it open, for the first frame. */
export function openThumbnail(fileId: string, listed?: number): string | undefined {
  const scope = getOfflineCacheScope()
  if (!isCurrentOfflineCacheScope(scope)) return undefined
  const open = thumbnailCache.get(memoryKeyOf(scope, fileId))
  return open && isListed(open, listed) ? open.url : undefined
}

/** How often a file's picture was made anew in this tab: a load from before that brings the old one. */
const remade = new Map<string, number>()
const roundOf = (fileId: string): number => remade.get(fileId) ?? 0

/**
 * The address of the small picture. `listed` is the length the list gives for it (`listedPictureBytes`): a picture
 * kept from before a new version is then not used. After `signal` nobody waits for this one any more.
 */
export async function fetchAndDecryptThumbnail(
  fileId: string,
  fileKey: Uint8Array,
  { listed, signal }: { listed?: number; signal?: AbortSignal } = {},
): Promise<string | null> {
  const epoch = thumbnailEpoch
  const scope = getOfflineCacheScope()
  if (!isCurrentOfflineCacheScope(scope)) return null
  const open = openThumbnail(fileId, listed)
  if (open) return open

  const key = memoryKeyOf(scope, fileId)
  const round = roundOf(fileId)
  return smallLoads.join(`${key}:${listed}:${round}`, async (ended) => {
    const stored = await getStored(fileId)
    let data = stored && isListed(stored, listed) ? stored.data : null
    let size: Size | null = stored
    if (!data) {
      // The browser keeps the answer for an hour and a new version has the same address: always ask whether it still holds.
      const fresh = await downloadPicture(`${fileId}/thumbnail`, ended, 'no-cache').catch(() => null)
      if (ended.aborted) return null
      if (fresh) size = { length: fresh.length, listed }
      // Without a connection an older picture is better than none.
      data = fresh ?? stored?.data ?? null
    }
    if (!data || !size) return null
    const blob = await openPicture(data, fileKey, scope, epoch)
    if (!blob) return null
    if (roundOf(fileId) !== round) return null // made anew meanwhile: this is the one before
    // Only ciphertext goes to the browser's store, and the picture doesn't wait for it.
    if (data !== stored?.data) void putStored(fileId, data, listed, scope)
    // Asked for with another length meanwhile, and it is the same one.
    const same = openThumbnail(fileId, size.length)
    if (same) return same
    replaceOpen(key)
    const url = URL.createObjectURL(blob)
    thumbnailCache.set(key, { url, length: size.length, listed: size.listed })
    return url
  }, signal)
}

/** A picture was made anew: no size of the file stays open, and its stored copy goes too. */
export function forgetThumbnail(fileId: string): void {
  remade.set(fileId, roundOf(fileId) + 1)
  const matches = (key: string): boolean => {
    const rest = key.slice(key.indexOf(':') + 1)
    return rest === fileId || rest.startsWith(`${fileId}:`)
  }
  replaceOpen(memoryKeyOf(getOfflineCacheScope(), fileId))
  largeCache.deleteWhere(matches)
  try {
    if (typeof caches !== 'undefined') {
      void caches.open(CACHE_NAME).then((cache) => cache.delete(`/thumb/${fileId}`)).catch(() => {})
    }
  } catch { /* Storage unavailable. */ }
}

/** Signing out: the sealed pictures leave the browser's store too. */
export async function removeStoredThumbnails(): Promise<void> {
  await clearThumbnailCache()
  storedCount = null
  try { await caches.delete(CACHE_NAME) } catch { /* Storage unavailable. */ }
}

/** At a lock and at signing out: no open picture stays, and nothing of what a page showed. */
export async function clearThumbnailCache(): Promise<void> {
  thumbnailEpoch++
  forgetVisits()
  smallLoads.clear()
  largeLoads.clear()
  thumbnailCache.clear()
  replacedUrls.splice(0).forEach(revoke)
  largeCache.clear()
  try { await caches.delete(LEGACY_CACHE_NAME) } catch { /* Storage unavailable. */ }
}
