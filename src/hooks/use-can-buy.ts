/**
 * Whether the web may sell this account something: `GET /account/plan` for the signed-in user,
 * read again after every plan change. The rules and the texts live in `lib/can-buy.ts`.
 *
 * All components share one answer. One that appears within a minute of it does not ask again.
 *
 * A failed request, an answer that takes too long, or an older server without `can_buy` ends as
 * 'unknown': no first purchase, a plain line and `recheck`. Show `PurchaseGateNotice` for those.
 * That holds for the first answer only: when a later check fails, the last known answer stays, so
 * an open purchase does not close under somebody's hands. The server refuses what it must.
 * Signed out there is nobody to ask for: the answer stays 'checking'.
 */
import { useCallback, useEffect, useSyncExternalStore } from 'react'
import { getAccountPlan } from '../lib/api-account-plan'
import { useAuth } from '../lib/auth-context'
import { purchaseAccess, purchaseGate, type PurchaseAccess, type PurchaseGate } from '../lib/can-buy'
import { useWsEvent } from '../lib/ws-context'

const ANSWER_TIMEOUT_MS = 10_000
const FRESH_MS = 60_000

export interface CanBuy {
  access: PurchaseAccess
  /** For a first purchase: nobody bills the account yet. For a plan holder, use `purchaseGate`. */
  gate: PurchaseGate
  /** A request is running; the last answer stays in `access` meanwhile. */
  checking: boolean
  recheck: () => void
}

/** What is known of one account. `answeredAt` is 0 until the server has answered. */
interface Known {
  userId: string | null
  access: PurchaseAccess
  checking: boolean
  answeredAt: number
}

const NOTHING: Known = { userId: null, access: { kind: 'checking' }, checking: false, answeredAt: 0 }

let known = NOTHING
/** Counts the requests: only the last one may answer. */
let asked = 0
/** True until the event or the render that asked is over: every component hears it, and that is one request. */
let askedJustNow = false
const listeners = new Set<() => void>()

function setKnown(next: Known): void {
  known = next
  for (const listener of listeners) listener()
}

function ask(userId: string): void {
  if (askedJustNow && known.userId === userId) return
  askedJustNow = true
  queueMicrotask(() => { askedJustNow = false })
  const mine = ++asked
  const failed = () => {
    if (mine !== asked) return
    setKnown({ ...known, access: known.access.kind === 'checking' ? { kind: 'unknown' } : known.access, checking: false })
  }
  // Another account signed in: the previous answer is not theirs.
  setKnown({ ...(known.userId === userId ? known : { ...NOTHING, userId }), checking: true })
  const timer = setTimeout(failed, ANSWER_TIMEOUT_MS)
  getAccountPlan().then(
    (plan) => {
      if (mine === asked) setKnown({ userId, access: purchaseAccess(plan), checking: false, answeredAt: Date.now() })
    },
    failed,
  ).finally(() => clearTimeout(timer))
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

const snapshot = (): Known => known

export function useCanBuy(): CanBuy {
  const { user } = useAuth()
  const userId = user?.user_id ?? null
  const latest = useSyncExternalStore(subscribe, snapshot, snapshot)
  const { access, checking } = userId !== null && latest.userId === userId ? latest : NOTHING

  const recheck = useCallback(() => {
    if (userId) ask(userId)
  }, [userId])

  useEffect(() => {
    if (!userId) return
    const fresh = known.checking || Date.now() - known.answeredAt < FRESH_MS
    if (known.userId !== userId || !fresh) ask(userId)
  }, [userId])

  useEffect(() => {
    window.addEventListener('beebeeb:plan-changed', recheck)
    return () => window.removeEventListener('beebeeb:plan-changed', recheck)
  }, [recheck])
  useWsEvent(['subscription.changed', 'billing_updated'], recheck)

  return { access, gate: purchaseGate(access), checking, recheck }
}
