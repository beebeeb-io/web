// Pure helpers for asking to delete an account: the second-factor code, and what each refusal means.
import { ApiError } from '@beebeeb/shared'

export function isPlausibleSecondFactorCode(code: string): boolean {
  return /^\d{6}$|^\d{8}$/.test(code.trim())
}

export interface DeleteRefusal {
  message: string
  /** Start over with the password: every try spends the confirmation, also a refused one. */
  askAgain?: boolean
  /** The account has a second factor this app did not know of. */
  needsCode?: boolean
  /** A deletion is scheduled already. */
  scheduled?: boolean
  /** A subscription is in the way that is cancelled on our billing page. */
  billing?: boolean
}

/** What a request for the deletion email that did not succeed means, in words for the person. */
export function deleteRefusal(err: unknown): DeleteRefusal {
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
      return { askAgain: true, message: 'That took too long, so no email was sent. Enter your password again.' }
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
      return {
        message:
          'Your subscription runs through Apple, so no email was sent. Cancel it in your Apple subscription settings, then ask again.',
      }
    case 'delete_email_failed':
      return { message: 'We could not send the email. Nothing changed. Try again later.' }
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
