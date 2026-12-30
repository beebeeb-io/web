/**
 * The billing page's data: server state, the money and plan math, and the load plus reconcile effects.
 *
 * State, data and derived values for the billing page (task W run 5).
 *
 * The hook is the whole data half of the old single-component page: the router
 * bits, the drive context, the server fetches (`loadData`), the checkout
 * reconcile/watchdog effects, the subscription state and every derived value
 * the views read. Server calls and their side-effect ordering are unchanged;
 * only the location moved.
 *
 * Must not: render, or own the checkout-return and cancel handlers.
 */

import { useState, useEffect, useCallback, useReducer, useRef } from 'react'
import { useNavigate, useSearchParams, useLocation } from 'react-router-dom'
import { isCheckoutReturn } from '../../lib/checkout-return'
import { useToast } from '../../components/toast'
import {
  ApiError,
  getSubscription,
  getPaymentStatus,
  getBillingInvoices,
  getBillingCreditNotes,
  type BillingCreditNote,
  getBillingTransactions,
  listFiles,
  getPaymentMethod,
  getPreference,
  setPreference,
  getStorageAddons,
  type Subscription,
  type BillingInvoice,
  type BillingTransaction,
  type Plan,
  type DriveFile,
  type StorageAddonState,
  type StorageAddonPreview,
  type PaymentMethod,
} from '../../lib/api'
import { useDriveData } from '../../lib/drive-data-context'
import { useStartNoCardTrial } from '../../hooks/use-start-no-card-trial'
import { noCardTrialStatus, trialEndedStatus, trialOfferView } from '../../lib/no-card-trial'
import { useWsEvent } from '../../lib/ws-context'
import { type BillingResetNavigationState } from '../../lib/billing-reset'
import { holdsWebPlan, purchaseGate } from '../../lib/can-buy'
import { known, knownEpoch, remember, sameAccount } from '../../lib/account-known'
import { readPlans } from '../../lib/account-plans'
import { userFriendlyError } from '../../lib/user-friendly-error'
import { formatMoneyCents } from '../../lib/billing/money'
import {
  lowestExtraTB,
  previewStillHolds,
  renewalIsDue,
  storageBlockedLine,
  storageChange,
  storageTotals,
  waitingStorage as resolveWaitingStorage,
  type PendingStorageFields,
  type StoragePreviewBase,
} from '../../lib/storage-change'
import { useCanBuy } from '../../hooks/use-can-buy'
import { resolveMeterTotalBytes, resolveCurrentTotalBytes, storageAllocationBreakdown } from '../../lib/storage-totals'
import {
  planCanAddStorage,
  planMaxExtraTB,
  planBaseTB,
  planMonthlyCostCents,
} from '../../lib/plan-pricing'
import {
  cycleSwitchTargetTotalCents,
  waitingCycleSwitch,
  type BillingCycle,
} from '../../lib/cycle-switch-copy'
import {
  type PendingCheckout,
  clearPendingCheckout,
  getPendingCheckout,
  isReactivation,
} from '../../lib/pending-checkout'
import {
  reflectsUpgrade as reflectsUpgradeCore,
  reflectsUpgradeNoIntent,
  reconcileSignalOutcome,
  paidWithoutChange,
} from '../../lib/checkout-reconcile'
import { resolveHasUsedTrial, isTrialEligible } from '../../lib/trial-eligibility'
import { parsePlanIntent, clearPlanIntent } from '../../lib/plan-intent'
import { resolveAccountState } from '../../lib/account-state'
import { billingPeriodLine, type BillingPeriodLine } from '../../lib/billing-period-line'
import { firstChargeAhead, periodIsTrial, subscribedInTrial } from '../../lib/first-charge'
import { lowerPlanBlockedLine } from '../../lib/plan-change'
import {
  cancelledCardCopy,
  isTrialCapped,
} from '../../lib/trial-limits-copy'
import {
  confirmPaymentBy,
  holdDateLabel,
} from '../../lib/confirm-payment'
import {
  fallbackUpgradePlanIds,
  formatDate,
  planMeta,
  planRank,
  upgradeCardFromApiPlan,
  upgradeCardFromFallback,
  upgradeCardFromPlanMeta,
} from './upgrade-plans'
import {
  billingFlowReducer,
  initialBillingFlow,
  type CancelFlowState,
  type CheckoutReturnState,
  type CycleSwitchTarget,
} from './payment-machine'

interface InvoicePreference {
  send_email: boolean
  invoice_email: string
}

const BILLING_KEY = 'billing-page'

/** What the page last showed in this sign-in, so a return to it opens at once. */
interface BillingSeen {
  invoices?: BillingInvoice[]
  creditNotes?: BillingCreditNote[]
  transactions?: BillingTransaction[]
  plans?: Plan[]
  addons?: StorageAddonState
  paymentMethod?: PaymentMethod | null
}

/** Every field, also those a stored value leaves out. */
const wholeInvoicePref = (stored: Partial<InvoicePreference> | null): InvoicePreference => ({
  send_email: stored?.send_email ?? true,
  invoice_email: stored?.invoice_email ?? '',
})

export function useBillingData() {
  const [opened] = useState(() => known<BillingSeen>(BILLING_KEY))
  const [searchParams, setSearchParams] = useSearchParams()
  const { showToast } = useToast()
  const navigate = useNavigate()
  const location = useLocation()
  // Presentational view toggle (task 0942) — backed by the router URL so the
  // change-plan view is linkable, refresh-stable, and Back-button-friendly
  // (task 0944). 'summary' = the /billing summary (mockup #7); 'change' =
  // ?view=change, the change-plan view (mockup #8) the "Change plan" button
  // opens. Both views render the SAME handlers/modals/state machines; this only
  // regroups the markup.
  const view: 'summary' | 'change' = searchParams.get('view') === 'change' ? 'change' : 'summary'
  const setView = useCallback((next: 'summary' | 'change') => {
    setSearchParams(
      (prev) => {
        const p = new URLSearchParams(prev)
        if (next === 'change') p.set('view', 'change')
        else p.delete('view')
        return p
      },
      { replace: true },
    )
  }, [setSearchParams])
  const { usage: contextUsage, planDetails: contextPlanDetails, refreshPlanDetails, refreshUsage, accountDocument, accountStateLabel } = useDriveData()
  // Task 1757: the onboarding document is the authority on the no-card trial (offer, running
  // status, ended status); `null` for each when the document is unavailable (legacy fallback).
  const trialOffer = trialOfferView(accountDocument)
  const noCardTrial = noCardTrialStatus(accountDocument, Date.now(), undefined, contextUsage?.used_bytes)
  const trialEnded = trialEndedStatus(accountDocument)
  const startNoCardTrial = useStartNoCardTrial()
  const { access: purchaseAccess, checking: purchaseChecking, recheck: recheckPurchaseAccess } = useCanBuy()

  // Task 1706 review #132-A — clear the transient add-on authority override on
  // the next successful contextUsage refresh: every delivery is a new object
  // (identity changes even when the numbers are unchanged), so the moment the
  // drive context holds fresh usage the normal server-truth-first hierarchy is
  // trustworthy again. Setting the already-current value is a no-op re-render
  // (React bails out), so this is safe to run on every identity change.
  useEffect(() => {
    setAddonAuthorityOverride(false)
  }, [contextUsage])
  // sub comes from context; re-synced after cancel/reactivate via loadData
  const [sub, setSub] = useState<Subscription | null>(contextPlanDetails.subscription)
  const [invoices, setInvoices] = useState<BillingInvoice[]>(opened?.invoices ?? [])
  const [creditNotes, setCreditNotes] = useState<BillingCreditNote[]>(opened?.creditNotes ?? [])
  const [transactions, setTransactions] = useState<BillingTransaction[]>(opened?.transactions ?? [])
  const [plans, setPlans] = useState<Plan[] | null>(opened?.plans ?? null)
  const [files, setFiles] = useState<DriveFile[] | null>(null)
  const [loadState, setLoadState] = useState<'reading' | 'read' | 'failed'>('reading')
  const [failText, setFailText] = useState<string | null>(null)
  const [shown, setShown] = useState(opened !== undefined && contextPlanDetails.subscription !== null)
  const [upgradeOpen, setUpgradeOpen] = useState(false)
  const [upgradePlan, setUpgradePlan] = useState<string>('pro')
  const [upgradeCycle, setUpgradeCycle] = useState<BillingCycle | null>(null)
  const [portalLoading, setPortalLoading] = useState(false)
  const [payOverdueLoading, setPayOverdueLoading] = useState(false)
  // The page's small UI state machines — the cancel flow, the trial-cancel
  // confirm, the billing-cycle switch prompt and the checkout-return banner —
  // are one typed reducer (see ./payment-machine.ts for the state union, the
  // event union and the transitions). The names below are thin adapters so the
  // handlers and markup keep their original vocabulary.
  const [flow, dispatchFlow] = useReducer(billingFlowReducer, initialBillingFlow)
  const cancelStep = flow.cancelFlow
  const cancelConfirm = cancelStep === 'confirm'
  const setCancelStep = (state: CancelFlowState) => dispatchFlow({ type: 'cancel-flow', state })
  const setCancelConfirm = (confirming: boolean) => dispatchFlow({ type: 'cancel-confirm', confirming })
  const trialCancelConfirm = flow.trialCancelConfirm
  const setTrialCancelConfirm = (confirming: boolean) => dispatchFlow({ type: 'trial-cancel-confirm', confirming })
  const cycleSwitchConfirm = flow.cycleSwitch
  const setCycleSwitchConfirm = (cycle: CycleSwitchTarget | null) => dispatchFlow({ type: 'cycle-switch', cycle })
  const upgradeConfirm = flow.checkoutReturn
  const setUpgradeConfirm = (status: CheckoutReturnState) => dispatchFlow({ type: 'checkout-return', status })
  const [cancelLoading, setCancelLoading] = useState(false)
  const [reactivateLoading, setReactivateLoading] = useState(false)
  // Pause flow (task 0544)
  const [pauseLoading, setPauseLoading] = useState<30 | 60 | 90 | null>(null)
  const [resumeLoading, setResumeLoading] = useState(false)
  // Billing cycle switch confirmation
  const [cycleSwitchLoading, setCycleSwitchLoading] = useState(false)
  // Checkout-watchdog "Continue" resume (task 1469 fix, Codex PR #54 review) —
  // only used for the `resolveResumeAction` checkout branch (recreating
  // checkout for a saved plan that differs from the current one); the
  // cycle-switch branch reuses `cycleSwitchLoading` via handleSwitchBillingCycle.
  const [resumeCheckoutLoading, setResumeCheckoutLoading] = useState(false)
  // 14-day free trial (task 0905). `trialUsed` is an OPTIMISTIC local flip set when the server
  // reports the user already had a trial (409 trial_already_used) — kept as a
  // same-tab fallback for the instant between that 409 and `sub` re-fetching.
  // `convertLoading` tracks the convert/add-payment flow.
  //
  // Task 1517: the authoritative signal is `sub?.has_used_trial` (server-sent
  // on every `GET /billing/subscription`, mirrors `users.has_used_trial`) —
  // `hasUsedTrial` below combines both so a returning user whose trial was
  // used weeks ago (no 409 this session at all) never sees a trial CTA in the
  // first place, instead of discovering ineligibility only after clicking
  // "Start trial" and getting a 409.
  // Task 1037: no local 409 path any more (trials start on /choose-plan), so
  // this stays false; kept so `resolveHasUsedTrial` keeps its two-signal shape.
  const [trialUsed] = useState(false)
  const [convertLoading, setConvertLoading] = useState(false)
  // Task 1037 — inline confirm for cancelling a trial that converts on its own.
  // Upgraded return — the user came back from the provider's hosted checkout.
  // Provisioning is async (the payment webhook writes the subscription row, NOT
  // the redirect), and the provider reuses ONE redirect URL for paid/cancelled/
  // expired, so `?upgraded=true` alone cannot assert success. We poll the
  // subscription and only claim "Upgrade complete" once it actually reflects the
  // change; otherwise we show an honest neutral "still processing" state. (0865)
  const showUpgraded = isCheckoutReturn(searchParams)
  const upgradedDismissTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  // 'finalizing' = polling; 'complete' = subscription reflects the upgrade;
  // 'unconfirmed' = poll window elapsed without a change (payment may still be
  // processing, or was cancelled/not completed — never a false success).
  // The pre-checkout intent persisted to localStorage just before the redirect
  // (task 0946). This — not a post-reload, context-derived baseline — is the
  // ground truth confirmation compares against. Read it ONCE on first render and
  // pin it to a ref so it survives the `clearPendingCheckout()` that runs on the
  // upgraded return: clearing the storage key must NOT lose the reconcile
  // baseline mid-flow. `null` when the user landed on /billing with no in-flight
  // checkout (a direct visit, or a stale/expired record).
  const intentRef = useRef<PendingCheckout | null>(null)
  const intentReadRef = useRef(false)
  if (!intentReadRef.current) {
    intentReadRef.current = true
    intentRef.current = getPendingCheckout()
  }
  // Pinned like the intent: the return card still needs it after the intent is resolved.
  const [returnIsReactivation] = useState(() => intentRef.current !== null && isReactivation(intentRef.current))
  // Checkout watchdog — detects abandoned checkouts
  const [pendingCheckout, setPendingCheckoutState] = useState<PendingCheckout | null>(null)

  useEffect(() => {
    if (showUpgraded || searchParams.get('cancelled') === 'true') {
      clearPendingCheckout()
      setPendingCheckoutState(null)
    } else {
      const pending = getPendingCheckout()
      if (pending) setPendingCheckoutState(pending)
    }
  }, [showUpgraded, searchParams])

  // Task 1518 part C — upgrade-nudge-modal.tsx navigates straight here on a
  // `billing_reset_test_mode` checkout error, carrying the real server
  // message via router state (lost otherwise, since it discards its own
  // component state on navigation). Consume it once and show it as a toast
  // — `resetMessageConsumedRef` mirrors `intentReadRef` above so a later
  // location change on this same page (e.g. a `setSearchParams` call) can't
  // re-fire it.
  const resetMessageConsumedRef = useRef(false)
  useEffect(() => {
    if (resetMessageConsumedRef.current) return
    const state = location.state as BillingResetNavigationState | null
    if (!state?.billingResetMessage) return
    resetMessageConsumedRef.current = true
    showToast({
      icon: 'info',
      title: 'Subscription reset',
      description: state.billingResetMessage,
    })
    // Clear the state so a refresh/back-navigation doesn't re-show the toast.
    navigate(`${location.pathname}${location.search}`, { replace: true, state: null })
  }, [location, navigate, showToast])

  // Does a freshly-fetched subscription reflect the upgrade the user just made?
  // Shared by the poll (fallback), the WS handler, AND the reconcile-on-load —
  // all three agree on what "confirmed" means by comparing the fresh sub against
  // the PRE-checkout state persisted in the intent (task 0946), not a post-reload
  // baseline. Comparing to pre-checkout truth is what fixes F1/F7: on a reload of
  // /billing?upgraded=true the context subscription is ALREADY the upgraded value,
  // so a delta against it can never trip — but the delta against `intent.pre`
  // (captured before the redirect) still does.
  // task 0957: the actual comparison logic is the pure, unit-tested
  // `reflectsUpgrade` in `checkout-reconcile.ts` (extracted so it is
  // testable without React) — this wraps it with the component's own
  // `intentRef` so every call site here keeps its old zero-arg shape.
  const reflectsUpgrade = useCallback(
    (s: Subscription): boolean => reflectsUpgradeCore(intentRef.current, s),
    [],
  )

  // The `billing_updated` WS subscription (task 0943, part B) is defined AFTER
  // `loadData` (below) to avoid a temporal-dead-zone on its const binding.

  // Reconcile-on-load + poll the subscription on the upgraded return (task 0946).
  //
  // Reconcile-on-load: the moment we land — regardless of whether `?upgraded` is
  // in the URL — if a persisted pre-checkout intent exists, fetch a FRESH
  // subscription IMMEDIATELY and compare it to `intent.pre`. If storage increased
  // vs the pre-state, or plan/cycle now match the target, or status went active,
  // confirm and clear the intent. This is the fix for the founder's stuck banner:
  // when the grant landed BEFORE the reload, the very first reconcile sees the
  // delta against the pre-checkout truth and flips to `complete` without spinning.
  //
  // The 2s→4s / 30s poll remains the fallback for the slow-webhook case where the
  // grant has NOT yet landed when the page loads. An &upgraded URL is what shows
  // the finalizing banner; the reconcile runs even without it (so a back/forward
  // re-arm — F7 — still resolves), but only flips visible banner state when the
  // banner is showing.
  useEffect(() => {
    const intent = intentRef.current
    // Nothing to reconcile and not an upgraded return → nothing to do.
    if (!intent && !showUpgraded) return

    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const deadline = Date.now() + 30_000
    if (showUpgraded) setUpgradeConfirm('finalizing')

    const confirmComplete = (latest: Subscription) => {
      setSub(latest)
      setUpgradeConfirm('complete')
      // The upgrade is confirmed — the intent has done its job. Clear it so a
      // later reload / back-forward does not re-arm against a now-stale record.
      clearPendingCheckout()
      setPendingCheckoutState(null)
      intentRef.current = null
      window.dispatchEvent(new Event('beebeeb:plan-changed'))
      void loadData()
    }

    // A confirmation signal when there is NO intent to compare against — a legacy
    // direct visit to ?upgraded=true with no persisted pre-state. Accept any
    // active paid subscription as the best-effort signal (the historical 0865
    // behaviour); with an intent we always use the precise reflectsUpgrade().
    const confirmed = (s: Subscription): boolean =>
      intent ? reflectsUpgrade(s) : reflectsUpgradeNoIntent(s)

    let attempt = 0
    const poll = async () => {
      if (cancelled) return
      let paymentEnded = false
      try {
        // Reconcile-on-load = source of truth (task 0957, spec §3.3 item 2).
        // On the FIRST check only (mount / Mollie return — not every poll
        // tick, matching the spec's "on /billing mount and on Mollie return"
        // wording; the server's own 60s cache would make a repeat call a
        // no-op anyway), ask the server to check Mollie directly for THIS
        // payment — independent of the WS event and the `?upgraded=true` URL
        // flag. This is what confirms a payment whose webhook was
        // missed/delayed WITHIN this 30s window, instead of waiting on the
        // async background reconciler's own schedule. Best-effort: an older
        // intent with no `paymentId`, a server that doesn't have this route
        // yet (404), or any other failure degrades silently to the unchanged
        // subscription-poll path below — never blocks confirmation.
        // A reactivation asks on every check: only the payment can say it was cancelled or refused.
        const reactivating = intent !== null && isReactivation(intent)
        if (intent?.paymentId && (attempt === 0 || reactivating)) {
          try {
            const { status } = await getPaymentStatus(intent.paymentId)
            paymentEnded = reactivating && (status === 'canceled' || status === 'failed' || status === 'expired')
          } catch { /* degrade to poll-only */ }
        }
        if (cancelled) return
        const latest = await getSubscription()
        if (cancelled) return
        if (confirmed(latest)) {
          confirmComplete(latest)
          return
        }
      } catch {
        // Transient fetch failure — keep polling until the deadline.
      }
      if (cancelled) return
      if (paymentEnded) {
        if (showUpgraded) setUpgradeConfirm('failed')
        return
      }
      // Only the upgraded-return banner has a 30s "give up" deadline. A silent
      // reconcile (intent but no ?upgraded) just runs one immediate check and
      // a short poll, never forcing an `unconfirmed` banner.
      if (Date.now() >= deadline) {
        if (!showUpgraded) return
        let refunded = false
        if (intent?.paymentId && intent.kind !== 'trial') {
          try {
            const payment = await getPaymentStatus(intent.paymentId)
            refunded = paidWithoutChange(payment, intent, await getSubscription())
          } catch { /* not known: keep the neutral text */ }
          if (cancelled) return
        }
        // A signal may have confirmed the plan while this last check ran.
        if (!intentRef.current && intent) return
        setUpgradeConfirm(refunded ? 'refunded' : 'unconfirmed')
        return
      }
      attempt += 1
      // Gentle backoff: 2s, then creeping toward 4s, capped so we stay responsive.
      const delay = Math.min(2000 + attempt * 250, 4000)
      timer = setTimeout(() => { void poll() }, delay)
    }
    // Reconcile-on-load: run the FIRST check immediately (not after a 2s wait) so
    // an already-landed grant confirms on the first frame instead of spinning.
    void poll()

    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showUpgraded])

  // Storage add-on state
  const [addonState, setAddonState] = useState<StorageAddonState | null>(opened?.addons ?? null)
  /** The slider position the person chose; null while they have not moved it. */
  const [pickedTB, setPickedTB] = useState<number | null>(null)
  const [addonSaving, setAddonSaving] = useState(false)
  // Task 1706 review #132-A — transient override: set when the usage refresh
  // after a just-applied add-on change FAILED (the drive-context value is
  // then known-stale), so both storage readouts prefer the fresh apply
  // response's `effective_storage_bytes` until the next successful
  // contextUsage refresh clears it (effect below, keyed on the context
  // usage's identity — every delivery is a new object).
  const [addonAuthorityOverride, setAddonAuthorityOverride] = useState(false)
  const [addonPreview, setAddonPreview] = useState<(StorageAddonPreview & StoragePreviewBase) | null>(null)
  const [addonPreviewLoading, setAddonPreviewLoading] = useState(false)
  // SEPA two-path storage update (task 0941). `addonInstantPayLoading` tracks the
  // pay-now-to-activate-instantly redirect; `addonPendingFromTB` is the storage in use at a
  // SEPA-mandate charge whose grant is deferred until the debit settles. Once the amount in use
  // differs, the storage has arrived.
  const [addonInstantPayLoading, setAddonInstantPayLoading] = useState(false)
  const [addonPendingFromTB, setAddonPendingFromTB] = useState<number | null>(null)

  // Downgrade state
  const [downgradeTarget, setDowngradeTarget] = useState<string | null>(null)
  const [cancellingDowngrade, setCancellingDowngrade] = useState(false)

  // Upgrade rate-limit (task 1057) — human date for the at-limit upgrade-CTA
  // subtext (never raw ISO). Null when not at the limit or no date available.
  // DOWNGRADES are never gated; this only governs UPGRADE affordances.
  const upgradeNextAvailableLabel = sub?.upgrade_next_available_at
    ? formatDate(sub.upgrade_next_available_at)
    : null

  // Invoice preferences
  const [storedInvoicePref, setStoredInvoicePref] = useState<InvoicePreference | null>(null)
  /** What was changed on the page and not saved yet; a reload leaves it alone. */
  const [invoiceDraft, setInvoiceDraft] = useState<Partial<InvoicePreference>>({})
  const invoicePref = { ...wholeInvoicePref(storedInvoicePref), ...invoiceDraft }
  const invoiceSendEmail = invoicePref.send_email
  const invoiceEmail = invoicePref.invoice_email
  const setInvoiceSendEmail = (send_email: boolean) => setInvoiceDraft((d) => ({ ...d, send_email }))
  const setInvoiceEmail = (invoice_email: string) => setInvoiceDraft((d) => ({ ...d, invoice_email }))
  /** Saves over what the server has now, so a value that was never read is not replaced by an empty one. */
  const saveInvoicePref = async () => {
    const mine = sameAccount()
    const next = { ...wholeInvoicePref(await getPreference<InvoicePreference>('invoice_settings')), ...invoiceDraft }
    if (!mine()) throw new Error('Another account is signed in.')
    await setPreference('invoice_settings', next)
    setStoredInvoicePref(next)
    // What was typed while it was being saved stays.
    setInvoiceDraft((d) => (d === invoiceDraft ? {} : d))
  }
  const [savingInvoicePrefs, setSavingInvoicePrefs] = useState(false)

  // Payment method on file (task 0925). `null` = no card (server 404) or not yet
  // loaded; `pmLoaded` distinguishes "fetched, none on file" from "still loading"
  // so the card only renders an honest state once the fetch settles.
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod | null>(opened?.paymentMethod ?? null)
  const [pmLoaded, setPmLoaded] = useState(opened?.paymentMethod !== undefined)
  // CSV export of the payment history (#7 "Export all", task 0942).
  const [exportingTransactions, setExportingTransactions] = useState(false)

  /** Only the load that began last fills the page. */
  const loadTurn = useRef(0)

  // The page stays while it is read again: only a first load has nothing to show.
  const loading = !shown && loadState === 'reading'
  const error = !shown && loadState === 'failed' ? failText : null
  const refreshFailed = shown && loadState === 'failed'
  const subRead = loadState === 'read'

  const loadData = useCallback(async () => {
    const turn = ++loadTurn.current
    const epoch = knownEpoch()
    setLoadState('reading')
    try {
      // getSubscription is fetched fresh here so cancel/reactivate flows see
      // the updated status immediately. readPlans is for the upgrade
      // cards section (context only stores the matched current-user plan).
      // A part that could not be read is null and leaves what the page has.
      const [subData, invData, cnData, txnData, prefData, plansData, addonsData, pmData] = await Promise.all([
        getSubscription(),
        getBillingInvoices().catch(() => null),
        getBillingCreditNotes().catch(() => null),
        getBillingTransactions().catch(() => null),
        getPreference<InvoicePreference>('invoice_settings').catch(() => null),
        readPlans().catch(() => null),
        getStorageAddons().catch(() => null),
        // 404 = no card on file (not an error). Any other failure never breaks the page,
        // and never reads as "no card" either.
        getPaymentMethod().then(
          (onFile) => ({ onFile: onFile as PaymentMethod | null }),
          (err) => (err instanceof ApiError && err.status === 404 ? { onFile: null } : null),
        ),
      ])
      if (turn !== loadTurn.current) return
      setSub(subData)
      if (invData) setInvoices(invData)
      if (cnData) setCreditNotes(cnData)
      if (txnData) setTransactions(txnData)
      if (plansData) setPlans(plansData)
      if (pmData) {
        setPaymentMethod(pmData.onFile)
        setPmLoaded(true)
      }
      if (addonsData) {
        setAddonState(addonsData)
      }
      setPickedTB(null)
      if (prefData) setStoredInvoicePref(prefData)
      const parts: BillingSeen = {}
      if (invData) parts.invoices = invData
      if (cnData) parts.creditNotes = cnData
      if (txnData) parts.transactions = txnData
      if (plansData) parts.plans = plansData
      if (addonsData) parts.addons = addonsData
      if (pmData) parts.paymentMethod = pmData.onFile
      remember(epoch, BILLING_KEY, { ...known<BillingSeen>(BILLING_KEY), ...parts })
      setShown(true)
      setLoadState('read')
    } catch (err) {
      if (turn !== loadTurn.current) return
      setFailText(userFriendlyError(err))
      setLoadState('failed')
    }
  }, [])

  // Only the breakdown of the change view counts the files; the page does not wait for them.
  useEffect(() => {
    if (view !== 'change') return
    let gone = false
    listFiles(undefined, false).then((list) => { if (!gone) setFiles(list) }, () => {})
    return () => { gone = true }
  }, [view])

  useEffect(() => {
    void loadData()
  }, [loadData])

  // Real-time confirmation (task 0943, part B). The server emits a per-user
  // `billing_updated` WS event the instant a billing change is APPLIED (Mollie
  // webhook grant, plan provision, renewal, cancel/downgrade). On receipt:
  // refetch the subscription, keep app-wide plan/quota UI fresh, and — if a
  // `?upgraded=true` return is still finalizing and the new sub reflects the
  // change — confirm IMMEDIATELY instead of waiting for the next poll tick. The
  // 30s poll above stays as the fallback for a dropped/missed WS event.
  //
  // Extracted to a stable callback (task 0957) so the SAME reconcile also
  // drives the WS-reconnect catch-up below — both are "something told us to
  // recheck now", they just differ in WHY.
  const reconcileOnSignal = useCallback(() => {
    void (async () => {
      let latest: Subscription
      try {
        latest = await getSubscription()
      } catch {
        // Couldn't refetch — the poll fallback will catch up.
        return
      }
      setSub(latest)
      // The storage that is in use or planned may be what changed.
      void getStorageAddons().then((addons) => {
        if (!addons) return
        setAddonState(addons)
        // An open confirm dialog was made for the storage of before: close it.
        setAddonPreview((open) => (open && !previewStillHolds(open, addons) ? null : open))
      }).catch(() => {})
      // Always refresh app-wide storage/quota UI on a billing change.
      window.dispatchEvent(new Event('beebeeb:plan-changed'))
      // task 0957 follow-up (PR #53 review): the two decisions below are
      // INDEPENDENT — resolving the intent must not require `showUpgraded`.
      // The intent is a localStorage record of what the user is waiting for;
      // if the return URL lost `?upgraded=true` (proxy/history
      // normalization) and the payment settles only after this tab's own
      // 30s poll already gave up, a WS reconnect refreshing the subscription
      // must still clear the intent — otherwise the checkout watchdog spins
      // to a false "didn't complete checkout" until the intent's 24h TTL,
      // even though the change landed. See `reconcileSignalOutcome`'s doc
      // comment in checkout-reconcile.ts for the full contract + tests.
      const { resolveIntent, showComplete } = reconcileSignalOutcome(
        intentRef.current, latest, showUpgraded, upgradeConfirm,
      )
      if (resolveIntent) {
        clearPendingCheckout()
        intentRef.current = null
        // Also clears the checkout watchdog banner (`pendingCheckout`
        // state) — it reads the SAME intent this just resolved, so it must
        // not keep offering "didn't complete checkout" once it has.
        setPendingCheckoutState(null)
        void loadData()
      }
      // If a checkout return banner is still showing AND this update is the
      // one we were waiting for, flip to complete now (no poll-tick
      // latency). F5: accept the flip from EITHER `finalizing` (poll still
      // running) OR `unconfirmed` (the 30s poll already gave up) — a genuine
      // later WS event for a slow webhook / settled SEPA debit must still
      // resolve the banner, not just silently refresh the data underneath a
      // stuck "still processing".
      if (showComplete) setUpgradeConfirm('complete')
    })()
  }, [showUpgraded, upgradeConfirm, refreshPlanDetails, loadData])

  useWsEvent(['billing_updated'], reconcileOnSignal)

  // WS catch-up (task 0957, spec §3.3 item 3). A dropped-then-reconnected
  // socket has NO missed-event replay (see `use-self-heal-refetch.ts`'s doc
  // comment) — a `billing_updated` that fired WHILE we were disconnected is
  // lost forever, not delivered late. `beebeeb:ws-connected` (dispatched by
  // `use-websocket.ts` on `ws.onopen`) is the signal that we may have missed
  // one. If a checkout intent is still pending, unconditionally re-run the
  // SAME reconcile the live event would have triggered — so a webhook that
  // landed while this tab was backgrounded/asleep/offline still confirms on
  // reconnect instead of only via the next poll tick or a manual reload.
  useEffect(() => {
    const onConnected = () => {
      if (intentRef.current) reconcileOnSignal()
    }
    window.addEventListener('beebeeb:ws-connected', onConnected)
    return () => window.removeEventListener('beebeeb:ws-connected', onConnected)
  }, [reconcileOnSignal])

  // Auto-dismiss the celebration card 10 s after the upgrade is CONFIRMED.
  // While finalizing (still polling) or unconfirmed ("updates automatically")
  // we keep the card up so the user isn't dropped mid-flow.
  useEffect(() => {
    if (!showUpgraded || upgradeConfirm !== 'complete') return
    upgradedDismissTimer.current = setTimeout(() => {
      setSearchParams({}, { replace: true })
    }, 10_000)
    return () => {
      if (upgradedDismissTimer.current) clearTimeout(upgradedDismissTimer.current)
    }
  }, [showUpgraded, upgradeConfirm, setSearchParams])

  function dismissUpgraded() {
    if (upgradedDismissTimer.current) clearTimeout(upgradedDismissTimer.current)
    setSearchParams({}, { replace: true })
  }

  // Use the effective plan for display:
  // - 'cancelling' = user cancelled but still has access until current_period_end → show actual plan
  // - 'cancelled'  = subscription has ended (period expired) → show as free
  // Task 1037: a needs_plan / lapsed account is entitled to nothing
  // (server `effective_plan: "none"`) whatever plan the row still names — it
  // shows as "No plan" and buys through normal checkout, like Free.
  const effectivePlan =
    resolveAccountState(sub) !== 'ok' ? 'free' :
    sub?.status === 'cancelled' ? 'free' :
    sub?.status === 'cancelling' ? (sub.plan ?? 'free') :
    (sub?.plan ?? 'free')
  const meta = planMeta[effectivePlan] ?? planMeta.free
  // Task 1604 review thread PRRT_kwDOSLX6Nc6nC4Vb: this used to pass
  // `effectivePlan` (forced to 'free' the instant `account_state` is
  // `lapsed`, above) into `billingPeriodLine`, which returns null at its own
  // `plan === 'free'` guard before it can even look at `status`/
  // `data_deletion_at`. But a `lapsed` account_state does NOT mean the raw
  // subscription row itself flipped to 'free' — the server's own
  // `resolve_account_state` (signup_plan.rs) derives `lapsed` from the
  // ENTITLED plan (`quota::get_user_quota`), which is independent of the
  // newest row's own `plan`/`status` columns exposed here. Concretely: a
  // cancelled paid row stays `status: 'cancelling'` with its OLD `plan` (e.g.
  // 'pro') in the DB until a later sweep tidies it up, even once
  // `current_period_end` has passed and entitlement (and therefore
  // `account_state`) has already flipped to `lapsed` — and `data_deletion_at`
  // is set at exactly that same moment (`resolve_account_state`: non-null
  // only once `account_state === Lapsed`). So the ONE shape that carries
  // `data_deletion_at` is exactly the shape `effectivePlan` was clobbering to
  // 'free' before `billingPeriodLine` ever saw the real `status`. Pass the
  // row's own `plan`/`status` (not the display-only `effectivePlan`) —
  // `billingPeriodLine`'s own guards (`plan === 'free'`, `status ===
  // 'cancelled' | 'paused'`) already null out every case that should render
  // nothing, using the ACTUAL row shape rather than a value already
  // overwritten for an unrelated "No plan" display concern.
  // A paid plan that staff gave: no payment provider charges it, so nothing renews and the server
  // refuses every change that would alter a charge.
  const givenPlan =
    sub?.is_mock === true && sub.status === 'active' && effectivePlan !== 'free' && purchaseAccess.kind === 'web' && noCardTrial === null
  const rowPeriodLine = billingPeriodLine(sub ?? null)
  const periodLine: BillingPeriodLine | null =
    givenPlan && rowPeriodLine ? { ...rowPeriodLine, label: 'Runs until' } : rowPeriodLine
  // Subscribed during the trial: 'active' already, while the first charge still has to come.
  const subscribedTrial = subscribedInTrial(sub)
  const firstChargeAt = firstChargeAhead(sub)
  // Task 1517 — authoritative trial-eligibility signal. `sub?.has_used_trial`
  // is the server truth (set the moment ANY trial was ever started, whether
  // it lapsed, converted, or is still running); `trialUsed` is the optimistic
  // same-session flip from a live 409 (see its declaration above). Every
  // trial CTA below gates on this, not on `trialUsed` alone, so a user who
  // already used their trial — even in a PAST session, before this page ever
  // loaded — never sees "Start trial" and instead goes straight to checkout.
  // Task 1757: with a document, the SERVER'S offer decides (`offers.trial`), not a guess from
  // `has_used_trial` (the 1517 guess stays only as the fallback when no document is served).
  const hasUsedTrial = trialOffer ? trialOffer.kind === 'unavailable' : resolveHasUsedTrial(sub?.has_used_trial, trialUsed)
  // Task 1037 — `needs_plan` (never started a trial) / `lapsed` (trial or plan
  // ended unpaid: read-only, deletion at data_deletion_at). Missing = ok.
  const accountState = resolveAccountState(sub)
  const hasNoPlan = accountState !== 'ok'
  // Plan picked on the marketing site before signup, carried here by
  // onboarding as /billing?view=change&plan=<slug>&cycle=<cycle>
  // (src/lib/plan-intent.ts). Only offered to a Free account — a trialing or
  // paid account already made its choice.
  const planIntent = parsePlanIntent(searchParams.get('plan'), searchParams.get('cycle'))
  // The URL now carries the intent, so the stored copy (kept through
  // onboarding for GuestRoute, see plan-intent.ts) is consumed here — a later
  // signup in this browser must not inherit it.
  const hasPlanParam = searchParams.has('plan')
  useEffect(() => {
    if (hasPlanParam) clearPlanIntent()
  }, [hasPlanParam])
  const showPlanIntent =
    planIntent !== null &&
    !loading &&
    effectivePlan === 'free' &&
    sub?.status !== 'trialing' &&
    Boolean(planMeta[planIntent.plan])
  // The person already said they want to pay now, so no trial is offered again.
  const planIntentPayNow = searchParams.get('pay') === '1'
  const planIntentTrialEligible =
    planIntent !== null &&
    !planIntentPayNow &&
    isTrialEligible({
      effectivePlan,
      subStatus: sub?.status,
      hasUsedTrial,
      targetComingSoon: planMeta[planIntent.plan]?.comingSoon,
    })
  const apiPlan = plans?.find(p => p.id === effectivePlan)
  const currentPriceMonthly = apiPlan?.price_eur ?? meta.priceMonthly
  const currentPriceYearly = apiPlan?.price_yearly_eur ?? meta.priceYearly
  /**
   * The TARGET cycle's full recurring total — base plan PLUS
   * add-ons (task 1604 review thread PRRT_kwDOSLX6Nc6nC4VT). Used for the
   * cycle-switch confirm/toast copy, which otherwise promised a "first
   * charge" that silently dropped the storage/user add-on. See
   * `cycleSwitchTargetTotalCents`'s doc comment for why this is exact and not
   * an approximation.
   */
  const planCentsFor = (cycle: BillingCycle): number =>
    Math.round((cycle === 'yearly' ? currentPriceYearly : currentPriceMonthly) * 100)
  function targetCycleTotalCents(cycle: BillingCycle): number {
    const basePlanTargetCents = planCentsFor(cycle)
    const currentCycle: BillingCycle = sub?.billing_cycle === 'yearly' ? 'yearly' : 'monthly'
    // A lowering that waits is in place by the time that charge is made.
    const lessCents = waitingStorage
      ? (currentExtraTB - waitingStorage.pendingTB) * addonRateCents * (currentCycle === 'yearly' ? 12 : 1)
      : 0
    const addonCents = Math.max(0, (sub?.addon_cents ?? 0) - lessCents)
    return cycleSwitchTargetTotalCents(basePlanTargetCents, addonCents, currentCycle, cycle)
  }
  const targetCycleTotalLabel = (cycle: BillingCycle): string => formatMoneyCents(targetCycleTotalCents(cycle))
  // Task 1605 — an active mandated trial's REAL enforced ceiling is the 25 GB
  // cap, not the plan's full quota (PR #128 review, Codex P2: the meter was
  // showing e.g. "24 GB / 200 GB" (~12%) for a trial the server would refuse
  // uploads on at 25 GB — computed early so it can gate `totalStorageBytes`
  // below, alongside the `cancelCopy`/`trialCapped` consts further down that
  // read the same `sub`).
  const trialCapBytes = isTrialCapped(sub) ? sub?.trial_storage_cap_bytes ?? null : null
  // Task 1706 — server truth first: the drive-context usage carries
  // `plan_limit_bytes` (GET /files/usage, merged with GET /billing/usage's
  // bonus-inclusive `quota_bytes` — get_user_quota). It is the same number the
  // quota engine enforces, so it outranks `addonState.effective_storage_bytes`;
  // addonState stays authoritative ONLY for add-on quantities/prices. The
  // final fallback is the static plan metadata.
  // Task 1706 review #132-A — `addonAuthorityOverride` (a failed post-apply
  // usage refresh) promotes the JUST-APPLIED response's
  // `effective_storage_bytes` to first place until the context refreshes;
  // decision logic unit-tested in test/1706-storage-authority.test.ts.
  const contextPlanLimitBytes = contextUsage?.plan_limit_bytes
  const rawTotalStorageBytes = resolveMeterTotalBytes(
    contextPlanLimitBytes,
    addonState?.effective_storage_bytes,
    addonAuthorityOverride,
    meta.storageGB * 1_000_000_000,
  )
  // Guard against NaN/undefined — show 0 rather than NaN in the UI
  // Task 1842: a no-card trial's ceiling is the trial cap from the onboarding document (10 GB),
  // not the plan the trial would convert to.
  const totalStorageBytes = noCardTrial != null && noCardTrial.capBytes > 0
    ? noCardTrial.capBytes
    : trialCapBytes != null
    ? trialCapBytes
    : Number.isFinite(rawTotalStorageBytes) && rawTotalStorageBytes > 0
      ? rawTotalStorageBytes
      : meta.storageGB * 1_000_000_000
  const usedBytes = contextUsage?.used_bytes ?? 0
  // Spec §16.3 decision 4: `BillingUsage.percentage` is the server's fraction
  // 0.0–1.0, so the bar renders `percentage * 100`. Use it only while the
  // displayed total is the same quota the server measured against; a trial cap
  // or an unrefreshed add-on override makes the displayed total differ, and a
  // derived ratio is then the only honest number.
  const serverPercent = contextUsage?.percentage
  const usedPercent =
    serverPercent != null &&
    Number.isFinite(serverPercent) &&
    contextUsage?.plan_limit_bytes === totalStorageBytes
      ? serverPercent * 100
      : totalStorageBytes > 0
        ? (usedBytes / totalStorageBytes) * 100
        : 0

  // SEPA two-path (task 0941). A directdebit mandate can only be charged
  // off-session (settles in a few days), so the storage-update dialog offers an
  // extra "pay now to activate instantly" path. creditcard / null keep the
  // immediate-charge UX.
  const isSepaMandate = sub?.mandate_method === 'directdebit'

  // Task 1605 — cancelling-panel copy (never-paid trial vs. paid cancel) and
  // the active-trial 25 GB cap. Pure helpers in ../lib/trial-limits-copy.ts.
  const cancelCopy = cancelledCardCopy(sub, meta.label)
  const trialCapped = isTrialCapped(sub)
  // Task 2106 — a trial held for the bank's confirmation. ONE date formatter for every date that
  // belongs to the hold (the Amsterdam day, en-GB), whichever surface shows it.
  const heldUntil = confirmPaymentBy(sub)
  const trialDateLabel = (iso: string | null): string => holdDateLabel(iso, heldUntil !== null, formatDate)

  // Storage slider derived values
  // Task 1842: a no-card trial has no subscription, so there is no add-on to buy; the Manage
  // storage section is hidden for it and the near-cap line must not point at it.
  const canAddStorage = planCanAddStorage(effectivePlan) && !noCardTrial
  // For a plan that is not active an older server answers the add-ons as if the account were Free;
  // the subscription then has the real amounts.
  const planAddons =
    addonState && addonState.plan === 'free' && effectivePlan !== 'free' && sub?.status !== 'active' ? null : addonState
  const baseTB = planAddons?.base_storage_tb || planBaseTB(effectivePlan)
  const rawMaxExtraTB = planAddons
    ? planAddons.max_storage_tb - planAddons.base_storage_tb
    : planMaxExtraTB(effectivePlan)
  const maxExtraTB = Number.isFinite(rawMaxExtraTB) && rawMaxExtraTB > 0 ? rawMaxExtraTB : 0
  const maxTotalTB = baseTB + maxExtraTB
  const currentExtraTB = planAddons?.extra_storage_tb ?? sub?.extra_storage_tb ?? 0
  const addonPending = addonPendingFromTB !== null && currentExtraTB === addonPendingFromTB
  // Task 1706 — the "Current total" readout prefers the server-truth quota
  // (drive-context /files/usage, bonus-inclusive get_user_quota bytes) over
  // the TB-integer reconstruction (baseTB + currentExtraTB); addonState's TB
  // fields stay authoritative for the add-on axis (quantities/prices) only.
  // Task 1706 review #132-A — the same transient override applies here (fresh
  // add-on bytes win only when positive); decision logic unit-tested in
  // test/1706-storage-authority.test.ts.
  const currentTotalStorageBytes = resolveCurrentTotalBytes(
    contextPlanLimitBytes,
    addonState?.effective_storage_bytes,
    addonAuthorityOverride,
    (baseTB + currentExtraTB) * 1_000_000_000_000,
  )
  // Task 1706 review #132-B — reconcile the displayed total against the
  // base+extra parts the parenthetical names: a bonus-inclusive total is
  // larger than base+extra, so the remainder is surfaced as a neutral
  // "additional storage" term (no web payload exposes a bonus-specific
  // field — see storage-totals.ts) and irreconcilable parts omit the
  // parenthetical instead of contradicting the total.
  const currentAllocation = storageAllocationBreakdown(currentTotalStorageBytes, baseTB, currentExtraTB)
  // One change at a time: a plan switch or an ending plan replaces what the storage would do.
  const storageCanWait =
    !sub?.pending_downgrade_plan && (sub?.status === 'active' || sub?.status === 'trialing' || sub?.status === 'past_due')
  const pendingStorage: (Subscription & PendingStorageFields) | StorageAddonState | null =
    planAddons?.schedules_lowering ? planAddons : sub
  const waitingStorage = storageCanWait
    ? resolveWaitingStorage({
        pending: pendingStorage,
        currentTB: currentExtraTB,
        baseTB,
        currentTotalBytes: currentTotalStorageBytes,
        renewalAt: sub?.current_period_end ?? null,
      })
    : null
  // The extra storage that a cycle switch takes along at the renewal.
  const switchedExtraTB = waitingStorage?.pendingTB ?? currentExtraTB
  const schedulesLowering = planAddons
    ? planAddons.schedules_lowering
    : sub !== null && 'pending_extra_storage_tb' in sub
  // Untouched, the slider rests on the amount chosen last: the waiting one, else what is in use.
  const sliderTB = pickedTB ?? waitingStorage?.pendingTB ?? currentExtraTB
  const sliderChange = storageChange({
    currentTB: currentExtraTB,
    pendingTB: waitingStorage?.pendingTB ?? null,
    requestedTB: sliderTB,
    schedules: schedulesLowering,
  })
  const sliderChanged = sliderChange !== 'none'
  // The per-TB add-on rate PER MONTH, whatever the cycle: server field, then the WASM ladder's
  // marginal TB, then €10.99.
  const addonRateCents =
    sub?.addon_per_tb_cents != null && sub.addon_per_tb_cents > 0
      ? sub.addon_per_tb_cents
      : (planMonthlyCostCents(effectivePlan, 1) - planMonthlyCostCents(effectivePlan, 0)) || 1099
  const billedYearly = sub?.billing_cycle === 'yearly'
  // One extra TB for the customer's own cycle: a year of it costs twelve months.
  const addonPerTbCents = addonRateCents * (billedYearly ? 12 : 1)
  // The plan without add-ons for the customer's own cycle, from the subscription; the stored plan
  // price (task 1701, never the compiled-in one) when the server does not say.
  const serverBasePlanCents = sub?.base_plan_cents
  const basePlanCents =
    serverBasePlanCents != null && serverBasePlanCents > 0
      ? serverBasePlanCents
      : Math.round((billedYearly ? currentPriceYearly : currentPriceMonthly) * 100)
  const currentCostCents = basePlanCents + currentExtraTB * addonPerTbCents
  const newCostCents = basePlanCents + sliderTB * addonPerTbCents
  // Bonus storage counts too, so the limits follow the total the server enforces.
  const { nowBytes: storageNowBytes, thenBytes: sliderTotalBytes } = storageTotals({
    currentTotalBytes: currentTotalStorageBytes,
    baseTB,
    currentTB: currentExtraTB,
    requestedTB: sliderTB,
  })
  const lowestTB = lowestExtraTB({ usedBytes, nowBytes: storageNowBytes, currentTB: currentExtraTB })
  // What is planned stays reachable, also when more is stored since.
  const sliderMin = Math.min(lowestTB, waitingStorage?.pendingTB ?? lowestTB)
  // Keeping or raising what is in use now is never a reduction.
  const wouldReduceBelowUsage = sliderTB < currentExtraTB && sliderTotalBytes < usedBytes

  // Who may buy here. A paying web customer changes a plan they hold; everybody else makes a first
  // purchase.
  const billedByApple = purchaseAccess.kind === 'apple'
  const purchase = purchaseGate(purchaseAccess, holdsWebPlan(sub, purchaseAccess, noCardTrial !== null))
  const pendingPlanLabel = sub?.pending_downgrade_plan
    ? planMeta[sub.pending_downgrade_plan]?.label ?? sub.pending_downgrade_plan
    : null
  const renewalDue = renewalIsDue(waitingStorage?.effectiveAt ?? sub?.current_period_end)
  // The other billing cycle that starts at the end of this period.
  const cycleSwitch = billedByApple || givenPlan ? null : waitingCycleSwitch(sub)
  // From the day of a charge until its payment is in, the server refuses every change to that charge.
  const chargeDue =
    renewalIsDue(sub?.current_period_end) &&
    !givenPlan &&
    (sub?.status === 'active' || (sub?.status === 'trialing' && sub.trial_auto_converts === true))
  const lowerPlanBlocked = lowerPlanBlockedLine({
    status: sub?.status,
    given: givenPlan,
    chargeDue,
    firstCharge: periodIsTrial(sub),
    planLabel: meta.label,
    nextPlanLabel: pendingPlanLabel,
  })
  const canSwitchCycle =
    (sub?.status === 'active' || sub?.status === 'trialing') &&
    effectivePlan !== 'free' &&
    !givenPlan &&
    !chargeDue &&
    !cycleSwitch &&
    !sub.pending_downgrade_plan &&
    !noCardTrial &&
    !billedByApple
  const storageBlocked = storageBlockedLine({
    status: sub?.status,
    inTrial: !!sub?.trial_ends_at && new Date(sub.trial_ends_at).getTime() > Date.now(),
    planLabel: meta.label,
    nextPlanLabel: pendingPlanLabel,
    renewalDate: sub?.current_period_end ? formatDate(sub.current_period_end) : null,
    renewalDue,
    cycleSwitch: cycleSwitch ? { to: cycleSwitch.to, dateLabel: formatDate(cycleSwitch.startsAt) } : null,
  })
  /** A plan's own price and size for the customer's cycle, from the catalogue the page loaded. */
  function planTotals(planId: string): { priceCents: number; storageBytes: number } {
    const fromApi = plans?.find((plan) => plan.id === planId)
    const known = planMeta[planId] ?? planMeta.free
    const euros = billedYearly
      ? fromApi?.price_yearly_eur ?? known.priceYearly
      : fromApi?.price_eur ?? known.priceMonthly
    return { priceCents: Math.round(euros * 100), storageBytes: fromApi?.storage_bytes || known.storageGB * 1_000_000_000 }
  }
  // The extra storage that is left when the next renewal comes.
  const renewalExtraTB = sub?.pending_downgrade_plan ? 0 : switchedExtraTB
  function recheckPurchase() {
    recheckPurchaseAccess()
    // "You already have a plan": what this page shows is behind, so read it all again.
    if (purchase === 'has_plan') {
      refreshPlanDetails()
      void loadData()
    }
  }

  /* ── Computed values for the template ──────────────── */

  const allUpgradePlans = plans?.length
    ? plans
        .filter((plan) => plan.id !== 'free' && plan.is_active !== false)
        .map(upgradeCardFromApiPlan)
    : fallbackUpgradePlanIds.map(upgradeCardFromFallback)
  const currentSortOrder = allUpgradePlans.find((plan) => plan.id === effectivePlan)?.sortOrder ?? planRank[effectivePlan]
  // Only plans strictly ABOVE the user's current tier are real upgrade targets.
  // Task 1057 — Teams (slug `business`) is COMING SOON and must NEVER be offered
  // as an upgrade (no "Upgrade to Teams" CTA anywhere). Exclude any coming-soon
  // plan from the upgrade set, so for a Pro user `nextPlan` is null → the
  // Current-plan card renders no upgrade CTA.
  const upgradePlans = allUpgradePlans
    .filter((plan) => plan.id !== effectivePlan)
    .filter((plan) => !planMeta[plan.id]?.comingSoon)
    .filter((plan) => currentSortOrder === undefined || plan.sortOrder > currentSortOrder)
    .sort((a, b) => a.sortOrder - b.sortOrder)
  // Derive the primary-CTA target from the CURRENT plan: the lowest tier strictly
  // above what the user holds. When none exists (e.g. on Pro), there is no upgrade
  // CTA at all — never offer an upgrade to the tier the user is already on.
  const nextPlanDetails = upgradePlans[0] ?? null
  const nextPlan = nextPlanDetails?.id ?? null
  const selectedApiPlan = plans?.find((plan) => plan.id === upgradePlan)
  const upgradePlanDetails = selectedApiPlan
    ? upgradeCardFromApiPlan(selectedApiPlan, 0)
    : upgradeCardFromPlanMeta(upgradePlan)

  const billingInterval: 'month' | 'year' = sub?.billing_cycle === 'yearly' ? 'year' : 'month'

  /* ── Plan-price breakdown from SERVER truth (task 0947) ──────────────
     The headline used to lump base plan + every extra-TB add-on into one
     number, recomputed CLIENT-SIDE via the WASM `planMonthlyCostCents` with a
     hard-coded €10.99/TB — which could drift from what Mollie actually bills
     (the founder saw one bare monthly figure). We now render a coherent
     breakdown straight from the `/billing/subscription` response:
       - basePlanCents:    server `base_plan_cents` (catalog base, no add-ons), above
       - addonPerTbCents:  server `addon_per_tb_cents` for the customer's cycle, above
       - extraStorageCostCents: extra TB × the server per-TB price
       - basePriceCents:   the authoritative monthly/period TOTAL —
                           `mollie_amount_cents` when present, else base + add-on.
     Fallbacks keep this working before the server field change is deployed
     (server fields absent → fall back to the old client recompute). */
  const serverAddonCents = sub?.addon_cents
  const serverMollieAmountCents = sub?.mollie_amount_cents

  const extraStorageCostCents =
    serverAddonCents != null
      ? serverAddonCents
      : (currentExtraTB > 0 ? currentExtraTB * addonPerTbCents : 0)

  // Authoritative period total: prefer what Mollie actually charges; else
  // base + add-on (server-derived where available, else the old WASM recompute).
  const basePriceCents =
    serverMollieAmountCents != null && serverMollieAmountCents > 0
      ? serverMollieAmountCents
      : (serverBasePlanCents != null
          ? basePlanCents + extraStorageCostCents
          : (currentCostCents > 0
              ? currentCostCents
              : (sub?.billing_cycle === 'yearly' ? Math.round(currentPriceYearly * 100) : Math.round(currentPriceMonthly * 100))))

  return {
    searchParams,
    setSearchParams,
    showToast,
    navigate,
    location,
    view,
    setView,
    contextUsage,
    contextPlanDetails,
    refreshPlanDetails,
    refreshUsage,
    accountDocument,
    accountStateLabel,
    trialOffer,
    noCardTrial,
    trialEnded,
    startNoCardTrial,
    sub,
    setSub,
    invoices,
    setInvoices,
    creditNotes,
    setCreditNotes,
    transactions,
    setTransactions,
    plans,
    setPlans,
    files,
    setFiles,
    loading,
    error,
    refreshFailed,
    subRead,
    loadState,
    upgradeOpen,
    setUpgradeOpen,
    upgradePlan,
    setUpgradePlan,
    upgradeCycle,
    setUpgradeCycle,
    portalLoading,
    setPortalLoading,
    payOverdueLoading,
    setPayOverdueLoading,
    flow,
    dispatchFlow,
    cancelStep,
    cancelConfirm,
    setCancelStep,
    setCancelConfirm,
    trialCancelConfirm,
    setTrialCancelConfirm,
    cycleSwitchConfirm,
    setCycleSwitchConfirm,
    upgradeConfirm,
    setUpgradeConfirm,
    cancelLoading,
    setCancelLoading,
    reactivateLoading,
    setReactivateLoading,
    pauseLoading,
    setPauseLoading,
    resumeLoading,
    setResumeLoading,
    cycleSwitchLoading,
    setCycleSwitchLoading,
    resumeCheckoutLoading,
    setResumeCheckoutLoading,
    trialUsed,
    convertLoading,
    setConvertLoading,
    showUpgraded,
    upgradedDismissTimer,
    intentRef,
    intentReadRef,
    returnIsReactivation,
    pendingCheckout,
    setPendingCheckoutState,
    resetMessageConsumedRef,
    reflectsUpgrade,
    addonState,
    setAddonState,
    sliderTB,
    setPickedTB,
    addonSaving,
    setAddonSaving,
    addonAuthorityOverride,
    setAddonAuthorityOverride,
    addonPreview,
    setAddonPreview,
    addonPreviewLoading,
    setAddonPreviewLoading,
    addonInstantPayLoading,
    setAddonInstantPayLoading,
    addonPending,
    setAddonPendingFromTB,
    downgradeTarget,
    setDowngradeTarget,
    cancellingDowngrade,
    setCancellingDowngrade,
    upgradeNextAvailableLabel,
    invoiceSendEmail,
    setInvoiceSendEmail,
    invoiceEmail,
    setInvoiceEmail,
    saveInvoicePref,
    savingInvoicePrefs,
    setSavingInvoicePrefs,
    paymentMethod,
    setPaymentMethod,
    pmLoaded,
    setPmLoaded,
    exportingTransactions,
    setExportingTransactions,
    loadData,
    reconcileOnSignal,
    dismissUpgraded,
    effectivePlan,
    meta,
    periodLine,
    givenPlan,
    subscribedTrial,
    firstChargeAt,
    cycleSwitch,
    canSwitchCycle,
    lowerPlanBlocked,
    hasUsedTrial,
    accountState,
    hasNoPlan,
    planIntent,
    hasPlanParam,
    showPlanIntent,
    planIntentPayNow,
    planIntentTrialEligible,
    apiPlan,
    currentPriceMonthly,
    currentPriceYearly,
    planCentsFor,
    targetCycleTotalCents,
    switchedExtraTB,
    targetCycleTotalLabel,
    trialCapBytes,
    contextPlanLimitBytes,
    rawTotalStorageBytes,
    totalStorageBytes,
    usedBytes,
    usedPercent,
    isSepaMandate,
    cancelCopy,
    trialCapped,
    heldUntil,
    trialDateLabel,
    canAddStorage,
    baseTB,
    rawMaxExtraTB,
    maxExtraTB,
    maxTotalTB,
    currentExtraTB,
    currentTotalStorageBytes,
    currentAllocation,
    sliderChanged,
    sliderChange,
    waitingStorage,
    schedulesLowering,
    currentCostCents,
    newCostCents,
    storageNowBytes,
    sliderTotalBytes,
    storageBlocked,
    renewalDue,
    renewalExtraTB,
    planTotals,
    pendingPlanLabel,
    lowestTB,
    sliderMin,
    wouldReduceBelowUsage,
    billedByApple,
    purchase,
    purchaseChecking,
    recheckPurchase,
    allUpgradePlans,
    currentSortOrder,
    upgradePlans,
    nextPlanDetails,
    nextPlan,
    selectedApiPlan,
    upgradePlanDetails,
    billingInterval,
    serverBasePlanCents,
    serverAddonCents,
    serverMollieAmountCents,
    addonPerTbCents,
    basePlanCents,
    extraStorageCostCents,
    basePriceCents,
  }
}

export type BillingData = ReturnType<typeof useBillingData>
