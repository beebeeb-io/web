/**
 * Somebody who subscribed during a trial: the server calls the plan 'active' at once, but nothing is
 * paid until the trial ends. `trial_ends_at` stays on the row and `current_period_end` only moves past
 * it when the first charge is in. Until then it is still a trial: 25 GB, and a cancel ends it like one.
 *
 * Must not: treat a trial without a payment method as one that will be charged.
 */
import { chargesAutomatically } from './confirm-payment'

export interface FirstChargeFields {
  status?: string | null
  trial_ends_at?: string | null
  current_period_end?: string | null
  trial_auto_converts?: boolean | null
  confirm_payment_by?: string | null
  /** True when no payment provider of ours charges this row. */
  is_mock?: boolean | null
}

/** The period of this row is still the trial, so no charge for it is in (the server's own rule). */
export function periodIsTrial(sub: FirstChargeFields | null | undefined): boolean {
  if (!sub?.trial_ends_at || !sub.current_period_end) return false
  return new Date(sub.current_period_end).getTime() <= new Date(sub.trial_ends_at).getTime()
}

/** A plan bought during the trial whose first charge is not in yet. */
export function subscribedInTrial(sub: FirstChargeFields | null | undefined): boolean {
  return sub?.status === 'active' && sub.is_mock !== true && periodIsTrial(sub)
}

/** When the first charge comes by itself, while that day still lies ahead; else null. */
export function firstChargeAhead(sub: FirstChargeFields | null | undefined, now: number = Date.now()): string | null {
  if (!sub?.trial_ends_at || !(chargesAutomatically(sub) || subscribedInTrial(sub))) return null
  return new Date(sub.trial_ends_at).getTime() > now ? sub.trial_ends_at : null
}

/** What a cancel does right now; the texts before and after it follow this one answer. */
export type CancelOutcome =
  /** Nothing was charged and nothing will be. Uploads stop at once. */
  | 'trial'
  /** The first charge failed or is late: the plan ends now, with the short term of a trial. */
  | 'ends_now_unpaid'
  /** A renewal is open or late: the paid period is over, so the plan ends now. */
  | 'ends_now'
  /** The plan stays until the end of the paid period. */
  | 'at_period_end'

export function cancelOutcome(sub: FirstChargeFields | null | undefined, now: number = Date.now()): CancelOutcome {
  if (sub?.status === 'trialing' || firstChargeAhead(sub, now) !== null) return 'trial'
  const end = sub?.current_period_end ? new Date(sub.current_period_end).getTime() : null
  if (sub?.status === 'past_due' || (end !== null && end <= now)) {
    return periodIsTrial(sub) ? 'ends_now_unpaid' : 'ends_now'
  }
  return 'at_period_end'
}

/** The day of the first charge as a label ("24 Jan 2027"). Mollie is given the UTC date of the end of the free period, so that day is shown and not the viewer's local one. */
export function firstChargeDayLabel(iso: string): string {
  return new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
}
