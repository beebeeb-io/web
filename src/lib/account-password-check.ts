// Which password does the account have now? A local check against the server's
// sign-in handshake, without signing anybody in.
import { opaqueLoginStart as apiOpaqueLoginStart } from './api-auth-opaque'
import { opaqueLoginStart, opaqueLoginFinish, toBase64, fromBase64, zeroize } from './crypto'

/** One try: true when the password fits, null when the server gave no answer. */
async function fits(email: string, password: string): Promise<boolean | null> {
  let start: Awaited<ReturnType<typeof opaqueLoginStart>>
  let serverResp: Awaited<ReturnType<typeof apiOpaqueLoginStart>>
  try {
    start = await opaqueLoginStart(password)
    serverResp = await apiOpaqueLoginStart(email, toBase64(start.message))
  } catch {
    return null
  }
  try {
    const finish = await opaqueLoginFinish(
      start.state,
      password,
      fromBase64(serverResp.server_message),
      serverResp.ksf_version,
    )
    zeroize(finish.exportKey)
    zeroize(finish.sessionKey)
    return true
  } catch {
    return false
  }
}

/** Asks the server for a sign-in handshake and finishes it only here: nobody is signed in by it. */
export async function passwordNow(email: string, newPassword: string, oldPassword: string): Promise<'new' | 'old' | 'unknown'> {
  const fresh = await fits(email, newPassword)
  if (fresh === null) return 'unknown'
  if (fresh) return 'new'
  const old = await fits(email, oldPassword)
  if (old === null) return 'unknown'
  if (old) return 'old'
  return 'unknown'
}
