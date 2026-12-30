// ─── Sharded search-index storage client (B4, task 0871) ──────────────────
//
// Talks to the zero-knowledge sharded endpoints at `/api/v1/search-index`
// (server module `routes/search_index_shards.rs`). The server stores opaque
// ciphertext `BYTEA` addressed by `(user_id, bucket, page)` and serves it back
// verbatim — it NEVER deserializes a shard blob, so no token or file name is
// ever visible to it. Every PUT bumps a per-shard `version` for LWW manifest
// diffing.
//
// This module is transport only: it carries the opaque encrypted shard blobs
// produced by core's `WasmSearchIndex` (see `search-index-core.ts`). All crypto
// runs in core; nothing here parses a blob.

import { getToken, getApiUrl } from './api'
import { provenanceHeaders, expectedUserHeaders } from '@beebeeb/shared'
import { WorkQueue } from './work-queue'
import { fewAtOnce } from './share-few'

const writes = new WorkQueue(2)

/** One entry in the server's shard manifest (`GET /shards`). */
export interface ShardRef {
  bucket: number
  page: number
  version: number
}

/** A shard coordinate without a version (for PUT/GET/DELETE addressing). */
export interface ShardCoord {
  bucket: number
  page: number
}

/** An encrypted shard page as core produces / consumes it. */
export interface EncryptedShard {
  bucket: number
  page: number
  /** Opaque `nonce||ciphertext||tag` blob — core-encrypted, never parsed here. */
  blob: Uint8Array
}

/**
 * The server accepts blobs up to ~160 KB (`MAX_SHARD_BLOB_BYTES`); core bounds
 * an encrypted page at ≤128 KB, so a single PUT always fits. Mirrored here so a
 * caller can reject an over-cap blob before the round-trip.
 */
export const MAX_SHARD_BLOB_BYTES = 160 * 1024

function authHeaders(extra?: Record<string, string>): Record<string, string> {
  // Auth via cookie (post-migration) or bearer (legacy localStorage); the
  // server's AuthUser extractor accepts either. Same pattern as search-index.ts.
  const headers: Record<string, string> = { ...provenanceHeaders(), ...expectedUserHeaders(), ...extra }
  const token = getToken()
  if (token) headers['Authorization'] = `Bearer ${token}`
  return headers
}

function readHeaders(): Record<string, string> {
  // Reads carry only the bearer when there is one: no custom header, so the
  // browser sends the GET directly instead of an OPTIONS first.
  const headers: Record<string, string> = {}
  const token = getToken()
  if (token) headers['Authorization'] = `Bearer ${token}`
  return headers
}

/**
 * `GET /shards` — the manifest the client diffs against `searchIndexSyncPlan`.
 * Returns every shard's `(bucket, page, version)` for this user (empty array
 * for a user who has never synced a shard — the rebuild-on-empty signal).
 */
export async function fetchShardManifest(): Promise<ShardRef[]> {
  const res = await fetch(`${getApiUrl()}/api/v1/search-index/shards`, {
    headers: readHeaders(),
    credentials: 'include',
  })
  if (!res.ok) {
    throw new Error(`shard manifest fetch failed: ${res.status}`)
  }
  const body = (await res.json()) as { shards?: ShardRef[] }
  return Array.isArray(body.shards) ? body.shards : []
}

/**
 * `GET /shards/{bucket}/{page}` — the opaque blob bytes, or `null` on 404
 * (the shard was deleted/never written).
 */
export async function getShard(bucket: number, page: number): Promise<Uint8Array | null> {
  const res = await fetch(`${getApiUrl()}/api/v1/search-index/shards/${bucket}/${page}`, {
    headers: readHeaders(),
    credentials: 'include',
  })
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`shard ${bucket}/${page} fetch failed: ${res.status}`)
  return new Uint8Array(await res.arrayBuffer())
}

/**
 * Fetch every shard named in `coords` (each `{bucket, page}`) and return the
 * ones that still exist as `EncryptedShard`s, ready for
 * `WasmSearchIndex.fromEncryptedShards`. A 404'd coord is silently skipped
 * (the manifest can race a concurrent delete); the index just rebuilds it.
 *
 * A page that does not come, also the second time, rejects: an index without
 * it would answer with gaps, and send those gaps back for the bucket.
 */
export async function getShards(coords: ShardCoord[]): Promise<EncryptedShard[]> {
  // Bounded concurrency keeps the initial full-manifest pull from opening 64+
  // sockets at once on a cold load.
  const blobs = await fewAtOnce(coords, 8, (c) =>
    getShard(c.bucket, c.page).catch(() => getShard(c.bucket, c.page)),
  )
  return blobs.flatMap((blob, n) => (blob ? [{ bucket: coords[n].bucket, page: coords[n].page, blob }] : []))
}

/**
 * `PUT /shards/{bucket}/{page}` — upsert the opaque blob; the server bumps the
 * per-shard `version` (LWW) and returns the new `{bucket, page, version}`.
 * The body is raw `application/octet-stream` — never JSON.
 */
export async function putShard(shard: EncryptedShard, signal?: AbortSignal): Promise<ShardRef> {
  if (shard.blob.length === 0) throw new Error('shard blob must not be empty')
  if (shard.blob.length > MAX_SHARD_BLOB_BYTES) {
    throw new Error(`shard ${shard.bucket}/${shard.page} blob ${shard.blob.length}B exceeds cap`)
  }
  // Capture identity before admission; a queued encrypted page must not adopt
  // credentials/expected-user from a later account switch.
  const url = `${getApiUrl()}/api/v1/search-index/shards/${shard.bucket}/${shard.page}`
  const headers = authHeaders({ 'Content-Type': 'application/octet-stream' })
  return writes.run(async () => {
    const res = await fetch(
      url,
      {
        method: 'PUT',
        headers,
        signal,
        // Copy into a fresh ArrayBuffer-backed view so a Uint8Array that is a
        // subarray over a larger buffer (core often returns views) sends only its
        // own bytes, not the whole backing buffer.
        body: shard.blob.slice().buffer as ArrayBuffer,
        credentials: 'include',
      },
    )
    if (!res.ok) throw new Error(`shard ${shard.bucket}/${shard.page} PUT failed: ${res.status}`)
    return (await res.json()) as ShardRef
  }, signal, url)
}

/**
 * PUT every shard in `shards`. Best-effort: a single failed PUT rejects (the
 * caller treats the index as a best-effort cache and retries on the next sync),
 * but writes are issued with bounded concurrency so a 64-shard rebuild doesn't
 * burst the connection pool.
 */
export async function putShards(shards: EncryptedShard[], signal?: AbortSignal): Promise<void> {
  // Wait for EVERY admitted write even on failure before allowing a publisher
  // to retry. An older in-flight page must not outlive its publication batch.
  const results = await Promise.allSettled(shards.map(s => putShard(s, signal)))
  const failed = results.find(r => r.status === 'rejected')
  if (failed?.status === 'rejected') throw failed.reason
}

/**
 * `DELETE /shards/{bucket}/{page}` — remove a shard whose bucket emptied.
 * Idempotent (the server 204s whether or not a row existed).
 */
export async function deleteShard(bucket: number, page: number, signal?: AbortSignal): Promise<void> {
  const url = `${getApiUrl()}/api/v1/search-index/shards/${bucket}/${page}`
  const headers = authHeaders()
  return writes.run(async () => {
    const res = await fetch(url, {
      signal,
      method: 'DELETE',
      headers,
      credentials: 'include',
    })
    // 204 expected; 404 is fine too (already gone).
    if (!res.ok && res.status !== 404) {
      throw new Error(`shard ${bucket}/${page} DELETE failed: ${res.status}`)
    }
  }, signal, url)
}
