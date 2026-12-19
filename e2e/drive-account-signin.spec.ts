// Drive web signs in at the account page (account-signin 25). Real stack only: the account-signin local stack (API :3001,
// account page :5176, Mailpit) and Drive's dev server (E2E_WEB_URL) whose /api and /oauth reach that API.
// Each test signs up a fresh @beebeeb.io account, then signs in from a brand-new browser context (no vault yet).
import { test, expect, type Browser, type Page } from '@playwright/test'
import { signupAndUnlock, uniqueEmail } from './helpers/signup'

const ACCOUNT = process.env.E2E_ACCOUNT_URL ?? 'http://localhost:5176'
const PASSWORD = 'AccountSignin25Pw!'

async function freshPage(browser: Browser): Promise<Page> {
  const ctx = await browser.newContext({ storageState: { cookies: [], origins: [] } })
  const page = await ctx.newPage()
  await page.addInitScript(() => localStorage.setItem('bb_cookie_consent', 'all'))
  return page
}

async function signedUpAccount(browser: Browser): Promise<{ email: string; words: string[] }> {
  const page = await freshPage(browser)
  const { email, recoveryPhrase } = await signupAndUnlock(page, { email: uniqueEmail('as25'), password: PASSWORD })
  await page.context().close()
  return { email, words: recoveryPhrase.split(' ') }
}

/** Account page: sign in with the password, then open the key with the 12 words if it asks. */
async function accountSignIn(page: Page, email: string, words: string[]): Promise<void> {
  await page.getByLabel('Email').fill(email)
  await page.locator('#sign-in-password').fill(PASSWORD)
  await page.locator('form').getByRole('button', { name: /^sign in$/i }).click()
}

async function keyStepIfAsked(page: Page, words: string[], askedForPassword = false): Promise<void> {
  // The page may ask for the password again ("Confirm it is you") and then for the 12 words; it ends at an approve or continue button.
  const phrase = page.getByTestId('phrase-input')
  const password = askedForPassword ? page.getByPlaceholder('Your password') : page.getByTestId('never')
  const done = page.getByRole('button', { name: /^(continue as |approve)/i })
  for (let i = 0; i < 3; i++) {
    await Promise.race([phrase.waitFor({ timeout: 30_000 }), password.waitFor({ timeout: 30_000 }), done.waitFor({ timeout: 30_000 })]).catch(() => {})
    if (await done.isVisible().catch(() => false)) return
    if (await password.isVisible().catch(() => false)) {
      await password.fill(PASSWORD)
      await page.locator('form').getByRole('button', { name: /^sign in$/i }).click()
      await password.waitFor({ state: 'detached', timeout: 60_000 })
    } else if (await phrase.isVisible().catch(() => false)) {
      await phrase.click()
      await page.keyboard.insertText(words.join(' '))
      await page.getByRole('button', { name: /continue|unlock|open/i }).first().click()
    }
  }
}

/**
 * After Approve the account page asks again, in order: "Confirm it is you" (the password; the OPAQUE login runs in WASM and
 * the button reads "Signing in…" until it ends, a few seconds in Firefox), then "This browser needs your key" (the 12 words),
 * then it shows the "Approved" screen. Wait for whichever comes next instead of clicking a button that is busy.
 */
async function afterApprove(page: Page, words: string[]): Promise<void> {
  const done = page.getByTestId('signin-done')
  const password = page.getByPlaceholder('Your password')
  const phrase = page.getByTestId('phrase-input')
  for (let i = 0; i < 4; i++) {
    await Promise.race([
      done.waitFor({ timeout: 90_000 }),
      password.waitFor({ timeout: 90_000 }),
      phrase.waitFor({ timeout: 90_000 }),
    ])
    if (await done.isVisible().catch(() => false)) return
    if (await password.isVisible().catch(() => false)) {
      await password.fill(PASSWORD)
      const t0 = Date.now()
      await page.locator('form').getByRole('button', { name: /^sign in$/i }).click()
      // The form leaves the screen once the login ends (to the words, the approved screen or an error that keeps it).
      await Promise.race([done.waitFor({ timeout: 90_000 }), phrase.waitFor({ timeout: 90_000 }), password.waitFor({ state: 'detached', timeout: 90_000 })])
      if (process.env.E2E_TRACE) console.log(page.context().browser()?.browserType().name(), 'approver login took', Date.now() - t0, 'ms')
    } else if (await phrase.isVisible().catch(() => false)) {
      await phrase.click()
      await page.keyboard.insertText(words.join(' '))
      await page.getByRole('button', { name: /continue|unlock|open/i }).first().click()
      await Promise.race([done.waitFor({ timeout: 90_000 }), phrase.waitFor({ state: 'detached', timeout: 90_000 })])
    }
  }
}

/** Drive: a new browser has no vault: the 12 words open it. */
async function provisionWithWords(page: Page, words: string[]): Promise<void> {
  const first = page.getByLabel('Recovery word 1', { exact: true })
  await first.waitFor({ timeout: 60_000 })
  await first.click()
  await page.keyboard.insertText(words.join(' '))
  await page.getByRole('button', { name: /restore|unlock|continue/i }).first().click()
  await expect(page.getByText(/All files/i).first()).toBeVisible({ timeout: 60_000 })
}

test('browser: Sign in goes to the account page and back, and a deep link survives', async ({ browser }) => {
  const { email, words } = await signedUpAccount(browser)
  const page = await freshPage(browser)
  if (process.env.E2E_TRACE) page.on('response', (r) => { if (/oauth|upgrade-session/.test(r.url())) void r.text().then((t) => console.log(r.status(), new URL(r.url()).pathname, /upgrade/.test(r.url()) ? t.slice(0, 200) : '')) })
  await page.goto('/login?nodev=1&next=' + encodeURIComponent('/?folder=deeplink25'))
  await expect(page.getByTestId('signin-redirect')).toBeVisible({ timeout: 60_000 })
  await page.getByTestId('signin-redirect').click()
  await page.waitForURL((u) => u.origin === new URL(ACCOUNT).origin, { timeout: 60_000 })
  await accountSignIn(page, email, words)
  await keyStepIfAsked(page, words)
  // The account page may show "Continue as ..." or go straight back; either way the tab ends on Drive.
  const left = page.waitForURL((u) => u.origin !== new URL(ACCOUNT).origin, { timeout: 90_000 })
  await page.getByRole('button', { name: /^continue as /i }).click({ timeout: 5_000 }).catch(() => {})
  await left
  await provisionWithWords(page, words)
  expect(page.url()).toContain('folder=deeplink25')
  expect(page.url()).not.toContain('code=')
})

test('another device: the code a signed-in device approves signs this browser in', async ({ browser }) => {
  const { email, words } = await signedUpAccount(browser)
  // The signed-in device: the account page in a context that has a session.
  const approver = await freshPage(browser)
  await approver.goto(ACCOUNT + '/sign-in')
  await accountSignIn(approver, email, words)
  await approver.getByPlaceholder('Your password').waitFor({ state: 'detached', timeout: 60_000 })
  const newDevice = await freshPage(browser)
  if (process.env.E2E_TRACE) for (const [n, p] of [['new', newDevice], ['appr', approver]] as const) p.on('response', (r) => { if (/oauth|signin-requests|key-proof|upgrade/.test(r.url())) void r.text().then((t) => console.log(n, r.status(), new URL(r.url()).pathname, r.status() >= 400 ? t.slice(0, 120) : '')) })
  await newDevice.goto('/login?nodev=1')
  await newDevice.getByTestId('signin-another-device').click()
  const code = (await newDevice.getByTestId('typed-code').innerText({ timeout: 60_000 })).replace(/[^A-Z0-9]/gi, '')
  await approver.goto(ACCOUNT + '/device')
  await approver.getByTestId('approve-code-input').fill(code)
  await approver.getByTestId('approve-continue').click()
  await keyStepIfAsked(approver, words, true)
  await approver.getByRole('button', { name: /^approve/i }).click({ timeout: 60_000 })
  await afterApprove(approver, words)
  await expect(approver.getByTestId('signin-done')).toBeVisible({ timeout: 60_000 })
  await provisionWithWords(newDevice, words)
})
