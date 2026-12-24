/**
 * When a lower plan or another billing cycle cannot be chosen, and why. The server refuses both in
 * these states, so the page says the reason instead of offering the button.
 */

export interface PlanChangeState {
  status: string | null | undefined
  /** Staff gave this plan: nobody is charged for it. */
  given: boolean
  /** The day of the next charge is here and its payment is not in yet. */
  chargeDue: boolean
  /** That charge is the first one after a trial. */
  firstCharge: boolean
  planLabel: string
  /** The lower plan that already waits, by name. */
  nextPlanLabel: string | null
}

/** Why no lower plan can be chosen now, with the way on; null when it can. */
export function lowerPlanBlockedLine(state: PlanChangeState): string | null {
  if (state.given) return 'This plan was given to you, so there is nothing to lower.'
  if (state.status === 'past_due') return 'Pay the open amount first. Then you can choose a lower plan.'
  if (state.status === 'cancelling') return 'Reactivate your plan first, or choose another plan when it has ended.'
  if (state.status !== 'active' && state.status !== 'trialing') return 'You can choose a lower plan when your plan is active again.'
  if (state.chargeDue) {
    return state.firstCharge
      ? 'Your first payment is being processed. You can change this when it is in.'
      : 'Your renewal is being processed. You can change this when its payment is in.'
  }
  if (state.nextPlanLabel !== null) {
    return `Your plan already changes to ${state.nextPlanLabel}. Keep ${state.planLabel} first if you want another one.`
  }
  return null
}
