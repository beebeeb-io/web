// The storage-quota warning with remaining-bytes calculation.
import { useState, useEffect } from 'react'
import { Link } from 'react-router-dom'
import { Icon } from '@beebeeb/shared'
import type { Subscription } from '@beebeeb/shared'
import { formatDocumentDate, formatSize } from '../lib/format'
import { planCanAddStorage } from '../lib/plan-pricing'
import { PAID_CHECKOUT_PATH } from '../lib/account-state'
import { firstChargeAhead, subscribedInTrial } from '../lib/first-charge'
import { isNeverPaidCancelledTrial } from '../lib/trial-limits-copy'

const DISMISS_KEY = 'bb_quota_warning_dismissed_at'
const DISMISS_DURATION_MS = 24 * 60 * 60 * 1000 // 24 hours

interface QuotaWarningProps {
  usedBytes: number
  limitBytes: number
  /** Current plan slug, e.g. "pro", "business" — used to show "Add storage" for eligible plans. */
  planSlug?: string
  /** Tells a trial from a paid plan: in a trial no plan or storage that is bought lifts the limit. */
  subscription?: Subscription | null
}

export function QuotaWarning({ usedBytes, limitBytes, planSlug, subscription = null }: QuotaWarningProps) {
  const [dismissed, setDismissed] = useState(false)

  const usedPct = limitBytes > 0 ? (usedBytes / limitBytes) * 100 : 0

  // Check if previously dismissed within the last 24 hours
  useEffect(() => {
    const stored = localStorage.getItem(DISMISS_KEY)
    if (stored) {
      const dismissedAt = parseInt(stored, 10)
      if (Date.now() - dismissedAt < DISMISS_DURATION_MS) {
        setDismissed(true)
      } else {
        // Expired -- remove stale entry
        localStorage.removeItem(DISMISS_KEY)
      }
    }
  }, [])

  // Don't show below 80%
  if (usedPct < 80) return null

  // Don't show if dismissed (except at 100% -- always show when full)
  if (dismissed && usedPct < 100) return null

  const isFull = usedPct >= 100
  const isCritical = usedPct >= 95

  const cardTrial = (subscription?.status === 'trialing' && subscription.trial_auto_converts === true) || subscribedInTrial(subscription)
  const noCardTrial = !cardTrial && subscription?.status === 'trialing'
  const firstCharge = firstChargeAhead(subscription)
  const storagePlan = !cardTrial && !noCardTrial && !!planSlug && planCanAddStorage(planSlug)
  // The billing page sells storage only to a running plan that is paid here; `is_mock` is one that
  // Apple bills or that we gave.
  const addsStorage = storagePlan && subscription?.status === 'active' && subscription.is_mock !== true
  const cancelledTrial = isNeverPaidCancelledTrial(subscription)
  const fullLine = cancelledTrial
    ? 'Storage full. Uploads are off because you cancelled your trial.'
    : cardTrial
      ? `Storage full. Your full storage starts with your first payment${firstCharge ? ` on ${formatDocumentDate(firstCharge)}` : ''}.`
      : noCardTrial
        ? 'Storage full. Choose a plan to continue uploading.'
        : addsStorage
          ? 'Storage full. Add storage to continue uploading.'
          : storagePlan
            ? 'Storage full. Free up space to continue uploading.'
            : 'Storage full. Upgrade your plan to continue uploading.'

  function handleDismiss() {
    setDismissed(true)
    localStorage.setItem(DISMISS_KEY, String(Date.now()))
  }

  return (
    <div
      role="alert"
      className={`px-5 py-3 border-b flex items-center gap-3 text-sm ${
        isFull
          ? 'bg-red/10 border-red/30'
          : 'bg-amber-bg border-amber/30'
      }`}
    >
      <Icon
        name="shield"
        size={16}
        className={`shrink-0 ${isFull ? 'text-red-text' : 'text-amber-deep'}`}
      />

      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-3">
          <span className={`font-medium ${isFull ? 'text-red-text' : 'text-ink'}`}>
            {isFull
              ? fullLine
              : isCritical
                ? `Almost full -- ${formatSize(usedBytes)} of ${formatSize(limitBytes)} used. New uploads will be blocked when full.`
                : `You've used ${formatSize(usedBytes)} of ${formatSize(limitBytes)}`}
          </span>
        </div>

        {/* Progress bar */}
        <div className="h-[3px] w-full max-w-[240px] rounded-full bg-paper-3 overflow-hidden mt-1.5">
          <div
            className={`h-full rounded-full transition-all ${
              isFull ? 'bg-red' : isCritical ? 'bg-red' : 'bg-amber'
            }`}
            style={{ width: `${Math.min(100, usedPct)}%` }}
          />
        </div>
      </div>

      <Link
        to={noCardTrial ? PAID_CHECKOUT_PATH : '/billing'}
        className={`shrink-0 px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
          isFull
            ? 'bg-red-fill text-on-red hover:brightness-95'
            : 'bg-amber text-on-amber hover:brightness-95 active:brightness-90'
        }`}
      >
        {cardTrial || cancelledTrial ? 'Plan and billing' : noCardTrial ? 'Choose a plan' : addsStorage ? 'Add storage' : storagePlan ? 'Plan and billing' : 'Upgrade'}
      </Link>

      {/* Dismiss button -- not shown when storage is full */}
      {!isFull && (
        <button
          onClick={handleDismiss}
          className="shrink-0 p-1 text-ink-3 hover:text-ink transition-colors cursor-pointer"
          aria-label="Dismiss storage warning"
        >
          <Icon name="x" size={14} />
        </button>
      )}
    </div>
  )
}

// ─── Utility for upload rejection ──────────────────

/**
 * Returns the remaining bytes available under the user's quota.
 * Returns null if usage data is not available.
 */
export function getRemainingBytes(
  usedBytes: number | undefined,
  limitBytes: number | undefined,
): number | null {
  if (usedBytes == null || limitBytes == null) return null
  return Math.max(0, limitBytes - usedBytes)
}
