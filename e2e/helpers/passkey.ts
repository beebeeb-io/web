// Passkey E2E helpers: a virtual authenticator, adding a passkey in the settings, an emptied browser.
import { type Page, type Response, expect } from '@playwright/test'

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

/** The answer that starts adding a passkey. Call before the press that sends the step-up. */
export function passkeyStart(page: Page): Promise<Response> {
  return page.waitForResponse(
    (r) => r.request().method() === 'POST' && r.url().endsWith('/api/v1/auth/passkey/register-start'),
  )
}

/** When the server will store a copy of the master key, the app says so first: read it and go on. */
export async function pastCopyNotice(page: Page, start: Promise<Response>): Promise<void> {
  const { stores_key_copy: storesCopy } = (await (await start).json()) as { stores_key_copy?: boolean }
  if (!storesCopy) return
  const notice = page.getByRole('dialog', { name: 'Before you add this passkey' })
  await expect(notice.getByText(/this passkey also opens your files.*stores a copy of your master key/)).toBeVisible()
  await notice.getByRole('button', { name: 'Continue' }).click()
}

/** Settings → Security → Add passkey, with the password as step-up; waits for `message`. */
export async function addPasskey(page: Page, password: string, message: string): Promise<void> {
  await page.goto('/settings/security?nodev=1')
  await expect(page.getByText('Devices & sessions')).toBeVisible({ timeout: 10_000 })
  await page.getByRole('button', { name: 'Add passkey' }).click()
  await expect(page.getByRole('dialog', { name: 'Confirm your identity' })).toBeVisible({ timeout: 10_000 })
  await page.getByLabel('Password').fill(password)
  const start = passkeyStart(page)
  await page.getByRole('button', { name: 'Continue' }).click()
  await pastCopyNotice(page, start)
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

/** Simulates "the vault just locked" without waiting out the real 60-minute
 *  TTL (see e2e/1532-stay-unlocked-sliding-expiry.spec.ts for the same
 *  concern solved differently there): wipes ONLY the ephemeral
 *  session-persist cache (session-persist.ts's `bb_spt` localStorage key +
 *  its `beebeeb_session_persist` IndexedDB database) while leaving the
 *  password-wrapped vault entry (a SEPARATE IndexedDB database, `beebeeb_vault`
 *  — see vault.ts) and the httpOnly session cookie untouched. After a
 *  reload, key-context.tsx's boot effect finds `hasVault() === true` (so
 *  `vaultExists` stays true) but `restoreCachedKey()` finds nothing (so
 *  `isUnlocked` is false) — exactly what a real TTL expiry produces —
 *  landing ProtectedRoute on `<VaultUnlock/>` rather than `/login`. */
export async function lockVault(page: Page): Promise<void> {
  await page.evaluate(async () => {
    localStorage.removeItem('bb_spt')
    await new Promise<void>((resolve) => {
      const req = indexedDB.deleteDatabase('beebeeb_session_persist')
      req.onsuccess = () => resolve()
      req.onerror = () => resolve()
      req.onblocked = () => resolve()
    })
  })
}

/** /login with only the passkey: the address, then the passkey. No password is typed. */
export async function signInWithPasskey(page: Page, email: string): Promise<void> {
  await page.goto('/login?nodev=1')
  await page.waitForFunction(() => document.body.dataset.cryptoReady === 'true', { timeout: 15_000 })
  await page.getByLabel(/email/i).fill(email)
  await page.getByRole('button', { name: 'Sign in with passkey' }).click()
  await page.getByRole('button', { name: /continue with passkey/i }).click()
}
