/**
 * The billing page's actions: every upgrade, cancel, pause, pay, storage add-on, and invoice-preference handler.
 *
 * Handlers and server calls for the billing page (task W run 5).
 *
 * Every function here used to live in the page component; they take their data
 * from `useBillingData` through the `BillingData` object and own only the
 * action-in-flight state (pay-now, the upgrade dialogs, the post-redirect
 * return banners). Behaviour and call order are unchanged.
 *
 * Must not: render, or redefine the state and math the data hook owns.
 */

import { useEffect, useState } from 'react'
import {
  cancelDowngrade,
  updatePaymentMethod,
  switchBillingCycle,
  cancelSubscription,
  reactivateSubscription,
  pauseSubscription,
  resumeSubscription,
  exportBillingTransactions,
  convertTrial,
  createCheckoutSession,
  ApiError,
} from '../../lib/api'
import { purchaseGateLine } from '../../lib/can-buy'
import {
  isPaymentOverdueError,
  isReactivateFirstError,
  paymentOverdueMessage,
  reactivateFirstMessage,
} from '../../lib/checkout-same-plan'
import { mustReactivateFirst } from '../../lib/pricing-action'
import { trialBillingRefusalCopy } from '../../lib/no-card-trial'
import { isTrialCapped } from '../../lib/trial-limits-copy'
import { userFriendlyError } from '../../lib/user-friendly-error'
import { ANSWER_LOST_TOAST, answerLost } from './lost-answer'
import { handleBillingResetTestMode } from '../../lib/billing-reset'
import {
  switchesDuringTrial,
  trialCancelledSwitchNote,
  trialCycleSwitchToastFor,
} from '../../lib/cycle-switch-copy'
import {
  type PendingCheckout,
  makePreState,
  setPendingCheckout,
  clearPendingCheckout,
  resolveResumeAction,
  isReactivation,
} from '../../lib/pending-checkout'
import { cancelOutcome } from '../../lib/first-charge'
import { isTrialEligible } from '../../lib/trial-eligibility'
import { choosePlanPath } from '../../lib/trial-checkout'
import {
  formatDate,
  planMeta,
} from './upgrade-plans'
import type { BillingData } from './use-billing-data'
import { usePayNowFlow } from './use-pay-now-flow'
import { usePayOverdueFlow } from './use-pay-overdue-flow'
import { useStorageAddons } from './use-storage-addons'

export function useBillingActions(data: BillingData) {
  const {
    showToast,
    navigate,
    setView,
    refreshPlanDetails,
    sub,
    plans,
    setUpgradeOpen,
    setUpgradePlan,
    setUpgradeCycle,
    setPortalLoading,
    setCancelStep,
    setCancelConfirm,
    setCycleSwitchConfirm,
    setCancelLoading,
    setReactivateLoading,
    setPauseLoading,
    setResumeLoading,
    setCycleSwitchLoading,
    setResumeCheckoutLoading,
    setConvertLoading,
    setPendingCheckoutState,
    setDowngradeTarget,
    setCancellingDowngrade,
    meta,
    saveInvoicePref,
    setSavingInvoicePrefs,
    setExportingTransactions,
    loadData,
    effectivePlan,
    hasUsedTrial,
    targetCycleTotalLabel,
    trialDateLabel,
    billedByApple,
    purchase,
    cycleSwitch,
  } = data

  /** The billing-details dialog for "Add payment method" during a free period. */
  const [convertOpen, setConvertOpen] = useState(false)

  // The browser can bring this page back as it was when the payment page is left with Back.
  useEffect(() => {
    const back = (e: PageTransitionEvent) => {
      if (e.persisted) setConvertLoading(false)
    }
    window.addEventListener('pageshow', back)
    return () => window.removeEventListener('pageshow', back)
  }, [setConvertLoading])

  const {
    payNowState,
    payNowReturn,
    setPayNowReturn,
    payNowReconcileCancelRef,
    reconcilePayNow,
    onPayNowSettled,
    pollPayNow,
    handlePayNow,
  } = usePayNowFlow(data)

  /** False, with the plain line, when the web may not sell to this account right now. */
  function mayBuy(): boolean {
    const line = purchaseGateLine(purchase)
    if (line === null) return true
    showToast({ icon: 'info', title: 'Not possible right now', description: line })
    return false
  }

  /**
   * An unfinished checkout that goes on as a reactivation: the cancelled plan is bought again, or it
   * still has paid time and the server sells the other cycle or a lower plan only once it is back.
   */
  function resumeReactivates(pending: PendingCheckout): boolean {
    if (sub?.status !== 'cancelling' || pending.kind !== 'plan') return false
    return isReactivation(pending) || mustReactivateFirst(sub, pending.plan, pending.cycle)
  }

  /** Whether "Continue" on an unfinished checkout can work: a reactivation is no first purchase. */
  function canResumeCheckout(pending: PendingCheckout): boolean {
    return resumeReactivates(pending) ? !billedByApple : purchase === 'open'
  }

  /** `cycle`: the one the person already picked; the dialog starts on yearly without it. */
  function openUpgrade(plan: string, cycle: 'monthly' | 'yearly' | null = null) {
    if (!mayBuy()) return
    setUpgradePlan(plan)
    setUpgradeCycle(cycle)
    setUpgradeOpen(true)
  }

  // Open the downgrade/switch dialog for a lower-tier target (task 1056). The
  // comparison table's marketed slugs never include `free`, so every target here
  // is a real plan change (the /cancel path to free is reached elsewhere).
  function openDowngrade(plan: string) {
    setDowngradeTarget(plan)
  }

  /** A payment is being processed or its page is still open, so this has to wait: the server's sentence, and nothing went wrong. */
  function showedPaymentPending(err: unknown): boolean {
    if (!(err instanceof ApiError) || err.code !== 'payment_pending') return false
    showToast({ icon: 'clock', title: 'A payment is not finished yet', description: err.message })
    return true
  }

  /** Take a waiting lower plan back; nothing is charged. */
  async function handleKeepPlan() {
    setCancellingDowngrade(true)
    try {
      await cancelDowngrade()
      showToast({ icon: 'check', title: `Staying on ${meta.label}` })
      window.dispatchEvent(new Event('beebeeb:plan-changed'))
      await loadData()
    } catch (err) {
      if (answerLost(err)) {
        showToast(ANSWER_LOST_TOAST)
        window.dispatchEvent(new Event('beebeeb:plan-changed'))
        await loadData()
        return
      }
      if (showedPaymentPending(err)) return
      showToast({
        icon: 'x',
        title: 'Could not keep your plan',
        description: userFriendlyError(err),
        danger: true,
      })
    } finally {
      setCancellingDowngrade(false)
    }
  }

  // Comparison-table "Upgrade" entry point for a Free-plan user (task 1064,
  // D5). Previously EVERY tier's Upgrade CTA — and the separate "Start 14-day
  // free trial" button above — always started a PRO trial, regardless of which
  // tier's card the user actually clicked; the comparison table's own "14-day
  // free trial" row implies Starter/Basic/Pro all trial (only Teams, the
  // `comingSoon` tier, has no trial). So: an eligible Free user (not already
  // trialing, hasn't used their trial — task 1517: checked via `hasUsedTrial`,
  // the server-truth `has_used_trial` combined with any same-session 409)
  // clicking a trial-capable tier starts a trial for THAT tier; Teams (or any
  // non-trial-eligible/`comingSoon` plan, or an account that already used its
  // trial) falls through to normal checkout instead of ever attempting
  // `startTrial()`.
  function handleUpgradeOrTrial(plan: string) {
    const eligibleForTrial = isTrialEligible({
      effectivePlan,
      subStatus: sub?.status,
      hasUsedTrial,
      targetComingSoon: planMeta[plan]?.comingSoon,
    })
    if (eligibleForTrial) {
      void handleStartTrial(plan)
      return
    }
    openUpgrade(plan)
  }

  async function handleCancelSubscription() {
    // What was cancelled, before the reload below changes it.
    const outcome = cancelOutcome(sub)
    const wasTrial = outcome === 'trial'
    const paidUntil = sub?.current_period_end ?? null
    setCancelLoading(true)
    setCancelConfirm(false)
    try {
      await cancelSubscription()
      showToast({
        icon: 'check',
        title: wasTrial ? 'Trial cancelled' : 'Plan cancelled',
        description: wasTrial
          ? 'Nothing will be charged. Uploads and new shares are paused; you can still view and download.'
          : outcome !== 'at_period_end'
            ? 'Your plan has ended. You can still view and download your files.'
            : `Your plan stays active until ${paidUntil ? formatDate(paidUntil) : 'the end of the period you paid for'}.`,
      })
      window.dispatchEvent(new Event('beebeeb:plan-changed'))
      await loadData()
    } catch (err) {
      if (answerLost(err)) {
        showToast(ANSWER_LOST_TOAST)
        window.dispatchEvent(new Event('beebeeb:plan-changed'))
        await loadData()
        return
      }
      if (showedPaymentPending(err)) return
      if (err instanceof ApiError && err.status === 404) {
        // Cancelled already, here or on another device: the page is out of date.
        showToast({ icon: 'info', title: 'There is no running plan to cancel' })
        window.dispatchEvent(new Event('beebeeb:plan-changed'))
        await loadData()
        return
      }
      showToast({
        icon: 'x',
        // Task 1757: a trial without a card has no subscription (409 no_subscription_to_cancel):
        // say so plainly rather than "could not cancel".
        title: err instanceof ApiError && err.code === 'no_subscription_to_cancel' ? 'Nothing to cancel' : 'Could not cancel plan',
        description: trialBillingRefusalCopy(err) ?? userFriendlyError(err),
        danger: true,
      })
    } finally {
      setCancelLoading(false)
    }
  }

  // Entry point for the cancel flow: pause (only when the active billing
  // provider supports pause/resume, task 0924) → confirm. Under Mollie
  // (`pause_supported === false`) there is no native pause, so we go straight
  // to confirm.
  const pauseSupported = sub?.pause_supported ?? false
  function startCancelFlow() {
    setCancelStep(pauseSupported ? 'pause' : 'confirm')
  }

  async function handlePauseSubscription(days: 30 | 60 | 90) {
    setPauseLoading(days)
    try {
      const result = await pauseSubscription(days)
      setCancelStep('idle')
      showToast({
        icon: 'check',
        title: `Plan paused for ${days} days`,
        description: `Billing resumes on ${formatDate(result.pause_until)}. Your data stays accessible.`,
      })
      window.dispatchEvent(new Event('beebeeb:plan-changed'))
      await loadData()
    } catch (err) {
      if (answerLost(err)) {
        showToast(ANSWER_LOST_TOAST)
        window.dispatchEvent(new Event('beebeeb:plan-changed'))
        await loadData()
        return
      }
      showToast({
        icon: 'x',
        title: 'Could not pause plan',
        description: userFriendlyError(err),
        danger: true,
      })
    } finally {
      setPauseLoading(null)
    }
  }

  async function handleResumeSubscription() {
    setResumeLoading(true)
    try {
      await resumeSubscription()
      showToast({ icon: 'check', title: 'Plan resumed', description: 'Billing has restarted.' })
      window.dispatchEvent(new Event('beebeeb:plan-changed'))
      await loadData()
    } catch (err) {
      if (answerLost(err)) {
        showToast(ANSWER_LOST_TOAST)
        window.dispatchEvent(new Event('beebeeb:plan-changed'))
        await loadData()
        return
      }
      showToast({
        icon: 'x',
        title: 'Could not resume plan',
        description: userFriendlyError(err),
        danger: true,
      })
    } finally {
      setResumeLoading(false)
    }
  }

  async function handleReactivate() {
    setReactivateLoading(true)
    try {
      const result = await reactivateSubscription()
      if (result.requires_payment) {
        // task 0957 (spec §3.3 item 1, "on EVERY path"): reactivate's fresh-
        // payment fallback redirected to a hosted checkout with NO persisted
        // intent at all — the ONE plan/cycle-affecting checkout redirect in
        // this file that skipped it. Same pattern as every other checkout
        // call site: snapshot pre-state + target before leaving the page.
        // The row's plan, not `effectivePlan`: that reads 'free' once the paid period has elapsed.
        setPendingCheckout(
          'plan',
          sub?.plan ?? effectivePlan,
          sub?.billing_cycle ?? 'monthly',
          makePreState(sub),
          result.payment_id,
        )
        window.location.href = result.url
        return
      }
      // A retry from the watchdog banner can leave an earlier checkout intent behind.
      clearPendingCheckout()
      setPendingCheckoutState(null)
      showToast({ icon: 'check', title: 'Plan reactivated' })
      window.dispatchEvent(new Event('beebeeb:plan-changed'))
      await loadData()
    } catch (err) {
      if (answerLost(err)) {
        showToast(ANSWER_LOST_TOAST)
        window.dispatchEvent(new Event('beebeeb:plan-changed'))
        await loadData()
        return
      }
      // 404: no cancelled plan is running any more, because it ended or was reactivated elsewhere.
      const changed = err instanceof ApiError && err.status === 404
      showToast({
        icon: 'x',
        title: 'Could not reactivate plan',
        description: changed
          ? 'Your plan has changed since this page was loaded. The page now shows its current state.'
          : userFriendlyError(err),
        danger: true,
      })
      if (changed) await loadData()
    } finally {
      setReactivateLoading(false)
    }
  }

  /**
   * Native payment-method update (task 0925). The server returns a hosted card
   * re-auth checkout URL and we just redirect to it. It answers 400 "billing not
   * configured" only when no payment provider is configured, and 404 when there
   * is no active subscription. No provider-hosted "manage billing" portal is
   * surfaced — everything else is native on this page.
   * `portalLoading` keeps the redirect spinner; the intent is now "update payment
   * method", not "open the portal".
   */
  async function handleUpdatePaymentMethod() {
    setPortalLoading(true)
    try {
      const result = await updatePaymentMethod()
      window.location.href = result.url
    } catch (err) {
      showToast({
        icon: 'x',
        title: 'Could not update payment method',
        description: userFriendlyError(err),
        danger: true,
      })
      setPortalLoading(false)
    }
  }

  const {
    payOverdueReturn,
    setPayOverdueReturn,
    payOverdueReconcileCancelRef,
    reconcilePayOverdue,
    handlePayOverdue,
    confirmIntentRaw,
    confirmIntentHandledRef,
    confirmNote,
    setConfirmNote,
    confirmOverdueIntent,
    setConfirmOverdueIntent,
  } = usePayOverdueFlow(data, handlePayNow)

  const {
    handlePreviewStorageAddon,
    handleConfirmStorageAddon,
    handleKeepStorage,
    keepingStorage,
    handleStorageAddonInstantPay,
  } = useStorageAddons(data)

  /** Download the full payment history as CSV (#7 "Export all", task 0942). */
  async function handleExportTransactions() {
    setExportingTransactions(true)
    try {
      await exportBillingTransactions()
    } catch (err) {
      showToast({
        icon: 'x',
        title: 'Could not export payment history',
        description: userFriendlyError(err),
        danger: true,
      })
    } finally {
      setExportingTransactions(false)
    }
  }

  async function handleSaveInvoicePrefs() {
    setSavingInvoicePrefs(true)
    try {
      await saveInvoicePref()
      showToast({ icon: 'check', title: 'Invoice preferences saved' })
    } catch {
      showToast({ icon: 'x', title: 'Failed to save preferences', danger: true })
    } finally {
      setSavingInvoicePrefs(false)
    }
  }

  async function handleSwitchBillingCycle(cycle: 'monthly' | 'yearly') {
    setCycleSwitchLoading(true)
    // Going back to the cycle that still runs takes the planned switch away.
    const takesBack = cycleSwitch !== null && cycleSwitch.to !== cycle
    try {
      const result = await switchBillingCycle(cycle)
      setCycleSwitchConfirm(null)
      // Flow-4 finding 4 / task 1604: during a trial the server only re-pins
      // the cycle (a mandated trial re-prices the pending first charge; a
      // no-card trial re-pins what it will convert to) — nothing is charged
      // today either way, so the paid-subscriber "next billing period" copy
      // would be wrong. `trialCycleSwitchToastFor` routes on the payload.
      const trialEnd = sub?.trial_ends_at ?? sub?.current_period_end ?? null
      const newPriceLabel = targetCycleTotalLabel(cycle)
      showToast({
        icon: 'check',
        title: takesBack
          ? `You keep ${cycle === 'yearly' ? 'annual' : 'monthly'} billing`
          : cycle === 'yearly' ? 'Switched to annual billing' : 'Switched to monthly billing',
        description: takesBack
          ? 'The planned switch is cancelled. Nothing is charged for this.'
          : switchesDuringTrial(sub)
          ? trialCycleSwitchToastFor(sub, cycle, trialDateLabel(trialEnd), newPriceLabel)
          : result.annual_billing_start
            ? cycle === 'yearly'
              ? `Your annual billing starts on ${formatDate(result.annual_billing_start)}.`
              : `Your monthly billing starts on ${formatDate(result.annual_billing_start)}. Your paid year stays active until then.`
            : 'The change takes effect at the start of your next billing period.',
      })
      refreshPlanDetails()
      await loadData()
    } catch (e) {
      const resetMessage = await handleBillingResetTestMode(e, {
        refreshPlanDetails,
        reloadLocal: loadData,
        clearPendingCheckout: () => {
          clearPendingCheckout()
          setPendingCheckoutState(null)
        },
      })
      if (resetMessage) {
        showToast({ icon: 'info', title: 'Subscription reset', description: resetMessage })
        return
      }
      if (answerLost(e)) {
        showToast(ANSWER_LOST_TOAST)
        window.dispatchEvent(new Event('beebeeb:plan-changed'))
        await loadData()
        return
      }
      if (showedPaymentPending(e)) return
      // Task 1604 — a trial cancelled before its first charge (server #128)
      // answers 409 `trial_cancelled`, never the bare "not found" it used to.
      // Same copy as the pre-emptive UI gate (case c), in case of a race
      // where the confirm dialog was already open in a stale tab.
      const cancelled = e instanceof ApiError && e.code === 'trial_cancelled'
      showToast({
        icon: 'x',
        title: cancelled ? 'Your trial is cancelled' : 'Failed to switch billing cycle',
        description: cancelled ? trialCancelledSwitchNote() : userFriendlyError(e),
        danger: true,
      })
    } finally {
      setCycleSwitchLoading(false)
    }
  }

  /**
   * Checkout-watchdog "Continue" — resume an abandoned `kind: 'plan'`
   * checkout (task 1469 fix, Codex PR #54 review, thread
   * PRRT_kwDOSLX6Nc6k2gf2). `resolveResumeAction` decides which of two very
   * different resumes this is:
   * - the saved plan differs from the CURRENT plan → this was a plan
   *   PURCHASE, not a cycle switch. Recreate checkout for the saved plan +
   *   cycle (the same request every other plan-purchase entry point makes)
   *   and re-persist the intent exactly like `startPlanCheckout` does, so
   *   the reconcile-on-load still has a `pre` baseline after the new
   *   redirect.
   *   Also for the same plan when it was not active then (a trial): that was a purchase.
   * - the saved plan MATCHES the current, active plan → this genuinely is an
   *   in-place cycle switch; `handleSwitchBillingCycle` is correct as-is.
   */
  async function handleResumeCheckout(pending: PendingCheckout) {
    if (!canResumeCheckout(pending) && !mayBuy()) return
    // An unpaid reactivation resumes as a reactivation, not as a switch to the cycle it already has.
    // Once the cancelled plan has ended it is bought again below.
    if (resumeReactivates(pending)) {
      setResumeCheckoutLoading(true)
      await handleReactivate()
      setResumeCheckoutLoading(false)
      return
    }
    const action = resolveResumeAction(pending, effectivePlan)
    if (action.kind === 'trial') {
      // Task 1037 — an abandoned trial-mandate checkout resumes on the chooser.
      navigate(choosePlanPath({ plan: action.plan, cycle: action.cycle }, { fromBilling: true }))
      return
    }
    if (action.kind === 'switch-cycle') {
      await handleSwitchBillingCycle(action.cycle as 'monthly' | 'yearly')
      return
    }
    // A plan that costs something goes through the dialog, with the total and the billing details. The
    // saved checkout stays until a new one replaces it, so closing the dialog leaves "Continue" in place.
    const cycle = action.cycle === 'yearly' ? 'yearly' : 'monthly'
    if (cataloguePrice(action.plan, cycle) !== 0) {
      openUpgrade(action.plan, cycle)
      return
    }
    setResumeCheckoutLoading(true)
    try {
      const res = await createCheckoutSession({
        plan: action.plan,
        billing_cycle: action.cycle,
      })
      // Task 1702 — a €0 plan came back already activated: no payment to
      // reconcile, no redirect. Refresh and land on the page itself.
      if (res.activated) {
        showToast({
          icon: 'check',
          title: 'Your plan is activated',
          description: 'This plan is free right now — nothing was charged.',
        })
        clearPendingCheckout()
        setPendingCheckoutState(null)
        await loadData()
        window.dispatchEvent(new Event('beebeeb:plan-changed'))
        setResumeCheckoutLoading(false)
        return
      }
      setPendingCheckout(pending.kind, action.plan, action.cycle, makePreState(sub), res.payment_id)
      window.location.href = res.url
    } catch (err) {
      // Task 1518 (server PR #94) — the subscription this resume was trying
      // to recreate got reset because it was created while Mollie was in
      // test mode; the account is back on the free plan server-side. The
      // stale pending-checkout marker is now moot, and the page's `sub`
      // state still shows the pre-reset plan — reload it (below, via the
      // shared handler) so the summary reflects reality before the toast
      // even lands. Also clears the checkout watchdog banner — it reads the
      // same intent this resume was trying to recreate, and offering to
      // "resume" a checkout for a now-reset subscription would just
      // reproduce this same error again.
      const resetMessage = await handleBillingResetTestMode(err, {
        refreshPlanDetails,
        reloadLocal: loadData,
        clearPendingCheckout: () => {
          clearPendingCheckout()
          setPendingCheckoutState(null)
        },
      })
      if (resetMessage) {
        showToast({
          icon: 'info',
          title: 'Subscription reset',
          description: resetMessage,
        })
        setResumeCheckoutLoading(false)
        return
      }
      // Cancelled since this page was loaded: after the reload it shows Reactivate.
      if (isReactivateFirstError(err)) {
        clearPendingCheckout()
        setPendingCheckoutState(null)
        showToast({ icon: 'info', title: 'Reactivate your plan first', description: reactivateFirstMessage(err) })
        await loadData()
        setResumeCheckoutLoading(false)
        return
      }
      // The open amount comes first, and this page is where it is paid: nothing left to resume.
      if (isPaymentOverdueError(err)) {
        clearPendingCheckout()
        setPendingCheckoutState(null)
        showToast({ icon: 'info', title: 'A payment is still open', description: paymentOverdueMessage(err) })
        await loadData()
        setResumeCheckoutLoading(false)
        return
      }
      showToast({
        icon: 'x',
        title: 'Could not resume checkout',
        description: userFriendlyError(err),
        danger: true,
      })
      setResumeCheckoutLoading(false)
    }
  }

  /**
   * Start a trial for `plan` (task 1037 — trial WITH a payment mandate). The
   * no-card `POST /billing/trial/start` is refused now (409
   * `trial_requires_payment_method`), so every trial CTA on this page goes to
   * `/choose-plan` — payment method → billing details →
   * `POST /billing/trial/checkout` → Mollie — preselected on this plan + cycle.
   * `from=billing` tells the chooser an existing account asked for it (it
   * forwards a no-longer-eligible account back to paid checkout here).
   * `setTrialUsed` stays for the chooser's `trial_already_used` bounce.
   */
  function handleStartTrial(plan: string, billingCycle: 'monthly' | 'yearly' = 'monthly') {
    if (!mayBuy()) return
    navigate(choosePlanPath({ plan, cycle: billingCycle }, { fromBilling: true }))
  }

  /** The catalogue price the pricing page shows, from the API plans with the plan table as fallback. */
  function cataloguePrice(planId: string, cycle: 'monthly' | 'yearly'): number {
    const fromApi = plans?.find((plan) => plan.id === planId)
    const known = planMeta[planId]
    return cycle === 'yearly'
      ? fromApi?.price_yearly_eur ?? known?.priceYearly ?? 0
      : fromApi?.price_eur ?? known?.priceMonthly ?? 0
  }

  /**
   * The subscription's own plan and cycle for the checkout dialog, with its catalogue price. Null
   * when the subscription has no plan to convert.
   */
  function convertDetails(): { planId: string; planName: string; cycle: 'monthly' | 'yearly'; price: number } | null {
    if (!sub?.plan) return null
    const cycle = sub.billing_cycle === 'yearly' ? 'yearly' : 'monthly'
    const fromApi = plans?.find((plan) => plan.id === sub.plan)
    const known = planMeta[sub.plan]
    return { planId: sub.plan, planName: fromApi?.name ?? known?.label ?? sub.plan, cycle, price: cataloguePrice(sub.plan, cycle) }
  }

  /** The dialog's props while it is open; null otherwise. */
  const convertDialog = convertOpen ? convertDetails() : null

  /**
   * Convert an active trial or gift to a paid subscription (task 0905, UNIT B). A plan that
   * costs something first asks for the billing details in the checkout dialog; a plan that
   * costs nothing now activates directly.
   */
  function handleConvertTrial() {
    if (!mayBuy()) return
    const details = convertDetails()
    // A trial without a card is refused by the server (409): ask it at once, never after a filled-in form.
    if (!details || details.price <= 0 || isTrialCapped(sub)) {
      // No dialog to show an error under: report it the way this button always did.
      startConvertTrial().catch((err: unknown) => {
        showToast({
          icon: 'x',
          title: 'Could not add a payment method',
          description: userFriendlyError(err),
          danger: true,
        })
      })
      return
    }
    setConvertOpen(true)
  }

  /**
   * REUSES the 0865 redirect + poll-confirmed return machine: stamp the pending-checkout
   * marker, then redirect to the Mollie hosted checkout the server returns. The two typed
   * 409s route the user: a lapsed trial → normal upgrade picker; an already-converted trial
   * → billing management (this page, refreshed). Any other answer is thrown back to the
   * checkout dialog, which shows it under the form.
   */
  async function startConvertTrial() {
    if (!mayBuy()) {
      setConvertOpen(false)
      return
    }
    setConvertLoading(true)
    try {
      const res = await convertTrial()
      // Task 1702 — a €0 plan's conversion is a direct activation: no Mollie
      // checkout, nothing to poll. Refresh in place.
      if (res.activated) {
        showToast({
          icon: 'check',
          title: 'Your plan is activated',
          description: 'This plan is free right now — nothing was charged.',
        })
        window.dispatchEvent(new Event('beebeeb:plan-changed'))
        await loadData()
        setConvertOpen(false)
        setConvertLoading(false)
        return
      }
      setPendingCheckout(
        'plan',
        sub?.plan ?? effectivePlan,
        sub?.billing_cycle ?? 'monthly',
        makePreState(sub),
        res.payment_id,
      )
      window.location.href = res.url
    } catch (err) {
      if (err instanceof ApiError && err.code === 'trial_convert_unavailable') {
        // Task 1757: a trial without a card has nothing to convert: it subscribes at checkout.
        showToast({
          icon: 'clock',
          title: 'Subscribe to keep your plan',
          description: trialBillingRefusalCopy(err) ?? 'Choose a plan and pay at checkout.',
        })
        setView('change')
        setConvertOpen(false)
        setConvertLoading(false)
        return
      }
      if (err instanceof ApiError && err.code === 'trial_not_active') {
        showToast({
          icon: 'clock',
          title: 'Your trial has ended',
          description: 'Choose a plan to keep your extra storage.',
        })
        setView('change')
        setConvertOpen(false)
        await loadData()
        setConvertLoading(false)
        return
      }
      if (err instanceof ApiError && err.code === 'trial_already_subscribed') {
        showToast({
          icon: 'check',
          title: 'You are already subscribed',
          description: 'Your trial has already been converted.',
        })
        window.dispatchEvent(new Event('beebeeb:plan-changed'))
        setConvertOpen(false)
        await loadData()
        setConvertLoading(false)
        return
      }
      // Shown under the billing-details form (BillingInfoStep) via userFriendlyError.
      setConvertLoading(false)
      throw err
    }
  }
  function closeConvertDialog() {
    setConvertOpen(false)
  }
  return {
    openUpgrade,
    openDowngrade,
    handleKeepPlan,
    handleUpgradeOrTrial,
    handleCancelSubscription,
    pauseSupported,
    startCancelFlow,
    handlePauseSubscription,
    handleResumeSubscription,
    handleReactivate,
    handlePayNow,
    payNowReconcileCancelRef,
    reconcilePayNow,
    onPayNowSettled,
    pollPayNow,
    handleUpdatePaymentMethod,
    payOverdueReconcileCancelRef,
    reconcilePayOverdue,
    handlePayOverdue,
    confirmIntentRaw,
    confirmIntentHandledRef,
    confirmNote,
    setConfirmNote,
    confirmOverdueIntent,
    setConfirmOverdueIntent,
    handlePreviewStorageAddon,
    handleConfirmStorageAddon,
    handleKeepStorage,
    keepingStorage,
    handleStorageAddonInstantPay,
    handleExportTransactions,
    handleSaveInvoicePrefs,
    handleSwitchBillingCycle,
    handleResumeCheckout,
    canResumeCheckout,
    resumeReactivates,
    handleStartTrial,
    handleConvertTrial,
    startConvertTrial,
    convertOpen,
    convertDialog,
    closeConvertDialog,
    payNowState,
    payNowReturn,
    payOverdueReturn,
    setPayNowReturn,
    setPayOverdueReturn,
  }
}
