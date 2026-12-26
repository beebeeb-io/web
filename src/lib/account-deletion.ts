// The deletion this account is scheduled for, shared by the notice above every page and the screens that ask for one.
import { useSyncExternalStore } from 'react'
import { ApiError } from '@beebeeb/shared'
import { getAccountDeletion } from './api'
import { useAuth } from './auth-context'
import { formatDay } from './coupon'
import { formatDue } from './erase-request'
import { storesOf, type Store } from './account-delete-link'

export interface ScheduledDeletion {
  shredAfter: string
  /** From then on the server does not stop the deletion any more. */
  cancelUntil: string
  /** The stores whose plan still renews, which the deletion does not stop. Absent: the server does not say. */
  storeRenews?: Store[]
}

/** `null`: nothing is scheduled. `undefined`: the answer does not say. */
export function parseDeletion(body: unknown): ScheduledDeletion | null | undefined {
  const b = (body ?? {}) as {
    state?: unknown
    shred_after?: unknown
    cancel_until?: unknown
    store_subscription_active?: unknown
    store_subscriptions?: unknown
  }
  if (b.state === 'none' || b.state === 'requested') return null
  if (b.state !== 'scheduled' || !isDate(b.shred_after) || !isDate(b.cancel_until)) return undefined
  return {
    shredAfter: b.shred_after,
    cancelUntil: b.cancel_until,
    ...(typeof b.store_subscription_active === 'boolean' && { storeRenews: storesOf(b as Record<string, unknown>) }),
  }
}

function isDate(value: unknown): value is string {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value))
}

/** The notice asks by itself at most this often. */
export const LOOK_EVERY_MS = 60_000

/** What the server last said, per account. A read that fails keeps it. */
export function createDeletionStore(fetcher: () => Promise<unknown>) {
  let known: { userId: string; scheduled: ScheduledDeletion | null } | null = null
  let newest = 0
  let asked: { userId: string; at: number } | null = null
  const listeners = new Set<() => void>()
  const set = (userId: string, scheduled: ScheduledDeletion | null) => {
    known = { userId, scheduled }
    for (const listener of [...listeners]) listener()
  }
  return {
    get: (userId: string | undefined) => (known && known.userId === userId ? known.scheduled : null),
    /** Asks the server. Resolves to `undefined` without a clear answer, or when a newer read or a keep overtook it. */
    async refresh(userId: string): Promise<ScheduledDeletion | null | undefined> {
      const mine = ++newest
      asked = { userId, at: Date.now() }
      const scheduled = await fetcher().then(parseDeletion, () => undefined)
      if (scheduled === undefined || mine !== newest) return undefined
      set(userId, scheduled)
      return scheduled
    },
    /** How long the notice still waits before it asks by itself; 0: it may ask now. */
    lookIn: (userId: string, nowMs = Date.now()) =>
      asked?.userId === userId ? Math.max(0, asked.at + LOOK_EVERY_MS - nowMs) : 0,
    kept(userId: string) {
      newest++
      set(userId, null)
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

export const accountDeletion = createDeletionStore(() => getAccountDeletion())

/** The scheduled deletion of the signed-in account, or null. `ScheduledDeletionBanner` does the reading. */
export function useScheduledDeletion(): ScheduledDeletion | null {
  const { user } = useAuth()
  const get = () => accountDeletion.get(user?.user_id)
  return useSyncExternalStore(accountDeletion.subscribe, get, get)
}

export function canKeep(scheduled: ScheduledDeletion, nowMs = Date.now()): boolean {
  return nowMs < Date.parse(scheduled.cancelUntil)
}

/** The server deletes at `shredAfter` and tries again every hour, so well past it something is in the way. */
const OVERDUE_AFTER_MS = 2 * 60 * 60 * 1000

/** Null while the deletion still has to come. */
function overdueText(scheduled: ScheduledDeletion, nowMs = Date.now()): string | null {
  if (nowMs < Date.parse(scheduled.shredAfter) + OVERDUE_AFTER_MS) return null
  // A server that says whether a plan renews through a store does not wait for it, so then only another subscription can be in the way.
  const what = scheduled.storeRenews !== undefined ? 'subscription with us' : 'subscription, also through Apple'
  return `Your account was due to be deleted on ${formatDay(scheduled.shredAfter)}, but that has not happened yet. Do you still have a ${what}? Cancel it, and the deletion goes on by itself. Otherwise write to support@beebeeb.io.`
}

export function scheduledText(scheduled: ScheduledDeletion, nowMs?: number): string {
  const overdue = overdueText(scheduled, nowMs)
  if (overdue) return overdue
  const what = `Your account and everything in it is scheduled for deletion on ${formatDay(scheduled.shredAfter)}.`
  return canKeep(scheduled, nowMs)
    ? `${what} You can keep it until ${formatDue(scheduled.cancelUntil)}. Was this not you? Keep your account, then change your password.`
    : `${what} The time to keep it has passed.`
}

/** In the place of the form that asks for a deletion, once one is scheduled. */
export function alreadyScheduledText(scheduled: ScheduledDeletion, nowMs?: number): string {
  const overdue = overdueText(scheduled, nowMs)
  if (overdue) return `You do not have to ask again. ${overdue}`
  const what = `You do not have to ask again: your account is scheduled for deletion on ${formatDay(scheduled.shredAfter)}.`
  return canKeep(scheduled, nowMs) ? `${what} Changed your mind? Press Keep my account at the top of this page.` : what
}

/** What a refused or lost "Keep my account" means, once a new read did not show that the account is kept. */
export function keepRefusal(err: unknown): { message: string; askAgain?: boolean } {
  const status = err instanceof ApiError ? err.status : 0
  const code = err instanceof ApiError ? err.code : undefined
  if (code === 'confirmation_required') {
    return { askAgain: true, message: 'That took too long, so nothing changed. Confirm again that it is you, to keep your account.' }
  }
  if (code === 'delete_not_scheduled') {
    return { message: 'We could not stop the deletion. Write to support@beebeeb.io.' }
  }
  if (code === 'impersonated_session_blocked') {
    return { message: 'A deletion cannot be stopped from a support session.' }
  }
  if (status === 429) return { message: 'There were too many tries just now, so nothing changed. Wait a minute, then press Keep my account again.' }
  if (status >= 400 && status < 500) return { message: 'We could not do this, so nothing changed. Press Keep my account again later.' }
  return {
    message:
      'We did not get a clear answer, so we do not know whether the deletion was stopped. Press Keep my account again. When it is stopped, you get an email.',
  }
}
