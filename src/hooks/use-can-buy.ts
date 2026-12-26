/**
 * Whether the web may sell this account something: `GET /account/plan` for the signed-in user,
 * read again after every plan change. The rules and the texts live in `lib/can-buy.ts`.
 *
 * A failed request, an answer that takes too long, or an older server without `can_buy` ends as
 * 'unknown': no first purchase, a plain line and `recheck`. Show `PurchaseGateNotice` for those.
 * That holds for the first answer only: when a later check fails, the last known answer stays, so
 * an open purchase does not close under somebody's hands. The server refuses what it must.
 * Signed out there is nobody to ask for: the answer stays 'checking'.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { getAccountPlan } from '../lib/api-account-plan'
import { useAuth } from '../lib/auth-context'
import { purchaseAccess, purchaseGate, type PurchaseAccess, type PurchaseGate } from '../lib/can-buy'
import { useWsEvent } from '../lib/ws-context'

const ANSWER_TIMEOUT_MS = 10_000

export interface CanBuy {
  access: PurchaseAccess
  /** For a first purchase: nobody bills the account yet. For a plan holder, use `purchaseGate`. */
  gate: PurchaseGate
  /** A request is running; the last answer stays in `access` meanwhile. */
  checking: boolean
  recheck: () => void
}

export function useCanBuy(): CanBuy {
  const { user } = useAuth()
  const userId = user?.user_id ?? null
  const [access, setAccess] = useState<PurchaseAccess>({ kind: 'checking' })
  const [checking, setChecking] = useState(false)
  const seqRef = useRef(0)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const recheck = useCallback(() => {
    if (!userId) return
    const seq = ++seqRef.current
    const settle = (next: PurchaseAccess) => {
      if (seq !== seqRef.current) return
      if (timerRef.current) clearTimeout(timerRef.current)
      setAccess(next)
      setChecking(false)
    }
    const failed = () => {
      if (seq !== seqRef.current) return
      if (timerRef.current) clearTimeout(timerRef.current)
      setAccess((last) => (last.kind === 'checking' ? { kind: 'unknown' } : last))
      setChecking(false)
    }
    setChecking(true)
    if (timerRef.current) clearTimeout(timerRef.current)
    timerRef.current = setTimeout(failed, ANSWER_TIMEOUT_MS)
    getAccountPlan().then(
      (plan) => settle(purchaseAccess(plan)),
      failed,
    )
  }, [userId])

  useEffect(() => {
    // Another account signed in: the previous answer is not theirs.
    setAccess({ kind: 'checking' })
    recheck()
    return () => {
      seqRef.current += 1
      if (timerRef.current) clearTimeout(timerRef.current)
    }
  }, [recheck])

  useEffect(() => {
    window.addEventListener('beebeeb:plan-changed', recheck)
    return () => window.removeEventListener('beebeeb:plan-changed', recheck)
  }, [recheck])
  useWsEvent(['subscription.changed', 'billing_updated'], recheck)

  return { access, gate: purchaseGate(access), checking, recheck }
}
