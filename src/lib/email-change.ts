/**
 * Changing the address the person signs in with, from Drive's settings.
 *
 * The server holds the change until the 8-digit code that went to the new address is back. Until
 * then the old address stays, and nothing here says that it changed.
 */
import {
  ApiError,
  IncorrectPasswordError,
  confirmAction,
  emailChangeFinish,
  emailChangeStart,
  emailChangeVerify,
  getMe,
} from './api'
import { knownEpoch, known, remember, forgetKnown } from './account-known'
import {
  computeRecoveryCheck,
  deriveX25519Public,
  fromBase64,
  opaqueRegistrationFinish,
  opaqueRegistrationStart,
  toBase64,
} from './crypto'

const WAITING_KEY = 'email-change'
/** How long the server's code works when its answer does not say so. */
const CODE_SECONDS = 15 * 60

interface WaitingChange {
  email: string
  until: number
}

/** The new address whose code can still be entered, in memory for this sign-in; null when there is none. */
export function waitingEmailChange(): string | null {
  const waiting = known<WaitingChange>(WAITING_KEY)
  return waiting && waiting.until > Date.now() ? waiting.email : null
}

export function sameEmail(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase()
}

/** Asks for the change and has the code sent. Returns the address it went to. */
export async function requestEmailChange(
  newEmail: string,
  password: string,
  confirmToken: string | null,
  getMasterKey: () => Uint8Array,
): Promise<string> {
  const epoch = knownEpoch()
  const masterKey = getMasterKey()
  try {
    // A confirmation works once and not for long: without a fresh one the password asks for the next.
    const token = confirmToken ?? (await confirmAction(password)).confirmation_token
    const reg = await opaqueRegistrationStart(password)
    const start = await emailChangeStart(newEmail, toBase64(reg.message), token)
    const upload = await opaqueRegistrationFinish(reg.state, password, fromBase64(start.server_message))
    const recoveryCheck = await computeRecoveryCheck(masterKey)
    const x25519Public = await deriveX25519Public(masterKey)
    const held = await emailChangeFinish(
      start.email_change_token,
      toBase64(upload),
      toBase64(recoveryCheck),
      toBase64(x25519Public),
    )
    const email = held.pending_email ?? newEmail
    remember<WaitingChange>(epoch, WAITING_KEY, {
      email,
      until: Date.now() + (held.code_expires_in ?? CODE_SECONDS) * 1000,
    })
    return email
  } finally {
    masterKey.fill(0)
  }
}

/** Hands the code in. Resolves only when the server has the new address. */
export async function finishEmailChange(code: string, newEmail: string): Promise<string> {
  let email = newEmail
  try {
    email = (await emailChangeVerify(code)).email
  } catch (err) {
    // The answer can get lost after the change went in, and a second try then finds no code:
    // the account itself says which address it has.
    const now = await getMe().catch(() => null)
    if (!now || !sameEmail(now.email, newEmail)) {
      // A refusal other than a wrong code ends the change: the next one starts at the beginning.
      if (err instanceof ApiError && err.status === 409) forgetKnown(WAITING_KEY)
      throw err
    }
    email = now.email
  }
  forgetKnown(WAITING_KEY)
  // The other devices are signed out: their lists are read anew.
  forgetKnown('account-sessions')
  forgetKnown('client-devices')
  return email
}

/** The same words as the account page's own Email page. */
export function emailChangeError(err: unknown): string {
  if (err instanceof IncorrectPasswordError) return 'Your password is incorrect.'
  if (err instanceof ApiError && err.status !== 0) {
    const said = err.message.toLowerCase()
    if (err.status === 400 && said.includes('email format')) return 'That is not a valid email address.'
    if (err.status === 400 && said.includes('expired code')) {
      return 'That code did not work, or it has expired. Check it, or choose Use a different address to get a new one.'
    }
    if (err.status === 409 && said.includes('in use')) return 'This email is already in use.'
    // The server says in its own sentence why the change has to be started again.
    if (err.code === 'email_change_stale') return err.message
    if (err.status === 429) return 'Too many attempts. Wait a minute and try again.'
    if (err.status === 401) return 'Your session ended. Sign in again to change your email.'
  } else if (err instanceof ApiError || (err instanceof TypeError && /fetch|network|load failed/i.test(err.message))) {
    return 'Could not reach Beebeeb. Check your connection and try again.'
  } else if (err instanceof Error && err.name === 'SessionTooOldForConfirmationError') {
    return err.message
  }
  return 'Could not change your email right now. Try again in a moment.'
}
