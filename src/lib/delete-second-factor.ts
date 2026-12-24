// Pure helpers for the account-delete second-factor step.
import { ApiError } from '@beebeeb/shared'
import type { Store } from './account-delete-link'

export function isPlausibleSecondFactorCode(code: string): boolean {
  return /^\d{6}$|^\d{8}$/.test(code.trim())
}

/** An authenticator code is taken for 30 seconds after it was typed, at least; the rest is for the way there. */
const CODE_LASTS_MS = 25_000

/** Whether a code typed at `typedAt` can still be sent. A backup code (8 digits) does not run out. */
export function codeStillWorks(code: string, typedAt: number, now = Date.now()): boolean {
  return code.trim().length === 8 || now - typedAt < CODE_LASTS_MS
}

/**
 * A plan renews through a store and the person can go on after reading so. A server that does not send
 * `can_continue` refuses such a delete for good: its own message is shown then.
 */
export function storeRenewalAsksFirst(err: unknown): boolean {
  return err instanceof ApiError && (err.code === 'managed_by_apple' || err.code === 'managed_by_google') && err.details?.can_continue === true
}

/** Which store refused the delete, for the words and link the person reads. */
export function storeOfRefusal(err: unknown): Store {
  return err instanceof ApiError && err.code === 'managed_by_google' ? 'google_play' : 'apple'
}

/** What a refused delete means for the flow: ask for the code again, or start over with the password. */
export function classifyDeleteError(
  status: number | undefined,
  code: string | undefined,
  message: string,
  codeSent = false,
): { restartStepUp: boolean; message: string; serverMessage?: string } {
  // A wrong code: the server already spent the password step-up on this try, so the next
  // try starts over from the password. The old token is never reused.
  if (status === 400 && codeSent) {
    return {
      restartStepUp: true,
      message: "That code didn't work. Confirm your password again to try once more.",
      serverMessage: message,
    }
  }
  if (status === 403 && code !== 'second_factor_required') {
    return { restartStepUp: true, message: 'Re-authentication expired. Enter your password again.' }
  }
  if (code === 'second_factor_required') {
    return { restartStepUp: false, message: 'Enter the code from your authenticator app, or a backup code.' }
  }
  return { restartStepUp: false, message }
}
