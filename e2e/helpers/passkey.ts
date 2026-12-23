// Passkey E2E helpers: a virtual authenticator, adding a passkey in the settings, an emptied browser.
import { type Page, expect } from '@playwright/test'

/** A built-in authenticator with user verification. `prf`: it can give the key that opens the files. */
export async function addVirtualAuthenticator(page: Page, opts: { prf: boolean }): Promise<void> {
  const client = await page.context().newCDPSession(page)
  await client.send('WebAuthn.enable')
  await client.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      hasPrf: opts.prf,
      automaticPresenceSimulation: true,
    },
  })
}

export const PASSKEY_OPENS_FILES = 'Passkey added. It signs you in and opens your files.'
export const PASSKEY_SIGNS_IN = "Passkey added. It signs you in, but it doesn't open your files. Keep your 12 words safe."

/** Settings → Security → Add passkey, with the password as step-up; waits for `message`. */
export async function addPasskey(page: Page, password: string, message: string): Promise<void> {
  await page.goto('/settings/security?nodev=1')
  await expect(page.getByText('Devices & sessions')).toBeVisible({ timeout: 10_000 })
  await page.getByRole('button', { name: 'Add passkey' }).click()
  await expect(page.getByRole('dialog', { name: 'Confirm your identity' })).toBeVisible({ timeout: 10_000 })
  await page.getByLabel('Password').fill(password)
  await page.getByRole('button', { name: 'Continue' }).click()
  await expect(page.getByText(message)).toBeVisible({ timeout: 15_000 })
}

/** Simulates "this is a fresh device" for the CURRENT page: wipes every
 *  IndexedDB database, localStorage, sessionStorage, and the session cookie —
 *  everything the unlock paths read — while leaving the page's WebAuthn virtual
 *  authenticator (if any) attached. */
export async function clearLocalDeviceState(page: Page): Promise<void> {
  await page.evaluate(async () => {
    localStorage.clear()
    sessionStorage.clear()
    const dbs = (await indexedDB.databases?.()) ?? []
    await Promise.all(
      dbs
        .filter((d): d is IDBDatabaseInfo & { name: string } => !!d.name)
        .map(
          (d) =>
            new Promise<void>((resolve) => {
              const req = indexedDB.deleteDatabase(d.name)
              req.onsuccess = () => resolve()
              req.onerror = () => resolve()
              req.onblocked = () => resolve()
            }),
        ),
    )
  })
  await page.context().clearCookies()
}

/** /login with only the passkey: the address, then the passkey. No password is typed. */
export async function signInWithPasskey(page: Page, email: string): Promise<void> {
  await page.goto('/login?nodev=1')
  await page.waitForFunction(() => document.body.dataset.cryptoReady === 'true', { timeout: 15_000 })
  await page.getByLabel(/email/i).fill(email)
  await page.getByRole('button', { name: 'Sign in with passkey' }).click()
  await page.getByRole('button', { name: /continue with passkey/i }).click()
}
