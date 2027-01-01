// ─── LEGACY single-blob search index (DEPRECATED — B4, task 0871) ──────────
//
// This module is the OLD bespoke index: a single whole-JSON blob, hand-written
// HKDF (label `beebeeb-search-index`, empty salt) + Web Crypto AES-GCM, stored
// at `/api/v1/index`. It is SUPERSEDED by the core-backed sharded index in
// `search-index-core.ts` (+ `search-index-shards.ts`), which routes ALL crypto
// through core's `WasmSearchIndex` and is byte-compatible with mobile.
//
// It is KEPT — not deleted — through the B4 transition for the A+B+D data-compat
// strategy: a user's first post-migration unlock has an EMPTY shard manifest, so
// the hook REBUILDS shards from the live decrypted file tree; while that rebuild
// runs, queries fall back to THIS old blob (decrypted via `fetchIndex`) so there
// is no visible empty-search window. Removing this module + the `/api/v1/index`
// endpoint is a later, Guus-gated, post-mobile cleanup (blueprint §4-F).
//
// DO NOT add new callers. New code uses `search-index-core.ts`.

import { getToken, getApiUrl } from './api'
import { withServerBusyRetry } from './server-busy-retry'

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

export interface SearchIndex {
  version: number
  updated_at: string
  files: Record<string, SearchIndexEntry>
}

const INDEX_KEY_INFO = 'beebeeb-search-index'

async function deriveIndexKey(masterKey: Uint8Array): Promise<Uint8Array> {
  const { subtle } = globalThis.crypto
  const baseKey = await subtle.importKey('raw', masterKey.buffer as ArrayBuffer, 'HKDF', false, ['deriveBits'])
  const bits = await subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: new TextEncoder().encode(INDEX_KEY_INFO) },
    baseKey,
    256,
  )
  return new Uint8Array(bits)
}

async function encryptIndex(index: SearchIndex, masterKey: Uint8Array): Promise<Uint8Array> {
  const indexKey = await deriveIndexKey(masterKey)
  const json = JSON.stringify(index)
  const plaintext = new TextEncoder().encode(json)

  const { subtle } = globalThis.crypto
  const key = await subtle.importKey('raw', indexKey.buffer as ArrayBuffer, 'AES-GCM', false, ['encrypt'])
  const nonce = globalThis.crypto.getRandomValues(new Uint8Array(12))
  const ciphertext = await subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, plaintext)

  const result = new Uint8Array(12 + ciphertext.byteLength)
  result.set(nonce, 0)
  result.set(new Uint8Array(ciphertext), 12)
  return result
}

async function decryptIndex(data: Uint8Array, masterKey: Uint8Array): Promise<SearchIndex> {
  const indexKey = await deriveIndexKey(masterKey)
  const nonce = data.slice(0, 12)
  const ciphertext = data.slice(12)

  const { subtle } = globalThis.crypto
  const key = await subtle.importKey('raw', indexKey.buffer as ArrayBuffer, 'AES-GCM', false, ['decrypt'])
  const plaintext = await subtle.decrypt({ name: 'AES-GCM', iv: nonce }, key, ciphertext)

  const json = new TextDecoder().decode(plaintext)
  return JSON.parse(json) as SearchIndex
}

/**
 * @deprecated B4 (task 0871): legacy single-blob read. Used ONLY as the
 * graceful-fallback/seed source while the core shard index rebuilds on first
 * unlock. New code queries `search-index-core.ts`.
 */
export async function fetchIndex(masterKey: Uint8Array): Promise<SearchIndex | null> {
  // Auth via cookie (post-migration) or bearer (legacy localStorage); the
  // server's AuthUser extractor accepts either. The early `!token` return
  // here used to short-circuit when localStorage was empty — that left
  // every cookie-only user unable to load their search index.
  const token = getToken()
  const headers: Record<string, string> = {}
  if (token) headers['Authorization'] = `Bearer ${token}`

  // Memory-safety 28: a busy server answers 429 server_busy; wait it out. Only
  // 404 means "no index" — any other failure throws so the caller keeps its
  // existing catch path instead of treating a busy server as an empty index.
  const res = await withServerBusyRetry(() =>
    fetch(`${getApiUrl()}/api/v1/index`, {
      headers,
      credentials: 'include',
    }),
  )

  if (res.status === 404) return null
  if (!res.ok) throw new Error(`index fetch failed: ${res.status}`)

  const blob = new Uint8Array(await res.arrayBuffer())
  return decryptIndex(blob, masterKey)
}

async function putIndex(encrypted: Uint8Array, token: string | null, etag?: string): Promise<Response> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/octet-stream',
  }
  if (token) headers['Authorization'] = `Bearer ${token}`
  if (etag) headers['If-Match'] = etag

  // Task 1870: PUT /index buffers its whole body, so a full server-side upload
  // budget answers 429 server_busy — wait Retry-After and re-send (<= 3 times).
  return withServerBusyRetry(() =>
    fetch(`${getApiUrl()}/api/v1/index`, {
      method: 'PUT',
      headers,
      body: encrypted.buffer as ArrayBuffer,
      credentials: 'include',
    }),
  )
}

/** Read the current ETag of the index resource without decrypting the body. */
async function fetchIndexEtag(token: string | null): Promise<string | null> {
  const headers: Record<string, string> = {}
  if (token) headers['Authorization'] = `Bearer ${token}`
  const res = await withServerBusyRetry(() =>
    fetch(`${getApiUrl()}/api/v1/index`, { headers, credentials: 'include' }),
  )
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`index etag fetch failed: ${res.status}`)
  return res.headers.get('ETag')
}

export async function saveIndex(index: SearchIndex, masterKey: Uint8Array, etag?: string): Promise<string | null> {
  const encrypted = await encryptIndex(index, masterKey)
  const token = getToken()

  let res = await putIndex(encrypted, token, etag)

  // Etag-409 race (task 0843 F2): another tab/client wrote the index between our
  // last read and this PUT. The extra rename/move re-index writes make this more
  // likely. Re-fetch the current ETag and retry the PUT ONCE (last-writer-wins:
  // our in-memory index is authoritative, callers reconcile/rebuild on next load).
  if (res.status === 409 && etag) {
    let freshEtag: string | null
    try {
      freshEtag = await fetchIndexEtag(token)
    } catch {
      return null // never PUT without a fresh If-Match
    }
    if (freshEtag) res = await putIndex(encrypted, token, freshEtag)
  }

  if (!res.ok) return null
  return res.headers.get('ETag')
}

export function createEmptyIndex(): SearchIndex {
  return { version: 1, updated_at: new Date().toISOString(), files: {} }
}

export function updateIndexEntry(
  index: SearchIndex,
  fileId: string,
  entry: SearchIndexEntry,
): SearchIndex {
  return {
    ...index,
    updated_at: new Date().toISOString(),
    files: { ...index.files, [fileId]: entry },
  }
}

export function removeIndexEntry(index: SearchIndex, fileId: string): SearchIndex {
  // Membership guard: if the id isn't indexed, return the SAME reference so
  // callers can skip persisting (avoids a gratuitous encrypt + PUT per event
  // on a bulk delete of files that were never in the index).
  if (!(fileId in index.files)) return index
  const { [fileId]: _, ...rest } = index.files
  return { ...index, updated_at: new Date().toISOString(), files: rest }
}

export interface SearchResult {
  id: string
  entry: SearchIndexEntry
  score: number
}

/**
 * @deprecated B4 (task 0871): the bespoke TS scorer. New queries run in core via
 * `WasmSearchIndex.query` (see `search-index-core.ts`). Retained only for the
 * fallback path that scores the old blob during a rebuild.
 */
export function searchIndex(index: SearchIndex, query: string): SearchResult[] {
  if (!query.trim()) return []

  const lower = query.toLowerCase()
  const terms = lower.split(/\s+/)

  return Object.entries(index.files)
    .map(([id, entry]) => {
      let score = 0
      const name = entry.name.toLowerCase()
      const path = entry.path.toLowerCase()

      for (const term of terms) {
        if (name === term) score += 10
        else if (name.startsWith(term)) score += 5
        else if (name.includes(term)) score += 3
        else if (path.includes(term)) score += 1
        else if (entry.tags.some((t) => t.toLowerCase().includes(term))) score += 2
      }

      return { id, entry, score }
    })
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score)
}
