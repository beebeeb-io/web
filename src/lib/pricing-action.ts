/**
 * What the button on a pricing card really does for this account, and what it says. The label and
 * the click both read this one answer, so a button can never promise a trial and start a payment.
 */
import type { Subscription } from '@beebeeb/shared'
import { resolveAccountState } from './account-state'
import { isCurrentPlanCycle } from './checkout-same-plan'
import { firstChargeAhead, subscribedInTrial } from './first-charge'
import { PLAN_LABELS, PLAN_RANK } from './plan-constants'
import { isTrialPlanSlug, trialStillPossible } from './trial-checkout'
import { isNeverPaidCancelledTrial } from './trial-limits-copy'

export type PricingAction =
  | { kind: 'signup' | 'trial' | 'current' | 'pay_open' | 'manage' | 'checkout'; label: string }

export interface PricingActionInput {
  signedIn: boolean
  sub: Subscription | null | undefined
  /** The account can no longer start any trial, whatever the subscription says. */
  trialClosed: boolean
  plan: { id: string; name: string }
  cycle: 'monthly' | 'yearly'
  /** A valid promo code for this plan is applied: it is used at checkout, never in the chooser. */
  promo: boolean
  /** The plan costs nothing right now. */
  free: boolean
}

const TRIAL_LABEL = 'Start 14-day trial'

/** Cancelled before the first charge, with the payment method still saved: the trial itself still runs. */
function cancelledTrialWithMandate(
  sub: Pick<Subscription, 'status' | 'uploads_blocked_at' | 'mandate_method'> | null | undefined,
): boolean {
  return isNeverPaidCancelledTrial(sub) && !!sub?.mandate_method
}

/**
 * A cancelled plan of ours that still has paid time comes back first: until then the server sells only
 * a higher plan, never the other cycle or a lower one. After a trial that was cancelled before its first
 * charge only the very same plan and cycle comes back; the rest is sold.
 */
export function mustReactivateFirst(
  sub:
    | Pick<
        Subscription,
        'plan' | 'billing_cycle' | 'status' | 'account_state' | 'uploads_blocked_at' | 'mandate_method' | 'current_period_end'
      >
    | null
    | undefined,
  planId: string,
  cycle: string,
  now: number = Date.now(),
): boolean {
  if (!sub || sub.plan === 'free' || sub.status !== 'cancelling') return false
  if (resolveAccountState(sub) !== 'ok') return false
  // Ended, though the server has not closed it yet: it is bought again.
  if (!sub.current_period_end || new Date(sub.current_period_end).getTime() <= now) return false
  if (isNeverPaidCancelledTrial(sub)) {
    return cancelledTrialWithMandate(sub) && sub.plan === planId && sub.billing_cycle === cycle
  }
  return (PLAN_RANK[planId] ?? 0) <= (PLAN_RANK[sub.plan] ?? 0)
}

export function pricingAction({ signedIn, sub, trialClosed, plan, cycle, promo, free }: PricingActionInput): PricingAction {
  if (!signedIn) return { kind: 'signup', label: free ? `Start with ${plan.name}` : TRIAL_LABEL }
  if (isCurrentPlanCycle(sub, plan.id, cycle)) return { kind: 'current', label: 'Current plan' }

  const samePlan = sub?.plan === plan.id
  const lower = (PLAN_RANK[plan.id] ?? 0) < (PLAN_RANK[sub?.plan ?? 'free'] ?? 0)
  // A lower plan can only be chosen once the open amount is paid.
  if (sub?.status === 'past_due' && (samePlan || lower)) return { kind: 'pay_open', label: 'Pay open amount' }

  const running = !!sub && sub.plan !== 'free' && resolveAccountState(sub) === 'ok'
  if (running && sub.status === 'active' && samePlan) {
    // The cycle switch keeps extra storage and charges nothing twice; it lives on the billing page.
    return { kind: 'manage', label: cycle === 'yearly' ? 'Switch to yearly' : 'Switch to monthly' }
  }
  if (sub && mustReactivateFirst(sub, plan.id, cycle)) {
    return { kind: 'manage', label: `Reactivate ${samePlan ? plan.name : PLAN_LABELS[sub.plan] ?? 'your plan'}` }
  }
  if (running && (sub.status === 'active' || sub.status === 'past_due')) {
    return lower
      ? { kind: 'manage', label: `Switch to ${plan.name}` }
      : { kind: 'checkout', label: `Upgrade to ${plan.name}` }
  }
  if (!promo && !trialClosed && isTrialPlanSlug(plan.id) && trialStillPossible(sub)) {
    return { kind: 'trial', label: free ? `Choose ${plan.name}` : TRIAL_LABEL }
  }
  return { kind: 'checkout', label: free ? `Choose ${plan.name}` : `Subscribe to ${plan.name}` }
}

/**
 * The end of a running trial when it still lies ahead: a purchase then is first charged on that day.
 * A higher plan for somebody who already subscribed during the trial keeps that same day, and so does
 * a new plan after a cancel before the first charge.
 */
export function firstChargeAfterTrial(
  sub:
    | Pick<
        Subscription,
        | 'status'
        | 'trial_ends_at'
        | 'current_period_end'
        | 'trial_auto_converts'
        | 'confirm_payment_by'
        | 'is_mock'
        | 'uploads_blocked_at'
        | 'mandate_method'
      >
    | null
    | undefined,
  now: number = Date.now(),
): string | null {
  if (subscribedInTrial(sub)) return firstChargeAhead(sub, now)
  const end = sub?.status === 'trialing' || cancelledTrialWithMandate(sub) ? sub?.trial_ends_at : null
  if (!end) return null
  return new Date(end).getTime() > now ? end : null
}

/** A paid plan of ours that still runs and that a purchase replaces today, without credit for its unused time. */
export function replacesPaidPlan(
  sub:
    | Pick<Subscription, 'plan' | 'status' | 'account_state' | 'uploads_blocked_at' | 'trial_ends_at' | 'current_period_end' | 'is_mock'>
    | null
    | undefined,
): boolean {
  if (!sub || sub.plan === 'free' || resolveAccountState(sub) !== 'ok') return false
  // Subscribed during the trial: nothing was paid yet, so there is no paid time to lose.
  if (subscribedInTrial(sub)) return false
  return sub.status === 'active' || (sub.status === 'cancelling' && !isNeverPaidCancelledTrial(sub))
}
