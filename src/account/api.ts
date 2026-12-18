// The account app's API calls. Written here instead of imported from src/lib/api-*: those
// helpers store the session token and e-mail in localStorage after a sign-in. This origin keeps
// nothing: the session is the httpOnly cookie on the API, and every call carries it.
import {
  ApiError,
  markSessionConfirmed,
  clearSessionConfirmed,
  request,
  setApiUrl,
  type AccountSession,
  type AuthUser,
  type MySignInsResponse,
  type PasskeyInfo,
  type PasskeyLoginStartResponse,
  type TotpSetupResponse,
} from '@beebeeb/shared'
import { dropAccountKey } from './key'

export const API_URL: string = import.meta.env.VITE_API_URL || 'https://api.beebeeb.io'
setApiUrl(API_URL)

// ── Session ────────────────────────────────────────────────────────────

export async function getMe(): Promise<AuthUser> {
  const user = await request<AuthUser>('/api/v1/auth/me')
  markSessionConfirmed()
  return user
}

/** Ends the session on the API. The cookie is shared, so Drive in this browser is signed out too.
 *  The account key goes first, whatever the API answers (I8: freed on sign-out). */
export async function signOut(): Promise<void> {
  dropAccountKey()
  await request<void>('/api/v1/auth/logout', { method: 'POST' })
  clearSessionConfirmed()
}

// ── Password sign-in (OPAQUE), the server half ─────────────────────────
// The answers may carry a session_token: it is never read or kept here.

export async function opaqueLoginStart(
  email: string,
  clientMessage: string,
): Promise<{ server_message: string; server_state: string; ksf_version: number }> {
  return request('/api/v1/opaque/login-start', {
    method: 'POST',
    body: JSON.stringify({ email, client_message: clientMessage }),
  })
}

export async function opaqueLoginFinish(
  email: string,
  clientMessage: string,
  serverState: string,
): Promise<{ requires_2fa: boolean; partialToken: string | null }> {
  const data = await request<{ requires_2fa?: boolean; partial_token?: string }>(
    '/api/v1/opaque/login-finish',
    {
      method: 'POST',
      body: JSON.stringify({ email, client_message: clientMessage, server_state: serverState }),
    },
  )
  return { requires_2fa: !!data.requires_2fa, partialToken: data.partial_token ?? null }
}

export async function verifyTwoStep(partialToken: string, code: string): Promise<void> {
  await request<unknown>('/api/v1/auth/2fa/verify', {
    method: 'POST',
    body: JSON.stringify({ partial_token: partialToken, code }),
  })
}

// ── Two-step ───────────────────────────────────────────────────────────

export async function setupTwoStep(opts?: { code?: string; confirmToken?: string }): Promise<TotpSetupResponse> {
  return request<TotpSetupResponse>('/api/v1/auth/2fa/setup', {
    method: 'POST',
    ...(opts?.code ? { body: JSON.stringify({ code: opts.code }) } : {}),
    ...(opts?.confirmToken ? { headers: { 'X-Confirm-Token': opts.confirmToken } } : {}),
  })
}

export async function enableTwoStep(code: string): Promise<void> {
  await request<unknown>('/api/v1/auth/2fa/enable', { method: 'POST', body: JSON.stringify({ code }) })
}

export async function disableTwoStep(code: string): Promise<void> {
  await request<unknown>('/api/v1/auth/2fa/disable', { method: 'POST', body: JSON.stringify({ code }) })
}

// ── Passkeys, sign-ins, sessions ───────────────────────────────────────

export async function listPasskeys(): Promise<PasskeyInfo[]> {
  const data = await request<{ passkeys: PasskeyInfo[] }>('/api/v1/auth/passkeys')
  return data.passkeys
}

export async function deletePasskey(id: string): Promise<void> {
  await request<void>(`/api/v1/auth/passkeys/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

export async function getMySignIns(): Promise<MySignInsResponse> {
  return request<MySignInsResponse>('/api/v1/me/sign-ins')
}

export async function getSessions(): Promise<AccountSession[]> {
  const data = await request<{ sessions: AccountSession[] }>('/api/v1/account/sessions')
  return data.sessions
}

/** Stations and Station apps connected to the account: their own table behind `/account/connected-devices`
 *  (not in the sessions). A server without that route answers 404: the list is then only the sessions. */
export async function getConnectedStations(): Promise<AccountSession[]> {
  type Row = { id: string; name: string; claimed_at?: string | null; last_seen?: string | null; last_used?: string | null }
  try {
    const d = await request<{ devices?: Row[]; apps?: Row[] }>('/api/v1/account/connected-devices')
    const row = (kind: string) => (r: Row): AccountSession => ({
      id: r.id,
      device_name: r.name,
      device_kind: kind,
      country_code: null,
      last_active_at: (kind === 'station' ? r.last_seen : r.last_used) ?? null,
      created_at: r.claimed_at ?? new Date().toISOString(),
      is_current: false,
    })
    return [...(d.devices ?? []).map(row('station')), ...(d.apps ?? []).map(row('station-app'))]
  } catch {
    return []
  }
}

type StationRow = { name: string; claimed_at?: string | null; scopes?: string[] | null }

/** What the server says a Station was granted: the newest connected Station of that name. null when the
 *  server does not say (an older server, or no such row). */
export function pickGrantedScopes(devices: StationRow[], name: string): string[] | null {
  const mine = devices.filter((d) => d.name === name && Array.isArray(d.scopes))
  mine.sort((a, b) => (b.claimed_at ?? '').localeCompare(a.claimed_at ?? ''))
  return mine[0]?.scopes ?? null
}

/** Reads back the scopes the server stored for the Station just approved. */
export async function getGrantedScopes(name: string): Promise<string[] | null> {
  try {
    const d = await request<{ devices?: StationRow[] }>('/api/v1/account/connected-devices')
    return pickGrantedScopes(d.devices ?? [], name)
  } catch {
    return null
  }
}

/** Removes a Station or a Station app; the box learns on its next beat and says it was removed. */
export async function removeConnectedStation(id: string): Promise<void> {
  await request<void>(`/api/v1/account/connected-devices/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

export async function endSession(id: string): Promise<void> {
  await request<void>(`/api/v1/account/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

export async function endOtherSessions(): Promise<number> {
  const data = await request<{ revoked: number }>('/api/v1/account/sessions/revoke-all-others', {
    method: 'POST',
  })
  return data.revoked
}

// ── The account key's copies (I8, task 08) ─────────────────────────────
// Each answer is an opaque blob only core can open. Never log one.

export interface PasswordCopyState {
  /** A copy exists for the account's current password. */
  stored: boolean
  /** The account's password_counter: send it back with a PUT. */
  passwordCounter: number
  /** Base64, 93 bytes. Only for a session from a password sign-in in the last 10 minutes. */
  passwordWrap: string | null
}

export async function getPasswordCopy(): Promise<PasswordCopyState> {
  const data = await request<{ stored: boolean; password_counter: number; password_wrap?: string }>(
    '/api/v1/auth/password-wrap',
  )
  return { stored: data.stored, passwordCounter: data.password_counter, passwordWrap: data.password_wrap ?? null }
}

/** Store a fresh password copy. Same step-up as change-password: a token from confirmPassword(). */
export async function putPasswordCopy(passwordWrap: string, passwordCounter: number, confirmToken: string): Promise<void> {
  await request<void>('/api/v1/auth/password-wrap', {
    method: 'PUT',
    headers: { 'X-Confirm-Token': confirmToken },
    body: JSON.stringify({ password_wrap: passwordWrap, password_counter: passwordCounter }),
  })
}

/** The passkey copy (escrow) of the master key for one credential, base64; null when there is none. */
export async function getPasskeyCopy(credentialId: string): Promise<string | null> {
  try {
    const data = await request<{ encrypted_vault_key: string }>(
      `/api/v1/auth/vault-key-escrow/${encodeURIComponent(credentialId)}`,
    )
    return data.encrypted_vault_key
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null
    throw err
  }
}

// ── Passkey sign-in, the server half ───────────────────────────────────
// The finish answer may carry a session_token: it is never read or kept here (the cookie is the session).

export async function passkeyLoginStart(email: string): Promise<PasskeyLoginStartResponse> {
  return request<PasskeyLoginStartResponse>('/api/v1/auth/passkey/login-start', {
    method: 'POST',
    body: JSON.stringify({ email }),
  })
}

export async function passkeyLoginFinish(credential: unknown, authState: string, userId: string): Promise<{ userId: string | null }> {
  const data = await request<{ user_id?: string }>('/api/v1/auth/passkey/login-finish', {
    method: 'POST',
    body: JSON.stringify({ credential, auth_state: authState, user_id: userId }),
  })
  return { userId: data.user_id ?? null }
}
