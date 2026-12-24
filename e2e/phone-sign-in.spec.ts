import { test, expect, type Browser, type Page } from '@playwright/test'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { signupAndUnlock, uniqueEmail } from './helpers/signup'

/**
 * Signing in on a phone, on a device that has no keys yet, with a large account.
 *
 * A phone gives a page little memory and closes the one that uses most. So up to
 * the 12 words the page holds nothing it cannot use yet: the file list is not
 * loaded while the vault is locked, and the password step's 256 MiB is given
 * back. And when the page IS loaded again (somebody fetched the words from
 * another app), it comes back at the 12 words, not at an empty sign-in form.
 *
 * Real stack only: ./e2e/scripts/web-e2e.sh e2e/phone-sign-in.spec.ts
 * E2E_PHONE_FILES sets the size of the account (default 2,000).
 */

const PW = 'Phone-Sign-In-Staple-42'
const FILES = Number(process.env.E2E_PHONE_FILES ?? 2_000)

test.use({ storageState: { cookies: [], origins: [] }, viewport: { width: 390, height: 780 } })

function totp(secretB32: string): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  let bits = ''
  for (const c of secretB32.replace(/[=\s]/g, '').toUpperCase()) bits += alphabet.indexOf(c).toString(2).padStart(5, '0')
  const bytes: number[] = []
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2))
  const buf = Buffer.alloc(8)
  buf.writeUInt32BE(Math.floor(Date.now() / 1000 / 30), 4)
  const h = crypto.createHmac('sha1', Buffer.from(bytes)).update(buf).digest()
  return ((h.readUInt32BE(h[h.length - 1] & 0xf) & 0x7fffffff) % 1_000_000).toString().padStart(6, '0')
}

/** Rows with names this account can really read, straight into the harness's own database. */
async function fillAccount(page: Page, email: string, phrase: string, count: number): Promise<void> {
  const rows = await page.evaluate(
    async ({ phrase, count }) => {
      const c = await import(/* @vite-ignore */ '/src/lib/crypto.ts' as string)
      const master = await c.recoverFromPhrase(phrase)
      const out: string[] = []
      for (let i = 0; i < count; i += 100) {
        out.push(...await Promise.all(Array.from({ length: Math.min(100, count - i) }, async (_, k) => {
          const id = globalThis.crypto.randomUUID()
          const enc = await c.encryptFileMetadata(await c.deriveFileKey(master, id), `Holiday picture ${i + k}.jpg`, 'image/jpeg')
          return `${id}\t${JSON.stringify({ nonce: c.toBase64(enc.nonce), ciphertext: c.toBase64(enc.ciphertext) })}`
        })))
      }
      return out
    },
    { phrase, count },
  )
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bb-phone-')), 'rows.tsv')
  fs.writeFileSync(file, rows.join('\n') + '\n')
  execFileSync('psql', [
    '-h', 'localhost', '-p', process.env.E2E_PG_PORT ?? '5434', '-U', 'beebeeb', '-v', 'ON_ERROR_STOP=1',
    '-d', process.env.E2E_DB_NAME ?? 'beebeeb_web_e2e_3003',
    '-c', 'CREATE TABLE phone_rows (id uuid, name text)',
    '-c', `\\copy phone_rows FROM '${file}'`,
    '-c', `INSERT INTO files (id, user_id, name_encrypted, size_bytes) SELECT r.id, u.id, r.name, 1000 FROM phone_rows r, users u WHERE u.email = '${email}'`,
    '-c', 'DROP TABLE phone_rows',
  ])
  fs.rmSync(path.dirname(file), { recursive: true })
}

/** The page's whole process, in MB, and the part its crypto worker holds. */
async function memory(browser: Browser, page: Page): Promise<{ page: number; worker: number }> {
  const cdp = await browser.newBrowserCDPSession()
  const { processInfo } = await cdp.send('SystemInfo.getProcessInfo')
  await cdp.detach()
  const rss = processInfo
    .filter((p) => p.type === 'renderer')
    .map((p) => Number(/VmRSS:\s+(\d+)/.exec(fs.readFileSync(`/proc/${p.id}/status`, 'utf8'))?.[1] ?? 0) / 1024)
  const worker = await page.evaluate(async () => {
    const c = await import(/* @vite-ignore */ '/src/lib/crypto.ts' as string)
    return (await c.withProxy((p: { getMemoryUsage(): Promise<number> }) => p.getMemoryUsage())) / 1024 / 1024
  })
  return { page: Math.round(Math.max(...rss)), worker: Math.round(worker) }
}

test('a large account signs in on a new phone, and a reload comes back at the 12 words', async ({ page, browser }) => {
  test.setTimeout(600_000)
  const email = uniqueEmail('phone')
  await page.context().route('**/dev/auto-login', (r) => r.fulfill({ status: 404 }))
  await page.goto('/signup?nodev=1')
  const account = await signupAndUnlock(page, { email, password: PW })

  await page.goto('/settings/security')
  await page.getByRole('button', { name: /^set up$/i }).click()
  const secretEl = page.locator('code.font-mono').first()
  await expect(secretEl).toBeVisible({ timeout: 15_000 })
  const secret = (await secretEl.innerText()).trim()
  await page.getByPlaceholder('6-digit code').fill(totp(secret))
  await page.getByRole('button', { name: /^verify$/i }).click()
  await page.getByRole('button', { name: /I've saved these codes/i }).click({ timeout: 15_000 })
  await fillAccount(page, email, account.recoveryPhrase, FILES)

  // A phone that never saw this account: its own context, so its own storage and cookies.
  await page.close()
  const phone = await browser.newContext({ viewport: { width: 390, height: 780 }, baseURL: test.info().project.use.baseURL })
  await phone.route('**/dev/auto-login', (r) => r.fulfill({ status: 404 }))
  const p = await phone.newPage()
  let lists = 0
  let codes = 0
  p.on('request', (r) => {
    const url = r.url()
    if (url.includes('/api/v1/sync/snapshot')) lists++
    if (r.method() === 'POST' && url.includes('/api/v1/auth/2fa/verify')) codes++
  })
  const log = (at: string, m: { page: number; worker: number }) =>
    console.log(`[phone] ${at}: page ${m.page} MB, of which crypto worker ${m.worker} MB, file list loaded ${lists}x`)

  await p.goto('/login?nodev=1')
  await p.waitForFunction(() => document.body.dataset.cryptoReady === 'true')
  log('sign-in form', await memory(browser, p))
  await p.getByLabel(/email/i).fill(email)
  await p.getByPlaceholder('Your password').fill(PW)
  await p.getByRole('button', { name: 'Sign in', exact: true }).click()

  // Autofill writes the field first and tells the page later: the poll sees the code, then the event comes.
  const code = p.getByLabel('6-digit verification code')
  await expect(code).toBeVisible({ timeout: 60_000 })
  await code.evaluate(async (el, value) => {
    const input = el as HTMLInputElement
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    await new Promise((r) => setTimeout(r, 130))
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }, totp(secret))

  const words = p.getByText('Set up this device')
  await expect(words).toBeVisible({ timeout: 60_000 })
  await p.waitForTimeout(8_000)
  const atWords = await memory(browser, p)
  log('at the 12 words', atWords)
  expect.soft(codes, 'one code is sent once').toBe(1)
  expect.soft(lists, 'nothing loads the file list while the vault is locked').toBe(0)
  expect.soft(atWords.worker, 'the password step gave its memory back').toBeLessThan(64)

  await p.reload()
  await expect(words).toBeVisible({ timeout: 30_000 })
  await p.waitForTimeout(4_000)
  log('after a reload', await memory(browser, p))
  await p.screenshot({ path: test.info().outputPath('after-reload.png') })
  expect.soft(lists, 'nor after the reload').toBe(0)

  // Wrong password: nothing is stored under it. Then the right one.
  await p.getByLabel('Recovery word 1', { exact: true }).fill(account.recoveryPhrase)
  await expect(p.getByRole('button', { name: /restore vault/i })).toBeDisabled()
  await p.getByLabel('Password').fill('not-my-password-1')
  await p.getByRole('button', { name: /restore vault/i }).click()
  await expect(p.getByText('Incorrect password.')).toBeVisible({ timeout: 60_000 })
  await p.getByLabel('Password').fill(PW)
  await p.getByRole('button', { name: /restore vault/i }).click()
  await p.waitForURL(/\/(?:$|\?|#)/, { timeout: 60_000 })
  await expect(p.getByText(/All files/i).first()).toBeVisible({ timeout: 30_000 })
  await expect(p.getByText(/Holiday picture/).first()).toBeVisible({ timeout: 60_000 })
  await p.waitForTimeout(25_000)
  log('in the drive', await memory(browser, p))
  await p.screenshot({ path: test.info().outputPath('drive.png') })
  expect.soft(lists, 'an open vault loads it once').toBe(1)

  // The keys are kept under the proven password: the next visit asks for that alone.
  await p.reload()
  await expect(p.getByText(/Holiday picture/).first()).toBeVisible({ timeout: 60_000 })
  await phone.close()
})
