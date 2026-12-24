// Remembers, for this tab only, that a sign-in had reached "Set up this device".

/**
 * A phone may close a page in the background: somebody goes to their password
 * manager for the 12 words, comes back, and the browser loads the page again.
 * The session cookie is still good, but everything the page held in memory is
 * gone, so it used to start over at the empty sign-in form.
 *
 * This keeps ONE thing across that reload: the id of the account that was at
 * this step, in sessionStorage. Never the password, never a word, never a key.
 * The resumed screen therefore asks for the password again and proves it with
 * the server before the key is sealed under it (device-provision.tsx).
 *
 * Only a password sign-in is remembered. After a passkey sign-in the passkey
 * itself is the quick way back, and that is on the sign-in form.
 */
const KEY = 'beebeeb_setting_up_device'

export function rememberProvision(userId: string): void {
  try {
    sessionStorage.setItem(KEY, userId)
  } catch {
    // Storage denied: a reload starts at the sign-in form, as before.
  }
}

/** True when this tab was setting up the device for exactly this account. */
export function wasProvisioning(userId: string | null | undefined): boolean {
  if (!userId) return false
  try {
    return sessionStorage.getItem(KEY) === userId
  } catch {
    return false
  }
}

export function forgetProvision(): void {
  try {
    sessionStorage.removeItem(KEY)
  } catch {
    // Nothing kept, nothing to forget.
  }
}
