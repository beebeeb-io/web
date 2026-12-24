/** The notice before an account is deleted while a plan renews through Apple. */
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import { StoreRenewalNotice } from '../src/components/store-renewal'

const render = (open: boolean, stores: ('apple' | 'google_play')[] = ['apple']) =>
  renderToStaticMarkup(<StoreRenewalNotice stores={stores} open={open} onContinue={() => {}} onClose={() => {}} />).replace(/&#x27;/g, "'")

test('says who can stop the plan, links to the App Store, and lets the person go on', () => {
  const html = render(true)
  expect(html).toContain(
    "Your account is not deleted yet. Your plan is paid through Apple, and deleting your account doesn't stop it: only you can, in your App Store subscriptions. Until you do, Apple keeps charging you.",
  )
  expect(html).toMatch(/href="https:\/\/apps\.apple\.com\/account\/subscriptions" target="_blank"/)
  expect(html).toContain('Open App Store subscriptions')
  expect(html).toContain('Cancel')
  expect(html).toContain('I know, go on')
  expect(render(false)).toBe('')
})

test('a plan through Google Play names Google Play and links there', () => {
  const html = render(true, ['google_play'])
  expect(html).toContain(
    "Your account is not deleted yet. Your plan is paid through Google Play, and deleting your account doesn't stop it: only you can, in your Google Play subscriptions. Until you do, Google keeps charging you.",
  )
  expect(html).toMatch(/href="https:\/\/play\.google\.com\/store\/account\/subscriptions" target="_blank"/)
  expect(html).toContain('Open Google Play subscriptions')
  expect(html).not.toContain('App Store')
  expect(html).not.toContain('Apple')
})

test.each(['pages/delete-account.tsx', 'components/vault-locked-no-key.tsx'])(
  '%s: only "go on" says that it is known, and every new delete starts without it',
  (file) => {
    const src = readFileSync(path.resolve(import.meta.dir, '../src', file), 'utf8')
    expect(src.match(/storeRenewalKnown\.current = true/g)).toHaveLength(1)
    expect(src).toMatch(/const goOn\w* = \(\) => \{\s+if \(!storeNotice\) return\s+storeRenewalKnown\.current = true/)
    // A code that ran out: the prompt opens with the same confirm token and nothing is sent.
    expect(src).toMatch(
      /if \(code\) \{[^}]*?setPending\w*Token\(token\)\s+if \(!codeStillWorks\(code, typedAt\)\) \{\s+setCodeRanOut\(true\)\s+return\s+\}\s+\}\s+void run\w+\(token, code\)/,
    )
    expect(src).toMatch(/storeRenewalKnown\.current = false\s+set(PwPromptOpen\(true\)|StepUpKind\('account'\))/)
  },
)

test('"go on" does nothing in the first second after the notice opens; Cancel, Escape and the link do', () => {
  const src = readFileSync(path.resolve(import.meta.dir, '../src/components/store-renewal.tsx'), 'utf8')
  expect(src).toMatch(/if \(open\) gate\.pause\(\)\n\s+\}, \[open, gate\]\)/)
  expect(src.match(/gate\.isPaused\(\)/g)).toHaveLength(1)
  expect(src).toContain('onClick={() => !gate.isPaused() && onContinue()}')
})
