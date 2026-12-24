// Pure helpers for asking to delete an account: the second-factor code, and what each refusal means.
import { ApiError } from '@beebeeb/shared'
import { GOOGLE_RENEWAL_TEXT, STORE_RENEWAL_TEXT, type Store } from './account-delete-link'

export function isPlausibleSecondFactorCode(code: string): boolean {
  return /^\d{6}$|^\d{8}$/.test(code.trim())
}

/** An authenticator code is taken for 30 seconds after it was typed, at least; the rest is for the way there. */
const CODE_LASTS_MS = 25_000

/** Whether a code typed at `typedAt` can still be sent. A backup code (8 digits) does not run out. */
export function codeStillWorks(code: string, typedAt: number, now = Date.now()): boolean {
  return code.trim().length === 8 || now - typedAt < CODE_LASTS_MS
}

/** A confirmation (password or passkey) works for 5 minutes; the rest is for the way there. */
const CONFIRMATION_LASTS_MS = 4 * 60_000

/** Whether a confirmation given at `confirmedAt` can still be sent. */
export function confirmationStillWorks(confirmedAt: number, now = Date.now()): boolean {
  return now - confirmedAt < CONFIRMATION_LASTS_MS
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

export interface DeleteRefusal {
  message: string
  /** Start over with the password: every try spends the confirmation, also a refused one. */
  askAgain?: boolean
  /** The account has a second factor this app did not know of. */
  needsCode?: boolean
  /** The link sent before does not work any more: only a full ask gets a new one. */
  linkGone?: boolean
  /** A deletion is scheduled already. */
  scheduled?: boolean
  /** A subscription is in the way that is cancelled on our billing page. */
  billing?: boolean
  /** A plan renews through a store: say so first. The person can go on, and nothing typed is spent. */
  storeRenews?: boolean
}

/**
 * What a request for the deletion email that did not succeed means, in words for the person.
 * `resend`: a new link for a deletion asked for before, which leaves the earlier link alone until the
 * new email is out. A full ask replaces the earlier link first.
 */
export function deleteRefusal(err: unknown, resend = false): DeleteRefusal {
  const status = err instanceof ApiError ? err.status : 0
  const code = err instanceof ApiError ? err.code : undefined
  switch (code) {
    case 'invalid_totp_code':
      return { askAgain: true, message: "That code didn't match, so no email was sent. Enter your password again, then a new code." }
    case 'second_factor_required':
      return {
        askAgain: true,
        needsCode: true,
        message: 'Your account has two-factor authentication. Enter your password again, then the code.',
      }
    case 'confirmation_required':
      return { askAgain: true, message: 'That took too long, so no email was sent. Confirm again that it is you.' }
    case 'delete_request_rate_limited':
      return {
        message:
          'We emailed you a link less than a minute ago. Open the newest email from us, or ask again in a minute. Nothing is deleted until you confirm with that link.',
      }
    case 'delete_already_scheduled':
      return {
        scheduled: true,
        message:
          'Your account is already scheduled for deletion. Changed your mind? Press Keep my account at the top of this page, or open the link in our email again.',
      }
    case 'delete_subscription_active':
      return {
        billing: true,
        message: 'You still have an active subscription, so no email was sent. Cancel your subscription first, then ask again.',
      }
    case 'managed_by_apple':
    case 'managed_by_google': {
      // The message is for when the notice was already read and the answer stays the same.
      const text = code === 'managed_by_google' ? GOOGLE_RENEWAL_TEXT : STORE_RENEWAL_TEXT
      return { storeRenews: true, message: `No email was sent. ${text} Stop it there first, then ask again.` }
    }
    case 'delete_email_failed':
      return {
        message: resend
          ? 'We could not send a new email. The link we sent before still works. Try again later.'
          : 'We could not send the email. Nothing is deleted. If we sent you a link before, it does not work any more. Try again later.',
      }
    case 'delete_link_invalid':
      return {
        linkGone: true,
        message:
          'The link we sent does not work any more. Confirm that it is you, then we email you a new one. Nothing is deleted until you confirm with that link.',
      }
    case 'impersonated_session_blocked':
      return { message: 'An account cannot be deleted from a support session.' }
  }
  if (status === 429) return { message: 'There were too many tries just now, so no email was sent. Wait a minute, then try again.' }
  if (status >= 400 && status < 500) return { message: 'We could not do this, so no email was sent. Nothing changed. Try again later.' }
  // No answer, or one that settles nothing: the email may be on its way.
  return {
    message:
      'We did not get a clear answer, so we do not know whether the email was sent. Look in your inbox first. Nothing is deleted until you confirm with the link in it.',
  }
}
