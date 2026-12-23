import { test, expect } from '@playwright/test'
import { uploadTextFile } from './helpers/drive'
import {
  addPasskey,
  addVirtualAuthenticator,
  clearLocalDeviceState,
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
