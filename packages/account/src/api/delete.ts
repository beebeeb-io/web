// The signed-in calls of deleting an account, through `account.json`. The server keeps the state: none, requested (link
// out), scheduled.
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

/** 404 and `delete_link_invalid` mean the link is dead or already used. */
export function isDeadLink(e: unknown): boolean {
  if (!(e instanceof ApiError)) return false
  return e.status === 404 || e.code === 'delete_link_invalid' || e.code === 'link_invalid'
}
