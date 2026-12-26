// Passkey sign-in on account.beebeeb.io, with the key from the passkey's PRF copy.
// Drive's version (pages/login.tsx) keeps a bearer token and a localStorage fallback key; this
// page keeps neither: the API's cookie is the session, and a passkey without PRF signs in but
// gives no key (the page then offers the password copy, another device or the 12 words).
// The rule this serves: "The key lives in page memory from sign-in to approval, at most
// 10 minutes, and is freed on approve, leave, sign-out and hide. Nothing is written to storage."
import { passkeyPrfEvalInput, type WasmAccountKey } from 'beebeeb-wasm-account'
import { credentialToAuthenticationJSON, serverOptsToGetOptions } from '../lib/api-passkeys'
import { passkeyLoginFinish, passkeyLoginStart } from './api'
import { AccountKeyError, ensureKeyWasm, fetchPasskeyCopy, openAccountKey } from './key'

/** Why a passkey sign-in brought no key. */
export type PasskeyNoKey =
  /** The browser or authenticator gave no PRF output. */
  | 'no_prf'
  /** This passkey has no copy of the key on the server. */
  | 'no_copy'
  /** The copy did not open with this passkey's PRF output. */
  | 'did_not_open'

export interface PasskeySignIn {
  /** The account the passkey proved (from the finish answer, never from the start answer). */
  userId: string
  /** The open key (held by key.ts for at most ten minutes), or null. */
  key: WasmAccountKey | null
  noKey?: PasskeyNoKey
}

export class PasskeyCancelledError extends Error {
  constructor() {
    super('passkey_cancelled')
    this.name = 'PasskeyCancelledError'
  }
}

/** The PRF output of an assertion, copied out; null without PRF. */
export function prfOutputOf(credential: PublicKeyCredential): Uint8Array | null {
  const results = credential.getClientExtensionResults() as { prf?: { results?: { first?: BufferSource } } }
  const first = results.prf?.results?.first
  if (!first) return null
  const view = first instanceof ArrayBuffer ? new Uint8Array(first) : new Uint8Array(first.buffer, first.byteOffset, first.byteLength)
  const out = new Uint8Array(view)
  view.fill(0)
  return out
}

/**
 * Sign in with a passkey (the API sets its cookie), then open the key from the passkey copy when
 * the passkey gives a PRF output. Throws PasskeyCancelledError when the person closed the prompt;
 * an API error as thrown by request().
 */
export async function signInWithPasskey(email: string): Promise<PasskeySignIn> {
  await ensureKeyWasm()
  const start = await passkeyLoginStart(email)
  const options = serverOptsToGetOptions(start.publicKey)
  let credential: PublicKeyCredential | null
  try {
    credential = (await navigator.credentials.get({
      publicKey: {
        ...options,
        extensions: { ...options.extensions, prf: { eval: { first: passkeyPrfEvalInput() } } } as AuthenticationExtensionsClientInputs,
      },
    })) as PublicKeyCredential | null
  } catch (err) {
    // Browsers reject when the person closes the prompt, and after its time is up.
    if (err instanceof Error && ['NotAllowedError', 'AbortError', 'TimeoutError'].includes(err.name)) throw new PasskeyCancelledError()
    throw err
  }
  if (!credential) throw new PasskeyCancelledError()

  let prfOutput = prfOutputOf(credential)
  try {
    const finished = await passkeyLoginFinish(credentialToAuthenticationJSON(credential), start.auth_state, start.user_id)
    if (!finished.userId) throw new Error('passkey sign-in did not name the account')
    if (!prfOutput) return { userId: finished.userId, key: null, noKey: 'no_prf' }

    let copy: Uint8Array | null
    try {
      copy = await fetchPasskeyCopy(credential.id)
    } catch {
      copy = null
    }
    if (!copy) return { userId: finished.userId, key: null, noKey: 'no_copy' }
    const passkey = { prfOutput, copy }
    prfOutput = null // openAccountKey zeroes both
    try {
      const key = await openAccountKey({ passkey })
      return { userId: finished.userId, key }
    } catch (err) {
      if (err instanceof AccountKeyError && err.code === 'passkey_did_not_open') {
        return { userId: finished.userId, key: null, noKey: 'did_not_open' }
      }
      throw err
    }
  } finally {
    prfOutput?.fill(0)
  }
}
