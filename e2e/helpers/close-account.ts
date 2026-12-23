// Asks for the account-deletion email in the settings page, and closes an account for good in specs.
import { expect, type Page } from '@playwright/test'

/** Fill the delete page and pass the password step. */
export async function askToDeleteAccount(page: Page, password: string): Promise<void> {
  await page.goto('/settings/delete-account')
  await page.getByPlaceholder('DELETE').fill('DELETE')
  await page.getByRole('checkbox', { name: /files are encrypted and cannot be recovered/i }).click()
  // The cookie notice overlays the bottom action row; dismiss it first.
  const essentialOnly = page.getByRole('button', { name: /^essential only$/i })
  if (await essentialOnly.isVisible()) await essentialOnly.click()
  await page.getByRole('button', { name: /^email me the link$/i }).click()
  await passPasswordStep(page, password)
}

export async function passPasswordStep(page: Page, password: string): Promise<void> {
  const dialog = page.getByRole('dialog', { name: /confirm your identity/i })
  await expect(dialog).toBeVisible({ timeout: 10_000 })
  await dialog.getByLabel(/^password$/i).fill(password)
  await dialog.getByRole('button', { name: /^continue$/i }).click()
}

/**
 * Ends the account now, for a spec that needs a closed one. The app itself only asks for the email,
 * so this takes the password proof its page makes (the request is held back here) and spends it on
 * the API's one-step route.
 */
export async function closeAccountNow(page: Page, password: string, apiUrl: string): Promise<void> {
  const path = '**/api/v1/auth/account/delete-request'
  let gotProof: (token: string) => void = () => {}
  const proof = new Promise<string>((resolve) => (gotProof = resolve))
  await page.route(path, async (route) => {
    if (route.request().method() === 'OPTIONS') return route.continue()
    gotProof(route.request().headers()['x-confirm-token'] ?? '')
    await route.abort()
  })
  await askToDeleteAccount(page, password)
  const res = await page.request.delete(`${apiUrl}/api/v1/auth/account`, {
    headers: { 'X-Confirm-Token': await proof },
    data: { confirmation: 'DELETE' },
  })
  expect(res.ok(), 'the one-step delete must close the account').toBeTruthy()
  await page.unroute(path)
}
