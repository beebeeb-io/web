// The calls of the account pages. Every call goes through `account.json`; the types of answers stand beside them.
import type { AccountClient } from '../types'
import type { AccountSession, PasskeyInfo } from '@beebeeb/shared'

/** `GET /api/v1/me/profile`: what other people see of the account. */
export interface MyProfile {
  username: string | null
  display_name: string | null
}

/** `GET /api/v1/me/two-factor`: what the account shows about its two-factor without spending a code guess. */
export interface TwoFactorStatus {
  enabled: boolean
  added_at: string | null
  last_used_at: string | null
  backup_codes_left: number | null
  backup_codes_total: number | null
}

export async function getMyProfile(account: AccountClient): Promise<MyProfile> {
  return account.json<MyProfile>('/api/v1/me/profile')
}

/**
 * `PUT /api/v1/me/profile`. The server writes both fields: whatever is not sent is cleared. A missing name or
 * username goes as an empty string, which clears it.
 */
export async function updateProfile(account: AccountClient, fields: { username: string; display_name: string }): Promise<void> {
  await account.json<{ message: string }>('/api/v1/me/profile', { method: 'PUT', body: fields })
}

export async function getTwoFactorStatus(account: AccountClient): Promise<TwoFactorStatus> {
  return account.json<TwoFactorStatus>('/api/v1/me/two-factor')
}

export async function listPasskeys(account: AccountClient): Promise<PasskeyInfo[]> {
  const data = await account.json<{ passkeys: PasskeyInfo[] }>('/api/v1/auth/passkeys')
  return data.passkeys
}

export async function listSessions(account: AccountClient): Promise<AccountSession[]> {
  const data = await account.json<{ sessions: AccountSession[] }>('/api/v1/account/sessions')
  return data.sessions
}
