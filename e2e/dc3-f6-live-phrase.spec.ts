import { expect, test } from '@playwright/test'
import { fillSignupForm, uniqueEmail } from './helpers/signup'
import { waitForSignupCode } from './helpers/mail-sink'
import { join } from 'node:path'
import { mkdirSync } from 'node:fs'

// drop-confirm-3/F6: the live flow's phrase step. The "I've saved it" tick is only drawn once the
// words exist, and Continue stays disabled until the tick is set.
test.use({ storageState: { cookies: [], origins: [] } })
const OUT = process.env.E2E_EVIDENCE_DIR ?? 'test-results/evidence-dc3-f6'

test('live phrase step: no tick before words, Continue disabled until ticked', async ({ page }) => {
  mkdirSync(OUT, { recursive: true })
  await page.addInitScript(() => {
    localStorage.setItem('bb_cookie_consent', 'all')
    // Record any DOM state where the "Generating" spinner text and a checkbox are on screen together.
    ;(window as unknown as { __tickBeforeWords: number }).__tickBeforeWords = 0
    new MutationObserver(() => {
      const t = document.body?.innerText ?? ''
      if (t.includes('Generating recovery phrase') && document.querySelector('[role="checkbox"], input[type="checkbox"]'))
        (window as unknown as { __tickBeforeWords: number }).__tickBeforeWords++
    }).observe(document, { subtree: true, childList: true, characterData: true })
  })
  await page.route('**/dev/auto-login', (r) => r.fulfill({ status: 404 }))
  await page.setViewportSize({ width: 1280, height: 720 })
  const email = uniqueEmail('dc3f6')
  await fillSignupForm(page, { email })
  const codeInput = page.getByTestId('onboarding-code')
  await expect(codeInput).toBeVisible({ timeout: 10_000 })
  await codeInput.fill(await waitForSignupCode(email))
  await page.getByRole('button', { name: /^verify$/i }).click()
  // Terms step: both boxes, then Continue.
  await expect(page.getByTestId('accept-terms-continue')).toBeVisible({ timeout: 20_000 })
  await page.getByRole('checkbox').nth(0).click()
  await page.getByRole('checkbox').nth(1).click()
  await page.getByTestId('accept-terms-continue').click()
  // Phrase step: 12 words drawn.
  await expect(page.getByTestId('phrase-words')).toBeVisible({ timeout: 30_000 })
  await expect(page.locator('[data-testid^="phrase-word-"]')).toHaveCount(12, { timeout: 20_000 })
  const tick = page.getByRole('checkbox')
  const cont = page.getByTestId('phrase-saved')
  await expect(tick.first()).toBeVisible()
  await expect(cont.first()).toBeDisabled()
  await page.screenshot({ path: join(OUT, 'live-phrase-step-words.png') })
  await tick.first().click()
  await expect(cont.first()).toBeEnabled()
  expect(await page.evaluate(() => (window as unknown as { __tickBeforeWords: number }).__tickBeforeWords)).toBe(0)
})
