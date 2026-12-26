/**
 * upload-dedup.ts
 *
 * Client-side duplicate detection for uploads. Warns users if they upload
 * the same content twice in the same session.
 *
 * The check is intentionally cheap: a selected file is only read and hashed
 * (SHA-256) when a file of the same size was uploaded before; all others go
 * straight on. The map is module-level (singleton per tab) and also persisted
 * to sessionStorage so it survives soft navigations within the same tab session.
 */
import { WorkQueue } from './work-queue'

const SESSION_KEY = 'beebeeb.upload-dedup'

export interface UploadRecord {
  name: string
  uploadedAt: number
  /** Absent on a record from before it was kept: that one can be of any size. */
  size?: number
}

// Module-level map — singleton per browser tab
const uploadedFileHashes = new Map<string, UploadRecord>()

// Hydrate from sessionStorage on module load
;(function hydrate() {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY)
    if (!raw) return
    const parsed = JSON.parse(raw) as Record<string, UploadRecord>
    for (const [hash, record] of Object.entries(parsed)) {
      uploadedFileHashes.set(hash, record)
    }
  } catch {
    // sessionStorage unavailable or corrupted — start fresh
  }
})()

function persistToSession() {
  try {
    const obj: Record<string, UploadRecord> = {}
    for (const [hash, record] of uploadedFileHashes.entries()) {
      obj[hash] = record
    }
    sessionStorage.setItem(SESSION_KEY, JSON.stringify(obj))
  } catch {
    // sessionStorage full or unavailable — silently ignore
  }
}

/**
 * Files larger than this are skipped by the dedup hash entirely (task 1544
 * finding 4). Browsers have no incremental/streaming `SubtleCrypto.digest`
 * — hashing requires the whole file in one ArrayBuffer — which directly
 * contradicts the streaming upload's bounded-memory guarantee (see
 * repos/web/CLAUDE.md "Uploads (streaming encryption)": "Memory stays
 * bounded to one slice + one frame") for exactly the large-file case the
 * product markets as supported (Pro: up to 500 GB/file, uploads.rs
 * max_file_bytes). Below this threshold the memory spike is small and the
 * dedup UX is preserved for the overwhelming majority of uploads (photos,
 * documents, typical videos); above it, the upload proceeds without a
 * dedup check rather than risking a multi-GB buffer allocation.
 */
export const DEDUP_HASH_MAX_BYTES = 256 * 1024 * 1024 // 256 MiB

/**
 * Compute the SHA-256 hash of a File and return it as a lowercase hex
 * string, or `null` if the file exceeds `DEDUP_HASH_MAX_BYTES` (dedup is
 * skipped for it — see that constant's doc comment). Reads the entire file
 * into memory when it does hash — called before encryption, so it's the
 * smallest-possible representation of the file at this point in the
 * pipeline, but only safe to do below the size threshold.
 */
export async function hashFile(file: File): Promise<string | null> {
  if (file.size > DEDUP_HASH_MAX_BYTES) return null
  const buffer = await file.arrayBuffer()
  const hashBuffer = await crypto.subtle.digest('SHA-256', buffer)
  const bytes = new Uint8Array(hashBuffer)
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

/**
 * Check whether a hash has already been recorded in this session.
 * Returns the existing record if found, otherwise null.
 */
export function checkDuplicate(hash: string): UploadRecord | null {
  return uploadedFileHashes.get(hash) ?? null
}

/**
 * Record a successful upload so future duplicate checks can find it.
 * Persists to sessionStorage so the record survives in-tab navigations.
 */
export function recordUpload(hash: string, name: string, size?: number): void {
  uploadedFileHashes.set(hash, { name, uploadedAt: Date.now(), size })
  persistToSession()
}

/** Uploaded files are read again one at a time, so many at once never pile up in memory. */
const hashing = new WorkQueue(1)
/** What is uploaded and still waits for its hash. */
const waiting = new Set<{ account: string; size: number; done: Promise<void> }>()
/** Goes up at a lock and at sign-out: a hash that is ready after that is not kept. */
let session = 0

/** Records an uploaded file for `account`, so the name is only shown to the one who uploaded it. */
export function rememberUpload(account: string, file: File): void {
  if (file.size > DEDUP_HASH_MAX_BYTES) return
  const mine = session
  const entry = { account, size: file.size, done: Promise.resolve() }
  waiting.add(entry)
  entry.done = hashing
    .run(async () => {
      if (mine !== session) return
      const hash = await hashFile(file)
      if (hash !== null && mine === session) recordUpload(`${account}:${hash}`, file.name, file.size)
    })
    .catch(() => {})
    .finally(() => { waiting.delete(entry) })
}

/** True when `account` uploaded a file of this size before; any other file can't be the same one. */
export function sameSizeUploaded(account: string, size: number): boolean {
  if (size > DEDUP_HASH_MAX_BYTES) return false
  for (const entry of waiting) if (entry.account === account && entry.size === size) return true
  for (const [key, record] of uploadedFileHashes) {
    if (key.startsWith(`${account}:`) && (record.size === undefined || record.size === size)) return true
  }
  return false
}

/** The earlier upload with the same content, or null. */
export async function findUploaded(account: string, file: File): Promise<UploadRecord | null> {
  await Promise.all([...waiting].filter((e) => e.account === account && e.size === file.size).map((e) => e.done))
  const hash = await hashFile(file)
  return hash === null ? null : checkDuplicate(`${account}:${hash}`)
}

/** At a lock and at sign-out: the names of what was uploaded leave this tab. */
export function forgetUploadRecords(): void {
  session++
  uploadedFileHashes.clear()
  try { sessionStorage.removeItem(SESSION_KEY) } catch { /* no storage in this browser */ }
}
