// Library and billing-read API calls: storage usage, media lists, and plans.
import { ApiError, request } from '@beebeeb/shared'
import type { BillingUsage, DriveFile, Plan, StorageUsage } from '@beebeeb/shared'
import { versionMetadataHeaders } from './api-files'

export async function getStorageUsage(): Promise<StorageUsage> {
  return request<StorageUsage>('/api/v1/files/usage')
}

/**
 * GET /api/v1/files/all-images
 *
 * Returns every non-trashed file the server knows is an image (mime_type LIKE
 * 'image/%'), across all folders, in a single request. Replaces the recursive
 * walk() pattern in the Photos page (N+1 requests) with a single round-trip.
 *
 * Note: ZK-uploaded files have null mime_type on the server, so they are NOT
 * returned here. The Photos page falls back to the recursive walk for those
 * files after decrypting their metadata from name_encrypted. The endpoint is
 * best-effort: it catches the common case (legacy uploads and Camera Roll
 * backups) while new ZK uploads still appear after decryption.
 */
export async function getAllImages(): Promise<DriveFile[]> {
  const data = await request<{ files: DriveFile[] }>('/api/v1/files/all-images')
  return data.files
}

/**
 * GET /api/v1/files/media
 *
 * Returns every non-trashed file the client flagged as media (is_media=true)
 * at upload time, ordered newest first. Works for fully zero-knowledge uploads
 * where the MIME type is encrypted — the server does not need to decrypt anything.
 *
 * Replaces the /all-images endpoint for the Photos tab. The client sets is_media
 * based on the file's MIME type before encryption so both legacy mime_type-based
 * and new ZK-encrypted uploads appear in the same grid.
 */
export async function getMediaFiles(): Promise<DriveFile[]> {
  const data = await request<{ files: DriveFile[] }>('/api/v1/files/media')
  return data.files
}

/** A file from an older app, with the date that app gave it. */
export interface ClientDateRow {
  id: string
  name_encrypted: string
  created_at: string
}

/** A file whose sealed record holds its day. */
export interface ClientDateMove {
  id: string
  /** SHA-256, in hex, of the `name_encrypted` that was read: the server skips a file that has another one by now. */
  was: string
  /** The record with the day in it. Left out when the one that was read has a day already. */
  name_encrypted?: string
}

/**
 * GET /api/v1/files/client-dates
 *
 * This account's files, also those in Trash, whose day still has to go into their record, by id and a page at a time.
 * `after` is the last id of the page before. Only an empty page is the end.
 */
export async function getClientDates(after?: string): Promise<ClientDateRow[]> {
  const query = after === undefined ? '' : `?after=${encodeURIComponent(after)}`
  const data = await request<{ rows: ClientDateRow[] }>(`/api/v1/files/client-dates${query}`)
  return data.rows
}

/**
 * POST /api/v1/files/client-dates
 *
 * Stores the records that hold their day now, 1 to 200 in one call. A `skipped` file changed meanwhile: nothing was
 * stored for it, and it is listed again.
 */
export async function moveClientDates(rows: ClientDateMove[]): Promise<{ done: string[]; skipped: string[] }> {
  return request<{ done: string[]; skipped: string[] }>('/api/v1/files/client-dates', {
    method: 'POST',
    // As for a rename: everything else in the record is kept.
    headers: versionMetadataHeaders(),
    body: JSON.stringify({ rows }),
  })
}

export async function fetchUsage(): Promise<BillingUsage | null> {
  try {
    return await request<BillingUsage>('/api/v1/billing/usage')
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null
    throw err
  }
}

export async function getPlans(): Promise<Plan[]> {
  const data = await request<{ plans: Plan[] }>('/api/v1/billing/plans')
  return data.plans
}
