// Who is signed in, the name, the standing of the account, the session's 30 new days, and the rows of what an answer of the
// server does to the state. Never log a code, a token or a key.
import type { AccountProfile, AccountStanding, SignedOutNotice } from '../types'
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
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function errorCode(body: Record<string, unknown> | null): string | undefined {
  if (!body) return undefined
  return typeof body.code === 'string' ? body.code : typeof body.error === 'string' ? body.error : undefined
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
    if (!body || typeof body.user_id !== 'string' || typeof body.email !== 'string') return { kind: 'error' }
    const frozenAt = typeof body.frozen_at === 'string' ? body.frozen_at : null
    return { kind: 'ok', me: { userId: body.user_id, email: body.email, frozenAt } }
  }
  if (res.status === 401) {
    const code = errorCode(await readJson(res))
    if (code === 'device_revoked') return { kind: 'refused', why: 'device_revoked' }
    return { kind: 'none' }
  }
  if (res.status === 403 || res.status === 409) {
    const code = errorCode(await readJson(res))
    if (code === 'account_suspended') return { kind: 'refused', why: 'account_suspended' }
    if (code === 'account_deleted') return { kind: 'refused', why: 'account_deleted' }
    if (code === 'device_revoked') return { kind: 'refused', why: 'device_revoked' }
    if (code === 'account_mismatch') return { kind: 'refused', why: 'account_mismatch' }
  }
  return { kind: 'error' }
}

/** The person's name from `GET /api/v1/me/profile`: a display name, else a username; null when none. */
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

/** The standing: `frozen_at` from `/auth/me` and a scheduled deletion. */
export async function readStanding(http: Http, frozenAt: string | null): Promise<AccountStanding> {
  let deletedAfter: string | null = null
  try {
    const res = await http.bare('/api/v1/auth/account/deletion', { method: 'GET', credentials: 'include', cache: 'no-store' }, null)
    if (res.ok) {
      const body = await readJson(res)
      if (body && body.state === 'scheduled' && typeof body.shred_after === 'string') deletedAfter = body.shred_after
    }
  } catch {
    // no answer: the frozen part stands
  }
  return { frozen: frozenAt !== null, deletedAfter }
}

function initialsOf(name: string | null, email: string): string {
  if (name) {
    const parts = name.trim().split(/\s+/).filter(Boolean)
    if (parts.length >= 2) {
      const out = `${parts[0]?.[0] ?? ''}${parts[parts.length - 1]?.[0] ?? ''}`.toUpperCase()
      if (out) return out
    } else if (parts.length === 1) {
      const one = parts[0]?.slice(0, 2).toUpperCase() ?? ''
      if (one) return one
    }
  }
  return email.split('@')[0]?.slice(0, 2).toUpperCase() || '?'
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
    if (!stopped) void upgradeSession(http)
  }, DAY_MS)
  return {
    stop() {
      stopped = true
      clearInterval(timer)
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
    },
  }
}

// ── onForget: 15 seconds, three times; else the account id stays under `forget` ─────────────────────

export const FORGET_EACH_MS = 15_000
export const FORGET_TRIES = 3

function timeoutOk<T>(p: Promise<T>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false
    const finish = (ok: boolean) => {
      if (done) return
      done = true
      clearTimeout(t)
      resolve(ok)
    }
    const t = setTimeout(() => finish(false), ms)
    p.then(() => finish(true), () => finish(false))
  })
}

export interface ForgetPlace {
  /** `localStorage` key of `forget` and of `user`. */
  forgetKey: string
  userKey: string
  /** The Web Lock name, so that one tab runs it. */
  lockName: string
  run?: (userId: string) => Promise<void> | undefined
  read(key: string): string | null
  write(key: string, value: string): void
  remove(key: string): void
}

export function runOnForget(place: ForgetPlace, userId: string): Promise<boolean> {
  const body = async (): Promise<boolean> => {
    const run = place.run
    if (!run) {
      place.remove(place.forgetKey)
      if (place.read(place.userKey) === userId) place.remove(place.userKey)
      return true
    }
    for (let i = 0; i < FORGET_TRIES; i++) {
      let ok = false
      try {
        const p = Promise.resolve().then(() => run(userId) ?? Promise.resolve())
        ok = await timeoutOk(p, FORGET_EACH_MS)
      } catch {
        ok = false
      }
      if (ok) {
        place.remove(place.forgetKey)
        if (place.read(place.userKey) === userId) place.remove(place.userKey)
        return true
      }
    }
    place.write(place.forgetKey, userId)
    return false
  }
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined
  if (!locks || typeof locks.request !== 'function') return body()
  return (async () => {
    let result: boolean | null = null
    try {
      await locks.request(place.lockName, { ifAvailable: true }, async (lock) => {
        if (lock) result = await body()
      })
    } catch {
      return body()
    }
    if (result === null) place.write(place.forgetKey, userId)
    return result ?? false
  })()
}

// ── What an answer of the server does to the state ─────────────────────

export type LossRow = 'device_revoked' | 'signed_out_cookie' | 'unauthorized' | 'suspended' | 'deleted'

export interface LossDeps {
  /** The account it was; at least from storage when the state no longer says. */
  userId: string | null
  closeKeys(): void
  clearStored(): Promise<void>
  forget(userId: string): Promise<boolean>
  dropUser(): void
  loading(): void
  signedOut(notice?: SignedOutNotice): void
}

/** The rows of "What an answer of the server does": the keys leave the browser at once. */
export async function applyLoss(row: LossRow, deps: LossDeps): Promise<void> {
  deps.closeKeys()
  if (row === 'suspended') {
    deps.signedOut('account-suspended')
    return
  }
  if (row === 'unauthorized') {
    deps.signedOut('session-ended')
    return
  }
  const id = deps.userId
  if (id !== null) {
    deps.loading()
    await deps.forget(id)
  }
  await deps.clearStored()
  deps.dropUser()
  const notice: SignedOutNotice | undefined =
    row === 'device_revoked' ? 'signed-out-elsewhere' : row === 'deleted' ? 'account-deleted' : undefined
  deps.signedOut(notice)
}

// ── localStorage, with blocked storage being no storage at all ─────────

const ls = (): Storage | null => {
  try { return typeof localStorage === 'undefined' ? null : localStorage } catch { return null }
}
export const readRaw = (k: string): string | null => {
  try { return ls()?.getItem(k) ?? null } catch { return null }
}
export const writeRaw = (k: string, v: string): void => {
  try { ls()?.setItem(k, v) } catch { /* this tab only */ }
}
export const removeRaw = (k: string): void => {
  try { ls()?.removeItem(k) } catch { /* blocked */ }
}

// ── The answer of the server: the state rows for a refused or gone session ────────────────────────

export interface RefusalDeps {
  loss(row: LossRow): Promise<void>
  /** `GET /auth/me` of the cookie, one call of its own. */
  check(): Promise<MeAnswer>
  settle(me: Me, restore: boolean): Promise<void>
  closeKeys(): void
  /** No session of this app was known here. */
  hadUser(): boolean
  signedOutHere(): void
}

/** One at a time. A 401 is decided by one `GET /auth/me` before anything is cleared. */
export function makeRefusalHandler(deps: RefusalDeps): (why: Refusal) => Promise<void> {
  let queue: Promise<void> = Promise.resolve()
  const now = async (why: Refusal): Promise<void> => {
    if (why === 'account_suspended') return deps.loss('suspended')
    if (why === 'account_deleted') return deps.loss('deleted')
    if (why === 'device_revoked') return deps.loss('device_revoked')
    deps.closeKeys()
  }
  const run = async (why: Refusal): Promise<void> => {
    if (why === 'account_suspended') return deps.loss('suspended')
    if (why === 'account_deleted') return deps.loss('deleted')
    if (why === 'account_mismatch') {
      deps.closeKeys()
      const ans = await deps.check()
      if (ans.kind === 'ok') return deps.settle(ans.me, false)
      if (ans.kind === 'refused') return now(ans.why)
      return
    }
    // 401: one GET /auth/me decides before anything is cleared
    const ans = await deps.check()
    if (ans.kind === 'ok') return deps.settle(ans.me, true)
    if (ans.kind === 'refused') return now(ans.why)
    if (ans.kind === 'error') return
    if (why === 'device_revoked') return deps.loss('device_revoked')
    const hasCookie = (() => {
      try { return typeof document !== 'undefined' && document.cookie.split(/;\s*/).includes('bb_signed_out=1') } catch { return false }
    })()
    if (hasCookie) return deps.loss('signed_out_cookie')
    if (deps.hadUser()) return deps.loss('unauthorized')
    deps.closeKeys()
    deps.signedOutHere()
  }
  return (why) => {
    queue = queue.then(() => run(why), () => run(why))
    return queue
  }
}
