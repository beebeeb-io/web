// Share API calls: create, fetch, passphrase-verify, and download shared items.
import { ApiError, readErrorResponse, request } from '@beebeeb/shared'
import type { CreateBundleShareRequest, InviteActivity, MyShare, ShareInfo, ShareInvite, ShareOptions, ShareStats, ShareView } from '@beebeeb/shared'
import { API_URL } from './api-session'

export async function createShare(
  fileId: string,
  options: ShareOptions = {},
): Promise<ShareInfo> {
  return request<ShareInfo>('/api/v1/shares', {
    method: 'POST',
    body: JSON.stringify({
      file_id: fileId,
      ...options,
    }),
  })
}

/**
 * Create a bundle share (task 0417): ONE anonymous public link over an ordered
 * set of files. The caller has already generated K_c client-side and wrapped
 * each item's FileKey under it (see prepareBundleShareItems in crypto.ts) — the
 * server only ever sees the opaque wrapped blobs. Returns the same envelope
 * shape as a single-file share plus `share_type:'bundle'` + `item_count`.
 */
export async function createBundleShare(req: CreateBundleShareRequest): Promise<ShareInfo & { share_type?: string; item_count?: number }> {
  return request('/api/v1/shares', {
    method: 'POST',
    body: JSON.stringify(req),
  })
}

/** `fetch`, where no answer at all (offline, DNS, reset) is network-class (status 0), so withNetworkRetry tries it again. */
async function publicFetch(url: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init)
  } catch (e) {
    throw new ApiError(e instanceof Error ? e.message : 'Network error', 0)
  }
}

/**
 * Fetch a share manifest. Bundle-aware: when the share is a bundle the server
 * returns `share_type:'bundle'` + the ordered `items` array (keyset-paginated
 * by `position`) + `next_cursor`. For a single-file share the legacy body is
 * returned unchanged. Pass `page.cursor`/`page.limit` to walk a large bundle.
 */
export async function getShare(
  token: string,
  page?: { cursor?: number | null; limit?: number },
): Promise<ShareView> {
  // Public endpoint — no auth header
  const params = new URLSearchParams()
  if (page?.cursor != null) params.set('cursor', String(page.cursor))
  if (page?.limit != null) params.set('limit', String(page.limit))
  const qs = params.toString()
  const res = await publicFetch(`${API_URL}/api/v1/shares/${token}${qs ? `?${qs}` : ''}`)

  if (!res.ok) {
    const { body, fallbackMessage } = await readErrorResponse(res)
    throw new ApiError(
      (body.message ?? body.error ?? fallbackMessage) as string,
      res.status,
    )
  }

  return res.json() as Promise<ShareView>
}

/** A share download that answered: the open body, and the sizes its headers name. */
export interface ShareDownload {
  res: Response
  chunkCount: number | null
  chunkSize: number | null
  originalSize: number | null
}

/**
 * Open a public download. `passphrase` (of a locked share) is sent via the
 * `X-Share-Passphrase` HEADER only — never a query parameter. The body comes
 * back unread, so the caller can decrypt while it arrives (share-content.ts).
 */
async function openShareDownload(path: string, passphrase?: string): Promise<ShareDownload> {
  const headers: HeadersInit = passphrase
    ? { 'X-Share-Passphrase': passphrase }
    : {}
  const res = await publicFetch(`${API_URL}${path}`, { headers })
  if (!res.ok) {
    // Try to read the server's JSON error body so we surface the real message
    // (e.g. "link has expired", "incorrect passphrase") instead of the opaque
    // HTTP status text, which is empty in HTTP/2.
    const body = await res.json().catch(() => null) as Record<string, unknown> | null
    const message = ((body?.message ?? body?.error) || res.statusText || 'Download failed') as string
    throw new ApiError(message, res.status, typeof body?.error === 'string' ? body.error : undefined)
  }

  const parseHeaderInt = (value: string | null): number | null => {
    if (!value) return null
    const n = Number.parseInt(value, 10)
    return Number.isFinite(n) && n >= 0 ? n : null
  }

  return {
    res,
    chunkCount: parseHeaderInt(res.headers.get('X-Chunk-Count')),
    chunkSize: parseHeaderInt(res.headers.get('X-Chunk-Size')),
    originalSize: parseHeaderInt(res.headers.get('X-Original-Size')),
  }
}

/**
 * Download one item of a bundle share (task 0417). The recipient unwraps the
 * item's FileKey from the manifest (`unwrapBundleItemKey`) and uses it to
 * decrypt the streamed ciphertext.
 */
export function downloadBundleItem(
  token: string,
  fileId: string,
  passphrase?: string,
): Promise<ShareDownload> {
  return openShareDownload(`/api/v1/shares/${token}/items/${fileId}/download`, passphrase)
}

/**
 * Open a share that has a password. The next pages of a locked bundle come
 * from here too (`page.cursor`): a plain GET only ever answers with the gate.
 */
export async function verifySharePassphrase(
  token: string,
  passphrase: string,
  page?: { cursor: number },
): Promise<ShareView> {
  const res = await publicFetch(`${API_URL}/api/v1/shares/${token}/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(page ? { passphrase, cursor: page.cursor } : { passphrase }),
  })

  if (!res.ok) {
    const { body, fallbackMessage } = await readErrorResponse(res)
    throw new ApiError(
      (body.message ?? body.error ?? fallbackMessage) as string,
      res.status,
    )
  }

  return res.json() as Promise<ShareView>
}

export function downloadSharedFile(token: string, passphrase?: string): Promise<ShareDownload> {
  return openShareDownload(`/api/v1/shares/${token}/download`, passphrase)
}

/**
 * Fetch the first `byteCount` bytes of a shared file's raw ciphertext.
 * Used by the Glassbox "what the server sees" panel to show a real hex dump.
 * Only the first bytes are read; the rest of the file is let go. The server
 * counts it as an open, so it is never called for a link with limited opens.
 */
export async function fetchShareCiphertextPreview(
  token: string,
  passphrase?: string,
  byteCount = 80,
): Promise<Uint8Array> {
  // Omit the Range header: it is a non-simple header that triggers a preflight,
  // and the server doesn't support range requests on the share download endpoint
  // anyway. The read below stops as soon as it has enough.
  const headers: HeadersInit = passphrase
    ? { 'X-Share-Passphrase': passphrase }
    : {}
  const res = await fetch(`${API_URL}/api/v1/shares/${token}/download`, { headers })
  if (!res.ok) {
    if (res.status === 429) {
      const { code, body } = await readErrorResponse(res)
      throw new ApiError(res.statusText, 429, code, body)
    }
    throw new ApiError(res.statusText, res.status)
  }
  if (!res.body) return new Uint8Array(await res.arrayBuffer()).slice(0, byteCount)
  const reader = res.body.getReader()
  const head = new Uint8Array(byteCount)
  let filled = 0
  try {
    while (filled < byteCount) {
      const { done, value } = await reader.read()
      if (done) break
      const part = value.subarray(0, byteCount - filled)
      head.set(part, filled)
      filled += part.length
    }
  } finally {
    void reader.cancel().catch(() => {})
  }
  return head.slice(0, filled)
}

export async function listMyShares(): Promise<MyShare[]> {
  const data = await request<{ shares: MyShare[] }>('/api/v1/shares/mine')
  return data.shares
}

/** Fetch active (non-revoked, non-expired) shares for a specific file. */
export async function getSharesForFile(fileId: string): Promise<MyShare[]> {
  const data = await request<{ shares: MyShare[] }>(
    `/api/v1/shares/mine?file_id=${encodeURIComponent(fileId)}`,
  )
  return data.shares
}

export async function revokeShare(id: string): Promise<void> {
  await request<void>(`/api/v1/shares/${id}`, { method: 'DELETE' })
}

export interface SharingContact {
  user_id: string
  email: string
  username?: string | null
  display_name?: string | null
  x25519_public_key?: string | null
}

export async function listSharingContacts(): Promise<SharingContact[]> {
  const data = await request<{ contacts: SharingContact[] }>('/api/v1/contacts')
  return data.contacts ?? []
}

export async function resolveSharingContact(query: string): Promise<SharingContact | null> {
  const data = await request<{ contact: SharingContact | null }>(
    `/api/v1/contacts/resolve?query=${encodeURIComponent(query)}`,
  )
  return data.contact ?? null
}

/** What an invited person may do in a folder. The server takes "read" when it is left out. */
export type InvitePermission = 'read' | 'add' | 'write'

export async function createInvite(
  fileId: string,
  recipientEmail: string,
  folderShare?: {
    is_folder_share: boolean
    encrypted_folder_key: string
    encrypted_owner_folder_key: string
    folder_keys: { file_id: string; encrypted_file_key: string }[]
    /** base64 of core's folder_key_id for the key used (task 2133). */
    folder_key_id: string
    /** Contract 2237 §1: `l7` exactly when `folder_keys` are L7 wraps. */
    format?: 'l7'
  },
  permission?: InvitePermission,
): Promise<{ invite_id: string; status: string; recipient_public_key?: string | null }> {
  return request('/api/v1/shares/invites', {
    method: 'POST',
    body: JSON.stringify({
      file_id: fileId,
      recipient_email: recipientEmail,
      ...folderShare,
      ...(permission ? { permission } : {}),
    }),
  })
}

export async function getIncomingInvites(): Promise<ShareInvite[]> {
  const data = await request<{ invites: ShareInvite[] }>('/api/v1/shares/invites/incoming')
  return data.invites ?? []
}

export async function getPendingApprovals(): Promise<ShareInvite[]> {
  const data = await request<{ invites: ShareInvite[] }>('/api/v1/shares/invites/pending-approval')
  return data.invites ?? []
}

export async function getSentInvites(): Promise<ShareInvite[]> {
  const data = await request<{ invites: ShareInvite[] }>('/api/v1/shares/invites/sent')
  return data.invites ?? []
}

export async function claimInvite(inviteId: string): Promise<void> {
  await request(`/api/v1/shares/invites/${inviteId}/claim`, { method: 'POST' })
}

export async function approveInvite(
  inviteId: string,
  encryptedFileKey: string,
): Promise<void> {
  await request(`/api/v1/shares/invites/${inviteId}/approve`, {
    method: 'POST',
    body: JSON.stringify({ encrypted_file_key: encryptedFileKey }),
  })
}

export async function denyInvite(inviteId: string): Promise<void> {
  await request(`/api/v1/shares/invites/${inviteId}/deny`, { method: 'POST' })
}

export async function cancelInvite(inviteId: string): Promise<void> {
  await request(`/api/v1/shares/invites/${inviteId}`, { method: 'DELETE' })
}

/** Changes a sent invite: who may re-share it, when it ends, or what the person may do in the folder. */
export async function patchInvite(
  inviteId: string,
  updates: { can_reshare?: boolean; expires_at?: string; permission?: InvitePermission },
): Promise<void> {
  await request(`/api/v1/shares/invites/${inviteId}`, {
    method: 'PATCH',
    body: JSON.stringify(updates),
  })
}

export async function getInviteActivity(inviteId: string): Promise<InviteActivity> {
  return request(`/api/v1/shares/invites/${inviteId}/activity`)
}

export async function resendInvite(inviteId: string): Promise<void> {
  await request(`/api/v1/shares/invites/${inviteId}/resend`, { method: 'POST' })
}

export async function withdrawInvite(inviteId: string): Promise<void> {
  await request(`/api/v1/shares/invites/${inviteId}/withdraw`, { method: 'POST' })
}

/**
 * Recipient says no (task 2512): the sender's list shows "declined" and the
 * invite leaves the recipient's inbox. Idempotent; an already-accepted invite
 * is 409 `invite_already_accepted`. Use `hideInvite` only to tidy a list.
 */
export async function declineInvite(inviteId: string): Promise<{ status: 'declined' }> {
  return request(`/api/v1/shares/invites/${inviteId}/decline`, { method: 'POST' })
}

export async function hideInvite(inviteId: string): Promise<void> {
  await request(`/api/v1/shares/invites/${inviteId}/hide`, { method: 'POST' })
}

export async function getShareStats(): Promise<ShareStats> {
  return request<ShareStats>('/api/v1/shares/stats')
}
