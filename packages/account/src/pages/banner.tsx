// Above the content: the account is frozen, or it is about to be deleted. Nothing when all is well.
import { useSyncExternalStore } from 'react'
import { Icon } from '@beebeeb/shared'
import { useAccount } from '../gate/use-account'
import { day } from './parts'
import type { AccountBannerProps } from '../types'

export function AccountBanner({ account, onPage }: AccountBannerProps) {
  const state = useAccount(account)
  // The snapshot is a string, so a fresh standing object with the same values never re-renders the banner for ever.
  const key = useSyncExternalStore(
    (listener) => account.subscribe(listener),
    () => `${account.standing.frozen}\u0000${account.standing.deletedAfter ?? ''}`,
  )

  if (state.kind !== 'signedIn' || key === 'false\u0000') return null

  const frozen = key.startsWith('true')
  const deletedAfter = key.endsWith('\u0000') ? null : key.slice(key.indexOf('\u0000') + 1)
  const overdue = deletedAfter !== null && new Date(deletedAfter).getTime() < Date.now()

  return (
    <div className="flex flex-col gap-2">
      {frozen && (
        <div role="status" className="flex items-start gap-2.5 px-3.5 py-3 rounded-md bg-amber-bg border border-amber/20">
          <Icon name="lock" size={14} className="text-amber-deep shrink-0 mt-px" />
          <div className="min-w-0">
            <p className="text-[12.5px] font-medium text-ink">Your account is read-only</p>
            <p className="text-[12px] text-ink-2 leading-relaxed">You can read everything, but nothing can be added or changed: a payment is missing, or the account was frozen.</p>
          </div>
          <button
            type="button"
            onClick={() => onPage('plan')}
            className="shrink-0 text-[12px] font-medium text-amber-deep hover:underline cursor-pointer rounded-sm focus-visible:ring-2 focus-visible:ring-amber-deep"
          >
            Open my plan
          </button>
        </div>
      )}
      {deletedAfter !== null && (
        <div role="status" className="flex items-center gap-2.5 px-3.5 py-3 rounded-md bg-amber-bg border border-amber/20">
          <Icon name="clock" size={14} className="text-amber-deep shrink-0" />
          <p className="flex-1 min-w-0 text-[12.5px] font-medium text-ink leading-relaxed">
            {overdue
              ? `Your account was planned to be deleted on ${day(deletedAfter)}. This is not finished yet.`
              : `Your account will be deleted after ${day(deletedAfter)}`}
          </p>
          <button
            type="button"
            onClick={() => onPage('delete-account')}
            className="shrink-0 text-[12px] font-medium text-amber-deep hover:underline cursor-pointer rounded-sm focus-visible:ring-2 focus-visible:ring-amber-deep"
          >
            {overdue ? 'Details' : 'Keep my account'}
          </button>
        </div>
      )}
    </div>
  )
}
