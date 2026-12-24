// Who is signed in, the name, the standing of the account, and the session's 30 new days.
import type { AccountProfile, AccountStanding } from '../types'
import type { Http, Refusal } from './inner'

export interface Me {
  userId: string
  email: string
  frozenAt: string | null
}

export type MeAnswer =
  | { kind: 'ok'; me: Me }
  | { kind: 'none' }
  | { kind: 'refused'; why: Refusal }
  | { kind: 'error' }

async function readJson(res: Response): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = JSON.parse(await res.text())
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>
    return null
  } catch {
    return null
  }
}

function errorCode(body: Record<string, unknown> | null): string | undefined {
  if (!body) return undefined
  if (typeof body.code === 'string') return body.code
  if (typeof body.error === 'string') return body.error
  return undefined
}

/** `GET /api/v1/auth/me` with the cookie. One call of its own, never through `refused`. */
export async function readMe(http: Http): Promise<MeAnswer> {
  let res: Response
  try {
    res = await http.bare('/api/v1/auth/me', { method: 'GET', credentials: 'include', cache: 'no-store' }, null)
  } catch {
    return { kind: 'error' }
  }
  if (res.status === 200) {
    const body = await readJson(res)
    if (!body) return { kind: 'error' }
    const userId = typeof body.user_id === 'string' ? body.user_id : null
    const email = typeof body.email === 'string' ? body.email : null
    if (!userId || !email) return { kind: 'error' }
    const frozenAt = typeof body.frozen_at === 'string' ? body.frozen_at : null
    return { kind: 'ok', me: { userId, email, frozenAt } }
  }
  if (res.status === 401) return { kind: 'none' }
  if (res.status === 403) {
    const body = await readJson(res)
    const code = errorCode(body)
    if (code === 'account_suspended') return { kind: 'refused', why: 'account_suspended' }
    if (code === 'account_deleted') return { kind: 'refused', why: 'account_deleted' }
    if (code === 'device_revoked') return { kind: 'refused', why: 'device_revoked' }
    return { kind: 'error' }
  }
  if (res.status === 409) {
    const body = await readJson(res)
    if (errorCode(body) === 'account_mismatch') return { kind: 'refused', why: 'account_mismatch' }
    return { kind: 'error' }
  }
  return { kind: 'error' }
}

/** The person's name from `GET /api/v1/me/profile`, as a display name, else a username; null when none. */
export async function readName(http: Http): Promise<string | null> {
  let res: Response
  try {
    res = await http.bare('/api/v1/me/profile', { method: 'GET', credentials: 'include', cache: 'no-store' }, null)
  } catch {
    return null
  }
  if (!res.ok) return null
  const body = await readJson(res)
  if (!body) return null
  const display = typeof body.display_name === 'string' ? body.display_name.trim() : ''
  if (display) return display
  const username = typeof body.username === 'string' ? body.username.trim() : ''
  return username || null
}

/** The standing of the account: `frozen_at` from `/auth/me` and a scheduled deletion. */
export async function readStanding(http: Http, frozenAt: string | null): Promise<AccountStanding> {
  let deletedAfter: string | null = null
  try {
    const res = await http.bare('/api/v1/auth/account/deletion', { method: 'GET', credentials: 'include', cache: 'no-store' }, null)
    if (res.ok) {
      const body = await readJson(res)
      if (body && body.state === 'scheduled' && typeof body.shred_after === 'string') deletedAfter = body.shred_after
    }
  } catch {
    // no answer: keep the frozen part
  }
  return { frozen: frozenAt !== null, deletedAfter }
}

function initialsOf(name: string | null, email: string): string {
  if (name) {
    const parts = name.trim().split(/\s+/).filter(Boolean)
    if (parts.length >= 2) {
      const a = parts[0]?.[0] ?? ''
      const b = parts[parts.length - 1]?.[0] ?? ''
      const out = `${a}${b}`.toUpperCase()
      if (out) return out
    } else if (parts.length === 1) {
      const one = parts[0]?.slice(0, 2).toUpperCase() ?? ''
      if (one) return one
    }
  }
  const local = email.split('@')[0] ?? ''
  const two = local.slice(0, 2).toUpperCase()
  return two || '?'
}

export function buildProfile(userId: string, email: string, name: string | null): AccountProfile {
  return { userId, email, name, initials: initialsOf(name, email), label: name ?? email }
}

/** At each start and once a day: the session gets its next 30 days. With the cookie, no body; the answer is ignored. */
export async function upgradeSession(http: Http): Promise<void> {
  try {
    await http.bare('/api/v1/auth/upgrade-session', { method: 'POST', credentials: 'include', cache: 'no-store' }, null)
  } catch {
    // next time
  }
}

const VISIBLE_AFTER_MS = 60_000
const DAY_MS = 24 * 60 * 60 * 1000

export interface WhoTimers {
  stop(): void
}

/** The daily upgrade and the refresh when a tab becomes visible after a minute. */
export function startWhoTimers(http: Http, refresh: () => Promise<void>): WhoTimers {
  let hiddenAt: number | null = null
  let stopped = false
  const onVisibility = () => {
    if (stopped || typeof document === 'undefined') return
    if (document.visibilityState === 'hidden') {
      hiddenAt = Date.now()
      return
    }
    if (document.visibilityState !== 'visible') return
    const since = hiddenAt
    hiddenAt = null
    if (since !== null && Date.now() - since >= VISIBLE_AFTER_MS) void refresh()
  }
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
  const timer = setInterval(() => {
    if (stopped) return
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
    void upgradeSession(http)
  }, DAY_MS)
  return {
    stop() {
      stopped = true
      clearInterval(timer)
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
    },
  }
}
