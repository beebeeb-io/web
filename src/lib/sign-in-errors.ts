// What a failed sign-in says on the page.
import { ApiError } from '@beebeeb/shared'
import { userFriendlyError } from './user-friendly-error'

/**
 * The first sentence is the same for an address we don't know, a wrong
 * password and an account that is closed for a while: the page must not tell
 * them apart.
 */
const REFUSED = "That email address and password don't go together."
const WRONG_PASSWORD = `${REFUSED} Check both and try again.`
const UNREACHABLE = 'We could not reach Beebeeb. Check your connection and try again.'
const TOO_MANY_TRIES = 'Too many tries. Wait a minute and try again.'
const PAGE_FAILED = 'Something went wrong on this page. Reload it and try again.'

export function signInErrorMessage(err: unknown, wrongPassword: boolean): string {
  if (wrongPassword) return WRONG_PASSWORD
  if (err instanceof ApiError && err.status === 0) return UNREACHABLE
  if (err instanceof TypeError) return UNREACHABLE
  if (err instanceof ApiError) {
    if (err.status === 429 && err.details?.policy !== true && err.code !== 'banned') {
      return TOO_MANY_TRIES
    }
    // A 401 with no code of its own is the server's one neutral refusal: the
    // first sentence, the same as for a wrong password.
    if (err.status === 401 && (!err.code || err.code === 'unauthorized')) return REFUSED
    return userFriendlyError(err)
  }
  return PAGE_FAILED
}
