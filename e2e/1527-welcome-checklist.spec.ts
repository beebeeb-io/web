/**
 * The Get started card: one guide above the drive's list that reads and writes
 * `welcome_tour` (seen, completed with upload, share, device). Ticks are real:
 * the first upload that finished, the first link or invite, an app of this
 * account on the list of devices. Who closed the old board never sees the card.
 *
 * Real stack (run via e2e/scripts/web-e2e.sh). Each case is a fresh account.
 */
import { test, expect, type Page } from '@playwright/test'
import { signupAndUnlock } from './helpers/signup'

// A brand-new account each time: override the [authenticated] project's
// dev auto-login state, same as 1526's spec.
test.use({ storageState: { cookies: [], origins: [] } })

/** API origin the served app talks to — mirrors playwright.config.ts's own
 *  E2E_API_URL wiring (web-e2e.sh sets this to its isolated :3003 backend). */
const API_URL = process.env.E2E_API_URL ?? 'http://localhost:3001'

async function signUpToStartCard(page: Page, password: string) {
  // ?nodev=1 switches off the dev auto-login for this tab (src/lib/dev-auth.ts)
  // so /signup shows the real form.
  await page.goto('/?nodev=1')
  await signupAndUnlock(page, { password })

  const essentialOnly = page.getByRole('button', { name: 'Essential only' })
  if (await essentialOnly.isVisible().catch(() => false)) await essentialOnly.click()

  const card = page.getByTestId('start-card')
  await expect(card).toBeVisible({ timeout: 20_000 })
  await expect(card.getByText('Get started', { exact: true })).toBeVisible()
  return card
}

/** Uploads one file through the drive's own TOOLBAR upload button. */
async function uploadViaToolbarButton(page: Page, name: string): Promise<void> {
  const uploadButton = page.getByRole('button', { name: 'Upload files' })
  await expect(uploadButton).toBeVisible({ timeout: 10_000 })
  const chooser = page.waitForEvent('filechooser', { timeout: 5_000 })
  await uploadButton.click()
  const fileChooser = await chooser
  await fileChooser.setFiles({
    name,
    mimeType: 'text/plain',
    buffer: Buffer.from(`get started card — ${name}`),
  })
  const uploadCard = page.getByTestId('upload-card').filter({ hasText: name })
  await expect(uploadCard).toBeVisible({ timeout: 10_000 })
  await expect(uploadCard).toBeHidden({ timeout: 20_000 })
}

/** Writes `welcome_tour` directly via the API, without the UI. */
async function setWelcomeTourPreference(page: Page, seen: boolean, completed: string[] = []): Promise<void> {
  const res = await page.request.put(`${API_URL}/api/v1/preferences/welcome_tour`, {
    data: { seen, completed },
  })
  expect(res.ok(), `PUT /api/v1/preferences/welcome_tour failed: ${res.status()} ${await res.text()}`).toBe(true)
}

/** Reloads the drive and waits for the mount effect's own read of `welcome_tour`. */
async function reloadDriveAndWaitForWelcomeTourFetch(page: Page): Promise<void> {
  const prefFetched = page.waitForResponse(
    (res) => res.url().includes('/preferences/welcome_tour') && res.request().method() === 'GET',
    { timeout: 15_000 },
  )
  await page.goto('/?nodev=1')
  await prefFetched
  await expect(page.getByText('All files').first()).toBeVisible({ timeout: 15_000 })
}

/** Clicks the card's Close and waits for the seen:true PUT it fires to land. */
async function closeStartCard(page: Page): Promise<void> {
  const saved = page.waitForResponse(
    (res) => res.url().includes('/preferences/welcome_tour') && res.request().method() === 'PUT',
    { timeout: 15_000 },
  )
  await page.getByTestId('start-card-close').click()
  expect((await saved).ok(), 'PUT welcome_tour {seen:true} failed').toBe(true)
}

test('1527: a finished upload ticks "upload" and the card stays open', async ({ page }) => {
  const card = await signUpToStartCard(page, 'WelcomeChecklist1527Upload!')

  const uploadRow = page.getByTestId('start-row-upload')
  await expect(uploadRow).toHaveAttribute('data-done', 'false')

  const chooser = page.waitForEvent('filechooser', { timeout: 5_000 })
  await uploadRow.click()
  const fileChooser = await chooser
  await fileChooser.setFiles({
    name: 'welcome-1527.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('get started card upload smoke test — 1527'),
  })

  // Only the upload that FINISHED ticks the row; the card stays.
  await expect(card.getByTestId('start-row-upload')).toHaveAttribute('data-done', 'true', { timeout: 20_000 })
  await expect(card).toBeVisible()
  await expect(card.getByTestId('start-row-share')).toHaveAttribute('data-done', 'false')
  await expect(card.getByTestId('start-row-share')).toContainText('Send somebody a link')
  await expect(card.getByTestId('start-row-device')).toContainText('Get Beebeeb on your phone or computer')
  await expect(card.getByTestId('start-row-device')).toHaveAttribute('href', 'https://beebeeb.io/download')
})

test('1527: the done upload card asks for the first link while exactly one file was uploaded', async ({ page }) => {
  await signUpToStartCard(page, 'WelcomeChecklist1527DoneCard!')
  await uploadViaToolbarButton(page, 'welcome-1527-done-card.txt')

  const doneCard = page.getByTestId('upload-done-card')
  await expect(doneCard).toBeVisible({ timeout: 10_000 })
  await expect(doneCard).toContainText('welcome-1527-done-card.txt')
  await expect(doneCard).toContainText('done')
  await expect(doneCard).toContainText('Stored in')

  await doneCard.getByRole('button', { name: 'Send it to somebody' }).click()
  await expect(page.getByRole('button', { name: /generate encrypted link/i })).toBeVisible({ timeout: 10_000 })
  await page.keyboard.press('Escape')

  await page.getByTestId('start-card-close').click()
  await expect(page.getByTestId('start-card')).toBeHidden({ timeout: 5_000 })
})

test('1527: Close hides the card for good, even after a reload', async ({ page }) => {
  const card = await signUpToStartCard(page, 'WelcomeChecklist1527Close!')

  await closeStartCard(page)
  await expect(card).toBeHidden({ timeout: 5_000 })

  await reloadDriveAndWaitForWelcomeTourFetch(page)
  await expect(card).toBeHidden({ timeout: 5_000 })
})

test('1527: the Settings entry ("Show Get started card") reopens it', async ({ page }) => {
  const card = await signUpToStartCard(page, 'WelcomeChecklist1527Settings!')

  await closeStartCard(page)
  await expect(card).toBeHidden({ timeout: 5_000 })

  await page.goto('/settings/appearance')
  await expect(page.getByRole('heading', { name: 'Appearance' })).toBeVisible({ timeout: 15_000 })

  const reopenButton = page.getByRole('button', { name: 'Show Get started card' })
  await expect(reopenButton).toBeVisible({ timeout: 10_000 })
  await reopenButton.click()

  await expect(page).toHaveURL(/\/(?:$|\?|#)/, { timeout: 15_000 })
  await expect(card).toBeVisible({ timeout: 15_000 })
})

test('1527: closed → upload a file → reload — the card stays gone', async ({ page }) => {
  const card = await signUpToStartCard(page, 'WelcomeChecklist1527CloseThenUpload!')

  await closeStartCard(page)
  await expect(card).toBeHidden({ timeout: 5_000 })

  await uploadViaToolbarButton(page, 'welcome-1527-close-then-upload.txt')

  await reloadDriveAndWaitForWelcomeTourFetch(page)
  await expect(card).toBeHidden({ timeout: 5_000 })
})

test('1527: closed before any in-session action (seen:true seeded) → upload → reload — stays gone', async ({ page }) => {
  const card = await signUpToStartCard(page, 'WelcomeChecklist1527PreDismissed!')

  await setWelcomeTourPreference(page, true, [])

  await reloadDriveAndWaitForWelcomeTourFetch(page)
  await expect(card).toBeHidden({ timeout: 5_000 })

  await uploadViaToolbarButton(page, 'welcome-1527-pre-dismissed-upload.txt')

  await reloadDriveAndWaitForWelcomeTourFetch(page)
  await expect(card).toBeHidden({ timeout: 5_000 })
})

test('1527: upload lands while the welcome_tour read is still in flight → closed card stays closed, upload still recorded', async ({ page }) => {
  const card = await signUpToStartCard(page, 'WelcomeChecklist1527SlowPref!')
  await setWelcomeTourPreference(page, true, ['share'])

  // Hold the mount effect's read until the upload has fully completed.
  let release!: () => void
  const gate = new Promise<void>((r) => { release = r })
  await page.route('**/api/v1/preferences/welcome_tour', async (route) => {
    if (route.request().method() === 'GET') await gate
    await route.continue()
  })

  await page.goto('/?nodev=1')
  await expect(page.getByText('All files').first()).toBeVisible({ timeout: 15_000 })
  await uploadViaToolbarButton(page, 'welcome-1527-slow-pref-upload.txt')

  const prefFetched = page.waitForResponse(
    (res) => res.url().includes('/preferences/welcome_tour') && res.request().method() === 'GET',
    { timeout: 15_000 },
  )
  release()
  await prefFetched
  // Give a deferred write time to land before re-reading.
  await page.waitForTimeout(1_500)
  await page.unroute('**/api/v1/preferences/welcome_tour')

  const res = await page.request.get(`${API_URL}/api/v1/preferences/welcome_tour`)
  expect(res.ok(), `GET welcome_tour failed: ${res.status()}`).toBe(true)
  const stored = (await res.json()) as { value: { seen?: boolean; completed?: string[] } }
  expect(stored.value.seen, 'an upload must never flip a closed card back to seen:false').toBe(true)
  expect(new Set(stored.value.completed ?? [])).toEqual(new Set(['share', 'upload']))

  await reloadDriveAndWaitForWelcomeTourFetch(page)
  await expect(card).toBeHidden({ timeout: 5_000 })
})

test('1527: seen:false, as Settings writes it, shows the card again', async ({ page }) => {
  const card = await signUpToStartCard(page, 'WelcomeChecklist1527OldAccount!')
  await closeStartCard(page)
  await expect(card).toBeHidden({ timeout: 5_000 })

  // seen:false from Settings always shows the card, also later.
  await setWelcomeTourPreference(page, false, [])
  await reloadDriveAndWaitForWelcomeTourFetch(page)
  await expect(card).toBeVisible({ timeout: 15_000 })
})
