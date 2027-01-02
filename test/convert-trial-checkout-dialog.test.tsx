/**
 * Adding a payment method during a free period asks for the billing details first, in the checkout
 * dialog that says what is charged and when, and calls `/trial/convert` only once they are saved.
 * The banner and the Billing page share that rule; a plan that costs nothing now goes straight on.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createElement, Fragment } from 'react'
import { readFileSync } from 'node:fs'
import ts from 'typescript-api'
import { ApiError } from '../src/lib/api'
import { userFriendlyError } from '../src/lib/user-friendly-error'
import { formatEuros } from '../src/lib/billing/money'
import { firstChargeDayLabel } from '../src/lib/first-charge'
import { isTrialCapped } from '../src/lib/trial-limits-copy'
import { firstChargeAfterTrial } from '../src/lib/pricing-action'
import { holdsWebPlan, purchaseGate } from '../src/lib/can-buy'

const root = new URL('..', import.meta.url).pathname.replace(/\/$/, '')
const read = (path: string) => readFileSync(`${root}/${path}`, 'utf8')

/** A function declaration out of a source file, as a component or hook a controlled mount can call. */
function lifted(path: string, name: string): string {
  const source = read(path)
  const ast = ts.createSourceFile(name + '.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const declaration = ast.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === name)
  if (!declaration) throw new Error(`${name} not found in ${path}`)
  return ts.transpileModule(declaration.getText(ast).replace(/^export /, ''), {
    compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 },
  }).outputText
}

/** Flattens a rendered tree to the elements `find` walks. */
function elements(node: any): any[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (node == null || node === false || node === true) return []
  return node.props ? [node, ...elements(node.props.children)] : []
}

/** Every string in a rendered tree, in order. */
function text(node: any): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(text).join('')
  if (node == null || node === false || node === true) return ''
  return text(node.props?.children)
}

const DAY = 24 * 60 * 60 * 1000
const END = new Date(Date.now() + 20 * DAY).toISOString()
/** Noon UTC keeps the formatted day the same in every timezone. */
const NOON = new Date(Date.now() + 20 * DAY)
NOON.setUTCHours(12, 0, 0, 0)
const END_NOON = NOON.toISOString()
const END_DAY = firstChargeDayLabel(END_NOON)

function giftSub(overrides: Record<string, unknown> = {}) {
  return {
    plan: 'starter',
    billing_cycle: 'monthly',
    seats: 1,
    region: 'falkenstein',
    status: 'trialing',
    created_at: null,
    current_period_end: END_NOON,
    trial_ends_at: END_NOON,
    gift_ends_at: END_NOON,
    trial_auto_converts: false,
    ...overrides,
  }
}

class MemoryStorage {
  private store = new Map<string, string>()
  getItem(key: string): string | null { return this.store.get(key) ?? null }
  setItem(key: string, value: string): void { this.store.set(key, value) }
  removeItem(key: string): void { this.store.delete(key) }
  clear(): void { this.store.clear() }
}
;(globalThis as { localStorage?: unknown }).localStorage = new MemoryStorage()

describe('firstChargeAfterTrial for the plan a subscription has now', () => {
  test('a free period from a code is charged at its end, on the same plan and cycle', () => {
    const sub = giftSub() as any
    expect(firstChargeAfterTrial(sub)).toBe(END_NOON)
  })

  test('a yearly gift ends on the same day', () => {
    expect(firstChargeAfterTrial(giftSub({ billing_cycle: 'yearly' }) as any)).toBe(END_NOON)
  })
})

describe('CheckoutDialog during a free period', () => {
  const compiled = lifted('src/components/checkout-dialog.tsx', 'CheckoutDialog')

  function mount(props: Record<string, unknown>) {
    let tree: any
    const bindings = {
      React: { createElement, Fragment },
      useState: (value: unknown) => [value, () => {}],
      useRef: (value: unknown) => ({ current: value }),
      useFocusTrap: () => ({ current: null }),
      Icon: 'icon',
      formatEuros,
      firstChargeDayLabel,
      firstChargeAfterTrial,
      replacesPaidPlan: () => false,
      BillingInfoStep: 'billing-info-step',
    }
    const Component = new Function(...Object.keys(bindings), `${compiled}; return CheckoutDialog`)(...Object.values(bindings))
    tree = Component(props)
    const find = (type: string) => elements(tree).find(n => n.type === type)
    return { tree, find }
  }

  test('the dialog names the day the free period ends and says nothing is charged today', () => {
    const sub = giftSub()
    const { tree, find } = mount({
      title: 'Add a payment method',
      planId: sub.plan,
      planName: 'Starter',
      cycle: 'monthly',
      price: 1.99,
      subscription: sub,
      onClose: () => {},
      addsPaymentMethod: true,
      start: async () => {},
    })
    const all = elements(tree)
    const dialog = all.find(n => n.props?.role === 'dialog')
    expect(dialog.props['aria-label']).toBe('Add a payment method')
    expect(all.some(n => n.type === 'h3' && n.props.children === 'Add a payment method')).toBe(true)
    expect(all.some(n => n.type === 'span' && text(n) === '€1.99 / month')).toBe(true)

    const step = find('billing-info-step')
    expect(step.props.planId).toBe('starter')
    expect(step.props.planName).toBe('Starter')
    expect(step.props.cycle).toBe('monthly')
    expect(step.props.netCentsFallback).toBe(199)
    expect(step.props.proceedLabel).toBe('Confirm your card')
    expect(step.props.summaryNote).toBe(
      `First charged on ${END_DAY}, when your free period ends, then every month until you cancel.`,
    )
    expect(step.props.footnote).toBe(
      'Next: confirm your card at Mollie. Nothing is charged today. Paying with iDEAL is possible when your free period has ended.',
    )
  })

  test('the yearly gift dialog says every year and keeps the year price', () => {
    const sub = giftSub({ billing_cycle: 'yearly' })
    const { tree, find } = mount({
      title: 'Add a payment method',
      planId: sub.plan,
      planName: 'Starter',
      cycle: 'yearly',
      price: 19.9,
      subscription: sub,
      onClose: () => {},
      addsPaymentMethod: true,
      start: async () => {},
    })
    const all = elements(tree)
    expect(all.some(n => n.type === 'span' && text(n) === '€19.90 / year')).toBe(true)
    const step = find('billing-info-step')
    expect(step.props.netCentsFallback).toBe(1990)
    expect(step.props.proceedLabel).toBe('Confirm your card')
    expect(step.props.summaryNote).toBe(
      `First charged on ${END_DAY}, when your free period ends, then every year until you cancel.`,
    )
  })
})

describe('ConvertTrialBanner opens the dialog before calling the server', () => {
  const compiled = lifted('src/components/trial-banner.tsx', 'ConvertTrialBanner')

  function mount(sub: Record<string, unknown>, plan: Record<string, unknown> | null, opts: { access?: unknown; convert?: () => Promise<any> } = {}) {
    const states: unknown[] = [], toasts: unknown[] = [], navigated: string[] = [], intents: unknown[] = []
    const calls = { convert: 0, url: '' }
    let cursor = 0, tree: any
    const access = opts.access ?? { kind: 'web' }
    const bindings = {
      React: { createElement, Fragment },
      useEffect: () => {},
      useState(value: unknown) {
        const i = cursor++
        if (!(i in states)) states[i] = value
        return [states[i], (next: unknown) => { states[i] = typeof next === 'function' ? next(states[i]) : next }]
      },
      useToast: () => ({ showToast: (toast: unknown) => toasts.push(toast) }),
      useNavigate: () => (to: string) => navigated.push(to),
      useCanBuy: () => ({ access }),
      holdsWebPlan,
      purchaseGate,
      convertTrial: async () => {
        calls.convert++
        if (opts.convert) return opts.convert()
        return { url: 'https://pay.example/convert', payment_id: 'tr_1' }
      },
      persistTrialConvertIntent: (_sub: unknown, paymentId: unknown) => intents.push(paymentId),
      subscribedInTrial: () => false,
      trialBillingRefusalCopy: (err: any) => (err?.code === 'trial_convert_unavailable' ? 'A trial without a card converts by subscribing: choose a plan and pay at checkout.' : null),
      noCardTrialStatus: () => null,
      isTrialCapped,
      PAID_CHECKOUT_PATH: '/billing?view=change',
      PLAN_META: {
        free: { label: 'Free', priceMonthly: 0, priceYearly: 0 },
        starter: { label: 'Starter', priceMonthly: 1.99, priceYearly: 19.9 },
        basic: { label: 'Basic', priceMonthly: 3.99, priceYearly: 39.9 },
        pro: { label: 'Pro', priceMonthly: 10.99, priceYearly: 109.9 },
      },
      CheckoutDialog: 'checkout-dialog',
      Link: 'link',
      Icon: 'icon',
      ApiError,
      userFriendlyError,
    }
    const Component = new Function(...Object.keys(bindings), `${compiled}; return ConvertTrialBanner`)(...Object.values(bindings))
    const props = { sub, remaining: 20, plan }
    function render() { cursor = 0; tree = Component(props) }
    async function flush() { render(); for (let i = 0; i < 8; i++) await Promise.resolve(); render() }
    const find = (type: string, label?: string) => elements(tree).find(n => n.type === type && (!label || n.props.children === label))
    render()
    return { calls, toasts, navigated, intents, find, flush, render }
  }

  const apiPlan = { id: 'starter', name: 'Starter', price_eur: 1.99, price_yearly_eur: 19.9 }

  beforeEach(() => { ;(globalThis as any).window = { dispatchEvent() {}, location: { href: '' } } })
  afterEach(() => { delete (globalThis as any).window })

  test('Add payment method opens the dialog with the plan, cycle and catalogue price; nothing is called yet', async () => {
    const sub = giftSub()
    const m = mount(sub, apiPlan)
    m.find('button', 'Add payment method').props.onClick()
    m.render()
    const dialog = m.find('checkout-dialog')
    expect(dialog).toBeDefined()
    expect(dialog.props.title).toBe('Add a payment method')
    expect(dialog.props.planId).toBe('starter')
    expect(dialog.props.planName).toBe('Starter')
    expect(dialog.props.cycle).toBe('monthly')
    expect(dialog.props.price).toBe(1.99)
    expect(dialog.props.subscription).toBe(sub)
    expect(m.calls.convert).toBe(0)
    expect(m.calls.url).toBe('')
  })

  test('without the API plan the plan table price is used; a yearly gift shows the year price', () => {
    const yearly = giftSub({ billing_cycle: 'yearly', plan: 'basic' })
    const m = mount(yearly, null)
    m.find('button', 'Add payment method').props.onClick()
    m.render()
    const dialog = m.find('checkout-dialog')
    expect(dialog.props.planId).toBe('basic')
    expect(dialog.props.planName).toBe('Basic')
    expect(dialog.props.cycle).toBe('yearly')
    expect(dialog.props.price).toBe(39.9)
  })

  test('the dialog start converts once and redirects to the payment page with the intent saved', async () => {
    const m = mount(giftSub(), apiPlan)
    m.find('button', 'Add payment method').props.onClick()
    m.render()
    await m.find('checkout-dialog').props.start()
    expect(m.calls.convert).toBe(1)
    expect(m.intents).toEqual(['tr_1'])
    expect((globalThis as any).window.location.href).toBe('https://pay.example/convert')
    m.render()
    // The dialog stays while the payment page opens.
    expect(m.find('checkout-dialog')).toBeDefined()
  })

  test('an activated free plan closes the dialog and goes to billing', async () => {
    const m = mount(giftSub(), apiPlan, { convert: async () => ({ activated: true }) })
    m.find('button', 'Add payment method').props.onClick()
    m.render()
    await m.find('checkout-dialog').props.start()
    m.render()
    expect(m.find('checkout-dialog')).toBeUndefined()
    expect(m.toasts).toHaveLength(1)
    expect((m.toasts[0] as any).title).toBe('Your plan is activated')
    expect(m.navigated).toEqual(['/billing'])
  })

  test('a trial that ended while the dialog was open closes it and says so', async () => {
    const m = mount(giftSub(), apiPlan, { convert: async () => { throw new ApiError('trial_not_active', 409, 'trial_not_active') } })
    m.find('button', 'Add payment method').props.onClick()
    m.render()
    await m.find('checkout-dialog').props.start()
    m.render()
    expect(m.find('checkout-dialog')).toBeUndefined()
    expect((m.toasts[0] as any).title).toBe('Your trial has ended')
    expect(m.navigated).toEqual(['/billing'])
  })

  test('a trial already converted closes the dialog and says so', async () => {
    const m = mount(giftSub(), apiPlan, { convert: async () => { throw new ApiError('already', 409, 'trial_already_subscribed') } })
    m.find('button', 'Add payment method').props.onClick()
    m.render()
    await m.find('checkout-dialog').props.start()
    m.render()
    expect(m.find('checkout-dialog')).toBeUndefined()
    expect((m.toasts[0] as any).title).toBe('You are already subscribed')
    expect(m.navigated).toEqual(['/billing'])
  })

  test('an answer the dialog should show is thrown again and the dialog stays open', async () => {
    const err = new ApiError('billing_profile_required: set your billing country', 400, undefined)
    const m = mount(giftSub(), apiPlan, { convert: async () => { throw err } })
    m.find('button', 'Add payment method').props.onClick()
    m.render()
    const step = m.find('checkout-dialog').props.start
    await expect(step()).rejects.toBe(err)
    m.render()
    expect(m.find('checkout-dialog')).toBeDefined()
  })

  test('a trial without a card asks the server at once instead of opening the form', async () => {
    const capped = giftSub({ gift_ends_at: null, trial_storage_cap_bytes: 25_000_000_000 })
    const m = mount(capped, apiPlan, { convert: async () => { throw new ApiError('trial_convert_unavailable', 409, 'trial_convert_unavailable') } })
    m.find('button', 'Add payment method').props.onClick()
    await m.flush()
    expect(m.find('checkout-dialog')).toBeUndefined()
    expect(m.calls.convert).toBe(1)
    expect((m.toasts[0] as any).title).toBe('Subscribe to keep your plan')
  })

  test('a plan that costs nothing now goes straight on without the dialog', async () => {
    const free = giftSub({ plan: 'free', billing_cycle: 'monthly' })
    const m = mount(free, null, { convert: async () => ({ activated: true }) })
    m.find('button', 'Add payment method').props.onClick()
    await m.flush()
    expect(m.find('checkout-dialog')).toBeUndefined()
    expect(m.calls.convert).toBe(1)
  })
})

describe('useBillingActions opens the one dialog for the Billing page', () => {
  const compiled = lifted('src/pages/billing/use-billing-actions.ts', 'useBillingActions')

  function mount(opts: {
    sub?: Record<string, unknown> | null
    plans?: any[] | null
    purchase?: string
    convert?: () => Promise<any>
    resume?: unknown
  } = {}) {
    const upgrade: Record<string, unknown> = {}
    const states: unknown[] = [], toasts: unknown[] = [], views: unknown[] = [], intents: unknown[] = []
    const calls = { convert: 0, load: 0, checkout: 0, href: '' }
    let cursor = 0, model: any
    const sub = opts.sub === undefined ? giftSub() : opts.sub
    const plans = opts.plans === undefined ? [{ id: 'starter', name: 'Starter', price_eur: 1.99, price_yearly_eur: 19.9 }] : opts.plans
    const noop = () => {}
    const data: any = {
      showToast: (toast: unknown) => toasts.push(toast),
      navigate: noop,
      setView: (view: unknown) => views.push(view),
      refreshPlanDetails: noop,
      sub,
      plans,
      setUpgradeOpen: (open: unknown) => { upgrade.open = open },
      setUpgradePlan: (plan: unknown) => { upgrade.plan = plan },
      setUpgradeCycle: (cycle: unknown) => { upgrade.cycle = cycle },
      setPortalLoading: noop,
      setCancelStep: noop,
      setCancelConfirm: noop,
      setCycleSwitchConfirm: noop,
      setCancelLoading: noop,
      setReactivateLoading: noop,
      setPauseLoading: noop,
      setResumeLoading: noop,
      setCycleSwitchLoading: noop,
      setResumeCheckoutLoading: noop,
      setConvertLoading: noop,
      setPendingCheckoutState: noop,
      setDowngradeTarget: noop,
      setCancellingDowngrade: noop,
      meta: { label: 'Starter' },
      invoiceSendEmail: false,
      invoiceEmail: '',
      setSavingInvoicePrefs: noop,
      setExportingTransactions: noop,
      loadData: async () => { calls.load++ },
      effectivePlan: 'free',
      hasUsedTrial: false,
      targetCycleTotalLabel: () => '',
      trialDateLabel: () => '',
      billedByApple: false,
      purchase: opts.purchase ?? 'open',
      cycleSwitch: null,
    }
    const bindings = {
      React: { createElement, Fragment },
      useEffect: () => {},
      useState(value: unknown) {
        const i = cursor++
        if (!(i in states)) states[i] = value
        return [states[i], (next: unknown) => { states[i] = typeof next === 'function' ? next(states[i]) : next }]
      },
      usePayNowFlow: () => ({
        payNowState: null, payNowReturn: null, setPayNowReturn: noop, payNowReconcileCancelRef: { current: null },
        reconcilePayNow: noop, onPayNowSettled: noop, pollPayNow: noop, handlePayNow: noop,
      }),
      usePayOverdueFlow: () => ({
        payOverdueReturn: null, setPayOverdueReturn: noop, payOverdueReconcileCancelRef: { current: null },
        reconcilePayOverdue: noop, handlePayOverdue: noop, confirmIntentRaw: null, confirmIntentHandledRef: { current: null },
        confirmNote: null, setConfirmNote: noop, confirmOverdueIntent: null, setConfirmOverdueIntent: noop,
      }),
      useStorageAddons: () => ({
        handlePreviewStorageAddon: noop, handleConfirmStorageAddon: noop, handleKeepStorage: noop,
        keepingStorage: false, handleStorageAddonInstantPay: noop,
      }),
      convertTrial: async () => {
        calls.convert++
        if (opts.convert) return opts.convert()
        return { url: 'https://pay.example/convert', payment_id: 'tr_9' }
      },
      createCheckoutSession: async () => { calls.checkout++; return { activated: true } },
      ApiError,
      purchaseGateLine: (gate: string) => (gate === 'open' ? null : 'We could not check your account, so you cannot buy a plan right now. Nothing was charged.'),
      isPaymentOverdueError: () => false,
      isReactivateFirstError: () => false,
      paymentOverdueMessage: () => '',
      reactivateFirstMessage: () => '',
      mustReactivateFirst: () => false,
      trialBillingRefusalCopy: (err: any) => (err?.code === 'trial_convert_unavailable' ? 'A trial without a card converts by subscribing: choose a plan and pay at checkout.' : null),
      userFriendlyError,
      handleBillingResetTestMode: async () => null,
      switchesDuringTrial: () => false,
      trialCancelledSwitchNote: () => '',
      trialCycleSwitchToastFor: () => '',
      makePreState: () => ({}),
      setPendingCheckout: (...args: unknown[]) => intents.push(args),
      clearPendingCheckout: noop,
      resolveResumeAction: () => opts.resume ?? { kind: 'none' },
      isReactivation: () => false,
      cancelOutcome: () => 'paid',
      planEndsOn: () => null,
      isTrialEligible: () => false,
      isTrialCapped,
      choosePlanPath: () => '/choose-plan',
      formatDate: (v: string) => v,
      planMeta: {
        free: { label: 'Free', priceMonthly: 0, priceYearly: 0 },
        starter: { label: 'Starter', priceMonthly: 1.99, priceYearly: 19.9 },
        basic: { label: 'Basic', priceMonthly: 3.99, priceYearly: 39.9 },
        pro: { label: 'Pro', priceMonthly: 10.99, priceYearly: 109.9 },
      },
      cancelDowngrade: async () => ({}),
      updatePaymentMethod: async () => ({ url: '' }),
      switchBillingCycle: async () => ({}),
      cancelSubscription: async () => ({}),
      reactivateSubscription: async () => ({}),
      pauseSubscription: async () => ({}),
      resumeSubscription: async () => ({}),
      setPreference: async () => ({}),
      exportBillingTransactions: async () => {},
    }
    const hook = new Function(...Object.keys(bindings), `${compiled}; return useBillingActions`)(...Object.values(bindings))
    function render() { cursor = 0; model = hook(data) }
    async function flush() { render(); for (let i = 0; i < 8; i++) await Promise.resolve(); render() }
    render()
    return { model: () => model, calls, upgrade, toasts, views, intents, flush, render }
  }

  beforeEach(() => { ;(globalThis as any).window = { dispatchEvent() {}, location: { href: '' } } })
  afterEach(() => { delete (globalThis as any).window })

  test('the Billing page convert button opens the dialog and calls nothing until its start', async () => {
    const m = mount()
    expect(m.model().convertOpen).toBe(false)
    expect(m.model().convertDialog).toBeNull()
    m.model().handleConvertTrial()
    m.render()
    expect(m.model().convertOpen).toBe(true)
    expect(m.model().convertDialog).toEqual({ planId: 'starter', planName: 'Starter', cycle: 'monthly', price: 1.99 })
    expect(m.calls.convert).toBe(0)
    await m.model().startConvertTrial()
    m.render()
    expect(m.calls.convert).toBe(1)
    expect(m.intents).toHaveLength(1)
    expect((globalThis as any).window.location.href).toBe('https://pay.example/convert')
    // The dialog stays while the payment page opens.
    expect(m.model().convertOpen).toBe(true)
  })

  test('an unfinished order of a paid plan opens the upgrade dialog on its plan and cycle', async () => {
    for (const plans of [[{ id: 'pro', name: 'Pro', price_eur: 10.99, price_yearly_eur: 109.9 }], null]) {
      const m = mount({ plans, resume: { kind: 'checkout', plan: 'pro', cycle: 'yearly' } })
      await m.model().handleResumeCheckout({ kind: 'plan', plan: 'pro', cycle: 'yearly' })
      expect(m.upgrade).toEqual({ plan: 'pro', cycle: 'yearly', open: true })
      expect(m.calls.checkout).toBe(0)
    }
  })

  test('an unfinished order of a plan that costs nothing now is activated at once', async () => {
    const m = mount({
      plans: [{ id: 'pro', name: 'Pro', price_eur: 0, price_yearly_eur: 109.9 }],
      resume: { kind: 'checkout', plan: 'pro', cycle: 'monthly' },
    })
    await m.model().handleResumeCheckout({ kind: 'plan', plan: 'pro', cycle: 'monthly' })
    expect(m.upgrade).toEqual({})
    expect(m.calls.checkout).toBe(1)
    expect((m.toasts[0] as any).title).toBe('Your plan is activated')
  })

  test('a yearly gift shows the year price, from the API plan or the plan table', () => {
    const yearly = mount({ sub: giftSub({ billing_cycle: 'yearly', plan: 'basic' }), plans: null })
    yearly.model().handleConvertTrial()
    yearly.render()
    expect(yearly.model().convertDialog).toEqual({ planId: 'basic', planName: 'Basic', cycle: 'yearly', price: 39.9 })
  })

  test('closing the dialog leaves the trial conversion alone', () => {
    const m = mount()
    m.model().handleConvertTrial()
    m.render()
    m.model().closeConvertDialog()
    m.render()
    expect(m.model().convertOpen).toBe(false)
    expect(m.model().convertDialog).toBeNull()
    expect(m.calls.convert).toBe(0)
  })

  test('an activated free plan closes the dialog, reloads and says it is activated', async () => {
    const m = mount({ convert: async () => ({ activated: true }) })
    m.model().handleConvertTrial()
    m.render()
    await m.model().startConvertTrial()
    m.render()
    expect(m.model().convertOpen).toBe(false)
    expect(m.calls.load).toBe(1)
    expect((m.toasts[0] as any).title).toBe('Your plan is activated')
  })

  test('the known 409 answers close the dialog and route as before', async () => {
    const notActive = mount({ convert: async () => { throw new ApiError('trial_not_active', 409, 'trial_not_active') } })
    notActive.model().handleConvertTrial()
    notActive.render()
    await notActive.model().startConvertTrial()
    notActive.render()
    expect(notActive.model().convertOpen).toBe(false)
    expect((notActive.toasts[0] as any).title).toBe('Your trial has ended')
    expect(notActive.views).toEqual(['change'])
    expect(notActive.calls.load).toBe(1)

    const unavailable = mount({ convert: async () => { throw new ApiError('trial_convert_unavailable', 409, 'trial_convert_unavailable') } })
    unavailable.model().handleConvertTrial()
    unavailable.render()
    await unavailable.model().startConvertTrial()
    unavailable.render()
    expect(unavailable.model().convertOpen).toBe(false)
    expect((unavailable.toasts[0] as any).title).toBe('Subscribe to keep your plan')
    expect(unavailable.views).toEqual(['change'])

    const subscribed = mount({ convert: async () => { throw new ApiError('trial_already_subscribed', 409, 'trial_already_subscribed') } })
    subscribed.model().handleConvertTrial()
    subscribed.render()
    await subscribed.model().startConvertTrial()
    subscribed.render()
    expect(subscribed.model().convertOpen).toBe(false)
    expect((subscribed.toasts[0] as any).title).toBe('You are already subscribed')
  })

  test('an answer the dialog should show is thrown again and the dialog stays open', async () => {
    const err = new ApiError('billing_profile_required', 400, undefined)
    const m = mount({ convert: async () => { throw err } })
    m.model().handleConvertTrial()
    m.render()
    await expect(m.model().startConvertTrial()).rejects.toBe(err)
    m.render()
    expect(m.model().convertOpen).toBe(true)
  })

  test('a trial without a card asks the server at once instead of opening the form', async () => {
    const capped = giftSub({ gift_ends_at: null, trial_storage_cap_bytes: 25_000_000_000 })
    const m = mount({ sub: capped, convert: async () => { throw new ApiError('trial_convert_unavailable', 409, 'trial_convert_unavailable') } })
    m.model().handleConvertTrial()
    await m.flush()
    expect(m.model().convertOpen).toBe(false)
    expect(m.calls.convert).toBe(1)
    expect((m.toasts[0] as any).title).toBe('Subscribe to keep your plan')
  })

  test('a plan that costs nothing now goes straight on without the dialog', async () => {
    const m = mount({ sub: giftSub({ plan: 'free' }), plans: null, convert: async () => ({ activated: true }) })
    m.model().handleConvertTrial()
    await m.flush()
    expect(m.model().convertOpen).toBe(false)
    expect(m.calls.convert).toBe(1)
  })

  test('an account that may not buy gets no dialog and no call', () => {
    const m = mount({ purchase: 'unknown' })
    m.model().handleConvertTrial()
    m.render()
    expect(m.model().convertOpen).toBe(false)
    expect(m.calls.convert).toBe(0)
    expect(m.toasts).toHaveLength(1)
  })
})

describe('the Billing page renders one dialog, the banner its own', () => {
  test('billing.tsx renders the dialog from the model and gates it on an open purchase during a trial', () => {
    const page = read('src/pages/billing.tsx')
    expect(page.match(/<CheckoutDialog\b/g)?.length).toBe(1)
    expect(page).toContain('title="Add a payment method"')
    expect(page).toContain('planId={convertDialog.planId}')
    expect(page).toContain('planName={convertDialog.planName}')
    expect(page).toContain('cycle={convertDialog.cycle}')
    expect(page).toContain('price={convertDialog.price}')
    expect(page).toContain('subscription={sub}')
    expect(page).toContain('onClose={closeConvertDialog}')
    expect(page).toContain('start={startConvertTrial}')
    expect(page).toContain("convertDialog && purchase === 'open' && sub?.status === 'trialing' && sub.trial_auto_converts !== true")
  })

  test('the billing views do not make a second dialog; their buttons call the model handler', () => {
    for (const file of ['src/pages/billing/BillingNotices.tsx', 'src/pages/billing/CurrentPlanCard.tsx']) {
      const source = read(file)
      expect(source).not.toContain('CheckoutDialog')
      expect(source).toContain('onClick={() => void handleConvertTrial()}')
    }
    expect(read('src/pages/billing/use-billing-actions.ts').match(/useState\(false\)/g)?.length).toBe(1)
  })

  test('trial-banner.tsx renders the dialog from the banner own state', () => {
    const banner = read('src/components/trial-banner.tsx')
    expect(banner.match(/<CheckoutDialog\b/g)?.length).toBe(1)
    expect(banner).toContain('title="Add a payment method"')
    expect(banner).toContain('start={handleConvert}')
  })
})
