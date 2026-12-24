// Said before a passkey is made: which copy of the master key Beebeeb stores with it, and what that is for.
import { BBButton, Icon } from '@beebeeb/shared'
import { useFocusTrap } from '../hooks/use-focus-trap'
import { PASSKEY_COPY_NOTICE } from '../lib/passkey-errors'

interface PasskeyCopyNoticeProps {
  open: boolean
  /** The browser's own dialog opens on this press and can cover the page. */
  onContinue: () => void
  onCancel: () => void
}

export function PasskeyCopyNotice({ open, onContinue, onCancel }: PasskeyCopyNoticeProps) {
  const trapRef = useFocusTrap<HTMLDivElement>(open)
  if (!open) return null

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center px-4">
      <div className="absolute inset-0 bg-ink/20" />
      <div
        ref={trapRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="passkey-copy-title"
        aria-describedby="passkey-copy-text"
        onKeyDown={(event) => {
          if (event.key === 'Escape') onCancel()
          if (event.key === 'Enter' && event.repeat) event.preventDefault()
        }}
        className="relative w-full max-w-[420px] bg-paper border border-line-2 rounded-xl shadow-3 overflow-hidden"
      >
        <div className="px-xl py-lg border-b border-line">
          <div className="flex items-center gap-2.5">
            <Icon name="key" size={14} className="text-ink" />
            <span id="passkey-copy-title" className="text-sm font-semibold text-ink">
              Before you add this passkey
            </span>
          </div>
        </div>
        <div className="p-xl">
          <p id="passkey-copy-text" className="text-[12.5px] text-ink-2 leading-relaxed mb-lg">
            {PASSKEY_COPY_NOTICE}
          </p>
          <div className="flex justify-end gap-2">
            <BBButton size="md" onClick={onCancel}>
              Cancel
            </BBButton>
            <BBButton size="md" variant="amber" onClick={onContinue}>
              Continue
            </BBButton>
          </div>
        </div>
      </div>
    </div>
  )
}
