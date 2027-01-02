/**
 * A purchase window that was closed starts no payment any more, and coming back from the payment
 * page always ends in an answer.
 *
 * The details step is a form (Enter in a field submits, every button says its type), the dialogs
 * know while a purchase is starting and refuse to close, a failed read on the way back checks
 * rather than offering the plans again, and a promo code that could not be checked is not a wrong
 * code.
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { CheckoutDialog } from '../src/components/checkout-dialog'

const SRC = path.resolve(import.meta.dir, '../src')
const read = (rel: string) => readFileSync(path.join(SRC, rel), 'utf8')

describe('BillingInfoStep', () => {
  const src = read('components/billing/BillingInfoStep.tsx')

  test('is a form whose submit button is the only submit', () => {
    expect(src).toContain('<form')
    expect(src).toContain('noValidate')
    expect(src).toContain('data-testid="billing-info-step"')
    expect(src).toContain('onSubmit={(e) => {')
    expect(src).toContain('e.preventDefault()')
    expect(src).toContain('void handleProceed()')
    expect(src).toContain('type="submit"')
  })

  test('every button and BBButton says its type', () => {
    const buttons = src.match(/<(?:button|BBButton)\b[^>]*>/gs) ?? []
    expect(buttons.length).toBeGreaterThan(0)
    for (const tag of buttons) {
      expect(tag).toMatch(/type="(?:button|submit)"/)
    }
  })

  test('reports busy to the window and stays quiet once closed', () => {
    expect(src).toContain('onBusy?: (busy: boolean) => void')
    expect(src).toContain('if (submitting) return')
    expect(src).toContain('onBusy?.(true)')
    expect(src).toContain('if (!alive.current) return')
    expect(src).toContain('onBusy?.(false)')
  })
})

describe('the dialogs', () => {
  test('checkout dialog hands onBusy along and closes through its own guard', () => {
    const src = read('components/checkout-dialog.tsx')
    expect(src).toContain('onProceed={(_profile, startNow, dpaVersion) => start(startNow, dpaVersion)}')
    expect(src).toContain('onBusy={setBusy}')
    expect(src).toContain('onBack={close}')
    expect(src).toContain('disabled={busy}')
    expect(src).toContain('onClick={close}')
    expect(src).not.toContain('startingRef')
    expect(src).toContain('if (!busy) onClose()')
  })

  test('checkout dialog renders its heading', () => {
    const html = renderToStaticMarkup(
      React.createElement(CheckoutDialog, {
        title: 'Upgrade to Pro',
        planId: 'pro',
        planName: 'Pro',
        cycle: 'monthly',
        price: 9.99,
        subscription: null,
        onClose: () => {},
        start: async () => {},
      }),
    )
    expect(html).toContain('data-testid="checkout-dialog"')
    expect(html).toContain('Upgrade to Pro')
  })

  test('upgrade dialog refuses to close while a purchase starts', () => {
    const src = read('components/upgrade-dialog.tsx')
    expect(src).toContain('onBusy={setBusy}')
    expect(src).toContain('onClick={requestClose}')
    expect(src).toContain('if (!busy) handleClose()')
    expect(src).toContain('disabled={busy}')
    expect(src).toContain('useFocusTrap<HTMLDivElement>(open, requestClose)')
    expect(src).not.toContain('startingRef')
  })

  test('addon dialog ignores backdrop and X while saving or paying', () => {
    const src = read('pages/billing/BillingAddonDialog.tsx')
    const guards = src.match(/if \(!addonSaving && !addonInstantPayLoading\) setAddonPreview\(null\)/g) ?? []
    expect(guards.length).toBeGreaterThanOrEqual(3)
    expect(src).toContain('disabled={addonSaving || addonInstantPayLoading}')
  })
})

describe('coming back to choose-plan', () => {
  const src = read('pages/choose-plan.tsx')

  test('a failed read after a return still checks', () => {
    expect(src).not.toContain('decide(false)')
    expect(src).toContain("() => setStep('reconcile')")
  })

  test('the checking spinner is announced', () => {
    expect(src).toContain('role="status"')
  })

  test('the plan list comes from the shared read', () => {
    expect(src).toContain('readPlans().then(setApiPlans)')
    expect(src).not.toContain('getPlans')
  })
})

describe('pricing', () => {
  const src = read('pages/pricing.tsx')

  test('a code that could not be checked is shown as a problem, not as invalid', () => {
    expect(src).toContain('const [promoProblem, setPromoProblem] = useState<string | null>(null)')
    expect(src).toContain('setPromoProblem(userFriendlyError(err))')
    expect(src).toContain('error={promoInvalid ? "This code isn\'t valid." : promoProblem ?? undefined}')
    expect(src).toContain('if (promoProblem) setPromoProblem(null)')
  })

  test('a plan that costs nothing is bought once', () => {
    expect(src).toContain('const activatingRef = useRef(false)')
    expect(src).toContain('if (activatingRef.current) return')
    expect(src).toContain('activatingRef.current = false')
  })

  test('the plan list comes from the shared read', () => {
    expect(src).toContain('readPlans().then(setApiPlans)')
    expect(src).not.toContain('getPlans')
  })
})

describe('signup and trial banner', () => {
  test('signup reads the plan list through the shared read', () => {
    const src = read('pages/signup.tsx')
    expect(src).toContain('readPlans().then(setApiPlans)')
    expect(src).not.toContain('getPlans')
  })

  test('the trial banner tells the drive the plan changed before leaving', () => {
    const src = read('components/trial-banner.tsx')
    expect(src).toContain("window.dispatchEvent(new Event('beebeeb:plan-changed'))\n        navigate('/billing')")
  })
})
