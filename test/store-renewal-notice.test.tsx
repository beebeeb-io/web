/** The notice before a deletion is asked for while a plan renews through Apple. */
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import { StoreRenewalNotice } from '../src/components/store-renewal'

const render = (open: boolean) =>
  renderToStaticMarkup(<StoreRenewalNotice open={open} onContinue={() => {}} onClose={() => {}} />).replace(/&#x27;/g, "'")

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

test('going on sends what was typed again, now with the answer, and a new ask starts without it', () => {
  const src = readFileSync(path.resolve(import.meta.dir, '../src/components/delete-request.tsx'), 'utf8')
  const goOn = src.slice(src.indexOf('const goOn'), src.indexOf('return {\n    ask'))
  expect(goOn.indexOf('storeRenewalKnown.current = true')).toBeLessThan(goOn.indexOf('void send(token, code)'))
  expect(goOn).not.toContain('setStepUpText')
  expect(src.match(/storeRenewalKnown\.current = true/g)).toHaveLength(1)
  // A code that ran out: the prompt opens with the same confirm token and nothing is sent.
  expect(goOn).toMatch(
    /if \(code && !codeStillWorks\(code, typedAt\)\) \{\s+setCodeRanOut\(true\)\s+setTokenForCode\(token\)\s+\} else void send\(token, code\)/,
  )
  expect(src).toMatch(/ask: \(\) => \{[\s\S]*?storeRenewalKnown\.current = false/)
})

test('"go on" does nothing in the first second after the notice opens; Cancel, Escape and the link do', () => {
  const src = readFileSync(path.resolve(import.meta.dir, '../src/components/store-renewal.tsx'), 'utf8')
  expect(src).toMatch(/if \(open\) gate\.pause\(\)\n\s+\}, \[open, gate\]\)/)
  expect(src.match(/gate\.isPaused\(\)/g)).toHaveLength(1)
  expect(src).toContain('onClick={() => !gate.isPaused() && onContinue()}')
})
