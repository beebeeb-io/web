/**
 * The link in the account deletion email: `<APP_URL>/account/delete/confirm#t=<token>`.
 *
 * The link is the credential, so every call works without a session. Same rules as
 * `erase-request-link.ts`: the token travels in a JSON body only, a plain `fetch` without cookies
 * or referrer, and no import of `./api` (which pulls in the crypto worker). Each call sends one
 * request: a confirm is never repeated without a new press.
 */
import { getApiUrl } from '@beebeeb/shared'
import type { LinkDeps } from './erase-request-link'
import { rateLimitPauseMs } from './rate-limit-backoff'

/** What happens after the link is confirmed. One sentence, the same on every page that names a deletion. */
export const DELETE_AFTER_CONFIRM =
  'After you confirm, your account keeps working as usual on every device for 30 days. Until an hour before the end you can change your mind with the same link. After that, your account and everything in it is deleted, and nothing can bring it back, not you, not Beebeeb.'

/** A plan that renews through Apple goes on after the account is gone. The same words on every page that names a deletion. */
export const STORE_RENEWAL_TEXT =
  "Your plan is paid through Apple, and deleting your account doesn't stop it: only you can, in your App Store subscriptions. Until you do, Apple keeps charging you."
/** The same where the deletion is still to be asked for or confirmed. */
export const STORE_RENEWAL_TEXT_BEFORE = `Your account is not deleted yet. ${STORE_RENEWAL_TEXT}`
export const STORE_RENEWAL_LINK = 'Open App Store subscriptions'
export const APPLE_SUBSCRIPTIONS_URL = 'https://apps.apple.com/account/subscriptions'
export type Store = 'apple' | 'google_play'
export const NOT_DELETED_YET = 'Your account is not deleted yet.'
export const GOOGLE_RENEWAL_TEXT =
  "Your plan is paid through Google Play, and deleting your account doesn't stop it: only you can, in your Google Play subscriptions. Until you do, Google keeps charging you."
export const STORE_WORDS: Record<Store, { text: string; link: string; url: string }> = {
  apple: { text: STORE_RENEWAL_TEXT, link: STORE_RENEWAL_LINK, url: APPLE_SUBSCRIPTIONS_URL },
  google_play: { text: GOOGLE_RENEWAL_TEXT, link: 'Open Google Play subscriptions', url: 'https://play.google.com/store/account/subscriptions' },
}
/** The stores that renew, Apple first. A server that names none knows only Apple. */
export function storesOf(body: Record<string, unknown>): Store[] {
  if (body.store_subscription_active !== true) return []
  const named = Array.isArray(body.store_subscriptions) ? body.store_subscriptions : []
  const stores = (['apple', 'google_play'] as const).filter((s) => named.includes(s))
  return stores.length > 0 ? stores : ['apple']
}

/** Why a call did not get through. `no-answer`: it may have arrived, so the outcome is unknown. */
export type DeleteLinkProblem = 'offline' | 'rate-limited' | 'no-answer'

export type DeleteConfirmResult =
  /** Scheduled: the account works as usual until `shredAfter` and can be kept until `cancelUntil`.
   *  `storeRenews`: a plan still renews through a store, which the deletion does not stop. */
  | { kind: 'scheduled'; shredAfter: string; cancelUntil: string; storeRenews?: Store[] }
  /** A live subscription refuses it. Nothing changed and the link stays valid. */
  | { kind: 'subscription' }
  /** We put the account on hold. Nothing changed and the link stays valid. */
  | { kind: 'on-hold' }
  /** Used, replaced, expired or never valid: the server says one thing for all. */
  | { kind: 'invalid' }
  | { kind: 'problem'; problem: DeleteLinkProblem }

export type DeleteCancelResult = { kind: 'kept' } | { kind: 'invalid' } | { kind: 'problem'; problem: DeleteLinkProblem }

export interface DeleteLinkDeps extends LinkDeps {
  online?: boolean
}

type Answer = { status: number; body: Record<string, unknown> } | DeleteLinkProblem

/** A call without an answer by then counts as `no-answer`, so the page never waits without end. */
const ANSWER_TIMEOUT_MS = 20_000

async function post(action: 'delete-check' | 'delete-confirm' | 'delete-cancel', token: string, deps: DeleteLinkDeps): Promise<Answer> {
  // Checked before sending, so "you are offline" also means that nothing went out.
  if (!(deps.online ?? navigator.onLine)) return 'offline'
  // The app holds every request during this pause: a press would wait here and look like a lost answer.
  if (rateLimitPauseMs() > 0) return 'rate-limited'
  const doFetch = deps.fetchImpl ?? fetch
  // Not `AbortSignal.timeout`: Safari 15 does not have it.
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), ANSWER_TIMEOUT_MS)
  try {
    const res = await doFetch(`${deps.apiUrl ?? getApiUrl()}/api/v1/auth/account/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ token }),
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      signal: abort.signal,
    })
    if (res.status === 429) return 'rate-limited'
    const body: unknown = await res.json()
    return body && typeof body === 'object' ? { status: res.status, body: body as Record<string, unknown> } : 'no-answer'
  } catch {
    return 'no-answer'
  } finally {
    clearTimeout(timer)
  }
}

export interface DeleteLinkCheck {
  /** The stores whose plan still renews. */
  stores: Store[]
  /** The deletion is confirmed already, and this link can still stop it. */
  scheduled: boolean
  /** False when the server says the deletion can no longer be stopped. */
  canCancel: boolean
  /** Null when the server does not say. */
  shredAfter: string | null
  cancelUntil: string | null
}

/**
 * Asked once when the page opens. It changes nothing and does not spend the link. Any answer but a
 * clear yes (an older server, too many tries, offline) counts as no. Never throws.
 */
export async function checkDeleteLink(token: string, deps: DeleteLinkDeps = {}): Promise<DeleteLinkCheck> {
  const answer = await post('delete-check', token, deps)
  const body = typeof answer !== 'string' && answer.status === 200 ? answer.body : {}
  return {
    stores: storesOf(body),
    scheduled: body.scheduled === true,
    canCancel: body.can_cancel !== false,
    shredAfter: isDate(body.shred_after) ? body.shred_after : null,
    cancelUntil: isDate(body.cancel_until) ? body.cancel_until : null,
  }
}

/** Never throws. */
export async function confirmDeleteByLink(token: string, deps: DeleteLinkDeps = {}): Promise<DeleteConfirmResult> {
  const answer = await post('delete-confirm', token, deps)
  if (typeof answer === 'string') return { kind: 'problem', problem: answer }
  const { status, body } = answer
  if (status === 200 && isDate(body.shred_after) && isDate(body.cancel_until)) {
    const stores = storesOf(body)
    return {
      kind: 'scheduled',
      shredAfter: body.shred_after,
      cancelUntil: body.cancel_until,
      ...(stores.length > 0 && { storeRenews: stores }),
    }
  }
  if (status === 409 && body.error === 'delete_subscription_active') return { kind: 'subscription' }
  if (status === 403 && body.error === 'account_frozen') return { kind: 'on-hold' }
  if (status === 404 && body.error === 'delete_link_invalid') return { kind: 'invalid' }
  return { kind: 'problem', problem: 'no-answer' }
}

/** Keeps the account: stops the deletion this same link scheduled. Never throws. */
export async function cancelDeleteByLink(token: string, deps: DeleteLinkDeps = {}): Promise<DeleteCancelResult> {
  const answer = await post('delete-cancel', token, deps)
  if (typeof answer === 'string') return { kind: 'problem', problem: answer }
  const { status, body } = answer
  if (status === 200 && body.cancelled === true) return { kind: 'kept' }
  if (status === 404 && body.error === 'delete_link_invalid') return { kind: 'invalid' }
  return { kind: 'problem', problem: 'no-answer' }
}

function isDate(value: unknown): value is string {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value))
}
