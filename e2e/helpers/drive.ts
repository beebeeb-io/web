// The four e2e helpers: close the Get started card, open a row menu, upload a
// text file, create a share link.
import { type Page, expect } from '@playwright/test'

/**
 * Close the Get started card (start-card.tsx) if it stands above the list right
 * now. Returns whether it was found and closed.
 *
 * The card only mounts once the first read of `welcome_tour` resolves, a real
 * network round trip that races the drive's first paint and can leave it
 * blocking a row hover mid-test. Only the card's own Close is pressed, never
 * another window's.
 */
async function closeStartCardIfOpen(page: Page): Promise<boolean> {
  const target = page.getByTestId('start-card-close')
  const visible = await target.isVisible().catch(() => false)
  if (!visible) return false
  const saved = page
    .waitForResponse(
      (res) => res.url().includes('/preferences/welcome_tour') && res.request().method() === 'PUT',
      { timeout: 10_000 },
    )
    .catch(() => null)
  await target.click()
  await saved
  await page.getByTestId('start-card').waitFor({ state: 'hidden', timeout: 5_000 }).catch(() => {})
  return true
}

/** Kept under its old name for specs that call it directly. */
export async function dismissWelcomeTourIfOpen(page: Page): Promise<boolean> {
  return closeStartCardIfOpen(page)
}

/**
 * Open a file row's action menu via the "File actions" kebab (revealed on hover).
 * The kebab fires the SAME context menu as right-click but through a real click —
 * synthetic `contextmenu` events do not trigger the row handler under Playwright.
 * Scoped to the row owning `filename`.
 *
 * Waits on real UI state: if the Get started card is blocking the hover, closes
 * it and retries, bounded to a few attempts.
 */
export async function openRowMenu(page: Page, filename: string): Promise<void> {
  // The name can also stand in the card of a finished upload, which is no row: take the first match that has one.
  const rowEl = page
    .getByText(filename, { exact: false })
    .locator('xpath=ancestor::*[contains(concat(" ", normalize-space(@class), " "), " group ")][1]')
    .first()

  const maxAttempts = 3
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await rowEl.hover({ timeout: 8_000 })
      await rowEl.getByRole('button', { name: 'File actions' }).click()
      return
    } catch (err) {
      const closed = await closeStartCardIfOpen(page)
      if (!closed || attempt === maxAttempts) throw err
    }
  }
}

/** Upload a text file to the drive and wait until it is there. */
export async function uploadTextFile(page: Page, filename: string, content: string): Promise<void> {
  await page.locator('input[type="file"]').first().setInputFiles({
    name: filename,
    mimeType: 'text/plain',
    buffer: Buffer.from(content),
  })
  await expect(page.getByText(filename, { exact: false }).first()).toBeVisible({ timeout: 60_000 })
  // The name can be the card of an upload that still runs; leaving the page now would stop it.
  await expect(page.getByTestId('upload-card').filter({ hasText: filename })).toHaveCount(0, { timeout: 60_000 })
}

/**
 * Create a share link for `filename` via the share dialog and return the full
 * `/s/<token>#key=…` URL (the "Full link" tab — the only surface that embeds the
 * decryption key, since K_c is not persisted server-side until 0709 A+ lands).
 */
export async function createShareLink(
  page: Page,
  filename: string,
  opts: { passphrase?: string } = {},
): Promise<string> {
  await openRowMenu(page, filename)
  await page.getByRole('menuitem', { name: /^Share/ }).click()
  if (opts.passphrase) {
    // The toggle's checkbox is sr-only (the visible control is the label) —
    // force past the visibility check; React's onChange still fires.
    await page.getByRole('switch', { name: /require password/i }).check()
    await page.locator('#share-passphrase').fill(opts.passphrase)
  }
  await page.getByRole('button', { name: /generate encrypted link/i }).click()
  await page.getByRole('button', { name: 'Full link', exact: true }).click()
  const url = await page
    .locator('input[readonly]')
    .evaluateAll((els) => (els as HTMLInputElement[]).find((e) => /\/s\/[^#]+#key=/.test(e.value))?.value ?? null)
  if (!url) throw new Error('share dialog did not surface a /s/<token>#key=… URL')
  await page.keyboard.press('Escape')
  return url
}
