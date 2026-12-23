import { test, expect, type Page, type Request } from '@playwright/test'
import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { askToDeleteAccount, passPasswordStep } from './helpers/close-account'
import { signupAndUnlock, uniqueEmail } from './helpers/signup'

/**
 * Asking to delete an account: password, the second factor of an account that has one, then the
 * email with the link. `POST /auth/account/delete-request` asks for it and `delete-resend` sends a new
 * link without the password or a code: nothing is deleted and the person stays signed in.
 *
 * Real stack only (e2e/scripts/web-e2e.sh). Both accounts go through the real sign-up flow.
 */

const PW = 'Correct-Horse-Battery-Staple-42'

/** Screenshots go to `B16_WEB222_SHOTS` when set (the evidence folder), else the test output. */
function shotPath(name: string): string {
  const dir = process.env.B16_WEB222_SHOTS
  if (!dir) return test.info().outputPath(name)
  fs.mkdirSync(dir, { recursive: true })
  return path.join(dir, name)
}

function totp(secretB32: string, offsetSteps = 0): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  const clean = secretB32.replace(/=+$/, '').replace(/\s/g, '').toUpperCase()
  let bits = ''
  for (const c of clean) bits += alphabet.indexOf(c).toString(2).padStart(5, '0')
  const bytes: number[] = []
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2))
  const counter = Math.floor(Date.now() / 1000 / 30) + offsetSteps
  const buf = Buffer.alloc(8)
  buf.writeUInt32BE(Math.floor(counter / 2 ** 32), 0)
  buf.writeUInt32BE(counter % 2 ** 32, 4)
  const h = crypto.createHmac('sha1', Buffer.from(bytes)).update(buf).digest()
  const o = h[h.length - 1] & 0xf
  return ((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).toString().padStart(6, '0')
}

/** A 6-digit code that is NOT valid in the server's ±1 step window. */
function wrongCode(secret: string): string {
  const valid = new Set([totp(secret, -1), totp(secret), totp(secret, 1)])
  for (const c of ['123456', '654321', '111111', '222222']) if (!valid.has(c)) return c
  throw new Error('could not pick a wrong code')
}

/** Settings → Security → set up 2FA; returns the secret and the backup codes shown once. */
async function enableTotp(page: Page): Promise<{ secret: string; backupCodes: string[] }> {
  await page.goto('/settings/security')
  await page.getByRole('button', { name: /^set up$/i }).click()
  const secretEl = page.locator('code.font-mono').first()
  await expect(secretEl).toBeVisible({ timeout: 15_000 })
  const secret = (await secretEl.innerText()).trim()
  await page.getByPlaceholder('6-digit code').fill(totp(secret))
  await page.getByRole('button', { name: /^verify$/i }).click()
  const saved = page.getByRole('button', { name: /I've saved these codes/i })
  await expect(saved).toBeVisible({ timeout: 15_000 })
  const codeEls = page.locator('span.font-mono.text-\\[14px\\]')
  await expect(codeEls).toHaveCount(8)
  const backupCodes = (await codeEls.allInnerTexts()).map((c) => c.trim())
  await saved.click()
  return { secret, backupCodes }
}

const PATH = '/api/v1/auth/account/delete-request'
const RESEND_PATH = '/api/v1/auth/account/delete-resend'

/** Every request for the deletion email, with its JSON body; `resent` counts the new links, `deleted` the one-step deletes. */
function trackAsks(page: Page) {
  const seen = { asked: [] as Array<Record<string, unknown>>, resent: 0, deleted: 0 }
  page.on('request', (r: Request) => {
    const { pathname } = new URL(r.url())
    if (r.method() === 'POST' && pathname === PATH) seen.asked.push((r.postDataJSON() as Record<string, unknown>) ?? {})
    if (r.method() === 'POST' && pathname === RESEND_PATH) seen.resent++
    if (r.method() === 'DELETE' && pathname === '/api/v1/auth/account') seen.deleted++
  })
  return seen
}

const answer = (page: Page) =>
  page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === PATH)

const codeDialog = (page: Page) => page.getByRole('dialog', { name: 'Enter your two-factor code' })

// Both accounts are made here, so start signed out: the sign-up page sends a signed-in person on.
test.use({ storageState: { cookies: [], origins: [] } })
test.describe.configure({ retries: 0 })

test('2FA account: a wrong code goes back to the password, a backup code gets the email out', async ({ page }) => {
  test.setTimeout(300_000)
  await page.context().route('**/dev/auto-login', (r) => r.fulfill({ status: 404 }))
  await page.goto('/signup?nodev=1')
  await signupAndUnlock(page, { email: uniqueEmail('b16-2fa'), password: PW })
  const { secret, backupCodes } = await enableTotp(page)
  const seen = trackAsks(page)

  await askToDeleteAccount(page, PW)
  await expect(codeDialog(page)).toHaveCount(1)
  expect(seen.asked.length).toBe(0)
  await page.screenshot({ path: shotPath('01-2fa-code-prompt.png') })

  const wrong = wrongCode(secret)
  const refused = answer(page)
  await codeDialog(page).getByLabel('Code').fill(wrong)
  await codeDialog(page).getByRole('button', { name: /^email me the link$/i }).click()
  expect((await refused).status()).toBe(400)
  expect(seen.asked).toEqual([{ code: wrong }])
  await expect(codeDialog(page)).toHaveCount(0)
  await expect(page.getByText("That code didn't match, so no email was sent. Enter your password again, then a new code.")).toHaveCount(1)
  await page.screenshot({ path: shotPath('02-2fa-wrong-code-back-to-password.png') })

  await passPasswordStep(page, PW)
  const done = answer(page)
  await codeDialog(page).getByLabel('Code').fill(backupCodes[0])
  await codeDialog(page).getByRole('button', { name: /^email me the link$/i }).click()
  expect((await done).status()).toBe(200)
  expect(seen.asked[1]).toEqual({ code: backupCodes[0] })
  await expect(page.getByTestId('delete-request-sent')).toBeVisible()
  expect(seen.deleted).toBe(0)
  await page.screenshot({ path: shotPath('03-2fa-email-sent.png') })
})

test('account without 2FA: no code field, the email goes out, and the person stays signed in', async ({ page }) => {
  test.setTimeout(240_000)
  await page.context().route('**/dev/auto-login', (r) => r.fulfill({ status: 404 }))
  await page.goto('/signup?nodev=1')
  await signupAndUnlock(page, { email: uniqueEmail('b16-no2fa'), password: PW })
  const seen = trackAsks(page)

  const done = answer(page)
  await askToDeleteAccount(page, PW)
  expect((await done).status()).toBe(200)
  await expect(codeDialog(page)).toHaveCount(0)
  await expect(page.getByTestId('delete-request-sent')).toContainText('Nothing is deleted until you open that link')
  await expect(page).toHaveURL(/\/settings\/delete-account/)
  await page.screenshot({ path: shotPath('04-no2fa-email-sent.png') })

  // A new link inside the minute sends nothing and says so, without asking for the password.
  await page.getByRole('button', { name: /^ask for a new link$/i }).click()
  await expect(page.getByText(/We emailed you a link less than a minute ago/)).toBeVisible()
  await expect(page.getByRole('dialog', { name: /confirm your identity/i })).toHaveCount(0)
  expect(seen.asked).toEqual([{}])
  expect(seen.resent).toBe(1)
  expect(seen.deleted).toBe(0)

  await page.goto('/')
  await expect(page).not.toHaveURL(/\/login/)
})
