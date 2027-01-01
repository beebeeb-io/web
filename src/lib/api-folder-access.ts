// Shared-folder membership, per-folder keys, and folder preference API calls.
import { ApiError, request } from '@beebeeb/shared'
import type { DriveFile } from '@beebeeb/shared'

// (moved to ./api-billing)
// (moved to ./api-storage-addons)
// ─── Folder sharing ──────────────────────────────

export async function getFolderKeys(
  inviteId: string,
): Promise<{ file_id: string; encrypted_file_key: string }[]> {
  const data = await request<{ keys: { file_id: string; encrypted_file_key: string }[] }>(
    `/api/v1/shares/invites/${inviteId}/folder-keys`,
  )
  return data.keys
}

export async function addFolderKeys(
  inviteId: string,
  keys: { file_id: string; encrypted_file_key: string }[],
  folderKeyId: string,
  /** Contract 2237 §1: `l7` exactly when `keys` are L7 wraps; absent for legacy. */
  format?: 'l7',
): Promise<void> {
  await request(`/api/v1/shares/invites/${inviteId}/folder-keys`, {
    method: 'POST',
    body: JSON.stringify(format ? { keys, folder_key_id: folderKeyId, format } : { keys, folder_key_id: folderKeyId }),
  })
}

type FolderMembers = {
  members: {
    user_id: string
    public_key: string | null
    email: string
    is_owner?: boolean
    role?: string
    access_level?: string
  }[]
  owner_id: string
}

// A 404 means "not a shared folder" and is a final answer. Presence polling and
// drive listings call this repeatedly, so remember the 404 per folder (prod saw
// ~300 identical 404s in 20 min). Call `forgetFolderMembersMiss` after sharing.
const FOLDER_MEMBERS_MISS_TTL_MS = 5 * 60_000
const folderMembersMiss = new Map<string, number>()

export function forgetFolderMembersMiss(folderId?: string): void {
  if (folderId) folderMembersMiss.delete(folderId)
  else folderMembersMiss.clear()
}

export async function getFolderMembers(folderId: string): Promise<FolderMembers> {
  const missAt = folderMembersMiss.get(folderId)
  if (missAt !== undefined) {
    if (Date.now() - missAt < FOLDER_MEMBERS_MISS_TTL_MS) {
      throw new ApiError('Not found', 404)
    }
    folderMembersMiss.delete(folderId)
  }
  try {
    return await request<FolderMembers>(`/api/v1/shares/invites/folder-members/${folderId}`)
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) folderMembersMiss.set(folderId, Date.now())
    throw err
  }
}

/**
 * One page of a shared folder, or of a folder in it. `next_cursor` is what the
 * next page is asked with, exactly as it came; null on the last one.
 */
export async function listSharedFolderFiles(
  sharedFolderId: string,
  parentId?: string,
  cursor?: string,
): Promise<{ files: DriveFile[]; next_cursor: string | null }> {
  // The most the server gives in one answer.
  const params = new URLSearchParams({ shared_folder_id: sharedFolderId, limit: '500' })
  if (parentId) params.set('parent_id', parentId)
  if (cursor) params.set('cursor', cursor)
  const data = await request<{ files: DriveFile[]; next_cursor?: string | null }>(`/api/v1/files?${params}`)
  return { files: data.files, next_cursor: data.next_cursor ?? null }
}

// ─── User preferences ────────────────────────────

export async function getPreferences(): Promise<Record<string, unknown>> {
  const data = await request<{ preferences: Record<string, unknown> }>('/api/v1/preferences')
  return data.preferences
}

export async function getPreference<T = unknown>(key: string): Promise<T | null> {
  try {
    const data = await request<{ value: T }>(`/api/v1/preferences/${key}`)
    return data.value
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null
    throw err
  }
}

export async function setPreference(key: string, value: unknown): Promise<void> {
  await request(`/api/v1/preferences/${key}`, {
    method: 'PUT',
    body: JSON.stringify(value),
  })
}
