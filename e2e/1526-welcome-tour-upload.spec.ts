/**
 * The Get started card's "Put your first file here" opens the file chooser.
 *
 * Real stack (run via e2e/scripts/web-e2e.sh): a fresh account lands on the
 * drive with the Get started card above the list; clicking the first row must
 * open the OS file chooser (the same picker the toolbar Upload uses).
 */
import { test, expect } from '@playwright/test'
import { signupAndUnlock } from './helpers/signup'

// A brand-new account: override the [authenticated] project's dev auto-login state.
test.use({ storageState: { cookies: [], origins: [] } })

test('1526: Get started "Put your first file here" opens the file chooser for a new account', async ({ page }) => {
  // ?nodev=1 switches off the dev auto-login for this tab (src/lib/dev-auth.ts) so /signup shows the real form.
  await page.goto('/?nodev=1')
  await signupAndUnlock(page, { password: 'WelcomeTourUpload1526!' })

  const essentialOnly = page.getByRole('button', { name: 'Essential only' })
  if (await essentialOnly.isVisible().catch(() => false)) await essentialOnly.click()

  // The card stands above the list, not as a window over it.
  const card = page.getByTestId('start-card')
  await expect(card).toBeVisible({ timeout: 20_000 })
  await expect(card.getByText('Get started', { exact: true })).toBeVisible()
  await expect(page.getByRole('dialog')).toHaveCount(0)

  const uploadRow = page.getByTestId('start-row-upload')
  await expect(uploadRow).toBeVisible({ timeout: 5_000 })
  await expect(uploadRow).toContainText('Put your first file here')

  const chooser = page.waitForEvent('filechooser', { timeout: 5_000 })
  await uploadRow.click()
  await chooser
})
