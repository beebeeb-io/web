// The one count of the sign-up bar (frames F1-F3): four steps, the same on every screen.
// The order of the steps is the document's and core's (plan.ts); this only picks the bar segment.
export type SignupPosition = 1 | 2 | 3 | 4

export interface SignupStepCount {
  position: SignupPosition
  total: 4
}

const POSITION: Record<string, SignupPosition> = {
  enter_email: 1,
  pilot_key: 1,
  verify_email_code: 1,
  accept_terms: 1,
  save_recovery_phrase: 2,
  set_password: 3,
  create_account: 3,
  passkey_offer: 3,
  passkey: 3,
  first_files: 4,
}

/** The bar segment for a step id; null for a step that has none (no bar). */
export function signupStep(stepId: string): SignupStepCount | null {
  const position = POSITION[stepId]
  return position === undefined ? null : { position, total: 4 }
}
