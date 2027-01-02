/**
 * Every opening of the purchase window starts afresh, an answer that comes after it closed goes
 * nowhere, and the chosen plan stands still while its payment is being started.
 *
 * The components run in a small hook runtime: state, refs and effects with their clean-up, and
 * everything they import is handed to them here.
 */
import { describe, expect, test } from 'bun:test'
import { createElement, Fragment } from 'react'
import { readFileSync } from 'node:fs'
import ts from 'typescript-api'
import * as trialCheckout from '../src/lib/trial-checkout'
import { formatMoneyCents } from '../src/lib/billing/money'

const root = new URL('..', import.meta.url).pathname.replace(/\/$/, '')

/** A component out of a source file, with its imports and globals replaced by `bindings`. */
function lifted(path: string, name: string, bindings: Record<string, unknown>): (props: any) => any {
  const source = readFileSync(`${root}/${path}`, 'utf8')
  const ast = ts.createSourceFile(name + '.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const declaration = ast.statements.find((n) => ts.isFunctionDeclaration(n) && n.name?.text === name)
  if (!declaration) throw new Error(`${name} not found in ${path}`)
  const code = ts.transpileModule(declaration.getText(ast).replace(/^export /, ''), {
    compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 },
  }).outputText
  return new Function(...Object.keys(bindings), `${code}; return ${name}`)(...Object.values(bindings))
}

function elements(node: any): any[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (node == null || typeof node !== 'object') return []
  return [node, ...elements(node.props.children)]
}

function text(node: any): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(text).join('')
  if (node == null || typeof node !== 'object') return ''
  return text(node.props.children)
}

/** Mounts one component; `render` goes on until its state is settled. */
function mount(path: string, name: string, bindings: Record<string, unknown>, firstProps: any) {
  const cells: any[] = []
  let cursor = 0
  let dirty = false
  let tree: any = null
  let props = firstProps
  const effect = (run: () => void | (() => void), deps?: unknown[]) => {
    const i = cursor++
    const before = cells[i]
    const same = before && deps && deps.length === before.deps?.length && deps.every((d, n) => Object.is(d, before.deps[n]))
    cells[i] = same ? before : { deps, run, clean: before?.clean, due: true }
  }
  const hooks = {
    React: { createElement, Fragment },
    useState(initial: unknown) {
      const i = cursor++
      if (!(i in cells)) cells[i] = { value: typeof initial === 'function' ? (initial as () => unknown)() : initial }
      const cell = cells[i]
      cell.set ??= (next: unknown) => {
        const value = typeof next === 'function' ? (next as (v: unknown) => unknown)(cell.value) : next
        if (Object.is(value, cell.value)) return
        cell.value = value
        dirty = true
      }
      return [cell.value, cell.set]
    },
    useRef(initial: unknown) {
      const i = cursor++
      cells[i] ??= { current: initial }
      return cells[i]
    },
    useCallback: (fn: unknown) => fn,
    useMemo: (make: () => unknown) => make(),
    useEffect: effect,
    useLayoutEffect: effect,
  }
  const Component = lifted(path, name, { ...hooks, ...bindings })
  function render(next?: any) {
    if (next) props = { ...props, ...next }
    for (let round = 0; round < 20; round++) {
      dirty = false
      cursor = 0
      tree = Component(props)
      if (dirty) continue
      const due = cells.filter((c) => c?.due)
      for (const c of due) c.clean?.()
      for (const c of due) {
        c.due = false
        c.clean = c.run() ?? undefined
      }
      if (!dirty) return
    }
    throw new Error(`${name} keeps rendering`)
  }
  function unmount() {
    for (const c of cells) c?.clean?.()
  }
  const find = (match: (n: any) => boolean) => elements(tree).find(match)
  render()
  return { render, unmount, find, tree: () => tree }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

const PAY = { url: 'https://pay.example/1', payment_id: 'tr_1' }

describe('UpgradeDialog', () => {
  function open(over: Record<string, unknown> = {}) {
    const answers: ReturnType<typeof deferred<any>>[] = []
    const seen = { toasts: [] as any[], marks: [] as unknown[], closed: 0, succeeded: 0, refreshed: 0, resets: 0 }
    const window = { location: { href: '' }, dispatchEvent: () => true }
    const m = mount('src/components/upgrade-dialog.tsx', 'UpgradeDialog', {
      window,
      localStorage: { setItem: (_key: string, value: string) => seen.marks.push(value) },
      useFocusTrap: () => ({ current: null }),
      useToast: () => ({ showToast: (toast: unknown) => seen.toasts.push(toast) }),
      useDriveData: () => ({ refreshPlanDetails: () => { seen.refreshed++ } }),
      createCheckoutSession: () => {
        const answer = deferred<any>()
        answers.push(answer)
        return answer.promise
      },
      handleBillingResetTestMode: async () => { seen.resets++; return null },
      isPaymentOverdueError: () => false,
      isReactivateFirstError: () => false,
      isSamePlanActiveError: () => false,
      paymentOverdueMessage: () => '',
      reactivateFirstMessage: () => '',
      samePlanConflictMessage: () => '',
      userFriendlyError: (err: Error) => err.message,
      formatEuros: String,
      dueTodayVatCaption: () => '',
      formatDocumentDate: String,
      subscribedInTrial: () => false,
      firstChargeAfterTrial: () => null,
      replacesPaidPlan: () => false,
      BillingInfoStep: 'billing-info-step',
      BBButton: 'bb-button',
      BBChip: 'bb-chip',
      Icon: 'icon',
    }, {
      planId: 'pro',
      planName: 'Pro',
      pricePerSeat: 10,
      priceYearlySeat: 100,
      open: true,
      onClose: () => { seen.closed++ },
      onSuccess: () => { seen.succeeded++ },
      onBeforeRedirect: (...mark: unknown[]) => seen.marks.push(mark),
      ...over,
    })
    const step = () => m.find((n) => n.type === 'billing-info-step')
    const toBilling = () => {
      m.find((n) => n.props['data-testid'] === 'upgrade-continue').props.onClick()
      m.render()
    }
    /** What the billing step does once the details are saved. */
    const pay = () => {
      step().props.onBusy(true)
      const done = step().props.onProceed({})
      m.render()
      return done as Promise<void>
    }
    const closeButton = () => m.find((n) => n.props['aria-label'] === 'Close')
    return { ...m, seen, answers, window, step, toBilling, pay, closeButton }
  }

  test('opened again after the page hid it during a purchase, it is free to use', () => {
    const d = open()
    d.toBilling()
    void d.pay()
    expect(d.closeButton().props.disabled).toBe(true)

    d.render({ open: false })
    expect(d.tree()).toBeNull()
    d.render({ open: true })

    expect(d.step()).toBeUndefined()
    expect(d.closeButton().props.disabled).toBe(false)
    d.closeButton().props.onClick()
    expect(d.seen.closed).toBe(1)
  })

  test('a payment that is answered while the window is open goes to the payment page', async () => {
    const d = open()
    d.toBilling()
    const done = d.pay()
    d.answers[0].resolve(PAY)
    await done
    expect(d.window.location.href).toBe(PAY.url)
    expect(d.seen.marks).toEqual([['pro', 'yearly', 'tr_1']])
  })

  test('an answer after closing goes nowhere', async () => {
    const d = open()
    d.toBilling()
    const done = d.pay()
    d.render({ open: false })
    d.answers[0].resolve(PAY)
    await done
    expect(d.window.location.href).toBe('')
    expect(d.seen.marks).toEqual([])
    expect(d.seen.toasts).toEqual([])
  })

  test('an answer of an earlier opening leaves the next one alone', async () => {
    const d = open()
    d.toBilling()
    const first = d.pay()
    d.render({ open: false })
    d.render({ open: true })
    d.toBilling()
    const second = d.pay()

    d.answers[0].resolve(PAY)
    await first
    d.render()
    expect(d.window.location.href).toBe('')
    expect(d.seen.marks).toEqual([])
    expect(d.seen.closed).toBe(0)
    expect(d.closeButton().props.disabled).toBe(true)

    d.answers[1].resolve({ url: 'https://pay.example/2', payment_id: 'tr_2' })
    await second
    expect(d.window.location.href).toBe('https://pay.example/2')
    expect(d.seen.marks).toEqual([['pro', 'yearly', 'tr_2']])
  })

  test('an answer after the page went away goes nowhere', async () => {
    const d = open()
    d.toBilling()
    const done = d.pay()
    d.unmount()
    d.answers[0].resolve(PAY)
    await done
    expect(d.window.location.href).toBe('')
    expect(d.seen.marks).toEqual([])
  })

  test('a refusal after closing shows nothing', async () => {
    const d = open()
    d.toBilling()
    const done = d.pay()
    d.render({ open: false })
    d.answers[0].reject(new Error('refused'))
    await done
    expect(d.seen.toasts).toEqual([])
    expect(d.seen.resets).toBe(0)
    expect(d.seen.closed).toBe(0)
  })

  test('a plan that costs nothing is activated from the first step', async () => {
    const d = open({ priceYearlySeat: 0 })
    const button = () => d.find((n) => n.props['data-testid'] === 'upgrade-continue')
    expect(text(button())).toContain('Activate plan')
    button().props.onClick()
    d.render()
    expect(d.step()).toBeUndefined()
    expect(button().props.disabled).toBe(true)
    d.answers[0].resolve({ activated: true, plan: 'pro' })
    await flush()
    expect(d.seen.succeeded).toBe(1)
    expect(d.seen.closed).toBe(1)
  })

  test('an activation that fails says so and can be tried again', async () => {
    const d = open({ priceYearlySeat: 0 })
    const button = () => d.find((n) => n.props['data-testid'] === 'upgrade-continue')
    button().props.onClick()
    d.answers[0].reject(new Error('refused'))
    await flush()
    d.render()
    expect(text(d.tree())).toContain('refused')
    expect(button().props.disabled).toBe(false)
  })

  test('a free plan that became active after closing is read again without a message', async () => {
    const d = open()
    d.toBilling()
    const done = d.pay()
    d.render({ open: false })
    d.answers[0].resolve({ activated: true, plan: 'pro' })
    await done
    expect(d.seen.refreshed).toBe(1)
    expect(d.seen.succeeded).toBe(1)
    expect(d.seen.toasts).toEqual([])
    expect(d.seen.closed).toBe(0)
  })
})

describe('BillingInfoStep', () => {
  const PROFILE = {
    full_name: 'Jane Doe',
    customer_type: 'b2c',
    billing_country: 'NL',
    billing_street: 'Hoofdstraat 1',
    billing_city: 'Wijchen',
    billing_postal: '6602 AB',
    company_name: null,
    vat_number: null,
    company_registration_number: null,
    company_registration_type: null,
    vat_validated: 'unchecked',
  }

  async function form(
    onProceed: (profile?: unknown, startNow?: boolean, dpaVersion?: string) => Promise<void>,
    { profile = PROFILE, tick = true, ...props }: { profile?: Record<string, unknown>; tick?: boolean; proceedLabel?: string; takesDpa?: boolean } = {},
  ) {
    const busy: boolean[] = []
    const m = mount('src/components/billing/BillingInfoStep.tsx', 'BillingInfoStep', {
      window: { addEventListener() {}, removeEventListener() {} },
      setTimeout: () => 0,
      clearTimeout: () => {},
      ORDER_AND_PAY_LABEL: 'Order and pay',
      WITHDRAW_URL: '',
      DPA_URL: 'https://example.org/dpa',
      START_NOW_TEXT: 'Start my plan right away.',
      getBillingProfile: async () => profile,
      saveBillingProfile: async () => profile,
      getVatPreview: async () => null,
      viesStateFromVerdict: () => ({ kind: 'idle' }),
      EU_COUNTRIES: [],
      NON_EU_COUNTRIES: [],
      COMPANY_REG_TYPE_OPTIONS: [],
      isEuCountry: () => true,
      defaultRegTypeForCountry: () => 'KVK',
      formatMoneyCents,
      userFriendlyError: (err: Error) => err.message,
      BBButton: 'bb-button',
      BBInput: 'bb-input',
      BBCheckbox: 'bb-checkbox',
      Icon: 'icon',
    }, {
      planId: 'pro',
      planName: 'Pro',
      cycle: 'monthly',
      netCentsFallback: 1000,
      onProceed,
      onBusy: (value: boolean) => busy.push(value),
      onBack: () => {},
      ...props,
    })
    await flush()
    m.render()
    if (tick) {
      m.find((n) => n.type === 'bb-checkbox')?.props.onChange(true)
      m.render()
    }
    const submit = () => m.find((n) => n.type === 'form').props.onSubmit({ preventDefault() {} })
    return { ...m, busy, submit }
  }

  test('says it is busy while the payment starts, and that it is not once it goes away', async () => {
    const answer = deferred<void>()
    const f = await form(() => answer.promise)
    f.submit()
    await flush()
    f.render()
    expect(f.busy).toEqual([true])
    expect(f.find((n) => n.type === 'bb-button' && text(n) === 'Back').props.disabled).toBe(true)

    f.unmount()
    expect(f.busy).toEqual([true, false])
    answer.reject(new Error('refused'))
    await flush()
    // Another step may be busy by now: the one that is gone says nothing more.
    expect(f.busy).toEqual([true, false])
  })

  test('a private customer ticks the start before an order that is charged today', async () => {
    let started = 0
    const ticks: unknown[] = []
    const f = await form(async (_profile, startNow) => { started += 1; ticks.push(startNow) }, { tick: false })
    const order = () => f.find((n) => n.props?.['data-testid'] === 'billing-continue')
    const waits = () => f.find((n) => n.props?.['data-testid'] === 'start-now-wait')
    expect(f.find((n) => n.type === 'bb-checkbox').props.checked).toBe(false)
    expect(order().props.disabled).toBe(true)
    expect(waits()).toBeDefined()
    f.submit()
    await flush()
    expect(started).toBe(0)

    f.find((n) => n.type === 'bb-checkbox').props.onChange(true)
    f.render()
    expect(order().props.disabled).toBe(false)
    expect(waits()).toBeUndefined()
    f.submit()
    await flush()
    expect(started).toBe(1)
    expect(ticks).toEqual([true])
  })

  test('a business and a trial are not asked for the tick', async () => {
    const ticks: unknown[] = []
    const keep = async (_profile?: unknown, startNow?: boolean) => { ticks.push(startNow) }
    const business = { profile: { ...PROFILE, customer_type: 'b2b', company_name: 'Doe B.V.', vat_number: 'NL000000000B00', company_registration_type: 'KVK' }, tick: false }
    const trial = { proceedLabel: 'Confirm your card', tick: false }
    for (const asked of [business, trial]) {
      const f = await form(keep, asked)
      expect(f.find((n) => n.type === 'bb-checkbox')).toBeUndefined()
      expect(f.find((n) => n.props?.['data-testid'] === 'billing-continue').props.disabled).toBe(false)
      f.submit()
      await flush()
    }
    expect(ticks).toEqual([false, false])
  })

  test('a business accepts the agreement the profile names before it orders', async () => {
    const sent: unknown[] = []
    const keep = async (_profile?: unknown, startNow?: boolean, dpaVersion?: string) => { sent.push([startNow, dpaVersion]) }
    const business = { ...PROFILE, customer_type: 'b2b', company_name: 'Doe B.V.', vat_number: 'NL000000000B00', company_registration_type: 'KVK', dpa_version: '1.3.3' }
    const f = await form(keep, { profile: business, tick: false })
    const box = () => f.find((n) => n.type === 'bb-checkbox')
    const order = () => f.find((n) => n.props?.['data-testid'] === 'billing-continue')
    expect(text(box().props.label)).toBe('I accept the Data Processing Agreement for my company.')
    expect(elements(box().props.label).find((n) => n.type === 'a').props.href).toBe('https://example.org/dpa')
    expect(order().props.disabled).toBe(true)
    f.submit()
    await flush()
    expect(sent).toEqual([])

    box().props.onChange(true)
    f.render()
    expect(order().props.disabled).toBe(false)
    f.submit()
    await flush()
    expect(sent).toEqual([[false, '1.3.3']])

    // Accepted before, or a start that does not carry it along: no tick and nothing sent.
    for (const asked of [{ profile: { ...business, dpa_version: null } }, { profile: business, takesDpa: false }]) {
      const quiet = await form(keep, { ...asked, tick: false })
      expect(quiet.find((n) => n.type === 'bb-checkbox')).toBeUndefined()
      quiet.submit()
      await flush()
    }
    expect(sent.slice(1)).toEqual([[false, undefined], [false, undefined]])

    // A private customer sees only the tick to start, whatever the profile names.
    const person = await form(keep, { profile: { ...PROFILE, dpa_version: '1.3.3' } })
    person.submit()
    await flush()
    expect(sent.at(-1)).toEqual([true, undefined])
  })

  test('a refusal frees the choice and stands under the form', async () => {
    const f = await form(async () => { throw new Error('refused') })
    f.submit()
    await flush()
    f.render()
    expect(f.busy).toEqual([true, false])
    expect(f.find((n) => n.type === 'div' && n.props.children === 'refused')).toBeDefined()
  })
})

describe('ChoosePlan', () => {
  function page() {
    const account = { gate: 'open' }
    const nothing = () => {}
    const m = mount('src/pages/choose-plan.tsx', 'ChoosePlan', {
      ...trialCheckout,
      window: { location: { href: '' }, dispatchEvent: () => true },
      document: { visibilityState: 'visible', addEventListener: nothing, removeEventListener: nothing },
      RECONCILE_WINDOW_MS: 60_000,
      useSearchParams: () => [new URLSearchParams('from=billing'), nothing],
      useNavigate: () => nothing,
      useToast: () => ({ showToast: nothing }),
      useAuth: () => ({ user: null }),
      useKeys: () => ({ getMasterKey: nothing }),
      useDriveData: () => ({ planDetails: { subscription: null }, applySubscription: nothing, refreshPlanDetails: nothing, accountDocument: null }),
      useWsEvent: nothing,
      useCanBuy: () => ({ access: { kind: 'web' }, checking: false, recheck: nothing }),
      useStartNoCardTrial: () => nothing,
      holdsWebPlan: () => false,
      purchaseGate: () => account.gate,
      purchaseGateLine: () => null,
      noCardTrialStatus: () => null,
      trialOfferView: () => null,
      cardTrialView: () => null,
      effectiveCardMethod: (_card: unknown, picked: string) => picked,
      effectiveTrialDays: (_card: unknown, days: number) => days,
      cardTrialMethodsPhrase: () => '',
      startTrialErrorCopy: () => '',
      TRIAL_ALREADY_USED_COPY: '',
      parsePlanIntent: () => ({ plan: 'pro', cycle: 'monthly' }),
      readPlanIntent: () => null,
      savePlanIntent: nothing,
      clearPlanIntent: nothing,
      toTrialPlan: (slug: string) => slug,
      readPlans: () => new Promise(nothing),
      resolveAccountState: () => 'active',
      resolveHasUsedTrial: () => false,
      choosePlanEntry: () => ({ kind: 'pick' }),
      PAID_CHECKOUT_PATH: '/billing?view=change',
      payNowPath: () => '/billing',
      getPendingCheckout: () => null,
      setPendingCheckout: nothing,
      clearPendingCheckout: nothing,
      makePreState: () => null,
      hasTrialReturnIntent: () => false,
      createCheckoutSession: () => new Promise(nothing),
      startTrialCheckout: () => new Promise(nothing),
      getPaymentStatus: async () => null,
      getSubscription: async () => null,
      flushDeferredWelcomeFile: nothing,
      userFriendlyError: String,
      formatMoneyCents,
      trialTermsLine: () => '',
      AuthShell: 'auth-shell',
      BillingInfoStep: 'billing-info-step',
      TrialMethodPicker: 'trial-method-picker',
      TrialPlanPicker: 'trial-plan-picker',
      TrialUnavailableNote: 'trial-unavailable-note',
      PurchaseGateNotice: 'purchase-gate-notice',
      BBButton: 'bb-button',
      Icon: 'icon',
      Link: 'link',
    }, {})
    m.find((n) => n.type === 'bb-button').props.onClick()
    m.render()
    const step = () => m.find((n) => n.type === 'billing-info-step')
    const change = () => m.find((n) => n.type === 'button' && text(n) === 'Change')
    const back = () => m.find((n) => (n.type === 'link' || n.type === 'span') && n.props.children === 'Back to billing')
    return { ...m, account, step, change, back }
  }

  test('Change and the way back stand still while the payment starts, and come back after a refusal', () => {
    const p = page()
    expect(p.change().props.disabled).toBe(false)
    expect(p.back().type).toBe('link')

    p.step().props.onBusy(true)
    p.render()
    expect(p.change().props.disabled).toBe(true)
    expect(p.back().type).toBe('span')

    p.step().props.onBusy(false)
    p.render()
    expect(p.change().props.disabled).toBe(false)
    expect(p.back().type).toBe('link')

    p.change().props.onClick()
    p.render()
    expect(p.step()).toBeUndefined()
  })

  test('a payment that is starting keeps its step when buying closes meanwhile', () => {
    const p = page()
    p.step().props.onBusy(true)
    p.account.gate = 'unknown'
    p.render()
    expect(p.step()).toBeDefined()

    p.step().props.onBusy(false)
    p.render()
    expect(p.step()).toBeUndefined()
    expect(p.find((n) => n.type === 'purchase-gate-notice')).toBeDefined()
  })
})
