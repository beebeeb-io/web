/**
 * `401 {"error":"device_revoked"}`: this device was signed out from another one (its session was
 * ended from the device list, "sign out everywhere", or a password change). Any signed-in call can
 * get it, also the ones that use a plain `fetch` (chunks, downloads, thumbnails, the password
 * confirmation), so it is read where every API answer passes: a wrapper of `window.fetch`,
 * installed once at app start next to the rate-limit one. What signing out means is the app's
 * (`auth-context.tsx`, `account/session.tsx`).
 */
import { getAuthStamp, type AuthStamp } from '@beebeeb/shared'
import { isApiRequest } from './rate-limit-backoff'

/** Drive's sign-in page. The keys are gone from this browser, so opening the files takes the 12 words, or a passkey with a copy of the master key. */
export const DEVICE_REVOKED_NOTICE =
  'This browser was signed out from another device. Sign in again to continue. To open your files here you need your 12 words, or a passkey that opens your files. Anything you had typed but not saved was not kept.'

/** The session that ended was a support view; the vault in this browser is the colleague's own. */
export const SUPPORT_ENDED_NOTICE =
  'The support session has ended. The files of your own account in this browser were not touched. Sign in again to continue.'

/** The account pages hold no keys. */
export const DEVICE_REVOKED_ACCOUNT_NOTICE =
  'This browser was signed out from another device. Sign in again to continue.'

/** Gets the login the refused request was sent under: a later login must not be signed out by it. */
type DeviceRevokedHandler = (stamp: AuthStamp) => void

let handler: DeviceRevokedHandler | null = null

export function registerDeviceRevokedHandler(fn: DeviceRevokedHandler | null): void {
  handler = fn
}

/** Wrap a fetch implementation. The answer itself is passed on unchanged, after the handler ran. */
export function withDeviceRevokedWatch(base: typeof fetch, apiOrigin: string): typeof fetch {
  return async (input, init) => {
    const stamp = getAuthStamp()
    const res = await base(input, init)
    if (res.status === 401 && handler && isApiRequest(input, apiOrigin)) {
      const body: unknown = await res.clone().json().catch(() => null)
      if ((body as { error?: unknown } | null)?.error === 'device_revoked') handler?.(stamp)
    }
    return res
  }
}

/** Install once at app start. */
export function installDeviceRevokedWatch(apiOrigin: string): void {
  globalThis.fetch = withDeviceRevokedWatch(globalThis.fetch.bind(globalThis), apiOrigin)
}
