/**
 * Storage add-on purchases on the billing page: the preview/confirm pair for a
 * SEPA mandate change and the instant card checkout path.
 *
 * Split out of `useBillingActions` (task W sweep), unchanged.
 *
 * A lowering is planned for the renewal and can be taken back until then: nothing is charged.
 *
 * Must not: render, or own the add-on slider state.
 */

import { useState } from 'react'
import {
  getStorageAddons,
  getSubscription,
  updatePaymentMethod,
  previewStorageAddons,
  updateStorageAddons,
  createStorageAddonCheckout,
} from '../../lib/api'
import { handleBillingResetTestMode } from '../../lib/billing-reset'
import { formatSize } from '../../lib/format'
import {
  loweringBlockedCopy,
  loweringLine,
  previewedStorageChange,
  storagePriceLabel,
  storageTotals,
} from '../../lib/storage-change'
import { formatDate } from './upgrade-plans'
import { setPendingCheckout, clearPendingCheckout, makePreState } from '../../lib/pending-checkout'
import type { StorageAddonState } from '../../lib/api'
import type { BillingData } from './use-billing-data'

type StorageAddonDeps = Pick<
  BillingData,
  | 'sliderTB'
  | 'setPickedTB'
  | 'addonPreview'
  | 'waitingStorage'
  | 'schedulesLowering'
  | 'currentExtraTB'
  | 'currentTotalStorageBytes'
  | 'baseTB'
  | 'setSub'
  | 'setAddonPreview'
  | 'setAddonPreviewLoading'
  | 'setAddonSaving'
  | 'setAddonState'
  | 'setAddonPending'
  | 'setAddonAuthorityOverride'
  | 'setAddonInstantPayLoading'
  | 'refreshUsage'
  | 'refreshPlanDetails'
  | 'loadData'
  | 'setPendingCheckoutState'
  | 'showToast'
  | 'effectivePlan'
  | 'sub'
>

export interface StorageAddonFlow {
  handlePreviewStorageAddon: () => Promise<void>
  handleConfirmStorageAddon: () => Promise<void>
  /** Take a waiting lowering back: the storage that is in use now stays, free of charge. */
  handleKeepStorage: () => Promise<void>
  keepingStorage: boolean
  handleStorageAddonInstantPay: () => Promise<void>
}

export function useStorageAddons(data: StorageAddonDeps): StorageAddonFlow {
  const {
    sliderTB,
    setPickedTB,
    addonPreview,
    waitingStorage,
    schedulesLowering,
    currentExtraTB,
    currentTotalStorageBytes,
    baseTB,
    setSub,
    setAddonPreview,
    setAddonPreviewLoading,
    setAddonSaving,
    setAddonState,
    setAddonPending,
    setAddonAuthorityOverride,
    setAddonInstantPayLoading,
    refreshUsage,
    refreshPlanDetails,
    loadData,
    setPendingCheckoutState,
    showToast,
    effectivePlan,
    sub,
  } = data
  const [keepingStorage, setKeepingStorage] = useState(false)

  async function handlePreviewStorageAddon() {
    setAddonPreviewLoading(true)
    try {
      const preview = await previewStorageAddons({ extra_storage_tb: sliderTB })
      if (preview.requires_payment_method && preview.is_upgrade) {
        // Redirect to the native payment-method update flow (hosted card
        // checkout) so the user can add a card, then come back.
        try {
          const result = await updatePaymentMethod()
          window.location.href = result.url
          return
        } catch {
          // fall through
        }
        showToast({
          icon: 'x',
          title: 'Payment method required',
          description: 'Add a payment method before upgrading storage.',
          danger: true,
        })
        return
      }
      setAddonPreview(preview)
    } catch (err) {
      showToast({
        icon: 'x',
        title: 'Could not preview storage change',
        description: loweringBlockedCopy(err) ?? (err instanceof Error ? err.message : 'Please try again.'),
        danger: true,
      })
    } finally {
      setAddonPreviewLoading(false)
    }
  }

  /** Draw what the server answered to an applied change, and read the price it now holds. */
  async function showApplied(result: StorageAddonState) {
    setAddonState(result)
    setPickedTB(null)
    window.dispatchEvent(new Event('beebeeb:plan-changed'))
    getSubscription().then(setSub, () => { /* the next load catches up */ })
    // Task 1706 review #132-A — make the usage refresh awaitable and its
    // outcome observable: on success the drive-context `/files/usage` is
    // fresh and the normal server-truth-first hierarchy renders correctly;
    // on failure the context value is KNOWN-stale, so the transient
    // override keeps the just-applied response's effective_storage_bytes
    // authoritative until the next successful contextUsage refresh clears
    // it (effect keyed on contextUsage identity).
    try {
      const usageFresh = await refreshUsage()
      if (!usageFresh) setAddonAuthorityOverride(true)
    } catch {
      setAddonAuthorityOverride(true)
    }
    refreshPlanDetails()
  }

  /** What the person is told after a change that charged nothing or was charged at once. */
  function appliedToast(result: StorageAddonState, requestedTB: number): { title: string; description: string } {
    const { nowBytes } = storageTotals({
      currentTotalBytes: currentTotalStorageBytes,
      baseTB,
      currentTB: currentExtraTB,
      requestedTB: currentExtraTB,
    })
    const plannedTB = result.pending_extra_storage_tb ?? null
    if (plannedTB !== null) {
      const { thenBytes } = storageTotals({
        currentTotalBytes: currentTotalStorageBytes,
        baseTB,
        currentTB: currentExtraTB,
        requestedTB: plannedTB,
      })
      const at = result.pending_storage_effective_at ?? sub?.current_period_end ?? null
      const cents = result.pending_storage_amount_cents ?? null
      return {
        title: 'Storage change planned',
        description: `${loweringLine({
          nowBytes,
          thenBytes,
          dateLabel: at ? formatDate(at) : null,
          priceLabel: cents !== null ? storagePriceLabel(cents, sub?.billing_cycle === 'yearly') : null,
        })}. Nothing was charged.`,
      }
    }
    if (result.schedules_lowering && requestedTB === currentExtraTB) {
      return { title: `Keeping ${formatSize(nowBytes)}`, description: 'Nothing was charged.' }
    }
    return {
      title: 'Storage updated',
      description:
        result.effective_storage_bytes > 0
          ? `Your vault is now ${formatSize(result.effective_storage_bytes)}.`
          : 'Your new storage is ready.',
    }
  }

  async function handleConfirmStorageAddon() {
    if (!addonPreview) return
    const requestedTB = addonPreview.extra_storage_tb
    setAddonSaving(true)
    try {
      const change = previewedStorageChange(addonPreview, {
        currentTB: currentExtraTB,
        pendingTB: waitingStorage?.pendingTB ?? null,
        schedules: schedulesLowering,
      })
      if (change === 'take_back' && !(await loweringStillWaits())) return
      const result = await updateStorageAddons({ extra_storage_tb: requestedTB })
      setAddonPreview(null)
      // SEPA mandate charges settle off-session (a few days) — the apply response
      // carries pending:true and the grant is deferred. Surface an honest pending
      // state instead of claiming the vault already grew. (task 0941)
      if (result.pending) {
        setAddonPending(true)
        showToast({
          icon: 'clock',
          title: 'Storage upgrade pending',
          description: 'Your SEPA mandate is being charged — the extra storage activates in a few days, once the payment settles.',
        })
      } else {
        showToast({ icon: 'check', ...appliedToast(result, requestedTB) })
      }
      await showApplied(result)
    } catch (err) {
      const resetMessage = await handleBillingResetTestMode(err, {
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
      showToast({
        icon: 'x',
        title: 'Could not update storage',
        description: loweringBlockedCopy(err) ?? (err instanceof Error ? err.message : 'Please try again.'),
        danger: true,
      })
    } finally {
      setAddonSaving(false)
    }
  }

  /**
   * Taking a lowering back sends the amount in use. If the renewal went by while this page was open,
   * that amount is no longer in use and sending it would buy it again, so ask the server first.
   */
  async function loweringStillWaits(): Promise<boolean> {
    const fresh = await getStorageAddons()
    if (fresh?.extra_storage_tb === currentExtraTB && fresh.pending_extra_storage_tb != null) return true
    setAddonPreview(null)
    await loadData()
    showToast({
      icon: 'info',
      title: 'Your storage has changed',
      description: 'The page now shows what you have. Nothing was charged.',
    })
    return false
  }

  async function handleKeepStorage() {
    setKeepingStorage(true)
    try {
      if (!(await loweringStillWaits())) return
      const result = await updateStorageAddons({ extra_storage_tb: currentExtraTB })
      showToast({ icon: 'check', ...appliedToast(result, currentExtraTB) })
      await showApplied(result)
    } catch (err) {
      showToast({
        icon: 'x',
        title: 'Could not keep your storage',
        description: err instanceof Error ? err.message : 'Please try again.',
        danger: true,
      })
    } finally {
      setKeepingStorage(false)
    }
  }

  /**
   * Pay-now-to-activate-instantly path (task 0941, SEPA two-path). Instead of
   * charging the SEPA mandate (which settles in a few days), redirect to a hosted
   * Mollie one-off payment that grants the storage instantly via webhook. Creates
   * NO mandate charge. Mirrors createCheckoutSession's redirect.
   */
  async function handleStorageAddonInstantPay() {
    setAddonInstantPayLoading(true)
    try {
      const { checkout_url, payment_id } = await createStorageAddonCheckout({
        extra_storage_tb: addonPreview?.extra_storage_tb ?? sliderTB,
      })
      // F2 (task 0946): persist a pre-checkout intent so the upgraded return can
      // reconcile against the PRE-state (a storage add-on leaves plan/cycle
      // untouched — only extra_storage_tb rises — so without a pre snapshot the
      // confirmation had no baseline and false-failed). kind:'storage' routes the
      // reconcile to the storage-delta path. cycle mirrors the current cycle.
      // `payment_id` (task 0957): the server now returns the provider checkout
      // id for THIS instant-pay charge — this was the one checkout path the
      // spec named explicitly as writing no reconcilable intent at all.
      setPendingCheckout(
        'storage',
        effectivePlan,
        sub?.billing_cycle ?? 'monthly',
        makePreState(sub),
        payment_id,
      )
      window.location.href = checkout_url
    } catch (err) {
      const resetMessage = await handleBillingResetTestMode(err, {
        refreshPlanDetails,
        reloadLocal: loadData,
        clearPendingCheckout: () => {
          clearPendingCheckout()
          setPendingCheckoutState(null)
        },
      })
      if (resetMessage) {
        showToast({ icon: 'info', title: 'Subscription reset', description: resetMessage })
        setAddonInstantPayLoading(false)
        return
      }
      showToast({
        icon: 'x',
        title: 'Could not start instant payment',
        description: err instanceof Error ? err.message : 'Please try again.',
        danger: true,
      })
      setAddonInstantPayLoading(false)
    }
  }

  return {
    handlePreviewStorageAddon,
    handleConfirmStorageAddon,
    handleKeepStorage,
    keepingStorage,
    handleStorageAddonInstantPay,
  }
}
