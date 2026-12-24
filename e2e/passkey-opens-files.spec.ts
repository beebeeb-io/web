import { test, expect } from '@playwright/test'
import { uploadTextFile } from './helpers/drive'
import {
  addPasskey,
  addVirtualAuthenticator,
  clearLocalDeviceState,
  lockVault,
  PASSKEY_OPENS_FILES,
  PASSKEY_SIGNS_IN,
  signInWithPasskey,
} from './helpers/passkey'
import { signupAndUnlock } from './helpers/signup'
import { openPreview, previewOverlay } from './helpers/thumb-fixtures'

/**
 * A passkey opens the files on a device that has never seen the account, and the app says so when it cannot.
 * Real stack (e2e/scripts/web-e2e.sh). "Another device" is this browser with its storage and cookies emptied:
 * the virtual authenticator belongs to the page and stays, like a passkey that is synced.
 *
 * The server must store copies of the master key: BB_KEY_COPY_DATES with two past dates, which web-e2e.sh sets.
 */

const API_URL = process.env.E2E_API_URL ?? 'http://localhost:3001'
const PASSWORD = 'PasskeyOpensFiles9!'

test.use({ storageState: { cookies: [], origins: [] } })

test('a passkey opens the files in an emptied browser; removing it removes the copy', async ({ page }) => {
  test.setTimeout(150_000)
  await addVirtualAuthenticator(page, { prf: true })
  await page.goto('/?nodev=1')
  const { email } = await signupAndUnlock(page, { password: PASSWORD })
  await uploadTextFile(page, 'opened-by-passkey.txt', 'read with only the passkey')

  const copyRequest = page.waitForRequest(
    (r) => r.method() === 'POST' && r.url().endsWith('/api/v1/auth/vault-key-escrow'),
  )
  await addPasskey(page, PASSWORD, PASSKEY_OPENS_FILES)
  const { credential_id: credentialId } = (await copyRequest).postDataJSON() as { credential_id: string }
  const copyUrl = `${API_URL}/api/v1/auth/vault-key-escrow/${encodeURIComponent(credentialId)}`
  expect((await page.request.get(copyUrl)).status()).toBe(200)
  await expect(page.getByTestId('passkey-row')).toHaveCount(1)
  await expect(page.getByText("Signs you in. Doesn't open your files.")).toHaveCount(0)

  await clearLocalDeviceState(page)
  await signInWithPasskey(page, email)
  await expect(page.getByText(/All files/i).first()).toBeVisible({ timeout: 30_000 })
  // The welcome checklist can come up again in an emptied browser, over the list.
  await page.getByRole('button', { name: /^(Skip for now|Close)$/ }).first().click({ timeout: 5_000 }).catch(() => {})
  await openPreview(page, 'opened-by-passkey.txt')
  await expect(previewOverlay(page).getByText('read with only the passkey')).toBeVisible({ timeout: 15_000 })

  // Locked and opened again: this browser has no password entry, so only the passkey is offered.
  await lockVault(page)
  await page.goto('/?nodev=1')
  await expect(page.getByRole('heading', { name: 'Vault locked' })).toBeVisible({ timeout: 15_000 })
  await expect(page.getByPlaceholder('Your password')).toHaveCount(0)
  await page.getByRole('button', { name: 'Unlock with passkey' }).click()
  await expect(page.getByText(/All files/i).first()).toBeVisible({ timeout: 30_000 })

  await page.goto('/settings/security?nodev=1')
  await page.getByTestId('passkey-row').getByRole('button', { name: 'Remove' }).click()
  await page.getByRole('button', { name: 'Confirm', exact: true }).click()
  await expect(page.getByText('Passkey removed')).toBeVisible({ timeout: 10_000 })
  expect((await page.request.get(copyUrl)).status()).toBe(404)
})

test('a passkey without a key of its own: the app says it does not open the files', async ({ page }) => {
  test.setTimeout(90_000)
  await addVirtualAuthenticator(page, { prf: false })
  await page.goto('/?nodev=1')
  await signupAndUnlock(page, { password: PASSWORD })
  await addPasskey(page, PASSWORD, PASSKEY_SIGNS_IN)
  await expect(page.getByTestId('passkey-row').getByText("Signs you in. Doesn't open your files.")).toBeVisible()
})

test('while the server stores no copy: no promise before, the second sentence after, no store call', async ({ page }) => {
  test.setTimeout(120_000)
  await page.route('**/api/v1/auth/passkey/register-start', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    const response = await route.fetch()
    await route.fulfill({ response, json: { ...(await response.json()), stores_key_copy: false } })
  })
  await page.route('**/api/v1/auth/password-wrap', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback()
    const response = await route.fetch()
    await route.fulfill({ response, status: 404, json: { error: 'not found' } })
  })
  const stores: string[] = []
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url().endsWith('/api/v1/auth/vault-key-escrow')) stores.push(r.url())
  })

  await addVirtualAuthenticator(page, { prf: true })
  await page.goto('/?nodev=1')
  const { email } = await signupAndUnlock(page, { password: PASSWORD })
  // No notice is pressed away here: with one in the way this message would never come.
  await addPasskey(page, PASSWORD, PASSKEY_SIGNS_IN)
  await expect(page.getByTestId('passkey-row').getByText("Signs you in. Doesn't open your files.")).toBeVisible()

  // Signing in with it asks for the 12 words, without saying that they give this passkey a copy.
  await clearLocalDeviceState(page)
  await signInWithPasskey(page, email)
  await expect(page.getByLabel('Recovery word 1', { exact: true })).toBeVisible({ timeout: 30_000 })
  await expect(page.getByText(/so this passkey can open your files too/)).toHaveCount(0)
  expect(stores).toEqual([])
})
