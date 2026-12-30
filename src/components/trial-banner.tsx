/**
 * Free-trial status banner (task 0905, UNIT C — Pattern B: no card during trial).
 *
 * Shown at the top of authenticated pages whenever the user's subscription is in
 * the `trialing` state. It computes "N days left in your free trial" from
 * `trial_ends_at` and offers an "Add payment method" CTA that converts the trial
 * to a paid subscription.
 *
 * Convert flow REUSES the 0865 checkout redirect + poll-confirmed return machine:
 * `convertTrial()` returns the Mollie hosted-checkout `{url, payment_id}`; we
 * stamp the precise `bb_pending_checkout` shape (task 1064 / D6, `payment_id`
 * added task 0957 — see `../lib/pending-checkout.ts`'s `persistTrialConvertIntent`)
 * with a real pre-checkout snapshot of the still-trialing subscription, so
 * billing.tsx's reconcile-on-load compares against the ACTUAL pre-convert state
 * (status: 'trialing') and confirms via the precise trial→active transition
 * clause, instead of falling through to the legacy record's empty `pre` and the
 * weaker delta-compare heuristic — and can reach the direct
 * `GET /payment/{id}/status` check via the carried `payment_id`. Then
 * `window.location.href = url`. The two typed 409s are surfaced and routed:
 *   - `trial_not_active`         → trial lapsed; send to the normal plan picker.
 *   - `trial_already_subscribed` → already converted; send to billing management.
 *
 * A lapsed trial (status back to free) renders NOTHING here — the normal Free
 * plan + upgrade path takes over, so a lapsed user never sees a stale banner.
 *
 * Task 1037 — a trial started WITH a payment mandate (`trial_auto_converts:
 * true`) already has a Mollie subscription that charges at `trial_ends_at`, so
 * there is nothing to convert: the banner states the end date and the amount
 * that will be charged automatically, and links to billing (where the trial
 * can be cancelled). Legacy no-card trials (`trial_auto_converts` false/absent)
 * keep the "Add payment method" convert CTA below.
 *
 * Brand: amber only on the primary "Add payment method" CTA; the day count is
 * mono (it reads like data); honest copy, no emojis.
 */

import { useEffect, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { Icon, type Plan } from '@beebeeb/shared'
import { useDriveData } from '../lib/drive-data-context'
import { useToast } from './toast'
import { convertTrial, ApiError, type Subscription } from '../lib/api'
import { useCanBuy } from '../hooks/use-can-buy'
import { holdsWebPlan, purchaseGate } from '../lib/can-buy'
import { persistTrialConvertIntent } from '../lib/pending-checkout'
import { trialAutoConvertCopy, trialRenewalAmount } from '../lib/trial-checkout'
import { userFriendlyError } from '../lib/user-friendly-error'
import { subscribedInTrial } from '../lib/first-charge'
import { noCardTrialStatus, trialBillingRefusalCopy } from '../lib/no-card-trial'
import { PAID_CHECKOUT_PATH } from '../lib/account-state'
import { PLAN_META } from '../lib/plan-constants'
import { isTrialCapped } from '../lib/trial-limits-copy'
import { CheckoutDialog } from './checkout-dialog'
import { NoCardTrialStatusCard } from './no-card-trial'
import {
  confirmPaymentBy,
  chargesAutomatically,
  confirmPaymentBannerCopy,
  CONFIRM_PAYMENT_CTA,
  CONFIRM_PAYMENT_TRIAL_PATH,
} from '../lib/confirm-payment'

/** Whole days remaining until an RFC3339 instant (ceil; never negative). */
function daysLeft(iso: string): number {
  const diffMs = new Date(iso).getTime() - Date.now()
  return diffMs > 0 ? Math.ceil(diffMs / (1000 * 60 * 60 * 24)) : 0
}

export function TrialBanner() {
  const { planDetails, accountDocument, usage } = useDriveData()

  const sub = planDetails.subscription

  // Task 1757 — a trial without a card. The onboarding document says so; the legacy
  // banner below would offer "Add payment method", which the server now refuses for
  // this kind of trial (409 trial_convert_unavailable): it converts by subscribing.
  const noCard = noCardTrialStatus(accountDocument, Date.now(), undefined, usage?.used_bytes)
  if (noCard) {
    return <NoCardTrialStatusCard status={noCard} canSubscribe={accountDocument?.purchase?.ctaAllowed === true} variant="banner" />
  }

  // Only show for an ACTIVE trial with a future end date. A lapsed trial has
  // status back to a non-trialing value (free/cancelled), so this is also the
  // guard against a stale banner. Somebody who subscribed during the trial is 'active'; their first
  // charge still lies ahead.
  const subscribed = subscribedInTrial(sub)
  if (!sub || (sub.status !== 'trialing' && !subscribed) || !sub.trial_ends_at) return null
  const remaining = daysLeft(sub.trial_ends_at)
  if (remaining <= 0) return null

  // Task 2106 — the bank asked the customer to confirm the first payment (3-D Secure):
  // the trial is held and does NOT charge by itself, although `trial_auto_converts` is
  // still true. Never say "charged automatically" here; send them to billing, which
  // starts the hosted checkout.
  const heldUntil = confirmPaymentBy(sub)
  if (heldUntil) {
    return (
      <div
        role="status"
        data-testid="trial-banner-confirm"
        className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2.5 bg-paper-2 border-b border-line text-[12.5px] text-ink"
      >
        <Icon name="clock" size={12} className="text-amber-deep shrink-0" />
        <span className="flex-1 min-w-[16rem] text-ink-2">{confirmPaymentBannerCopy(heldUntil)}</span>
        <Link
          to={CONFIRM_PAYMENT_TRIAL_PATH}
          data-testid="trial-banner-confirm-cta"
          className="shrink-0 px-2.5 py-1 rounded-lg bg-amber text-on-amber text-[12px] font-medium hover:brightness-95 active:brightness-90 transition-all"
        >
          {CONFIRM_PAYMENT_CTA}
        </Link>
      </div>
    )
  }

  // Task 1037 — mandate already captured: it converts on its own.
  if (chargesAutomatically(sub) || subscribed) {
    const amount = trialRenewalAmount(sub, planDetails.plan)
    const cycle = sub.billing_cycle === 'yearly' ? 'yearly' : 'monthly'
    return (
      <div
        role="status"
        data-testid="trial-banner-auto"
        className="flex items-center gap-3 px-4 py-2.5 bg-paper-2 border-b border-line text-[12.5px] text-ink"
      >
        <Icon name="clock" size={12} className="text-amber-deep shrink-0" />
        <span className="flex-1 text-ink-2">
          {amount != null
            ? trialAutoConvertCopy(sub.trial_ends_at, amount, cycle)
            : `Trial — ends ${new Date(sub.trial_ends_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}. Then charged automatically.`}{' '}
          <span className="text-ink-3">
            <span className="font-mono">{remaining}</span> {remaining === 1 ? 'day' : 'days'} left.
          </span>
        </span>
        <Link
          to="/billing"
          className="shrink-0 text-[12px] text-ink-3 hover:text-ink underline underline-offset-2 transition-colors"
        >
          Manage
        </Link>
      </div>
    )
  }

  return <ConvertTrialBanner sub={sub} remaining={remaining} plan={planDetails.plan} />
}

/** A trial that does not charge by itself. Its button starts a purchase, so it asks the server first. */
function ConvertTrialBanner({ sub, remaining, plan }: { sub: Subscription; remaining: number; plan: Plan | null }) {
  const { showToast } = useToast()
  const navigate = useNavigate()
  const [converting, setConverting] = useState(false)
  const [open, setOpen] = useState(false)

  // The browser can bring this page back as it was when the payment page is left with Back.
  useEffect(() => {
    const back = (e: PageTransitionEvent) => {
      if (e.persisted) setConverting(false)
    }
    window.addEventListener('pageshow', back)
    return () => window.removeEventListener('pageshow', back)
  }, [])

  const { access } = useCanBuy()
  const gate = purchaseGate(access, holdsWebPlan(sub, access))

  // Honest, urgency-aware copy near expiry.
  const nearExpiry = remaining <= 2
  const planLabel = sub.plan ? sub.plan.charAt(0).toUpperCase() + sub.plan.slice(1) : 'your plan'

  // The subscription's own plan and cycle, priced like the pricing page: the API plan row,
  // with the plan table as fallback.
  const cycle: 'monthly' | 'yearly' = sub.billing_cycle === 'yearly' ? 'yearly' : 'monthly'
  const fromApi = plan && plan.id === sub.plan ? plan : null
  const known = PLAN_META[sub.plan]
  const price = cycle === 'yearly'
    ? fromApi?.price_yearly_eur ?? known?.priceYearly ?? 0
    : fromApi?.price_eur ?? known?.priceMonthly ?? 0
  const planName = fromApi?.name ?? known?.label ?? planLabel

  /** A plan that costs nothing now goes straight on; anything else asks for billing details first. */
  function openConvert() {
    if (gate !== 'open' || converting) return
    // A trial without a card is refused by the server (409): ask it at once, never after a filled-in form.
    if (price <= 0 || isTrialCapped(sub)) {
      // No dialog to show an error under: report it the way this button always did.
      handleConvert().catch((err: unknown) => {
        showToast({
          icon: 'x',
          title: 'Could not add a payment method',
          description: userFriendlyError(err),
          danger: true,
        })
      })
      return
    }
    setOpen(true)
  }

  async function handleConvert() {
    if (converting || gate !== 'open') return
    setConverting(true)
    try {
      const res = await convertTrial()
      // Task 1702 — a €0 plan's conversion is a direct activation: no Mollie
      // checkout, nothing to poll or reconcile.
      if (res.activated) {
        showToast({
          icon: 'check',
          title: 'Your plan is activated',
          description: 'This plan is free right now — nothing was charged.',
        })
        window.dispatchEvent(new Event('beebeeb:plan-changed'))
        navigate('/billing')
        setOpen(false)
        setConverting(false)
        return
      }
      // Mirror the 0865 redirect plumbing: stamp the SAME precise pending-
      // checkout shape billing.tsx itself writes before a checkout redirect
      // (task 1064 / D6) — `kind: 'plan'` + a real `pre` snapshot of the
      // still-trialing subscription, AND `payment_id` (task 0957) — via the
      // shared `persistTrialConvertIntent` helper so this call site cannot
      // drift from billing.tsx's own trial-convert caller again (PR #53
      // review: this used to omit payment_id, losing the direct
      // `GET /payment/{id}/status` reconciliation path for banner-started
      // conversions).
      persistTrialConvertIntent(sub, res.payment_id)
      window.location.href = res.url
    } catch (err) {
      // Surface the typed 409s and route the user to the right place.
      if (err instanceof ApiError) {
        if (err.code === 'trial_convert_unavailable') {
          // A trial without a card has nothing to convert: subscribe at checkout.
          showToast({
            icon: 'clock',
            title: 'Subscribe to keep your plan',
            description: trialBillingRefusalCopy(err) ?? 'Choose a plan and pay at checkout.',
          })
          navigate(PAID_CHECKOUT_PATH)
          setOpen(false)
          setConverting(false)
          return
        }
        if (err.code === 'trial_not_active') {
          showToast({
            icon: 'clock',
            title: 'Your trial has ended',
            description: 'Choose a plan to keep your extra storage.',
          })
          window.dispatchEvent(new Event('beebeeb:plan-changed'))
          navigate('/billing')
          setOpen(false)
          setConverting(false)
          return
        }
        if (err.code === 'trial_already_subscribed') {
          showToast({
            icon: 'check',
            title: 'You are already subscribed',
            description: 'Manage your plan from billing.',
          })
          window.dispatchEvent(new Event('beebeeb:plan-changed'))
          navigate('/billing')
          setOpen(false)
          setConverting(false)
          return
        }
      }
      // Shown under the billing-details form (BillingInfoStep) via userFriendlyError.
      setConverting(false)
      throw err
    }
  }

  // Apple renews this plan: a payment method here would do nothing.
  if (access.kind === 'apple') return null

  return (
    <>
      <div
        role="status"
        aria-live="polite"
        className="flex items-center gap-3 px-4 py-2.5 bg-amber-bg border-b border-amber/30 text-[12.5px] text-ink"
      >
        <Icon name="shield" size={12} className="text-amber-deep shrink-0" />

        <span className="flex-1 text-ink-2">
          {nearExpiry ? (
            <>
              Your trial ends in{' '}
              <span className="font-mono font-semibold text-ink">
                {remaining} {remaining === 1 ? 'day' : 'days'}
              </span>
              {gate === 'open' ? ` — add a payment method to keep ${planLabel}.` : '.'}
            </>
          ) : (
            <>
              <span className="font-mono font-semibold text-ink">{remaining} days</span>{' '}
              left in your free trial. No card required — cancel anytime, you keep your files.
            </>
          )}
        </span>

        {gate === 'open' && (
          <button
            type="button"
            onClick={openConvert}
            disabled={converting}
            className="shrink-0 px-2.5 py-1 rounded-lg bg-amber text-on-amber text-[12px] font-medium disabled:opacity-50 hover:brightness-95 active:brightness-90 transition-all cursor-pointer"
          >
            {converting ? 'Redirecting…' : 'Add payment method'}
          </button>
        )}

        <Link
          to="/billing"
          className="shrink-0 text-[12px] text-ink-3 hover:text-ink underline underline-offset-2 transition-colors"
        >
          Details
        </Link>
      </div>

      {open && gate === 'open' && (
        <CheckoutDialog
          title="Add a payment method"
          planId={sub.plan}
          planName={planName}
          cycle={cycle}
          price={price}
          subscription={sub}
          addsPaymentMethod
          onClose={() => setOpen(false)}
          start={handleConvert}
        />
      )}
    </>
  )
}
