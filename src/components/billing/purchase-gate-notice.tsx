// The plain line shown where purchase buttons would be, with a way to check again.
import { BBButton, Icon } from '@beebeeb/shared'
import { purchaseGateLine, purchaseGateRetry, type PurchaseGate } from '../../lib/can-buy'

interface PurchaseGateNoticeProps {
  gate: PurchaseGate
  checking: boolean
  onRetry: () => void
}

export function PurchaseGateNotice({ gate, checking, onRetry }: PurchaseGateNoticeProps) {
  const line = purchaseGateLine(gate)
  if (line === null) return null
  return (
    <div
      role="status"
      data-testid="purchase-gate"
      data-gate={gate}
      className="flex items-center gap-3 p-3.5 bg-paper-2 border border-line rounded-lg text-sm"
    >
      <Icon name={gate === 'checking' ? 'clock' : 'info'} size={14} className="text-ink-3 shrink-0" />
      <span className="flex-1 text-ink-2">{line}</span>
      {purchaseGateRetry(gate) && (
        <BBButton size="sm" onClick={onRetry} disabled={checking} data-testid="purchase-gate-retry">
          {checking ? 'Checking...' : 'Check again'}
        </BBButton>
      )}
    </div>
  )
}
