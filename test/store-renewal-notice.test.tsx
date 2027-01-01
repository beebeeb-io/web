/** The notice before a deletion is asked for while a plan renews through Apple. */
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import { DeleteCodePrompt } from '../src/components/delete-code-prompt'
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

test('going on sends what was typed again, now with the answer, and a new ask starts without it', () => {
  const src = readFileSync(path.resolve(import.meta.dir, '../src/components/delete-request.tsx'), 'utf8')
  const goOn = src.slice(src.indexOf('const goOn'), src.indexOf('return {\n    ask'))
  expect(goOn.indexOf('storeRenewalKnown.current = true')).toBeLessThan(goOn.indexOf('void send(token, code)'))
  // A confirmation that ran out: the password first and nothing is sent; the code comes after it, once.
  expect(goOn).toMatch(/if \(!confirmationStillWorks\(confirmedAt\.current\)\) setStepUpText\(STEP_UP_AGAIN_TEXT\)\s+else if \(code/)
  expect(src).toMatch(/onConfirmed=\{\(token, method\) => \{\s+confirmedAt\.current = Date\.now\(\)\s+setStepUpText\(null\)/)
  expect(src.match(/storeRenewalKnown\.current = true/g)).toHaveLength(1)
  // A code that ran out: the prompt opens with the same confirm token and nothing is sent.
  expect(goOn).toMatch(
    /else if \(code && !codeStillWorks\(code, typedAt\)\) \{\s+setCodeRanOut\(true\)\s+setTokenForCode\(token\)\s+\} else void send\(token, code\)/,
  )
  expect(src).toMatch(/const ask = async \(\) => \{[\s\S]*?storeRenewalKnown\.current = false/)
})

test('"go on" and the link do nothing in the first second after the notice opens, and a held Enter key never; Cancel and Escape work', () => {
  const src = readFileSync(path.resolve(import.meta.dir, '../src/components/store-renewal.tsx'), 'utf8')
  expect(src).toMatch(/if \(open\) gate\.pause\(\)\n\s+\}, \[open, gate\]\)/)
  expect(src.match(/gate\.isPaused\(\)/g)).toHaveLength(2)
  expect(src).toContain('onClick={() => !gate.isPaused() && onContinue()}')
  expect(src).toContain('onLink={(event) => gate.isPaused() && event.preventDefault()}')
  expect(src).toContain("if (event.key === 'Enter' && event.repeat) event.preventDefault()")
})

test('the code dialog is described by its text, also when the code ran out, and keeps off the edges', () => {
  const html = renderToStaticMarkup(<DeleteCodePrompt open busy={false} ranOut onSubmit={() => {}} onClose={() => {}} />)
  expect(html).toContain('aria-describedby="delete-code-text"')
  expect(html).toMatch(/<p id="delete-code-text"[^>]*>The code you typed has run out\. /)
  expect(html).toMatch(/^<div class="fixed inset-0[^"]* px-4"/)
})
