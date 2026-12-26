// Remembers, for this tab only, that a sign-in had reached "Set up this device".

/**
 * A phone may close a page in the background: somebody goes to their password
 * manager for the 12 words, comes back, and the browser loads the page again.
 * The session cookie is still good, but everything the page held in memory is
 * gone, so it used to start over at the empty sign-in form.
 *
 * This keeps two things across that reload, in sessionStorage: the id of the
 * account that was at this step, and the kind of step it was. Never the
 * password, never a word, never a key. The kind only says which line the step
 * shows above the 12 words.
 * The resumed screen therefore asks for the password again and proves it with
 * the server before the key is sealed under it (device-provision.tsx).
 *
 * Only a password sign-in is remembered. After a passkey sign-in the passkey
 * itself is the quick way back, and that is on the sign-in form.
 */
const KEY = 'beebeeb_setting_up_device'

/**
 * Why the step is shown: a device without a vault, a vault that was sealed under
 * the previous password, or a new password set through the emailed link.
 */
export type ProvisionKind = 'new' | 'stale' | 'reset'

const KINDS: readonly string[] = ['new', 'stale', 'reset'] satisfies ProvisionKind[]

function isProvisionKind(value: string): value is ProvisionKind {
  return KINDS.includes(value)
}

export function rememberProvision(userId: string, kind: ProvisionKind = 'new'): void {
  try {
    sessionStorage.setItem(KEY, `${userId}|${kind}`)
  } catch {
    // Storage denied: a reload starts at the sign-in form, as before.
  }
}

/** The step this tab was at for exactly this account, or null when it was at none. */
export function provisionKind(userId: string | null | undefined): ProvisionKind | null {
  if (!userId) return null
  try {
    const stored = sessionStorage.getItem(KEY)
    if (!stored) return null
    // Only the id: written by the version before the kind was kept.
    if (stored === userId) return 'new'
    const prefix = `${userId}|`
    if (!stored.startsWith(prefix)) return null
    const kind = stored.slice(prefix.length)
    return isProvisionKind(kind) ? kind : null
  } catch {
    return null
  }
}

export function forgetProvision(): void {
  try {
    sessionStorage.removeItem(KEY)
  } catch {
    // Nothing kept, nothing to forget.
  }
}
