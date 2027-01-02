/**
 * Upgrade nudge modal — shown when the user hits 80% or 100% storage quota.
 *
 * Rules:
 *   - Triggers at used/quota >= 0.80
 *   - Auto-recommends the next plan tier (free → basic → pro → business)
 *   - The buy button asks the billing details first, with the amount and the day it is charged
 *   - "View all plans" navigates to the plans on /billing
 *   - Shown once per browser session (sessionStorage flag)
 *   - Top-of-drive banner at 100% is always visible (separate export)
 */

import { useState, useCallback } from 'react'
import { useNavigate } from 'react-router-dom'
import { ApiError, BBButton } from '@beebeeb/shared'
import { Icon } from '@beebeeb/shared'
import type { Subscription } from '@beebeeb/shared'
import { createCheckoutSession } from '../lib/api'
import { setPendingCheckout, makePreState } from '../lib/pending-checkout'
import { useDriveData } from '../lib/drive-data-context'
import {
  handleBillingResetTestMode,
  billingResetNavigationState,
  type BillingResetNavigationState,
} from '../lib/billing-reset'
import { useCanBuy } from '../hooks/use-can-buy'
import { useFocusTrap } from '../hooks/use-focus-trap'
import { firstChargeAhead, subscribedInTrial } from '../lib/first-charge'
import { formatEuros } from '../lib/billing/money'
import { PAID_CHECKOUT_PATH } from '../lib/account-state'
import { PAY_OPEN_AMOUNT_PATH } from '../lib/checkout-same-plan'
import { firstChargeAfterTrial, pricingAction } from '../lib/pricing-action'
import { CheckoutDialog } from './checkout-dialog'
import { holdsWebPlan, purchaseGate } from '../lib/can-buy'
import { formatDocumentDate, formatSize } from '../lib/format'
import { noCardTrialStatus } from '../lib/no-card-trial'
import { PurchaseGateNotice } from './billing/purchase-gate-notice'
import { planCanAddStorage } from '../lib/plan-pricing'
import { isCurrentPlanCycle, isReactivateFirstCode, isSamePlanActiveError, reactivateFirstMessage, samePlanConflictMessage } from '../lib/checkout-same-plan'
import {
  PLAN_META,
  UPGRADE_CHAIN,
} from '../lib/plan-constants'

// ── Plan metadata (imported from plan-constants.ts) ──────────────────────────

const PLAN_INFO = PLAN_META

// ── Helpers ──────────────────────────────────────────────────────────────────

const SESSION_KEY = 'beebeeb_upgrade_nudge_dismissed'

function storageLabel(gb: number): string {
  return gb >= 1000 ? `${gb / 1000} TB` : `${gb} GB`
}

function multiplierLabel(currentGB: number, nextGB: number): string {
  const x = Math.round(nextGB / currentGB)
  return x > 1 ? `${x}x the storage` : ''
}

// ── Nudge gate ────────────────────────────────────────────────────────────────

/**
 * Returns true if the upgrade nudge modal should be shown.
 * Checks quota threshold (>= 80%) and sessionStorage dismissal flag.
 */
export function shouldShowUpgradeNudge(usedBytes: number, quotaBytes: number): boolean {
  if (quotaBytes <= 0) return false
  if (usedBytes / quotaBytes < 0.8) return false
  try {
    if (sessionStorage.getItem(SESSION_KEY) === '1') return false
  } catch { /* ignore — private mode */ }
  return true
}

// ── Modal ─────────────────────────────────────────────────────────────────────

/** Narrow shape of `createCheckoutSession` this function actually calls — lets
 * `test/upgrade-nudge-checkout-intent-1469.test.ts` inject a stub directly as
 * a plain argument instead of `mock.module`-ing `../lib/api` (which is
 * process-global and process-wide-collides with every OTHER suite that mocks
 * that module — see `test/helpers/upload-share-mocks.ts`'s doc comment for
 * the exact hazard). */
type CreateCheckoutSessionFn = (params: {
  plan: string
  billing_cycle: string
  start_now?: boolean
  dpa_version?: string
}) => Promise<{ url: string; payment_id?: string }>

/**
 * Starts the "Upgrade now" checkout for the storage-quota nudge (task 1469).
 * Exported (not inlined in `handleUpgrade`) so it's directly unit-testable
 * without rendering the modal — `test/upgrade-nudge-checkout-intent-1469.test.ts`
 * injects a stub `checkout` fn and asserts `setPendingCheckout` persists the
 * intent BEFORE the caller's next statement (`window.location.href = url`)
 * runs. `subscription` is the live value the caller already holds (drive.tsx
 * passes `useDriveData().planDetails.subscription`, already fetched by
 * `DriveDataProvider` — no redundant fetch needed here).
 */
export async function startUpgradeCheckout(
  nextSlug: string,
  subscription: Subscription | null,
  checkout: CreateCheckoutSessionFn = createCheckoutSession,
  // The tick to start the plan right away was shown and set.
  startNow = false,
  // The version of the Data Processing Agreement a business ticked.
  dpaVersion?: string,
): Promise<{ url: string; payment_id?: string }> {
  const result = await checkout({
    plan: nextSlug,
    billing_cycle: 'yearly',
    ...(startNow ? { start_now: true } : {}),
    ...(dpaVersion ? { dpa_version: dpaVersion } : {}),
  })
  setPendingCheckout('plan', nextSlug, 'yearly', makePreState(subscription), result.payment_id)
  return result
}

/**
 * Task 1707 — honesty guard on the nudge's upgrade claim. The chain target
 * (`UPGRADE_CHAIN[currentPlan]`) is the next MARKETED tier, but the nudge
 * always checks out that target YEARLY; if the user's live subscription
 * snapshot is already exactly that plan+cycle (status='active'), the
 * "Upgrade to X" claim cannot happen — the server's same-plan re-purchase
 * guard would refuse it. Returns null in that case so the modal degrades to
 * the add-storage / no-claim state instead of advertising an upgrade the
 * server will bounce. Exported for the same helper-level test harness as
 * `startUpgradeCheckout` above.
 */
export function effectiveUpgradeTarget(
  currentPlan: string,
  subscription: Subscription | null,
): string | null {
  const chainSlug = UPGRADE_CHAIN[currentPlan] ?? null
  if (!chainSlug) return null
  if (isCurrentPlanCycle(subscription, chainSlug, 'yearly')) return null
  return chainSlug
}

/** A trial that turns into a paid plan by itself: its storage only grows with the first payment. */
function isCardTrial(sub: Subscription | null | undefined): boolean {
  return (sub?.status === 'trialing' && sub.trial_auto_converts === true) || subscribedInTrial(sub)
}

/** What `handleUpgrade`'s catch block should do with a failed checkout,
 * decided by `resolveUpgradeCheckoutFailure`. */
export interface UpgradeCheckoutFailure {
  /** '/billing' for every case that leaves the modal — null when the failure
   * should stay ON the modal (task 1707's same-plan 409: the inline
   * `checkoutError` IS the friendly copy the user needs, and navigating away
   * would discard it). */
  navigateTo: string | null
  /** Present only for the `billing_reset_test_mode` case — carried via
   * `navigate(navigateTo, { state: navigateState })` so the explanation
   * survives the redirect instead of being discarded with this component's
   * local state. */
  navigateState?: BillingResetNavigationState
  /** The inline `checkoutError` `handleUpgrade` should set before navigating
   * away. Omitted for the billing-reset case: the modal is about to unmount
   * on this navigation, so the local error state would never be seen — the
   * explanation instead travels via `navigateState` and billing.tsx shows it
   * as a toast after landing. For the same-plan 409 (navigateTo null) this is
   * the ONLY surface, so it is always set there. */
  localError?: string
}

/**
 * Task 1518 part C — extracted from `handleUpgrade`'s catch block so it's
 * directly unit-testable without rendering the modal (mirrors
 * `startUpgradeCheckout` above). Routes a `billing_reset_test_mode` 409
 * through the shared `handleBillingResetTestMode` (reloads plan state,
 * returns the real server message) and carries that message to `/billing`
 * via router state; any other error falls back to the pre-1518 behavior
 * (local inline error, plain navigate).
 *
 * Task 1707 addition: the same-plan re-purchase 409 (`already_subscribed`)
 * stays ON the modal — `refreshPlanDetails()` is called (the 409 means the
 * caller's snapshot had drifted from the server's truth) and the resolver
 * returns `navigateTo: null` + the friendly plan+cycle-specific copy as
 * `localError`, so `handleUpgrade` skips the navigation and the modal's
 * inline error shows it.
 */
export async function resolveUpgradeCheckoutFailure(
  err: unknown,
  options: { refreshPlanDetails: () => void; dispatchPlanChanged?: () => void },
): Promise<UpgradeCheckoutFailure> {
  const resetMessage = await handleBillingResetTestMode(err, options)
  if (resetMessage) {
    return { navigateTo: '/billing', navigateState: billingResetNavigationState(resetMessage) }
  }
  if (isSamePlanActiveError(err)) {
    options.refreshPlanDetails()
    return { navigateTo: null, localError: samePlanConflictMessage(err) }
  }
  // Every other 409 stays on the modal too, or the server's sentence would never be read.
  if (err instanceof ApiError && err.status === 409) {
    // A plan that was cancelled elsewhere: read it again, so the buttons fit.
    if (isReactivateFirstCode(err.code)) {
      options.refreshPlanDetails()
      return { navigateTo: null, localError: reactivateFirstMessage(err) }
    }
    return { navigateTo: null, localError: err.message }
  }
  return {
    navigateTo: '/billing',
    localError: err instanceof Error ? err.message : 'Could not start checkout',
  }
}

export interface UpgradeNudgeModalProps {
  usedBytes: number
  quotaBytes: number
  /** Plan slug from /api/v1/files/usage — e.g. "free", "basic" */
  currentPlan: string
  /** Current subscription (task 1469) — pre-checkout snapshot for the persisted intent. */
  subscription: Subscription | null
  onClose: () => void
}

export function UpgradeNudgeModal({
  usedBytes,
  quotaBytes,
  currentPlan,
  subscription,
  onClose,
}: UpgradeNudgeModalProps) {
  const navigate = useNavigate()
  const [buying, setBuying] = useState(false)
  const [checkoutError, setCheckoutError] = useState<string | null>(null)
  const { refreshPlanDetails, accountDocument } = useDriveData()
  // A first purchase needs the server's yes; a change to a plan paid here does not.
  const { access, checking, recheck } = useCanBuy()
  const gate = purchaseGate(
    access,
    holdsWebPlan(subscription, access, noCardTrialStatus(accountDocument) !== null),
  )
  const cardTrial = isCardTrial(subscription)
  const refused = !cardTrial && gate !== 'open' && gate !== 'checking'

  // Task 1707 — the chain target only when the upgrade can actually happen:
  // if the live subscription snapshot already IS the chain target on the
  // yearly cycle the nudge checks out, the upgrade claim is dropped (the
  // server's same-plan guard would refuse it) and the modal degrades to the
  // add-storage / no-claim state.
  const nextSlug = effectiveUpgradeTarget(currentPlan, subscription)
  const currentInfo = PLAN_INFO[currentPlan] ?? PLAN_INFO.free
  const nextInfo = nextSlug ? PLAN_INFO[nextSlug] : null
  // During a trial the server sells no extra storage.
  const canAddAddonStorage = planCanAddStorage(currentPlan) && !cardTrial && subscription?.status !== 'trialing'
  // The same answer the pricing page uses, so the button says what it does. This prompt starts no trial.
  const action = nextSlug && nextInfo
    ? pricingAction({
        signedIn: true,
        sub: subscription,
        trialClosed: true,
        plan: { id: nextSlug, name: nextInfo.label },
        cycle: 'yearly',
        promo: false,
        free: nextInfo.priceYearly === 0,
      })
    : null
  const trialEnd = firstChargeAfterTrial(subscription) ?? firstChargeAhead(subscription)

  const pctUsed = quotaBytes > 0 ? Math.min(100, Math.round((usedBytes / quotaBytes) * 100)) : 0

  const dismiss = useCallback(() => {
    try { sessionStorage.setItem(SESSION_KEY, '1') } catch { /* ignore */ }
    onClose()
  }, [onClose])
  const focusTrapRef = useFocusTrap<HTMLDivElement>(!buying, dismiss)

  const handleUpgrade = () => {
    if (!action || gate !== 'open') return
    setCheckoutError(null)
    if (action.kind === 'checkout') {
      setBuying(true)
      return
    }
    dismiss()
    navigate(action.kind === 'pay_open' ? PAY_OPEN_AMOUNT_PATH : PAID_CHECKOUT_PATH)
  }

  const startPayment = async (startNow: boolean, dpaVersion?: string) => {
    if (!nextSlug) return
    try {
      const { url } = await startUpgradeCheckout(nextSlug, subscription, undefined, startNow, dpaVersion)
      window.location.href = url
    } catch (err) {
      const failure = await resolveUpgradeCheckoutFailure(err, { refreshPlanDetails })
      if (failure.navigateTo && failure.navigateState) {
        navigate(failure.navigateTo, { state: failure.navigateState })
        return
      }
      // Task 1707 — a refusal (409): back to the prompt, which shows the server's sentence.
      if (failure.navigateTo === null) {
        setCheckoutError(failure.localError ?? null)
        setBuying(false)
        return
      }
      // Anything else is shown under the billing details, where they can try again.
      throw err
    }
  }

  // Extra storage and the plans both live in the change-plan view.
  const handleViewPlans = useCallback(() => {
    dismiss()
    navigate(refused || cardTrial ? '/billing' : PAID_CHECKOUT_PATH)
  }, [dismiss, navigate, refused, cardTrial])

  // For plans that can add storage (pro/business), show add-storage option
  // even if there is no next plan tier.
  if (!cardTrial && !nextInfo && !canAddAddonStorage) return null

  const title = refused || cardTrial
    ? pctUsed >= 100 ? 'Your storage is full' : 'Your storage is almost full'
    : action ? action.label : 'Add more storage'
  const mult = nextInfo ? multiplierLabel(currentInfo.storageGB, nextInfo.storageGB) : ''

  if (buying && action && nextSlug && nextInfo) {
    return (
      <CheckoutDialog
        title={action.label}
        planId={nextSlug}
        planName={nextInfo.label}
        cycle="yearly"
        price={nextInfo.priceYearly}
        subscription={subscription}
        onClose={() => setBuying(false)}
        start={startPayment}
      />
    )
  }

  return (
    <>
      {/* Backdrop */}
      <div
        className="fixed inset-0 z-50 bg-ink/30 backdrop-blur-[2px]"
        onClick={dismiss}
        aria-hidden="true"
      />

      {/* Dialog */}
      <div
        ref={focusTrapRef}
        className="fixed inset-0 z-50 flex items-center justify-center p-4 pointer-events-none"
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <div className="pointer-events-auto w-full max-w-[460px] bg-paper border border-line-2 rounded-xl shadow-3 overflow-hidden">

          {/* Header */}
          <div className="flex items-start justify-between px-5 pt-5 pb-3">
            <div className="pr-2">
              <p className="text-[12.5px] text-ink-3 mb-1 leading-snug">
                You've used{' '}
                <span className="font-semibold text-ink">{pctUsed}%</span>
                {' '}of your{' '}
                <span className="font-semibold text-ink">{formatSize(quotaBytes)}</span>
                {' '}{currentInfo.label} storage
              </p>
              <h2 className="text-[17px] font-bold text-ink">
                {title}
              </h2>
            </div>
            <button
              onClick={dismiss}
              className="text-ink-4 hover:text-ink transition-colors p-0.5 mt-0.5 shrink-0"
              aria-label="Dismiss"
            >
              <Icon name="x" size={14} />
            </button>
          </div>

          {/* Plan callout — show next plan tier or add-storage option */}
          {refused ? (
            <div className="mx-5 mb-4">
              <PurchaseGateNotice
                gate={gate}
                checking={checking}
                onRetry={() => {
                  recheck()
                  refreshPlanDetails()
                }}
              />
            </div>
          ) : cardTrial ? (
            <p className="mx-5 mb-4 text-[13px] text-ink-2 leading-relaxed">
              A trial holds up to {formatSize(quotaBytes)}. Your full plan storage starts with your first payment
              {trialEnd ? ` on ${formatDocumentDate(trialEnd)}` : ''}.
            </p>
          ) : nextInfo ? (
            <div className="mx-5 mb-4 rounded-lg bg-amber-bg border border-amber/30 px-4 py-3.5">
              <div className="flex items-start justify-between gap-4">
                <div>
                  <div className="text-[15px] font-bold text-ink">{nextInfo.label}</div>
                  <div className="text-[13px] text-ink-2 mt-0.5">
                    {storageLabel(nextInfo.storageGB)} storage
                    {mult && (
                      <span className="ml-1.5 text-[11px] font-semibold text-amber-deep">
                        — {mult}
                      </span>
                    )}
                  </div>
                  <div className="text-[12px] text-ink-3 mt-1.5">
                    {trialEnd
                      ? `Your full storage starts with your first payment on ${formatDocumentDate(trialEnd)}.`
                      : 'Same encryption. Same EU hosting.'}
                  </div>
                </div>
                <div className="text-right shrink-0">
                  <div className="font-mono text-[18px] font-bold text-ink leading-none">
                    {nextInfo.priceYearly === 0 ? 'Free' : formatEuros(nextInfo.priceYearly)}
                    {nextInfo.priceYearly > 0 && (
                      <span className="text-[12px] font-normal text-ink-3"> / year</span>
                    )}
                  </div>
                  {nextInfo.priceMonthly > 0 && (
                    <div className="font-mono text-[10.5px] text-ink-3 mt-1">
                      or {formatEuros(nextInfo.priceMonthly)} / month in all plans
                    </div>
                  )}
                </div>
              </div>
            </div>
          ) : canAddAddonStorage ? (
            <div className="mx-5 mb-4 rounded-lg bg-amber-bg border border-amber/30 px-4 py-3.5">
              <div className="text-[15px] font-bold text-ink">Add more storage</div>
              <div className="text-[13px] text-ink-2 mt-0.5">
                Expand your {currentInfo.label} plan up to 99 TB.
              </div>
              <div className="text-[12px] text-ink-3 mt-1.5">
                Same encryption. Same EU hosting.
              </div>
            </div>
          ) : null}

          {/* Error */}
          {checkoutError && (
            <p className="px-5 pb-3 text-[12px] text-red-text">{checkoutError}</p>
          )}

          {/* Actions */}
          <div className="flex items-center gap-2.5 px-5 pb-5">
            {refused || cardTrial ? null : nextInfo ? (
              <BBButton
                variant="amber"
                size="lg"
                className="flex-1 justify-center"
                onClick={handleUpgrade}
                disabled={gate !== 'open'}
              >
                {action?.label}
              </BBButton>
            ) : canAddAddonStorage ? (
              <BBButton
                variant="amber"
                size="lg"
                className="flex-1 justify-center"
                onClick={handleViewPlans}
              >
                Add storage
              </BBButton>
            ) : null}
            <BBButton variant="ghost" size="lg" onClick={handleViewPlans}>
              {refused || cardTrial ? 'Plan and billing' : canAddAddonStorage && !nextInfo ? 'View plans' : 'View all plans'}
            </BBButton>
          </div>
        </div>
      </div>
    </>
  )
}

// ── Storage-full banner ───────────────────────────────────────────────────────

export interface StorageFullBannerProps {
  currentPlan: string
  onUpgrade: () => void
  /**
   * Task 1707 — the live subscription snapshot when the caller has one
   * (drive.tsx passes `useDriveData().planDetails.subscription`). When it is
   * already the chain target on the yearly cycle the nudge checks out, the
   * "Upgrade to X" link would advertise a purchase the server's same-plan
   * guard refuses — it degrades to the plain "View plans" link instead.
   */
  subscription?: Subscription | null
}

/**
 * Persistent full-width amber banner shown when storage is at 100%.
 * Shown regardless of the session dismissal flag (always visible when full).
 */
export function StorageFullBanner({ currentPlan, onUpgrade, subscription = null }: StorageFullBannerProps) {
  const navigate = useNavigate()
  // Task 1707 — same honesty guard as the modal's `effectiveUpgradeTarget`:
  // drop the upgrade claim when the user already holds the target plan+cycle.
  const nextSlug = effectiveUpgradeTarget(currentPlan, subscription)
  const nextInfo = nextSlug ? PLAN_INFO[nextSlug] : null
  const cardTrial = isCardTrial(subscription)
  const canAddAddon = planCanAddStorage(currentPlan) && !cardTrial && subscription?.status !== 'trialing'

  return (
    <div
      className="px-5 py-2.5 border-b border-amber/40 bg-amber [--color-amber-deep:var(--color-on-amber)] flex items-center gap-3"
      role="alert"
    >
      <Icon name="upload" size={13} className="text-on-amber shrink-0" />
      <span className="text-[13px] font-medium text-on-amber flex-1">
        Storage full — uploads are paused.
      </span>
      {cardTrial ? (
        <button
          onClick={() => navigate('/billing')}
          className="shrink-0 text-[12.5px] font-semibold text-on-amber underline underline-offset-2 hover:opacity-80 transition-opacity"
        >
          Plan and billing
        </button>
      ) : canAddAddon ? (
        <button
          onClick={() => navigate(PAID_CHECKOUT_PATH)}
          className="shrink-0 text-[12.5px] font-semibold text-on-amber underline underline-offset-2 hover:opacity-80 transition-opacity"
        >
          Add storage
        </button>
      ) : nextInfo ? (
        <button
          onClick={onUpgrade}
          className="shrink-0 text-[12.5px] font-semibold text-on-amber underline underline-offset-2 hover:opacity-80 transition-opacity"
        >
          Upgrade to {nextInfo.label}
        </button>
      ) : (
        <button
          onClick={() => navigate('/billing')}
          className="shrink-0 text-[12.5px] font-semibold text-on-amber underline underline-offset-2 hover:opacity-80 transition-opacity"
        >
          View plans
        </button>
      )}
    </div>
  )
}
