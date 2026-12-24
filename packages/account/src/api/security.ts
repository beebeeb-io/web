// The calls of the two-factor, passkey, activity and app-lock pages. Every call goes through `account.json`; the types of answers stand beside them.
import type { AccountClient } from '../types'
import type { MyActivityResponse, MySignInsResponse, TotpSetupResponse, TrackingPreference } from '@beebeeb/shared'

export type { MyActivityEvent, MySignIn, MySignInsResponse, PasskeyInfo, TotpSetupResponse, TrackingPreference } from '@beebeeb/shared'

// ── Two-factor ─────────────────────────────────────────────────────────

export interface TwoFactorSetupOptions {
  /** The current code from the authenticator app, when two-factor is already on. */
  code?: string
  /** From `account.confirm`, when two-factor is already on and the person proved their password instead. */
  confirmToken?: string
}

/** `POST /api/v1/auth/2fa/setup`: starts a new secret and gives the codes to save once it is turned on. */
export async function setupTwoFactor(account: AccountClient, opts?: TwoFactorSetupOptions): Promise<TotpSetupResponse> {
  return account.json<TotpSetupResponse>('/api/v1/auth/2fa/setup', {
    method: 'POST',
    ...(opts?.code ? { body: { code: opts.code } } : {}),
    ...(opts?.confirmToken ? { headers: { 'X-Confirm-Token': opts.confirmToken } } : {}),
  })
}

/** `POST /api/v1/auth/2fa/enable` with the first code from the new secret. */
export async function enableTwoFactor(account: AccountClient, code: string): Promise<void> {
  await account.json<{ message: string }>('/api/v1/auth/2fa/enable', { method: 'POST', body: { code } })
}

/** `POST /api/v1/auth/2fa/disable` with a current code from the authenticator app. */
export async function disableTwoFactor(account: AccountClient, code: string): Promise<void> {
  await account.json<{ message: string }>('/api/v1/auth/2fa/disable', { method: 'POST', body: { code } })
}

/** `POST /api/v1/auth/2fa/backup-codes` with a current code: makes 8 new codes and drops the old ones. */
export async function regenerateBackupCodes(account: AccountClient, code: string): Promise<string[]> {
  const data = await account.json<{ backup_codes: string[] }>('/api/v1/auth/2fa/backup-codes', {
    method: 'POST',
    body: { code },
  })
  return data.backup_codes
}

// ── Passkeys ───────────────────────────────────────────────────────────

/** `PATCH /api/v1/auth/passkeys/:id`: a new name of 1 to 64 characters. Changes no credential. */
export async function renamePasskey(account: AccountClient, id: string, name: string): Promise<{ id: string; name: string }> {
  return account.json<{ id: string; name: string }>(`/api/v1/auth/passkeys/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: { name },
  })
}

/** `DELETE /api/v1/auth/passkeys/:id`: the credential can no longer sign in. */
export async function removePasskey(account: AccountClient, id: string, confirmToken?: string): Promise<void> {
  await account.json<void>(`/api/v1/auth/passkeys/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    ...(confirmToken ? { headers: { 'X-Confirm-Token': confirmToken } } : {}),
  })
}

// ── Activity, sign-ins, tracking ───────────────────────────────────────

export interface ActivityOptions {
  /** Default 50 on the server. */
  limit?: number
  offset?: number
  type?: string
}

/** `GET /api/v1/me/sign-ins`: the last 10 sign-ins; an empty list while tracking is off. */
export async function getSignIns(account: AccountClient): Promise<MySignInsResponse> {
  return account.json<MySignInsResponse>('/api/v1/me/sign-ins')
}

/** `GET /api/v1/me/activity`: the account's recent security and file activity; empty while tracking is off. */
export async function getActivity(account: AccountClient, opts?: ActivityOptions): Promise<MyActivityResponse> {
  const params = new URLSearchParams()
  if (opts?.limit) params.set('limit', String(opts.limit))
  if (opts?.offset) params.set('offset', String(opts.offset))
  if (opts?.type) params.set('type', opts.type)
  const qs = params.toString()
  return account.json<MyActivityResponse>(`/api/v1/me/activity${qs ? `?${qs}` : ''}`)
}

/** `GET /api/v1/me/tracking`: whether sign-ins and activity are kept. */
export async function getTracking(account: AccountClient): Promise<TrackingPreference> {
  return account.json<TrackingPreference>('/api/v1/me/tracking')
}

/** What `PUT /api/v1/me/tracking` answers: only the fields that changed, and what it erased when turned off. */
export interface TrackingUpdate {
  tracking_opted_in: boolean
  opted_in_at?: string | null
  opted_out_at?: string | null
  data_erased?: { sign_ins: number; activity_events: number }
}

/**
 * `PUT /api/v1/me/tracking`. Turning it off erases the history and needs the token from `account.confirm` in `X-Confirm-Token`.
 * Turning it on needs no token.
 */
export async function setTracking(account: AccountClient, optedIn: boolean, confirmToken?: string): Promise<TrackingUpdate> {
  return account.json<TrackingUpdate>('/api/v1/me/tracking', {
    method: 'PUT',
    body: { opted_in: optedIn },
    ...(confirmToken ? { headers: { 'X-Confirm-Token': confirmToken } } : {}),
  })
}
