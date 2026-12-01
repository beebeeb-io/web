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
  await expect(page.getByTestId('signup-code-email')).toBeVisible({ timeout: 10_000 })
  await page.getByTestId('signup-code-input').fill(await waitForSignupCode(email))
  await expect(page.locator('span.font-mono.text-sm.font-medium')).toHaveCount(12, { timeout: 20_000 })
  const tick = page.getByRole('checkbox', { name: /I've saved my recovery phrase offline/i })
  const cont = page.getByRole('button', { name: /^Continue$/ })
  await expect(tick.first()).toBeVisible()
  await expect(cont.first()).toBeDisabled()
  await page.screenshot({ path: join(OUT, 'live-phrase-step-words.png') })
  await tick.first().click()
  await expect(cont.first()).toBeEnabled()
  expect(await page.evaluate(() => (window as unknown as { __tickBeforeWords: number }).__tickBeforeWords)).toBe(0)
})
