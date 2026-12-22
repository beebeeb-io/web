/**
 * May the web sell this account something? The pure rules behind `useCanBuy`.
 *
 * `can_buy` in `GET /account/plan` is true only when nobody bills the account. It is false for a
 * paying web customer too, and their upgrade, storage or reactivation is not a first purchase:
 * those pass `holdsPlan`. An account Apple bills gets no web purchase at all.
 */
import type { AccountPlan } from './api-account-plan'

export type PurchaseAccess =
  | { readonly kind: 'checking' }
  | { readonly kind: 'can_buy' }
  /** The web already bills this account. */
  | { readonly kind: 'web' }
  | { readonly kind: 'apple'; readonly paymentProblem: boolean }
  /** The request failed, or an older server does not say. */
  | { readonly kind: 'unknown' }

export type PurchaseGate = 'open' | 'checking' | 'apple' | 'apple_payment' | 'has_plan' | 'unknown'

export function purchaseAccess(plan: AccountPlan | null | undefined): PurchaseAccess {
  if (plan?.billing_source === 'apple') {
    const apple = plan.apple
    return { kind: 'apple', paymentProblem: apple?.billing_retry === true || apple?.status === 'past_due' }
  }
  if (plan?.can_buy === true) return { kind: 'can_buy' }
  if (plan?.billing_source === 'web') return { kind: 'web' }
  return { kind: 'unknown' }
}

/**
 * Whether a purchase button may show. `holdsPlan`: the subscription says the account already has a
 * running plan paid here, so this is a change to it. The server still refuses what it must.
 */
export function purchaseGate(access: PurchaseAccess, holdsPlan = false): PurchaseGate {
  switch (access.kind) {
    case 'checking':
      return 'checking'
    case 'apple':
      return access.paymentProblem ? 'apple_payment' : 'apple'
    case 'can_buy':
      return 'open'
    case 'web':
      return holdsPlan ? 'open' : 'has_plan'
    case 'unknown':
      return holdsPlan ? 'open' : 'unknown'
  }
}

/** The line shown in place of the purchase buttons, or null when they show. */
export function purchaseGateLine(gate: PurchaseGate): string | null {
  switch (gate) {
    case 'open':
      return null
    case 'checking':
      return 'Checking your account...'
    case 'apple':
      return 'Apple manages your plan. You can change or cancel it on your iPhone or iPad: Settings > your name > Subscriptions.'
    case 'apple_payment':
      return 'Apple manages your plan and could not collect the last payment. Check your payment method on your iPhone or iPad: Settings > your name > Payment & Shipping.'
    case 'has_plan':
      return 'This account already has a plan, so there is nothing to buy here. If that looks wrong, check again or write to billing@beebeeb.io.'
    case 'unknown':
      return 'We could not check your account, so you cannot buy a plan right now. Nothing was charged.'
  }
}

/** Checking again only helps when the answer can change by itself. */
export function purchaseGateRetry(gate: PurchaseGate): boolean {
  return gate === 'unknown' || gate === 'has_plan'
}
