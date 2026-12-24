// A plan that renews through a store does not stop with the account: the sentence that says so, and the notice before a deletion is asked for.
import { Fragment, useEffect, useState, type MouseEvent } from 'react'
import { BBButton, Icon } from '@beebeeb/shared'
import { useFocusTrap } from '../hooks/use-focus-trap'
import { NOT_DELETED_YET, STORE_WORDS, type Store } from '../lib/account-delete-link'
import { createPressGate } from '../lib/press-gate'

/** `before`: the deletion is still to be asked for or confirmed. `onLink`: may stop the press on the link. */
export function StoreRenewalText({
  stores,
  before = false,
  onLink,
}: {
  stores: Store[]
  before?: boolean
  onLink?: (event: MouseEvent) => void
}) {
  return (
    <>
      {before && `${NOT_DELETED_YET} `}
      {stores.map((store, i) => (
        <Fragment key={store}>
          {i > 0 && ' '}
          {STORE_WORDS[store].text}{' '}
          <a
            href={STORE_WORDS[store].url}
            target="_blank"
            rel="noopener noreferrer"
            onClick={onLink}
            className="text-amber-deep font-medium hover:underline"
            data-testid="store-renewal-link"
          >
            {STORE_WORDS[store].link}
          </a>
        </Fragment>
      ))}
    </>
  )
}

interface StoreRenewalNoticeProps {
  stores: Store[]
  open: boolean
  onContinue: () => void
  onClose: () => void
}

export function StoreRenewalNotice({ stores, open, onContinue, onClose }: StoreRenewalNoticeProps) {
  const trapRef = useFocusTrap<HTMLDivElement>(open)
  const [gate] = useState(() => createPressGate())

  // It opens where the code prompt's red button was, with the focus on the link: the second half of a
  // double press or a held Enter key does nothing.
  useEffect(() => {
    if (open) gate.pause()
  }, [open, gate])

  if (!open) return null

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center px-4" onClick={onClose}>
      <div className="absolute inset-0 bg-ink/20" />
      <div
        ref={trapRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="store-renewal-title"
        aria-describedby="store-renewal-text"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (event.key === 'Escape') onClose()
          if (event.key === 'Enter' && event.repeat) event.preventDefault()
        }}
        className="relative w-full max-w-[420px] bg-paper border border-line-2 rounded-xl shadow-3 overflow-hidden"
        data-testid="store-renewal-notice"
      >
        <div className="px-xl py-lg border-b border-line">
          <div className="flex items-center gap-2.5">
            <Icon name="trash" size={14} className="text-ink" />
            <span id="store-renewal-title" className="text-sm font-semibold text-ink">
              Before you delete your account
            </span>
          </div>
        </div>
        <div className="p-xl">
          <p id="store-renewal-text" className="text-[12.5px] text-ink-2 leading-relaxed mb-lg">
            <StoreRenewalText stores={stores} before onLink={(event) => gate.isPaused() && event.preventDefault()} />
          </p>
          <div className="flex justify-end gap-2">
            <BBButton size="md" onClick={onClose}>
              Cancel
            </BBButton>
            <BBButton size="md" variant="danger" onClick={() => !gate.isPaused() && onContinue()}>
              I know, go on
            </BBButton>
          </div>
        </div>
      </div>
    </div>
  )
}
