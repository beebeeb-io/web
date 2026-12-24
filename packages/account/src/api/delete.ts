// The calls of deleting an account. Signed-in calls go through `account.json`; the link in the email works signed out and
// with the plain `fetch`, without a cookie. The server keeps the state: none, requested (link out), scheduled.
import { ApiError } from '@beebeeb/shared'
import type { AccountClient } from '../types'

export interface DeleteLinkSent {
  email_link_sent: boolean
  link_expires_at: string | null
  scheduled: boolean
}

export interface DeletionCancelAnswer {
  cancelled: boolean
  not_restored: string[]
}

export type DeletionState =
  | { readonly kind: 'none' }
  | { readonly kind: 'requested'; readonly linkExpiresAt: string | null }
  | {
    readonly kind: 'scheduled'
    readonly cancelUntil: string | null
    readonly shredAfter: string
    readonly storeSubscribes: boolean
    readonly onHold: boolean
  }

interface DeletionAnswer {
  state?: string
  link_expires_at?: string | null
  cancel_until?: string | null
  shred_after?: string | null
  store_subscription_active?: boolean
  on_hold?: boolean
}

/** `GET /api/v1/auth/account/deletion`: where the signed-in account stands in deleting. */
export async function getDeletion(account: AccountClient): Promise<DeletionState> {
  const answer = await account.json<DeletionAnswer>('/api/v1/auth/account/deletion')
  if (answer.state === 'scheduled' && answer.shred_after) {
    return {
      kind: 'scheduled',
      cancelUntil: answer.cancel_until ?? null,
      shredAfter: answer.shred_after,
      storeSubscribes: answer.store_subscription_active === true,
      onHold: answer.on_hold === true,
    }
  }
  if (answer.state === 'requested') return { kind: 'requested', linkExpiresAt: answer.link_expires_at ?? null }
  return { kind: 'none' }
}

function sentAnswer(answer: Partial<DeleteLinkSent> | null | undefined): DeleteLinkSent {
  return {
    email_link_sent: answer?.email_link_sent !== false,
    link_expires_at: answer?.link_expires_at ?? null,
    scheduled: answer?.scheduled === true,
  }
}

/** `POST /api/v1/auth/account/delete-request`: sends the link. Needs the password step-up token; a code when two-factor is on. */
export async function requestDelete(
  account: AccountClient,
  confirmToken: string,
  options: { code?: string; storeRenewalKnown?: boolean } = {},
): Promise<DeleteLinkSent> {
  const body: { code?: string; store_renewal_known?: boolean } = {}
  if (options.code) body.code = options.code
  if (options.storeRenewalKnown) body.store_renewal_known = true
  const answer = await account.json<Partial<DeleteLinkSent>>('/api/v1/auth/account/delete-request', {
    method: 'POST',
    body,
    headers: { 'X-Confirm-Token': confirmToken },
  })
  return sentAnswer(answer)
}

/** `POST /api/v1/auth/account/delete-resend`: sends the link again. A new link; the old one stops working. */
export async function resendDeleteLink(account: AccountClient): Promise<DeleteLinkSent> {
  const answer = await account.json<Partial<DeleteLinkSent>>('/api/v1/auth/account/delete-resend', { method: 'POST' })
  return sentAnswer(answer)
}

/** `POST /api/v1/auth/account/delete-cancel` while signed in: stops a scheduled deletion. Needs the password step-up token. */
export async function cancelScheduledDelete(account: AccountClient, confirmToken: string): Promise<DeletionCancelAnswer> {
  const answer = await account.json<{ cancelled?: boolean; not_restored?: string[] }>('/api/v1/auth/account/delete-cancel', {
    method: 'POST',
    body: {},
    headers: { 'X-Confirm-Token': confirmToken },
  })
  return { cancelled: answer?.cancelled !== false, not_restored: answer?.not_restored ?? [] }
}

/** The words a store plan needs, from Drive's account-delete-link. */
export const STORE_RENEWAL_TEXT =
  "Your plan is paid through Apple, and deleting your account doesn't stop it: only you can, in your App Store subscriptions. Until you do, Apple keeps charging you."
export const STORE_RENEWAL_TEXT_BEFORE = `Your account is not deleted yet. ${STORE_RENEWAL_TEXT}`
export const STORE_RENEWAL_LINK = 'Open App Store subscriptions'
export const APPLE_SUBSCRIPTIONS_URL = 'https://apps.apple.com/account/subscriptions'
export const GOOGLE_RENEWAL_TEXT =
  "Your plan is paid through Google Play, and deleting your account doesn't stop it: only you can, in Google Play subscriptions. Until you do, Google keeps charging you."
export const GOOGLE_RENEWAL_TEXT_BEFORE = `Your account is not deleted yet. ${GOOGLE_RENEWAL_TEXT}`
export const GOOGLE_RENEWAL_LINK = 'Open Google Play subscriptions'
export const GOOGLE_PLAY_SUBSCRIPTIONS_URL = 'https://play.google.com/store/account/subscriptions'
export const STORE_UNKNOWN_RENEWAL_TEXT =
  "Your plan is billed by a store, and deleting your account doesn't stop it: only you can stop it there. Until you do, the store keeps charging you."

// ── The link from the email ────────────────────────────────────────────
// The link page belongs to the account app: `/account/delete/confirm#t=<token>`. Nothing here needs a session.

export type DeleteLinkAction = 'delete-check' | 'delete-confirm' | 'delete-cancel'

export interface DeleteLinkStatus {
  valid: boolean
  scheduled: boolean
  storeRenews: boolean
}

export interface DeleteLinkSchedule {
  shredAfter: string
  cancelUntil: string | null
  storeRenews: boolean
}

export type DeleteLinkCheck =
  | { kind: 'checked'; status: DeleteLinkStatus }
  | { kind: 'invalid' }
  | { kind: 'problem'; text: string }

export type DeleteLinkConfirm =
  | { kind: 'scheduled'; schedule: DeleteLinkSchedule }
  | { kind: 'subscription' }
  | { kind: 'invalid' }
  | { kind: 'problem'; text: string }

export type DeleteLinkCancel = { kind: 'cancelled' } | { kind: 'invalid' } | { kind: 'problem'; text: string }

const LINK_OFFLINE = 'No connection. Check your internet and try again.'
const LINK_FAILED = 'That did not work. Try again.'
const LINK_SERVER = 'Something went wrong on our side. Try again in a moment.'
const LINK_RATE = 'Too many attempts. Wait a moment and try again.'

type LinkResult<T> = { kind: 'ok'; value: T } | { kind: 'invalid' } | { kind: 'subscription' } | { kind: 'problem'; text: string }

function parseJson<T>(text: string): T | null {
  try {
    return JSON.parse(text) as T
  } catch {
    return null
  }
}

async function postLink<T>(account: AccountClient, action: DeleteLinkAction, token: string): Promise<LinkResult<T>> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return { kind: 'problem', text: LINK_OFFLINE }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 20_000)
  try {
    const response = await fetch(`${account.server.apiOrigin}/api/v1/auth/account/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      signal: controller.signal,
    })
    const text = await response.text()
    if (response.ok) {
      const value = parseJson<T>(text)
      return value === null ? { kind: 'problem', text: LINK_SERVER } : { kind: 'ok', value }
    }
    const failure = parseJson<{ error?: string; code?: string; message?: string }>(text) ?? {}
    const code = failure.code ?? failure.error
    if (response.status === 404 || code === 'delete_link_invalid' || code === 'link_invalid') return { kind: 'invalid' }
    if (response.status === 409 && code === 'delete_subscription_active') return { kind: 'subscription' }
    if (response.status === 429) return { kind: 'problem', text: LINK_RATE }
    if (response.status >= 500) return { kind: 'problem', text: LINK_SERVER }
    return { kind: 'problem', text: failure.message || LINK_FAILED }
  } catch {
    return { kind: 'problem', text: LINK_OFFLINE }
  } finally {
    clearTimeout(timer)
  }
}

/** `POST /api/v1/auth/account/delete-check`: does the link work, and is the deletion scheduled already? */
export async function checkDeleteLink(account: AccountClient, token: string): Promise<DeleteLinkCheck> {
  const result = await postLink<{ valid?: boolean; scheduled?: boolean; store_subscription_active?: boolean }>(account, 'delete-check', token)
  if (result.kind === 'ok') {
    return {
      kind: 'checked',
      status: { valid: result.value.valid === true, scheduled: result.value.scheduled === true, storeRenews: result.value.store_subscription_active === true },
    }
  }
  if (result.kind === 'subscription') return { kind: 'problem', text: LINK_FAILED }
  return result
}

/** `POST /api/v1/auth/account/delete-confirm`: uses the link once. The account works until `shredAfter`. */
export async function confirmDeleteLink(account: AccountClient, token: string): Promise<DeleteLinkConfirm> {
  const result = await postLink<{ scheduled?: boolean; shred_after?: string; cancel_until?: string | null; store_subscription_active?: boolean }>(
    account,
    'delete-confirm',
    token,
  )
  if (result.kind === 'ok') {
    const shredAfter = result.value.shred_after
    if (!shredAfter) return { kind: 'problem', text: LINK_FAILED }
    return {
      kind: 'scheduled',
      schedule: { shredAfter, cancelUntil: result.value.cancel_until ?? null, storeRenews: result.value.store_subscription_active === true },
    }
  }
  return result
}

/** `POST /api/v1/auth/account/delete-cancel` with the link: stops a scheduled deletion without a password. */
export async function cancelDeleteLink(account: AccountClient, token: string): Promise<DeleteLinkCancel> {
  const result = await postLink<{ cancelled?: boolean }>(account, 'delete-cancel', token)
  if (result.kind === 'ok') {
    if (result.value.cancelled === true) return { kind: 'cancelled' }
    return { kind: 'problem', text: LINK_FAILED }
  }
  if (result.kind === 'subscription') return { kind: 'problem', text: LINK_FAILED }
  return result
}

/** 404 and `delete_link_invalid` mean the link is dead or already used. */
export function isDeadLink(e: unknown): boolean {
  if (!(e instanceof ApiError)) return false
  return e.status === 404 || e.code === 'delete_link_invalid' || e.code === 'link_invalid'
}
