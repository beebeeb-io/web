/**
 * Task 1707 — same-plan re-purchase guard helpers (web side).
 *
 * The server's `POST /billing/checkout` (Mollie path) now refuses a checkout
 * for the EXACT plan+cycle the user's newest entitled subscription row already
 * carries as `status='active'` with a real Mollie subscription — typed 409
 * `already_subscribed` ("You already have an active basic (yearly)
 * subscription — manage it at /billing"). This module is the ONE place the web
 * recognises that error and decides the "is this the user's current plan?"
 * CTA state, so every checkout entry point (pricing page, UpgradeDialog,
 * upgrade nudge) maps it identically instead of re-deriving it.
 *
 * The client-side "current plan" checks are best-effort by construction: the
 * web's `Subscription` snapshot has no Mollie-subscription-id or
 * billing-environment field, so an admin-granted entitlement or a
 * test-environment row also reads as "current" here. That mismatch is
 * fail-safe in the honest direction — the CTA says Current plan and no
 * checkout is started, which is the behaviour the server guard would
 * otherwise enforce after a wasted round trip.
 */
import { ApiError } from './api'
import type { Subscription } from '@beebeeb/shared'

/** The server's machine-readable code for the same-plan guard (task 1707). */
export const SAME_PLAN_ACTIVE_CODE = 'already_subscribed'

/** True when `err` is the same-plan re-purchase 409. */
export function isSamePlanActiveError(err: unknown): err is ApiError {
  return err instanceof ApiError && err.status === 409 && err.code === SAME_PLAN_ACTIVE_CODE
}

/** The server's code when the plan being bought is the one with an open amount. Nothing was charged. */
export const PAYMENT_OVERDUE_CODE = 'payment_overdue'

/** Where an open amount is paid: the billing page starts the payment itself. */
export const PAY_OPEN_AMOUNT_PATH = '/billing?confirm_payment=1'

/** True when `err` refuses the purchase because an earlier payment is still open. */
export function isPaymentOverdueError(err: unknown): err is ApiError {
  return err instanceof ApiError && err.status === 409 && err.code === PAYMENT_OVERDUE_CODE
}

export function paymentOverdueMessage(err: ApiError): string {
  return err.message || 'Your last payment did not go through. Pay the open amount on the Billing page.'
}

/** The server's code when a cancelled plan still has paid time and has to come back first. Nothing was charged. */
export const REACTIVATE_FIRST_CODE = 'reactivate_first'

/**
 * True for the code that refuses the other cycle or a lower plan because the cancelled plan still runs,
 * and for the one about the very same plan and cycle (`subscription_cancelling`): the way on is the same.
 */
export function isReactivateFirstCode(code: string | undefined): boolean {
  return code === REACTIVATE_FIRST_CODE || code === 'subscription_cancelling'
}

/** True when `err` refuses the purchase because the cancelled plan has to come back first. */
export function isReactivateFirstError(err: unknown): err is ApiError {
  return err instanceof ApiError && err.status === 409 && isReactivateFirstCode(err.code)
}

export function reactivateFirstMessage(err: ApiError): string {
  if (err.code !== REACTIVATE_FIRST_CODE) {
    return 'Your plan is cancelled. Reactivate it on the Billing page; you do not have to buy it again.'
  }
  return err.message || 'Your plan is cancelled but still runs. Reactivate it on the Billing page first, then change the cycle or plan.'
}

/**
 * Grounded copy for the same-plan 409. The server's own message already names
 * the exact plan + cycle and where to manage it — that IS the friendly copy,
 * so pass it through; the fallback only covers a body-less synthetic error.
 */
export function samePlanConflictMessage(err: ApiError): string {
  return err.message || 'You already have an active subscription on this plan. Manage it in Billing.'
}

/**
 * True when the user's subscription snapshot IS this plan on this cycle and
 * `status='active'` — i.e. the checkout this CTA would start is the exact
 * purchase the server guard refuses. Strict slug equality both sides (the
 * legacy `personal` alias never matches a `basic` card, mirroring the
 * server's raw-slug comparison). `active` matches, and so does a trial that
 * turns into this plan by itself: there is nothing left to buy. Any other
 * trialing or cancelled row keeps its checkout CTA (the server passes those through).
 */
export function isCurrentPlanCycle(
  subscription:
    | (Pick<Subscription, 'plan' | 'billing_cycle' | 'status'> & Partial<Pick<Subscription, 'trial_auto_converts'>>)
    | null
    | undefined,
  planId: string,
  cycle: string,
): boolean {
  const running =
    subscription?.status === 'active' ||
    (subscription?.status === 'trialing' && subscription.trial_auto_converts === true)
  return (
    running &&
    subscription?.plan === planId &&
    subscription.billing_cycle === cycle
  )
}
