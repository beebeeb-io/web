import { test, expect, type Browser, type Page, type Request, type Response } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import crypto from 'crypto'
import { readFileSync } from 'node:fs'
import fs from 'fs'
import path from 'path'
import { signupAndUnlock, uniqueEmail } from './helpers/signup'
import { mailSinkLogPath } from './helpers/mail-sink'

/**
 * Deleting an account whose plan renews through Apple: the person is told first that the plan goes
 * on, on the delete page and on the page of the emailed link.
 *
 * Real stack only (e2e/scripts/web-e2e.sh): accounts come from the real sign-up flow, the Apple plan
 * is one made-up row in the harness's own database, the link comes out of the console mail.
 * The last block is for a server that refuses such a delete for good; it skips itself otherwise.
 */

const PW = 'Correct-Horse-Battery-Staple-42'
const API = process.env.E2E_API_URL ?? 'http://localhost:3001'
const SENTENCE =
  "Your plan is paid through Apple, and deleting your account doesn't stop it: only you can, in your App Store subscriptions. Until you do, Apple keeps charging you."
const BEFORE = `Your account is not deleted yet. ${SENTENCE}`
const LINK = 'Open App Store subscriptions'
const APPLE_URL = 'https://apps.apple.com/account/subscriptions'
const DESKTOP = { width: 1280, height: 800 }
const PHONE = { width: 390, height: 844 }

function shotPath(name: string): string {
  const dir = process.env.DELETE_STORE_SHOTS
  if (!dir) return test.info().outputPath(name)
  fs.mkdirSync(dir, { recursive: true })
  return path.join(dir, name)
}

function sql(statement: string): string {
  const db = process.env.E2E_DB_NAME ?? 'beebeeb_web_e2e_3003'
  const flags = ['-v', 'ON_ERROR_STOP=1', '-qtAc', statement]
  const url = `postgres://beebeeb:beebeeb_dev@localhost:${process.env.E2E_PG_PORT ?? '5434'}/${db}`
  try {
    return execFileSync('psql', [url, ...flags], { encoding: 'utf8' }).trim()
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    const container = process.env.E2E_PG_CONTAINER ?? 'beebeebio-postgres-1'
    return execFileSync(
      'docker',
      ['exec', '-e', 'PGPASSWORD=beebeeb_dev', container, 'psql', '-U', 'beebeeb', '-d', db, ...flags],
      { encoding: 'utf8' },
    ).trim()
  }
}

/** `active` renews; `cancelling` only runs out. Ids are made up. */
function applePlan(email: string, status: 'active' | 'cancelling'): void {
  const made = sql(
    `INSERT INTO subscriptions (id, user_id, plan, billing_cycle, status, current_period_end, source, store_original_id, store_product_id)
     SELECT gen_random_uuid(), id, 'pro', 'monthly', '${status}', NOW() + INTERVAL '20 days', 'apple', 'e2e-' || id, 'io.beebeeb.pro.monthly'
     FROM users WHERE email = '${email}' RETURNING id`,
  )
  expect(made).toMatch(/^[0-9a-f-]{36}$/)
}

/** `live`, `deleted` (soft-deleted) or `gone`. */
const accountState = (email: string): string =>
  sql(`SELECT CASE WHEN deleted_at IS NULL THEN 'live' ELSE 'deleted' END FROM users WHERE email = '${email}'`) || 'gone'

async function signUp(page: Page, prefix: string): Promise<string> {
  await page.context().route('**/dev/auto-login', (r) => r.fulfill({ status: 404 }))
  await page.goto('/signup?nodev=1')
  const email = uniqueEmail(prefix)
  await signupAndUnlock(page, { email, password: PW })
  return email
}

const isDelete = (r: Request) => r.method() === 'DELETE' && new URL(r.url()).pathname === '/api/v1/auth/account'

function trackDeletes(page: Page) {
  const sent: Array<Record<string, unknown>> = []
  const statuses: number[] = []
  page.on('request', (r) => {
    if (isDelete(r)) sent.push((r.postDataJSON() as Record<string, unknown>) ?? {})
  })
  page.on('response', (r: Response) => {
    if (isDelete(r.request())) statuses.push(r.status())
  })
  return { sent, statuses }
}

const notice = (page: Page) => page.getByRole('dialog', { name: 'Before you delete your account' })
const passwordDialog = (page: Page) => page.getByRole('dialog', { name: /confirm your identity/i })
const codeDialog = (page: Page) => page.getByRole('dialog', { name: 'Enter your two-factor code' })

/** Fill the delete page and open the password step-up. */
async function askDelete(page: Page): Promise<void> {
  await page.getByPlaceholder('DELETE').fill('DELETE')
  const box = page.getByRole('checkbox', { name: /files are encrypted and cannot be recovered/i })
  if (!(await box.isChecked())) await box.click()
  await page.getByRole('button', { name: /^delete permanently$/i }).click()
  await expect(passwordDialog(page)).toHaveCount(1)
}

async function givePassword(page: Page): Promise<void> {
  await page.getByPlaceholder('Your password').fill(PW)
  await page.getByRole('button', { name: /^delete account$/i }).click()
}

async function openDeletePage(page: Page): Promise<void> {
  await page.goto('/settings/delete-account')
  await expect(page.getByPlaceholder('DELETE')).toBeVisible({ timeout: 15_000 })
}

/** "I know, go on" does nothing in the first second after the notice opens. */
async function goOn(page: Page): Promise<void> {
  await page.waitForTimeout(1_200)
  await notice(page).getByRole('button', { name: 'I know, go on', exact: true }).click()
}

async function expectNotice(page: Page): Promise<void> {
  const dialog = notice(page)
  await expect(dialog).toHaveCount(1, { timeout: 15_000 })
  await expect(dialog.locator('#store-renewal-text')).toHaveText(`${BEFORE} ${LINK}`, { useInnerText: true })
  await expect(dialog.getByRole('link', { name: LINK })).toHaveAttribute('href', APPLE_URL)
  await expect(dialog.getByRole('button', { name: 'Cancel', exact: true })).toHaveCount(1)
  await expect(dialog.getByRole('button', { name: 'I know, go on', exact: true })).toHaveCount(1)
}

/** One picture per size and scheme of what is on screen now. */
async function pictures(page: Page, name: string): Promise<void> {
  for (const [size, viewport] of [['1280', DESKTOP], ['390', PHONE]] as const) {
    await page.setViewportSize(viewport)
    for (const scheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: scheme })
      if (scheme === 'dark') await expect(page.locator('html')).toHaveClass(/\bdark\b/)
      else await expect(page.locator('html')).not.toHaveClass(/\bdark\b/)
      await page.waitForTimeout(500)
      await page.screenshot({ path: shotPath(`${name}-${size}-${scheme}.png`), fullPage: name.startsWith('link') })
    }
  }
  await page.setViewportSize(DESKTOP)
  await page.emulateMedia({ colorScheme: 'light' })
}

/** A new browser: does the sign-in still work, or does it say the account was deleted? */
async function signInElsewhere(browser: Browser, baseURL: string, email: string) {
  const context = await browser.newContext({ baseURL, storageState: { cookies: [], origins: [] } })
  const page = await context.newPage()
  await page.addInitScript(() => localStorage.setItem('bb_cookie_consent', 'all'))
  await page.route('**/dev/auto-login', (r) => r.fulfill({ status: 404 }))
  await page.goto('/login?nodev=1')
  await page.waitForSelector('body[data-crypto-ready="true"]', { timeout: 30_000 })
  await page.getByLabel(/email/i).fill(email)
  await page.getByPlaceholder('Your password').fill(PW)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  const deletedCopy = page.getByText(/This account was deleted on/)
  // A browser without the vault key asks for the 12 words: the sign-in went through (the address stays /login).
  const newDevice = page.getByText('Set up this device')
  await expect
    .poll(
      async () =>
        (await deletedCopy.count()) > 0 || (await newDevice.count()) > 0 || new URL(page.url()).pathname !== '/login',
      { timeout: 30_000 },
    )
    .toBe(true)
  const result = (await deletedCopy.count()) > 0 ? 'deleted' : 'signed-in'
  await context.close()
  return result
}

function totp(secretB32: string): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  let bits = ''
  for (const c of secretB32.replace(/=+$/, '').replace(/\s/g, '').toUpperCase())
    bits += alphabet.indexOf(c).toString(2).padStart(5, '0')
  const bytes: number[] = []
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2))
  const counter = Math.floor(Date.now() / 1000 / 30)
  const buf = Buffer.alloc(8)
  buf.writeUInt32BE(Math.floor(counter / 2 ** 32), 0)
  buf.writeUInt32BE(counter % 2 ** 32, 4)
  const h = crypto.createHmac('sha1', Buffer.from(bytes)).update(buf).digest()
  const o = h[h.length - 1] & 0xf
  return ((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).toString().padStart(6, '0')
}

async function enableTotp(page: Page): Promise<string> {
  await page.goto('/settings/security')
  await page.getByRole('button', { name: /^set up$/i }).click()
  const secretEl = page.locator('code.font-mono').first()
  await expect(secretEl).toBeVisible({ timeout: 15_000 })
  const secret = (await secretEl.innerText()).trim()
  await page.getByPlaceholder('6-digit code').fill(totp(secret))
  await page.getByRole('button', { name: /^verify$/i }).click()
  await page.getByRole('button', { name: /I've saved these codes/i }).click()
  return secret
}

/** Records every time a prompt appears, not only the times the test answers it. */
async function watchPrompts(page: Page): Promise<void> {
  await page.evaluate(() => {
    const seen: string[] = []
    const open = new Set<string>()
    ;(window as unknown as { __prompts: string[] }).__prompts = seen
    new MutationObserver(() => {
      for (const name of ['Confirm your identity', 'Enter your two-factor code', 'Before you delete your account']) {
        const there = [...document.querySelectorAll('[role="dialog"]')].some(
          (d) =>
            d.getAttribute('aria-label') === name ||
            document.getElementById(d.getAttribute('aria-labelledby') ?? '')?.textContent === name,
        )
        if (there && !open.has(name)) {
          open.add(name)
          seen.push(name)
        } else if (!there) open.delete(name)
      }
    }).observe(document.body, { childList: true, subtree: true })
  })
}

const prompts = (page: Page) => page.evaluate(() => (window as unknown as { __prompts: string[] }).__prompts)

/** Password, then a code from a later time step than any this account has used. */
async function deleteWithCode(page: Page, secret: string, sent: unknown[]): Promise<string> {
  await askDelete(page)
  await givePassword(page)
  await expect(codeDialog(page)).toHaveCount(1)
  expect(sent.length).toBe(0)
  await page.waitForTimeout(30_500 - (Date.now() % 30_000))
  const code = totp(secret)
  await codeDialog(page).getByLabel('Code').fill(code)
  await codeDialog(page).getByRole('button', { name: /^delete account$/i }).click()
  await expectNotice(page)
  await expect(codeDialog(page)).toHaveCount(0)
  return code
}

test.use({ storageState: { cookies: [], origins: [] }, viewport: DESKTOP, colorScheme: 'light' })
test.describe.configure({ retries: 0 })
test.beforeEach(() => test.setTimeout(300_000))

test.describe('a server that asks before an Apple plan goes on', () => {
  test('case 1: renewing Apple plan, Cancel deletes nothing, I know go on deletes', async ({ page, browser, baseURL }) => {
    const email = await signUp(page, 'store-renews')
    applePlan(email, 'active')
    const { sent, statuses } = trackDeletes(page)

    await openDeletePage(page)
    await askDelete(page)
    const refused = page.waitForResponse((r) => isDelete(r.request()))
    await givePassword(page)
    expect((await (await refused).json()).error).toBe('managed_by_apple')
    await expectNotice(page)
    expect(sent).toEqual([{ confirmation: 'DELETE' }])
    expect(statuses).toEqual([409])
    expect(accountState(email)).toBe('live')
    await pictures(page, 'notice')

    await notice(page).getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(notice(page)).toHaveCount(0)
    await page.waitForTimeout(1_000)
    expect(sent.length).toBe(1)
    expect(accountState(email)).toBe('live')
    expect(await signInElsewhere(browser, baseURL!, email)).toBe('signed-in')

    await askDelete(page)
    await givePassword(page)
    await expect(notice(page)).toHaveCount(1, { timeout: 15_000 })
    // Right after opening, before anything else: this press must send nothing.
    await notice(page).getByRole('button', { name: 'I know, go on', exact: true }).click()
    await page.waitForTimeout(700)
    expect(sent.length).toBe(2)
    await expectNotice(page)
    await goOn(page)
    await expect(passwordDialog(page)).toHaveCount(0)
    await page.waitForURL(/\/login/, { timeout: 20_000 })
    await expect(passwordDialog(page)).toHaveCount(0)
    expect(sent).toEqual([
      { confirmation: 'DELETE' },
      { confirmation: 'DELETE' },
      { confirmation: 'DELETE', store_renewal_known: true },
    ])
    expect(statuses).toEqual([409, 409, 200])
    expect(accountState(email)).toBe('deleted')
    await page.screenshot({ path: shotPath('after-delete.png') })
    expect(await signInElsewhere(browser, baseURL!, email)).toBe('deleted')
  })

  test('case 2: the same with two-step sign-in', async ({ page }) => {
    const email = await signUp(page, 'store-2fa')
    const secret = await enableTotp(page)
    applePlan(email, 'active')
    const { sent, statuses } = trackDeletes(page)
    await openDeletePage(page)

    await watchPrompts(page)

    const code = await deleteWithCode(page, secret, sent)
    await page.screenshot({ path: shotPath('2fa-notice.png') })

    // The list is read after the delete: the app goes to sign-in without a reload, so it survives.
    await goOn(page)
    await page.waitForURL(/\/login/, { timeout: 20_000 })
    const seen = await prompts(page)
    console.log('case 2 prompts in order:', JSON.stringify(seen), 'statuses:', JSON.stringify(statuses))
    expect(sent).toEqual([
      { confirmation: 'DELETE', code },
      { confirmation: 'DELETE', code, store_renewal_known: true },
    ])
    expect(statuses).toEqual([409, 200])
    expect(accountState(email)).toBe('deleted')
    expect(seen.filter((p) => p === 'Confirm your identity').length).toBe(1)
    expect(seen.slice(0, 3)).toEqual(['Confirm your identity', 'Enter your two-factor code', 'Before you delete your account'])
  })

  test('case 2, slow reader: an old code is not sent again, only a new code is asked', async ({ page }) => {
    const email = await signUp(page, 'store-2fa-slow')
    const secret = await enableTotp(page)
    applePlan(email, 'active')
    const { sent, statuses } = trackDeletes(page)
    await openDeletePage(page)
    await watchPrompts(page)
    const first = await deleteWithCode(page, secret, sent)

    await page.waitForTimeout(28_000)
    await notice(page).getByRole('button', { name: 'I know, go on', exact: true }).click()
    await expect(codeDialog(page)).toHaveCount(1)
    await expect(codeDialog(page).getByText('The code you typed has run out.')).toHaveCount(1)
    await expect(passwordDialog(page)).toHaveCount(0)
    await page.waitForTimeout(1_000)
    expect(sent.length).toBe(1)
    await page.screenshot({ path: shotPath('2fa-new-code.png') })

    await page.waitForTimeout(30_500 - (Date.now() % 30_000))
    const second = totp(secret)
    await codeDialog(page).getByLabel('Code').fill(second)
    await codeDialog(page).getByRole('button', { name: /^delete account$/i }).click()
    await page.waitForURL(/\/login/, { timeout: 20_000 })
    console.log('case 2 slow prompts in order:', JSON.stringify(await prompts(page)), 'statuses:', JSON.stringify(statuses))
    expect(second).not.toBe(first)
    expect(sent).toEqual([
      { confirmation: 'DELETE', code: first },
      { confirmation: 'DELETE', code: second, store_renewal_known: true },
    ])
    expect(statuses).toEqual([409, 200])
    expect((await prompts(page)).filter((p) => p === 'Confirm your identity').length).toBe(1)
    expect(accountState(email)).toBe('deleted')
  })

  test('case 4: the page of the emailed link says it above the red button', async ({ page, browser, baseURL }) => {
    const email = await signUp(page, 'store-link')
    applePlan(email, 'active')

    // The web page has no button for the emailed link: borrow the page's own step-up and send nothing else.
    let headers: Record<string, string> | null = null
    await page.route('**/api/v1/auth/account', async (route) => {
      if (route.request().method() !== 'DELETE') return route.continue()
      const all = await route.request().allHeaders()
      headers = Object.fromEntries(
        Object.entries(all).filter(([k]) => ['authorization', 'x-confirm-token', 'origin'].includes(k)),
      )
      await route.abort()
    })
    await openDeletePage(page)
    await askDelete(page)
    await givePassword(page)
    await expect.poll(() => headers !== null).toBe(true)
    const asked = await page.request.post(`${API}/api/v1/auth/account/delete-request`, {
      headers: headers!,
      data: { store_renewal_known: true },
    })
    expect(asked.status(), await asked.text()).toBe(200)

    let token = ''
    await expect
      .poll(() => {
        const found = [...readFileSync(mailSinkLogPath(), 'utf8').matchAll(/\/account\/delete\/confirm#t=([\w-]+)/g)]
        token = found.at(-1)?.[1] ?? ''
        return token !== ''
      })
      .toBe(true)

    const context = await browser.newContext({
      baseURL,
      storageState: { cookies: [], origins: [] },
      viewport: DESKTOP,
      colorScheme: 'light',
    })
    const link = await context.newPage()
    await link.addInitScript(() => localStorage.setItem('bb_cookie_consent', 'all'))
    await link.route('**/dev/auto-login', (r) => r.fulfill({ status: 404 }))
    let confirms = 0
    link.on('request', (r) => {
      if (new URL(r.url()).pathname.endsWith('/account/delete-confirm')) confirms += 1
    })
    await link.goto(`/account/delete/confirm#t=${token}`)

    const said = link.locator('p:not([role=status])', { hasText: BEFORE })
    await expect(said).toHaveText(`${BEFORE} ${LINK}`, { useInnerText: true, timeout: 15_000 })
    await expect(said.getByRole('link', { name: LINK })).toHaveAttribute('href', APPLE_URL)
    const red = link.getByTestId('account-delete-confirm')
    await expect(red).toHaveText('Delete my account')
    const [textBox, buttonBox] = [await said.boundingBox(), await red.boundingBox()]
    expect(textBox!.y + textBox!.height).toBeLessThanOrEqual(buttonBox!.y)
    await pictures(link, 'link')
    expect(confirms).toBe(0)

    await red.click()
    const done = link.getByTestId('account-delete-scheduled')
    await expect(done).toBeVisible({ timeout: 15_000 })
    await expect(link.getByRole('heading', { name: 'Deletion scheduled' })).toBeVisible()
    await expect(done.locator('p', { hasText: SENTENCE })).toHaveText(`${SENTENCE} ${LINK}`, { useInnerText: true })
    await expect(done.getByText(/not deleted yet\./i)).toHaveCount(0)
    await link.screenshot({ path: shotPath('link-scheduled.png'), fullPage: true })
    expect(confirms).toBe(1)
    expect(accountState(email)).toBe('live')

    // Opened again while scheduled: the same words, without "not deleted yet".
    const again = await context.newPage()
    await again.route('**/dev/auto-login', (r) => r.fulfill({ status: 404 }))
    await again.goto(`/account/delete/confirm#t=${token}`)
    const still = again.locator('p:not([role=status])', { hasText: SENTENCE })
    await expect(still).toHaveText(`${SENTENCE} ${LINK}`, { useInnerText: true, timeout: 15_000 })
    await expect(again.getByText(/Your account is not deleted yet\./)).toHaveCount(0)
    await again.screenshot({ path: shotPath('link-reopened-scheduled.png'), fullPage: true })
    await context.close()
  })
})

test.describe('case 3: nothing to say', () => {
  for (const plan of ['cancelling', 'none'] as const) {
    test(`case 3: ${plan === 'none' ? 'no plan' : 'Apple plan that only runs out'}: one request, no notice`, async ({ page }) => {
      const email = await signUp(page, `store-${plan}`)
      if (plan === 'cancelling') applePlan(email, 'cancelling')
      const { sent, statuses } = trackDeletes(page)
      await openDeletePage(page)
      await askDelete(page)
      await givePassword(page)
      await page.waitForURL(/\/login/, { timeout: 20_000 })
      await expect(notice(page)).toHaveCount(0)
      expect(sent).toEqual([{ confirmation: 'DELETE' }])
      expect('store_renewal_known' in sent[0]).toBe(false)
      expect(statuses).toEqual([200])
      expect(accountState(email)).toBe('deleted')
    })
  }
})

test.describe('a server that refuses an Apple plan for good', () => {
  test('its own message is shown as a normal error, with no notice', async ({ page }) => {
    const email = await signUp(page, 'store-refused')
    applePlan(email, 'active')
    const { sent } = trackDeletes(page)
    await openDeletePage(page)
    await askDelete(page)
    const answered = page.waitForResponse((r) => isDelete(r.request()))
    await givePassword(page)
    const answer = await answered
    const body = (await answer.json()) as { error?: string; message?: string; can_continue?: boolean; details?: { can_continue?: boolean } }
    console.log('refusal:', answer.status(), JSON.stringify(body))
    test.skip(body.can_continue === true || body.details?.can_continue === true, 'this server lets the person go on')
    expect(answer.status()).toBe(409)
    expect(body.error).toBe('managed_by_apple')
    await expect(page.getByText(body.message!)).toBeVisible()
    await expect(notice(page)).toHaveCount(0)
    await expect(passwordDialog(page)).toHaveCount(0)
    await expect(page.getByRole('button', { name: /^delete permanently$/i })).toBeEnabled()
    await expect(page).toHaveURL(/\/settings\/delete-account/)
    expect(sent).toEqual([{ confirmation: 'DELETE' }])
    expect(accountState(email)).toBe('live')
    await page.screenshot({ path: shotPath('old-server-refusal.png') })
  })
})
