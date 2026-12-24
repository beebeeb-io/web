/**
 * A change that waits for the renewal: what happens when, and the button that takes it back.
 *
 * Used for a lower plan, for less extra storage and for the other billing cycle, on the first billing page and in the current
 * plan card of the change view.
 *
 * Must not: own state or call the API.
 */

import { BBButton, Icon } from '@beebeeb/shared'
import { formatDate } from './upgrade-plans'
import { formatSize } from '../../lib/format'
import { formatMoneyCents } from '../../lib/billing/money'
import { loweringLine, storagePriceLabel } from '../../lib/storage-change'
import { useBillingModel } from './model-context'

interface ScheduledChangeNoticeProps {
  title: string
  text: string
  /** Without a label and `onKeep` there is no way back any more, so no button. */
  keepLabel?: string
  busy?: boolean
  disabled?: boolean
  onKeep?: () => void
  testId?: string
}

export function ScheduledChangeNotice({ title, text, keepLabel, busy, disabled, onKeep, testId }: ScheduledChangeNoticeProps) {
  return (
    <div className="rounded-lg border border-line-2 bg-paper-2 p-4 space-y-3" data-testid={testId}>
      <div className="flex items-start justify-between gap-3">
        <div className="flex-1 space-y-1.5">
          <div className="flex items-center gap-2">
            <Icon name="clock" size={14} className="text-ink-3 shrink-0" />
            <span className="text-sm font-semibold text-ink">{title}</span>
          </div>
          <p className="text-xs text-ink-2">{text}</p>
        </div>
        {onKeep && (
          <BBButton variant="default" size="sm" onClick={onKeep} disabled={busy || disabled}>
            {busy ? 'Keeping...' : keepLabel}
          </BBButton>
        )}
      </div>
    </div>
  )
}

/** A lower plan from the renewal; nothing when none waits. */
export function WaitingPlanNotice() {
  const {
    sub, meta, pendingPlanLabel, billingInterval, currentExtraTB, renewalDue, usedBytes, planTotals, billedByApple,
    cancellingDowngrade, handleKeepPlan,
  } = useBillingModel()
  const target = sub?.pending_downgrade_plan
  if (!target || !pendingPlanLabel || sub.status === 'cancelling' || billedByApple) return null
  const next = planTotals(target)
  const text = [
    `You keep full ${meta.label} access until then. After that you pay ${formatMoneyCents(next.priceCents)} / ${billingInterval} for ${formatSize(next.storageBytes)}.`,
    currentExtraTB > 0 ? `Your extra storage of ${currentExtraTB} TB ends on that date.` : '',
    usedBytes > next.storageBytes ? tooMuchStoredLine(usedBytes, next.storageBytes) : '',
  ].filter(Boolean).join(' ')
  return (
    <ScheduledChangeNotice
      testId="waiting-plan"
      title={
        renewalDue
          ? `Your plan goes to ${pendingPlanLabel} as soon as your renewal payment is in`
          : `Switching to ${pendingPlanLabel} on ${formatDate(sub.current_period_end)}`
      }
      text={text}
      keepLabel={`Keep ${meta.label}`}
      busy={cancellingDowngrade}
      // The server takes it back only while the plan is active, and not once the renewal may be charged.
      onKeep={!renewalDue && (sub.status === 'active' || sub.status === 'trialing') ? () => void handleKeepPlan() : undefined}
    />
  )
}

function tooMuchStoredLine(usedBytes: number, limitBytes: number): string {
  return `You store ${formatSize(usedBytes)}. From that date uploads stop until you free up ${formatSize(usedBytes - limitBytes)}.`
}

/** The other billing cycle from the end of this period; nothing when no switch waits. */
export function WaitingCycleNotice() {
  const { cycleSwitch, renewalDue, cycleSwitchLoading, handleSwitchBillingCycle, basePriceCents, waitingStorage, pendingPlanLabel } = useBillingModel()
  if (!cycleSwitch) return null
  const yearly = cycleSwitch.to === 'yearly'
  const now = yearly ? 'monthly' : 'annual'
  // With another change planned too, that change names the new price.
  const price = waitingStorage || pendingPlanLabel ? '' : ` Then you pay ${formatMoneyCents(basePriceCents)} / ${yearly ? 'year' : 'month'}.`
  return (
    <ScheduledChangeNotice
      testId="waiting-cycle"
      title={
        renewalDue
          ? `${yearly ? 'Annual' : 'Monthly'} billing starts as soon as your renewal payment is in`
          : `${yearly ? 'Annual' : 'Monthly'} billing starts on ${formatDate(cycleSwitch.startsAt)}`
      }
      text={`Until then your ${now} period goes on${renewalDue ? '' : ' and nothing is charged'}.${price}`}
      keepLabel={`Keep ${now} billing`}
      busy={cycleSwitchLoading}
      onKeep={renewalDue || pendingPlanLabel ? undefined : () => void handleSwitchBillingCycle(yearly ? 'monthly' : 'yearly')}
    />
  )
}

/** Less extra storage from the renewal; nothing when no lowering waits. */
export function WaitingStorageNotice() {
  const {
    waitingStorage, sub, billedByApple, storageBlocked, renewalDue, addonPending, usedBytes, keepingStorage, addonSaving, handleKeepStorage, cycleSwitch,
  } = useBillingModel()
  // A purchase whose debit still runs replaces the lowering.
  if (!waitingStorage || billedByApple || addonPending) return null
  const { nowBytes, thenBytes, effectiveAt, amountCents } = waitingStorage
  const now = formatSize(nowBytes)
  // A planned cycle switch stops new storage, not taking a lowering back.
  const mayKeep = !storageBlocked || cycleSwitch !== null
  const tooMuch = usedBytes > thenBytes ? ` ${tooMuchStoredLine(usedBytes, thenBytes)}` : ''
  // The renewal payment decides from here on; the server refuses to take the lowering back.
  if (renewalDue) {
    return (
      <ScheduledChangeNotice
        testId="waiting-storage"
        title={`Your storage goes to ${formatSize(thenBytes)} as soon as your renewal payment is in`}
        text={`Until then you keep ${now}.${tooMuch}`}
      />
    )
  }
  return (
    <ScheduledChangeNotice
      testId="waiting-storage"
      title={loweringLine({
        nowBytes,
        thenBytes,
        dateLabel: effectiveAt ? formatDate(effectiveAt) : null,
        priceLabel: amountCents !== null ? storagePriceLabel(amountCents, sub?.billing_cycle === 'yearly') : null,
      })}
      text={`Nothing is charged for this now.${!mayKeep ? '' : ` Going back to ${now} before then is free.`}${tooMuch}`}
      keepLabel={`Keep ${now}`}
      busy={keepingStorage}
      disabled={addonSaving}
      onKeep={!mayKeep ? undefined : () => void handleKeepStorage()}
    />
  )
}
