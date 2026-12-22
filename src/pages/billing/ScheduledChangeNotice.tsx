/**
 * A change that waits for the renewal: what happens when, and the button that takes it back.
 *
 * Used for a lower plan (the current plan card) and for less extra storage (that card and the
 * storage panel).
 *
 * Must not: own state or call the API.
 */

import { BBButton, Icon } from '@beebeeb/shared'
import { formatDate } from './upgrade-plans'
import { formatSize } from '../../lib/format'
import { loweringLine, storagePriceLabel } from '../../lib/storage-change'
import { useBillingModel } from './model-context'

interface ScheduledChangeNoticeProps {
  title: string
  text: string
  keepLabel: string
  busy: boolean
  disabled?: boolean
  onKeep: () => void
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
        <BBButton variant="default" size="sm" onClick={onKeep} disabled={busy || disabled}>
          {busy ? 'Keeping...' : keepLabel}
        </BBButton>
      </div>
    </div>
  )
}

/** Less extra storage from the renewal; nothing when no lowering waits. */
export function WaitingStorageNotice() {
  const { waitingStorage, sub, billedByApple, keepingStorage, addonSaving, handleKeepStorage } = useBillingModel()
  if (!waitingStorage || billedByApple) return null
  const { nowBytes, thenBytes, effectiveAt, amountCents } = waitingStorage
  const now = formatSize(nowBytes)
  return (
    <ScheduledChangeNotice
      testId="waiting-storage"
      title={loweringLine({
        nowBytes,
        thenBytes,
        dateLabel: effectiveAt ? formatDate(effectiveAt) : null,
        priceLabel: amountCents !== null ? storagePriceLabel(amountCents, sub?.billing_cycle === 'yearly') : null,
      })}
      text={`Nothing is charged now. Going back to ${now} before then is free.`}
      keepLabel={`Keep ${now}`}
      busy={keepingStorage}
      disabled={addonSaving}
      onKeep={() => void handleKeepStorage()}
    />
  )
}
