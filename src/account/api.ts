// The account app's API calls. Written here instead of imported from src/lib/api-*: those
// helpers store the session token and e-mail in localStorage after a sign-in. This origin keeps
// nothing: the session is the httpOnly cookie on the API, and every call carries it.
import {
  markSessionConfirmed,
  clearSessionConfirmed,
  request,
  setApiUrl,
  type AccountSession,
  type AuthUser,
  type MySignInsResponse,
  type PasskeyInfo,
  type TotpSetupResponse,
} from '@beebeeb/shared'

export const API_URL: string = import.meta.env.VITE_API_URL || 'https://api.beebeeb.io'
setApiUrl(API_URL)

// ── Session ────────────────────────────────────────────────────────────

export async function getMe(): Promise<AuthUser> {
  const user = await request<AuthUser>('/api/v1/auth/me')
  markSessionConfirmed()
  return user
}

/** Ends the session on the API. The cookie is shared, so Drive in this browser is signed out too. */
export async function signOut(): Promise<void> {
  try {
    await request<void>('/api/v1/auth/logout', { method: 'POST' })
  } finally {
    clearSessionConfirmed()
  }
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

export async function endSession(id: string): Promise<void> {
  await request<void>(`/api/v1/account/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

export async function endOtherSessions(): Promise<number> {
  const data = await request<{ revoked: number }>('/api/v1/account/sessions/revoke-all-others', {
    method: 'POST',
  })
  return data.revoked
}
