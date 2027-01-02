// The /pricing route: plan comparison and checkout entry.
import { useState, useEffect, useMemo, useCallback, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import { BBButton } from '@beebeeb/shared'
import { BBChip } from '@beebeeb/shared'
import { BBInput } from '@beebeeb/shared'
import { Icon } from '@beebeeb/shared'
import type { Subscription } from '@beebeeb/shared'
import { useToast } from '../components/toast'
import {
  createCheckoutSession,
  getSubscription,
  validatePromo,
  type CheckoutResult,
  type Plan,
  type PromoQuote,
} from '../lib/api'
import { readPlans } from '../lib/account-plans'
import { CheckoutDialog } from '../components/checkout-dialog'
import { useAuth, isAuthenticated } from '../lib/auth-context'
import { useDriveData } from '../lib/drive-data-context'
import { handleBillingResetTestMode } from '../lib/billing-reset'
import {
  PAY_OPEN_AMOUNT_PATH,
  isPaymentOverdueError,
  isReactivateFirstError,
  reactivateFirstMessage,
  isSamePlanActiveError,
  paymentOverdueMessage,
  samePlanConflictMessage,
} from '../lib/checkout-same-plan'
import { setPendingCheckout, makePreState } from '../lib/pending-checkout'
import { PRICING_PAGE_PLANS, MARKETED_PLAN_SLUGS, STORAGE_ADDON_EUR_PER_TB, type PricingPlanDef } from '../lib/plan-constants'
import { ensureWasm, deriveAddonAwarePriceDisplay } from '../lib/plan-pricing'
import { choosePlanPath, isTrialPlanSlug } from '../lib/trial-checkout'
import { PAID_CHECKOUT_PATH } from '../lib/account-state'
import { formatEuros } from '../lib/billing/money'
import { pricingAction, type PricingAction } from '../lib/pricing-action'
import { userFriendlyError } from '../lib/user-friendly-error'
import { PurchaseGateNotice } from '../components/billing/purchase-gate-notice'
import { useCanBuy } from '../hooks/use-can-buy'
import { holdsWebPlan, purchaseGate, type PurchaseGate } from '../lib/can-buy'
import { noCardTrialClosed, noCardTrialStatus } from '../lib/no-card-trial'

type BillingCycle = 'monthly' | 'yearly'

type PlanDef = PricingPlanDef

// Pricing v2: market Basic, Pro, and Teams (slug `business`). Free is removed.
// Teams is back as a visible 3rd tier (RESOLVED 2026-06-30).
const marketed = new Set<string>(MARKETED_PLAN_SLUGS)
const fallbackPlans = PRICING_PAGE_PLANS.filter((p) => marketed.has(p.id))

const trustPoints: [string, string, string][] = [
  ['shield', 'All plans E2E encrypted', 'AES-256-GCM · we never hold your keys in a form we can use'],
  ['cloud', 'EU-only infrastructure', 'Stored in the EU, under EU jurisdiction'],
  ['key', 'Open-source client apps', 'Audit the code · GitHub'],
]

interface FaqItem {
  q: string
  a: string
}

const faqItems: FaqItem[] = [
  {
    q: 'What does "zero-knowledge" actually mean?',
    a: 'Your files are encrypted on your device before they leave it. We never see your encryption keys, your passwords, or your data. Even if compelled by law, we can only hand over encrypted blobs that are useless without your key.',
  },
  {
    q: 'Can I switch plans or cancel at any time?',
    a: 'Yes. An upgrade starts right away: you pay the full price of the new plan and a new period begins. Time left on your old plan is not credited. During a trial nothing is charged until the trial ends. A downgrade starts at the end of your current period. You can cancel any time from Settings. When a paid plan ends, your files stay read-only for 60 days before they are deleted.',
  },
  {
    q: 'What happens to my files if I downgrade?',
    a: 'Your files stay as they are. If you store more than the new plan holds, free up space first; then you can switch. We never delete files to make a switch fit.',
  },
  {
    q: 'Where is my data stored?',
    a: 'All data is stored in the EU, under EU jurisdiction and GDPR. More EU locations are coming. Either way, your files are end-to-end encrypted before they leave your device, so we only ever hold encrypted blobs.',
  },
  {
    q: 'Which payment methods do you support?',
    a: 'Card or iDEAL. If you pay with iDEAL, renewals are collected by SEPA Direct Debit from the same bank account. All prices are in EUR, billed in EUR — no currency conversion surprises. VAT is handled automatically with reverse charge for EU businesses.',
  },
  {
    q: 'Is there a free trial?',
    a: 'Yes. Starter, Basic and Pro have a 14-day free trial without a card: 10 GB, and nothing is ever charged. If you do not subscribe, your files become read-only and are later deleted. Extra storage is available once your paid plan has started. There is no permanently free tier: we do not mine your data to subsidise one.',
  },
  {
    q: 'What makes Beebeeb different from other encrypted storage?',
    a: 'We are EU-only by design, not by accident. Open-source clients you can audit. No VC-funded growth hacks — we charge a fair price and keep your data private. We are operated by Initlabs B.V. in the Netherlands, registered at the Dutch KvK.',
  },
  {
    q: 'Can I self-host?',
    a: 'Not yet. Our client apps are open-source and auditable, but the server is private. We are considering a self-hosted option for Business plans — if that matters to you, let us know.',
  },
]

/** Annual saving vs paying monthly. */
function yearlySavings(plan: PlanDef): number {
  if (plan.priceMonthly === 0 || plan.yearlyTotal === 0) return 0
  return plan.priceMonthly * 12 - plan.yearlyTotal
}

function formatEur(n: number): string {
  if (n === 0) return '€0'
  return n % 1 === 0 ? `€${n}` : `€${n.toFixed(2)}`
}

/** Narrow shape of `createCheckoutSession` this function actually calls — lets
 * `test/pricing-checkout-intent-1469.test.ts` inject a stub directly as a
 * plain argument instead of `mock.module`-ing `../lib/api` (which is
 * process-global and process-wide-collides with every OTHER suite that mocks
 * that module — see `test/helpers/upload-share-mocks.ts`'s doc comment for
 * the exact hazard). */
type CreateCheckoutSessionFn = (params: {
  plan: string
  billing_cycle: string
  promo_code?: string
  start_now?: boolean
  dpa_version?: string
}) => Promise<CheckoutResult>

/**
 * Starts a plan checkout for the logged-in plan-purchase button (task 1469).
 * Exported (not inlined in `handleSelect`) so it's directly unit-testable
 * without rendering the page — `test/pricing-checkout-intent-1469.test.ts`
 * injects a stub `checkout` fn and asserts `setPendingCheckout` persists the
 * intent BEFORE the caller's next statement (`window.location.href =
 * result.url`) runs.
 *
 * For the `{trial: true}` branch (server started a free trial instead of a
 * hosted checkout — task 1064/D5) there is no redirect at all, so no intent
 * is persisted; `handleSelect` routes the user straight to `/` instead.
 */
export async function startPlanCheckout(
  planId: string,
  cycle: BillingCycle,
  promoCode: string | null,
  subscription: Subscription | null,
  // `createCheckoutSession` is overloaded so TS narrows the return type per
  // no-promo/promo call shape (see api.ts's comment on the overloads); a
  // plain reference to it doesn't structurally match this function's single,
  // wider parameter type. The cast is safe: the underlying implementation
  // signature IS `(params: {plan, billing_cycle, promo_code?, start_now?, dpa_version?}) =>
  // Promise<CheckoutResult>` — identical to CreateCheckoutSessionFn.
  checkout: CreateCheckoutSessionFn = createCheckoutSession as CreateCheckoutSessionFn,
  // Whether the page that asked is still open. Once it is left, nothing is remembered as a purchase on its way.
  stillHere: () => boolean = () => true,
  // The tick to start the plan right away was shown and set.
  startNow = false,
  // The version of the Data Processing Agreement a business ticked.
  dpaVersion?: string,
): Promise<CheckoutResult> {
  const result = await checkout({
    plan: planId,
    billing_cycle: cycle,
    ...(promoCode ? { promo_code: promoCode } : {}),
    ...(startNow ? { start_now: true } : {}),
    ...(dpaVersion ? { dpa_version: dpaVersion } : {}),
  })
  if (!('trial' in result) && !result.activated && stillHere()) {
    // A €0 plan (task 1702) came back already activated — there is no
    // checkout to abandon, so no pending intent is persisted.
    setPendingCheckout('plan', planId, cycle, makePreState(subscription), result.payment_id)
  }
  return result
}

function PlanCard({
  plan,
  cycle,
  onSelect,
  promoSchedule,
  action,
  gate,
}: {
  plan: PlanDef
  cycle: BillingCycle
  onSelect: (plan: PlanDef, action: PricingAction) => void
  /** Ready-to-display promo schedule sentence for this specific plan, if an applied code applies here. */
  promoSchedule?: string
  /** What the button does for this account on this cycle; its label says so. */
  action: PricingAction
  /** Whether this account may buy here. A visitor is 'open': their button goes to sign-up. */
  gate: PurchaseGate
}) {
  // A label ("Current plan", "Notify me") is no purchase and always shows. Neither is paying what
  // is still open, unless Apple bills the account.
  const label = plan.comingSoon || action.kind === 'current'
  const checking = !label && gate === 'checking'
  const usable = !label && (gate === 'open' || (action.kind === 'pay_open' && (gate === 'has_plan' || gate === 'unknown')))
  const trialNote = !plan.comingSoon && !plan.perTb && (action.kind === 'signup' || action.kind === 'trial')

  const displayPrice =
    cycle === 'yearly' && plan.yearlyTotal > 0
      ? formatEur(plan.priceYearly)
      : formatEur(plan.priceMonthly)

  const saved = yearlySavings(plan)

  return (
    <div
      data-testid={`plan-card-${plan.id}`}
      className={`flex flex-col gap-3.5 p-[22px] rounded-lg border relative overflow-visible transition-shadow duration-200 ${
        plan.comingSoon
          ? 'border-line bg-paper opacity-60'
          : plan.highlight
          ? 'border-amber bg-gradient-to-b from-amber-bg to-paper shadow-[0_12px_32px_-12px_oklch(0.78_0.17_84_/_0.35)]'
          : 'border-line-2 bg-paper shadow-1 hover:shadow-2'
      }`}
    >
      {plan.highlight && (
        <span className="absolute -top-2.5 left-[22px] px-2.5 py-[3px] rounded-full bg-ink text-amber font-mono text-[10px] tracking-wider uppercase font-semibold">
          Most popular
        </span>
      )}
      {plan.badge && !plan.highlight && (
        <span className="absolute -top-2.5 left-[22px] px-2.5 py-[3px] rounded-full bg-paper border border-line-2 text-ink-2 font-mono text-[10px] tracking-wider uppercase font-semibold shadow-1">
          {plan.badge}
        </span>
      )}

      <div>
        <div className="text-[11px] font-semibold uppercase tracking-wider text-ink-3 mb-1">
          {plan.name}
        </div>
        <div className="flex items-baseline gap-1.5">
          <span className="text-[32px] font-bold tracking-tight leading-none">
            {displayPrice}
          </span>
          {plan.seat && (
            <span className="font-mono text-[11px] text-ink-3">{plan.seat}</span>
          )}
        </div>
        <div data-testid="plan-note" className="text-[11px] text-ink-3 mt-1">
          {plan.note}{trialNote ? ' · 14-day free trial' : ''}
        </div>
        {cycle === 'yearly' && plan.yearlyTotal > 0 && !plan.comingSoon && (
          <div data-testid="plan-yearly-total" className="text-[11px] text-ink-2 mt-1">
            {formatEuros(plan.yearlyTotal)} billed once a year.
            {plan.perTb && ` Extra storage ${formatEuros(STORAGE_ADDON_EUR_PER_TB * 12)} per TB a year.`}
          </div>
        )}
        {cycle === 'yearly' && saved >= 0.01 && (
          <div className="mt-1.5">
            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-sm bg-amber-bg text-amber-deep text-[10px] font-semibold font-mono">
              Save {formatEuros(saved)} / year
            </span>
          </div>
        )}
        {promoSchedule && (
          <div className="mt-1.5 flex items-start gap-1 text-[11px] font-medium text-green-text">
            <Icon name="check" size={11} className="mt-[2.5px] shrink-0" />
            <span>{promoSchedule}</span>
          </div>
        )}
      </div>

      <div
        className={`flex items-center gap-2 px-3 py-2.5 rounded-md border ${
          plan.highlight
            ? 'border-line bg-paper'
            : 'border-line bg-paper-2'
        }`}
      >
        <Icon name="cloud" size={13} className="text-amber-deep" />
        <span className="font-mono text-xs font-medium">{plan.storage}</span>
        {plan.perTb && (
          <span data-testid="plan-per-tb" className="ml-auto font-mono text-[10px] text-ink-3">{plan.perTb} a month</span>
        )}
      </div>

      <div className="flex flex-col gap-[7px]">
        {plan.features.map((f, i) => (
          <div key={i} className="flex gap-2 items-start text-[12.5px] text-ink-2">
            <Icon
              name="check"
              size={11}
              className={
                f.strong
                  ? 'text-amber-deep mt-[3px] shrink-0'
                  : 'text-green-text mt-[3px] shrink-0'
              }
            />
            <span data-testid="plan-feature" className={f.strong ? 'font-medium' : ''}>{f.label}</span>
          </div>
        ))}
      </div>

      <div className="mt-auto pt-2">
        {(label || usable || checking) && (
          <BBButton
            variant={plan.ctaVariant}
            size="lg"
            className="w-full justify-center"
            onClick={() => usable && onSelect(plan, action)}
            disabled={!usable}
          >
            {action.kind !== 'current' && plan.comingSoon ? plan.cta : checking ? 'Checking...' : action.label}
          </BBButton>
        )}
      </div>
    </div>
  )
}

function FaqEntry({
  item,
  open,
  onToggle,
}: {
  item: FaqItem
  open: boolean
  onToggle: () => void
}) {
  return (
    <div className="border-b border-line last:border-b-0">
      <button
        onClick={onToggle}
        className="w-full flex items-center justify-between gap-4 py-4 text-left cursor-pointer group"
      >
        <span className="text-[13.5px] font-semibold text-ink group-hover:text-ink-2 transition-colors">
          {item.q}
        </span>
        <Icon
          name="chevron-down"
          size={14}
          className={`shrink-0 text-ink-3 transition-transform duration-200 ${
            open ? 'rotate-180' : ''
          }`}
        />
      </button>
      <div
        className={`overflow-hidden transition-all duration-200 ${
          open ? 'max-h-[600px] pb-4' : 'max-h-0'
        }`}
      >
        <p className="text-[12.5px] text-ink-2 leading-relaxed pr-8">
          {item.a}
        </p>
      </div>
    </div>
  )
}

export function Pricing() {
  const [cycle, setCycle] = useState<BillingCycle>('yearly')
  const [openFaq, setOpenFaq] = useState<number | null>(null)
  const [apiPlans, setApiPlans] = useState<Plan[] | null>(null)
  const navigate = useNavigate()
  const { showToast } = useToast()
  const { refreshPlanDetails, planDetails, accountDocument } = useDriveData()
  // Task 1471 — derive from the auth context's cookie-session truth, not the
  // legacy `bb_session` localStorage slot (`auth-context.tsx`'s boot effect
  // clears it right after the httpOnly-cookie migration, so `!!getToken()`
  // read a real signed-in user as logged out). `authLoading` is handled in
  // `handleSelect` below.
  const { user, loading: authLoading } = useAuth()
  const isLoggedIn = isAuthenticated(user)

  useEffect(() => {
    readPlans().then(setApiPlans).catch(() => {})
  }, [])

  // Task 1550 — `/pricing` is NOT behind <WasmGuard> (unlike every
  // authenticated route), so a logged-out visitor's WASM module may still be
  // compiling when `apiPlans` resolves. `ensureWasm()` was already kicked off
  // at plan-pricing.ts's module load; this just re-renders once it settles so
  // the `plans` useMemo below can recompute with the real add-on rate instead
  // of leaving the (safe, already-correct) static fallback frozen forever.
  const [wasmVersion, setWasmVersion] = useState(0)
  useEffect(() => {
    let cancelled = false
    ensureWasm().then(() => {
      if (!cancelled) setWasmVersion((v) => v + 1)
    })
    return () => {
      cancelled = true
    }
  }, [])

  // Task 1469: the plan-purchase button below redirects straight to a hosted
  // checkout for a logged-in user — it needs the current `Subscription` for
  // `makePreState` (startPlanCheckout above), the same pre-checkout snapshot
  // every other checkout entry point stamps via `setPendingCheckout`
  // (pending-checkout.ts's module doc). A failed/slow fetch just leaves this
  // `null` — startPlanCheckout still persists an intent, falling back to the
  // Free default `makePreState(null)` already treated as "no better
  // information" by the reconcile path, rather than losing the intent.
  const [subscription, setSubscription] = useState<Subscription | null>(null)
  const [subscriptionSettled, setSubscriptionSettled] = useState(false)
  const loadSubscription = useCallback(() => {
    getSubscription().then(setSubscription).catch(() => {}).finally(() => setSubscriptionSettled(true))
  }, [])
  useEffect(() => {
    if (isLoggedIn) loadSubscription()
  }, [isLoggedIn, loadSubscription])

  // Whether this account may buy here: a first purchase only when the server says so, a change to
  // a plan paid here always. A visitor has no account to check; their button goes to sign-up.
  const { access, checking: accessChecking, recheck } = useCanBuy()
  const heldSubscription = subscription ?? planDetails.subscription
  const accountGate = purchaseGate(
    access,
    holdsWebPlan(heldSubscription, access, noCardTrialStatus(accountDocument) !== null),
  )
  // What a button does depends on the subscription too, so nothing sells before that is read.
  const gate: PurchaseGate = !isLoggedIn
    ? 'open'
    : !heldSubscription && !subscriptionSettled
      ? 'checking'
      : accountGate
  // This page offers the trial without a card. When the server starts none for this account, no button offers one.
  const trialClosed = noCardTrialClosed(accountDocument)
  const [checkout, setCheckout] = useState<{ plan: PlanDef; title: string } | null>(null)
  function recheckPurchase() {
    recheck()
    loadSubscription()
    refreshPlanDetails()
  }

  const plans = useMemo(() => {
    if (!apiPlans) return fallbackPlans
    return fallbackPlans.map(fp => {
      const ap = apiPlans.find(p => p.id === fp.id)
      // Keep the static coming-soon card if either the constant or the server
      // marks it coming-soon / not purchasable (Teams stays non-checkout).
      if (!ap || fp.comingSoon || ap.coming_soon || ap.purchasable === false) return fp
      // Task 1550: the storage-addon rate is NOT (base plan price ÷ base TB
      // count) — that's the base plan's own unit economics, not what an
      // EXTRA TB costs. It must be the real marginal add-on rate, so it
      // never contradicts the (already-correct) feature bullet three lines
      // below. `deriveAddonAwarePriceDisplay` derives it the same way
      // billing.tsx derives its checkout-page addonPerTbCents fallback: the
      // diff between core's WASM quota engine (beebeeb-types::quota — the
      // single source of truth for what Mollie actually bills) at extraTB=1
      // vs extraTB=0. `/api/v1/billing/plans` itself carries no per-TB
      // add-on field today (server catalogue gap — see task 1550's Notes for
      // the recommended companion server task), so this is the closest
      // available non-page-local source: the same pricing engine checkout
      // falls back to, not a second literal. Until WASM is ready (this
      // route isn't behind <WasmGuard>) or the plan has no base TB, it
      // leaves note/perTb at the static plan-constants.ts fallback — already
      // the correct €10.99/TB, a safer default than a wrong number. See
      // test/pricing-addon-display-1550.test.ts for the unit-level guard
      // against the price_eur/tbCount regression, with WASM mocked out.
      const display = deriveAddonAwarePriceDisplay(fp.id, ap, { note: fp.note, perTb: fp.perTb })

      return {
        ...fp,
        ...display,
        yearlyTotal: ap.price_yearly_eur,
      }
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps -- wasmVersion is a
    // recompute trigger only (deriveAddonAwarePriceDisplay's default addonRate
    // reads live WASM module state, not React state).
  }, [apiPlans, wasmVersion])

  // ── Promo code (task 11, spec §4) ─────────────────────────────────────────
  // The "Have a promo code?" disclosure lives near the cycle toggle (one input
  // for the whole page, not per-card) because a single code is what the user
  // types once at checkout. But a code can be plan-specific, and the server's
  // /promo/validate collapses EVERY failure reason — including "doesn't apply
  // to this plan" — into the same {valid:false} (anti-enumeration, no
  // differentiated error). So on Apply we quote the code against every
  // purchasable plan in parallel: any plan it's valid for shows the schedule
  // next to its price; if it's valid for none, that's the one honest
  // "This code isn't valid." — nothing more.
  const [promoOpen, setPromoOpen] = useState(false)
  const [promoInput, setPromoInput] = useState('')
  const [promoApplying, setPromoApplying] = useState(false)
  const [promoInvalid, setPromoInvalid] = useState(false)
  const [promoProblem, setPromoProblem] = useState<string | null>(null)
  const [promoAppliedCode, setPromoAppliedCode] = useState<string | null>(null)
  const [promoQuotes, setPromoQuotes] = useState<Record<string, PromoQuote>>({})

  const applyPromo = useCallback(async (rawCode: string, forCycle: BillingCycle) => {
    const code = rawCode.trim()
    if (!code) return
    setPromoApplying(true)
    setPromoInvalid(false)
    setPromoProblem(null)
    try {
      const purchasable = plans.filter((p) => !p.comingSoon)
      const results = await Promise.all(
        purchasable.map(async (p) => {
          const res = await validatePromo({ code, plan: p.id, billing_cycle: forCycle })
          return [p.id, res] as const
        }),
      )
      const quotes: Record<string, PromoQuote> = {}
      for (const [planId, res] of results) {
        if (res.valid) quotes[planId] = res
      }
      if (Object.keys(quotes).length === 0) {
        setPromoInvalid(true)
        setPromoQuotes({})
        setPromoAppliedCode(null)
      } else {
        setPromoQuotes(quotes)
        setPromoAppliedCode(code)
      }
    } catch (err) {
      setPromoProblem(userFriendlyError(err))
      setPromoQuotes({})
      setPromoAppliedCode(null)
    } finally {
      setPromoApplying(false)
    }
  }, [plans])

  // Re-quote a previously-applied code when the billing cycle changes — the
  // schedule (and whether the code even applies) is cycle-dependent.
  useEffect(() => {
    if (promoAppliedCode) {
      void applyPromo(promoAppliedCode, cycle)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cycle])

  function handlePromoInputChange(value: string) {
    setPromoInput(value)
    if (promoInvalid) setPromoInvalid(false)
    if (promoProblem) setPromoProblem(null)
  }

  // Gate on the PER-PLAN quote, not just "some code is applied" — a promo
  // code can be plan-restricted (see applyPromo above), and /promo/validate
  // deliberately can't tell us why a code didn't quote for a given plan
  // (anti-enumeration). If this specific plan never got a valid quote, treat
  // checkout exactly like "no code applied" rather than forwarding a code
  // the server would reject for a plan-mismatch reason.
  const promoCodeFor = (planId: string) => (promoQuotes[planId] ? promoAppliedCode : null)
  const priceFor = (plan: PlanDef) => (cycle === 'yearly' ? plan.yearlyTotal : plan.priceMonthly)
  /** Nothing is charged for this plan now: its price is 0, or the code covers the first payments. */
  const costsNothing = (plan: PlanDef) => priceFor(plan) === 0 || promoQuotes[plan.id]?.first_charge_cents === 0

  // False once the person left this page: a late answer then opens and shows nothing. The page also counts as left from the moment the
  // address is another one: it stays on the screen until the code of the next page is there.
  const here = useRef(true)
  useEffect(() => {
    here.current = true
    return () => { here.current = false }
  }, [])

  const activatingRef = useRef(false)
  function handleSelect(plan: PlanDef, action: PricingAction) {
    // Task 1471 — while the auth boot effect is still resolving, `user` (and
    // therefore `isLoggedIn`) is null regardless of what it will settle to,
    // so the action is not trustworthy yet. Ignore the click rather
    // than risk bouncing an about-to-be-recognized signed-in visitor to
    // /signup, for the sake of a window that's a single `getMe()` round trip.
    if (authLoading) return
    switch (action.kind) {
      case 'signup':
        navigate(`/signup?plan=${plan.id}&cycle=${cycle}`)
        return
      case 'trial':
        // Task 1037 — a trial starts in the chooser, never as a paid checkout.
        if (isTrialPlanSlug(plan.id)) navigate(choosePlanPath({ plan: plan.id, cycle }, { fromBilling: true }))
        return
      case 'pay_open':
        navigate(PAY_OPEN_AMOUNT_PATH)
        return
      case 'manage':
        // Switching down, switching cycle and reactivating have their own steps there.
        navigate(PAID_CHECKOUT_PATH)
        return
      case 'current':
        return
      case 'checkout':
        if (costsNothing(plan)) {
          // No payment, so no billing details to ask for.
          if (activatingRef.current) return
          activatingRef.current = true
          void buy(plan)
            .catch((err) => {
              showToast({ icon: 'x', title: 'Could not activate the plan', description: userFriendlyError(err), danger: true })
            })
            .finally(() => {
              activatingRef.current = false
            })
          return
        }
        setCheckout({ plan, title: action.label })
    }
  }

  /** Starts the purchase. What it throws is for the caller to show; every other end is handled here. */
  async function buy(plan: PlanDef, startNow = false, dpaVersion?: string) {
    const address = window.location.pathname
    const stillHere = () => here.current && window.location.pathname === address
    try {
      const result = await startPlanCheckout(plan.id, cycle, promoCodeFor(plan.id), heldSubscription, undefined, stillHere, startNow, dpaVersion)
      if (!stillHere()) {
        // A plan or a trial that runs already shows in Drive; a payment that was made ends by itself unpaid.
        if ('trial' in result || result.activated) window.dispatchEvent(new Event('beebeeb:plan-changed'))
        return
      }
      if ('trial' in result) {
        showToast({
          icon: 'check',
          title: 'Your free trial has started',
          description: result.message,
        })
        window.dispatchEvent(new Event('beebeeb:plan-changed'))
        navigate('/')
        return
      }
      // Task 1702 — a €0 plan came back already activated (no payment
      // provider round trip). Show the honest state instead of redirecting
      // to a provider page that does not exist.
      if (result.activated) {
        showToast({
          icon: 'check',
          title: 'Your plan is activated',
          description: 'This plan is free right now — nothing was charged.',
        })
        window.dispatchEvent(new Event('beebeeb:plan-changed'))
        navigate('/billing')
        return
      }
      window.location.href = result.url
    } catch (err) {
      if (!stillHere()) return
      // Task 1518 part C — route the reset through the shared handler so
      // the sidebar/quota context reflects Free immediately instead of
      // showing "Checkout failed" for a subscription that no longer exists.
      const resetMessage = await handleBillingResetTestMode(err, { refreshPlanDetails })
      if (resetMessage) {
        setCheckout(null)
        loadSubscription()
        showToast({
          icon: 'info',
          title: 'Subscription reset',
          description: resetMessage,
        })
        return
      }
      // Cancelled since this page was read: the plan comes back first, on the billing page.
      if (isReactivateFirstError(err)) {
        setCheckout(null)
        showToast({ icon: 'info', title: 'Reactivate your plan first', description: reactivateFirstMessage(err) })
        loadSubscription()
        refreshPlanDetails()
        navigate(PAID_CHECKOUT_PATH)
        return
      }
      // Tasks 1707 — the server refused because this plan is already running, or has an amount
      // open. Both mean the loaded snapshot was stale: say so plainly and read it again, so the
      // card shows the right button for the rest of the visit.
      const overdue = isPaymentOverdueError(err)
      if (overdue || isSamePlanActiveError(err)) {
        setCheckout(null)
        showToast({
          icon: 'info',
          title: overdue ? 'You have an open amount' : 'Already subscribed',
          description: overdue ? paymentOverdueMessage(err) : samePlanConflictMessage(err),
        })
        loadSubscription()
        refreshPlanDetails()
        return
      }
      throw err
    }
  }

  return (
    <div className="min-h-screen bg-paper flex items-start justify-center py-16 px-lg">
      <div className="w-full max-w-[1180px] flex flex-col gap-8">
        {/* Main pricing card */}
        <div className="border border-line-2 rounded-xl shadow-2 bg-paper overflow-hidden">
          {/* Header */}
          <div className="px-9 pt-9 pb-6 text-center border-b border-line bg-paper">
            <div className="flex items-center gap-2.5 justify-center mb-4">
              <BBChip variant="amber">
                <Icon name="shield" size={10} className="mr-1" />
                Zero-knowledge
              </BBChip>
              <BBChip>Priced in EUR, billed in EUR</BBChip>
            </div>
            <h1 className="text-[28px] sm:text-3xl font-bold tracking-tight mb-2.5">
              Honest storage, priced honestly.
            </h1>
            <p className="text-sm text-ink-3 max-w-[640px] mx-auto leading-relaxed">
              No per-feature upsells, no data mined to subsidise the cheap tier, no EU-wash.
              Every plan is end-to-end encrypted and stored on EU soil.
            </p>

            {/* Cycle toggle */}
            <div className="inline-flex mt-5 p-[3px] bg-paper-2 border border-line rounded-full">
              <button
                onClick={() => setCycle('monthly')}
                aria-pressed={cycle === 'monthly'}
                className={`px-3 sm:px-4 py-1.5 rounded-full text-[12.5px] font-semibold transition-all cursor-pointer ${
                  cycle === 'monthly'
                    ? 'bg-paper shadow-1 text-ink'
                    : 'text-ink-3 hover:text-ink-2'
                }`}
              >
                Monthly
              </button>
              <button
                onClick={() => setCycle('yearly')}
                aria-pressed={cycle === 'yearly'}
                className={`px-3 sm:px-4 py-1.5 rounded-full text-[12.5px] flex items-center gap-1.5 transition-all cursor-pointer ${
                  cycle === 'yearly'
                    ? 'bg-paper shadow-1 text-ink font-semibold'
                    : 'text-ink-3 hover:text-ink-2'
                }`}
              >
                Yearly
                <span className="inline-flex items-center whitespace-nowrap px-1.5 py-px rounded-sm bg-amber-bg text-amber-deep text-[10px] font-bold font-mono tracking-wide">
                  2 months free
                </span>
              </button>
            </div>

            {/* Promo code disclosure — collapsed by default */}
            <div className="mt-4 max-w-[340px] mx-auto">
              <button
                onClick={() => setPromoOpen((v) => !v)}
                className="inline-flex items-center gap-1 text-[12px] font-medium text-ink-3 hover:text-ink-2 transition-colors cursor-pointer"
              >
                Have a promo code?
                <Icon
                  name="chevron-down"
                  size={12}
                  className={`transition-transform duration-200 ${promoOpen ? 'rotate-180' : ''}`}
                />
              </button>
              {promoOpen && (
                <div className="mt-2.5 text-left">
                  <BBInput
                    value={promoInput}
                    onChange={(e) => handlePromoInputChange(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && promoInput.trim() && !promoApplying) {
                        void applyPromo(promoInput, cycle)
                      }
                    }}
                    placeholder="Promo code"
                    error={promoInvalid ? "This code isn't valid." : promoProblem ?? undefined}
                    trailing={
                      <BBButton
                        size="sm"
                        variant="ghost"
                        disabled={!promoInput.trim() || promoApplying}
                        onClick={() => void applyPromo(promoInput, cycle)}
                      >
                        {promoApplying ? 'Checking…' : 'Apply'}
                      </BBButton>
                    }
                  />
                  {promoAppliedCode && !promoInvalid && (
                    <p className="text-[11px] text-green-text mt-1.5">
                      "{promoAppliedCode}" applied — see the discounted plans below.
                    </p>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Plans grid — 4 marketed tiers (Starter · Basic · Pro · Teams),
              centered as a group (not stretched). Teams renders as a coming-soon
              card with no checkout CTA. */}
          <div className="flex flex-col items-center gap-4 p-7 bg-paper-2">
            {gate !== 'checking' && (
              <PurchaseGateNotice gate={gate} checking={accessChecking} onRetry={recheckPurchase} />
            )}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5 w-full max-w-[1120px]">
              {plans.map((p) => (
                <PlanCard
                  key={p.id}
                  plan={p}
                  cycle={cycle}
                  onSelect={handleSelect}
                  promoSchedule={promoQuotes[p.id]?.description_schedule}
                  action={pricingAction({
                    signedIn: isLoggedIn,
                    sub: heldSubscription,
                    trialClosed,
                    plan: p,
                    cycle,
                    promo: !!promoCodeFor(p.id),
                    free: costsNothing(p),
                  })}
                  gate={gate}
                />
              ))}
            </div>
          </div>

          {/* Trust strip */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-5 px-9 py-[18px] border-t border-line bg-paper">
            {trustPoints.map(([ico, title, sub], i) => (
              <div key={i} className="flex gap-2.5 items-start">
                <div className="w-6 h-6 shrink-0 rounded-md bg-amber-bg text-amber-deep flex items-center justify-center">
                  <Icon name={ico as 'shield' | 'cloud' | 'key'} size={12} />
                </div>
                <div>
                  <div className="text-[12.5px] font-semibold">{title}</div>
                  <div className="text-[11px] text-ink-3">{sub}</div>
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* FAQ section */}
        <div className="border border-line-2 rounded-xl shadow-1 bg-paper overflow-hidden">
          <div className="px-9 pt-7 pb-2">
            <h2 className="text-lg font-bold tracking-tight mb-1">
              Frequently asked questions
            </h2>
            <p className="text-[12.5px] text-ink-3">
              Can not find your answer? Write to us at{' '}
              <a
                href="mailto:support@beebeeb.io"
                className="text-amber-deep hover:underline font-medium"
              >
                support@beebeeb.io
              </a>
            </p>
          </div>
          <div className="px-9 pb-7 pt-2">
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-x-12">
              <div>
                {faqItems.slice(0, Math.ceil(faqItems.length / 2)).map((item, i) => (
                  <FaqEntry
                    key={i}
                    item={item}
                    open={openFaq === i}
                    onToggle={() => setOpenFaq(openFaq === i ? null : i)}
                  />
                ))}
              </div>
              <div>
                {faqItems.slice(Math.ceil(faqItems.length / 2)).map((item, i) => {
                  const idx = i + Math.ceil(faqItems.length / 2)
                  return (
                    <FaqEntry
                      key={idx}
                      item={item}
                      open={openFaq === idx}
                      onToggle={() => setOpenFaq(openFaq === idx ? null : idx)}
                    />
                  )
                })}
              </div>
            </div>
          </div>
        </div>

        {/* Bottom CTA */}
        <div className="text-center pb-4">
          <p className="text-[11.5px] text-ink-3">
            14-day free trial on Starter, Basic and Pro: 10 GB, without a card, and nothing is ever charged.
            Operated by Initlabs B.V., Wijchen, Netherlands.
          </p>
        </div>
      </div>
      {checkout && gate === 'open' && (
        <CheckoutDialog
          title={checkout.title}
          planId={checkout.plan.id}
          planName={checkout.plan.name}
          cycle={cycle}
          price={priceFor(checkout.plan)}
          subscription={heldSubscription}
          promoSchedule={promoQuotes[checkout.plan.id]?.description_schedule}
          onClose={() => setCheckout(null)}
          start={(startNow, dpaVersion) => buy(checkout.plan, startNow, dpaVersion)}
        />
      )}
    </div>
  )
}
