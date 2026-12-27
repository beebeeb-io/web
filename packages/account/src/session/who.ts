// Who is signed in, the name, the standing of the account, the session's 30 new days, and the rows of what an answer of the
// server does to the state. Never log a code, a token or a key.
import type { ForgetReason } from '../product'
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

/** The person's name from `GET /api/v1/me/profile`: a display name, else a username; null when none, `known` without an answer. */
export async function readName(http: Http, known: string | null): Promise<string | null> {
  let res: Response
  try {
    res = await http.bare('/api/v1/me/profile', { method: 'GET', credentials: 'include', cache: 'no-store' }, null)
  } catch {
    return known
  }
  if (!res.ok) return known
  const body = await readJson(res)
  if (!body) return known
  const display = typeof body.display_name === 'string' ? body.display_name.trim() : ''
  if (display) return display
  const username = typeof body.username === 'string' ? body.username.trim() : ''
  return username || null
}

/** The standing: `frozen_at` from `/auth/me` and a scheduled deletion. */
export async function readStanding(http: Http, frozenAt: string | null, known: string | null): Promise<AccountStanding> {
  let deletedAfter = known
  try {
    const res = await http.bare('/api/v1/auth/account/deletion', { method: 'GET', credentials: 'include', cache: 'no-store' }, null)
    if (res.ok) {
      const body = await readJson(res)
      if (body) deletedAfter = body.state === 'scheduled' && typeof body.shred_after === 'string' ? body.shred_after : null
    }
  } catch {
    // no answer: what was known stands
  }
  return { frozen: frozenAt !== null, deletedAfter }
}

export type Bare = (path: string, init: RequestInit) => Promise<Response>
/** Payment is missing: reading works, writing does not. Null without an answer. Can be slow: never wait for it before opening. */
export async function readUnpaid(bare: Bare, userId: string): Promise<boolean | null> {
  try {
    const res = await bare('/api/v1/billing/subscription', {
      method: 'GET', credentials: 'include', headers: { 'X-Beebeeb-Expected-User': userId },
    })
    const body = res.ok ? await readJson(res) : null
    if (!body) return null
    return ['read_only', 'suspended', 'terminated'].includes(String(body.billing_state)) || body.account_state === 'lapsed'
  } catch {
    return null
  }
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
  /** Why it last ran in this tab, for each account. Not there: another tab did it, and this one can't tell why. */
  ran: Map<string, ForgetReason>
  run?: (userId: string, why: ForgetReason) => Promise<void> | undefined
  read(key: string): string | null
  write(key: string, value: string): void
  remove(key: string): void
}

const REASONS: readonly ForgetReason[] = ['signed-out-here', 'signed-out-in-another-app', 'another-account', 'signed-out-elsewhere']
interface Pending { id: string; why: ForgetReason }

/** `id:why` with a space between them. An id without a reason was stored before there were reasons: somebody signed out here. */
const readPending = (place: ForgetPlace): Pending[] => (place.read(place.forgetKey) ?? '').split(' ').filter(Boolean).map((entry) => {
  const at = entry.lastIndexOf(':')
  const why = REASONS.find((reason) => reason === entry.slice(at + 1))
  return at > 0 && why ? { id: entry.slice(0, at), why } : { id: entry, why: 'signed-out-here' }
})
const writePending = (place: ForgetPlace, all: Pending[]): void =>
  all.length ? place.write(place.forgetKey, all.map((p) => `${p.id}:${p.why}`).join(' ')) : place.remove(place.forgetKey)
const addPending = (place: ForgetPlace, id: string, why: ForgetReason): void =>
  writePending(place, [...readPending(place).filter((p) => p.id !== id), { id, why }])

/** The accounts `onForget` still has to clear. */
export const pendingForget = (place: ForgetPlace): string[] => readPending(place).map((p) => p.id)
/** Why it has to, for one of them. */
export const pendingReason = (place: ForgetPlace, id: string): ForgetReason | null => readPending(place).find((p) => p.id === id)?.why ?? null
export const dropPending = (place: ForgetPlace, id: string): void => writePending(place, readPending(place).filter((p) => p.id !== id))

export function runOnForget(place: ForgetPlace, userId: string, reason: ForgetReason): Promise<boolean> {
  // What was still to be done for this account keeps its reason. Only signing out here or on another device goes over it: the other two
  // say no more than that this app could not ask, and somebody may have answered before.
  const asked = reason === 'signed-out-here' || reason === 'signed-out-elsewhere'
  const why = asked ? reason : pendingReason(place, userId) ?? reason
  place.ran.set(userId, why)
  const body = async (): Promise<boolean> => {
    const run = place.run
    if (!run) {
      dropPending(place, userId)
      if (place.read(place.userKey) === userId) place.remove(place.userKey)
      return true
    }
    // Before it runs: a tab that is closed meanwhile leaves the reason behind.
    addPending(place, userId, why)
    for (let i = 0; i < FORGET_TRIES; i++) {
      let ok = false
      try {
        const p = Promise.resolve().then(() => run(userId, why) ?? Promise.resolve())
        ok = await timeoutOk(p, FORGET_EACH_MS)
      } catch {
        ok = false
      }
      if (ok) {
        dropPending(place, userId)
        if (place.read(place.userKey) === userId) place.remove(place.userKey)
        return true
      }
    }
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
    if (result === null) addPending(place, userId, why)
    return result ?? false
  })()
}

// ── What an answer of the server does to the state ─────────────────────

/** The server left it when somebody signed out in one of our web apps here. */
export const hasSignedOutCookie = (): boolean => {
  try { return typeof document !== 'undefined' && document.cookie.split(/;\s*/).includes('bb_signed_out=1') } catch { return false }
}

/** Why `onForget` runs for a row. With the cookie there it can't be told whether another app or another device did it: then nobody was asked. */
const reasonOf = (row: 'device_revoked' | 'signed_out_cookie' | 'deleted'): ForgetReason =>
  row === 'signed_out_cookie' || (row === 'device_revoked' && hasSignedOutCookie()) ? 'signed-out-in-another-app' : 'signed-out-elsewhere'

export type LossRow = 'device_revoked' | 'signed_out_cookie' | 'unauthorized' | 'suspended' | 'deleted'

export interface LossDeps {
  /** The account it was; at least from storage when the state no longer says. */
  userId: string | null
  closeKeys(): void
  clearStored(): Promise<void>
  forget(userId: string, why: ForgetReason): Promise<boolean>
  dropUser(): void
  loading(): void
  signedOut(notice?: SignedOutNotice): void
}

/** The rows of "What an answer of the server does": the keys leave the browser at once. */
export async function applyLoss(row: LossRow, deps: LossDeps): Promise<void> {
  deps.closeKeys()
  const cleared = deps.clearStored()
  if (row === 'suspended') {
    deps.signedOut('account-suspended')
    await cleared
    return
  }
  if (row === 'unauthorized') {
    deps.signedOut('session-ended')
    await cleared
    return
  }
  const id = deps.userId
  if (id !== null) {
    deps.loading()
    await deps.forget(id, reasonOf(row))
  }
  await cleared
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
  settle(me: Me): Promise<void>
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
    // 401 and 409: one GET /auth/me decides before anything is cleared
    const ans = await deps.check()
    if (ans.kind === 'ok') return deps.settle(ans.me)
    if (ans.kind === 'refused') return now(ans.why)
    if (ans.kind === 'error') return
    if (why === 'device_revoked') return deps.loss('device_revoked')
    if (hasSignedOutCookie()) return deps.loss('signed_out_cookie')
    if (deps.hadUser()) return deps.loss('unauthorized')
    deps.closeKeys()
    deps.signedOutHere()
  }
  return (why) => {
    queue = queue.then(() => run(why), () => run(why))
    return queue
  }
}
