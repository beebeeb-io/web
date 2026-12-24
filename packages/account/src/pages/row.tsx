// The account as one row at the bottom of a side bar: picture, name and email. Opens the app's settings.
import { Icon } from '@beebeeb/shared'
import { useAccount } from '../gate/use-account'
import { appNames } from '../product'
import type { AccountProfile, AccountRowProps } from '../types'

const base = 'flex items-center gap-2.5 rounded-md text-left cursor-pointer hover:bg-paper-3/50 transition-colors focus-visible:ring-2 focus-visible:ring-amber-deep'
const full = `${base} w-full px-2 py-[7px]`
const only = `${base} w-auto p-0 rounded-full`

export function AccountRow({ account, onClick, compact }: AccountRowProps) {
  const state = useAccount(account)

  if (state.kind === 'loading') {
    return (
      <div
        className={compact ? 'p-0' : `${full} pointer-events-none`}
        aria-busy="true"
        aria-label="Loading your account"
      >
        <span className="size-6 shrink-0 rounded-full bg-paper-3 animate-pulse" />
        {!compact && (
          <span className="flex-1 flex flex-col gap-1.5">
            <span className="h-2.5 w-24 rounded-sm bg-paper-3 animate-pulse" />
            <span className="h-2.5 w-32 rounded-sm bg-paper-3 animate-pulse" />
          </span>
        )}
      </div>
    )
  }

  if (state.kind === 'signedOut') {
    return (
      <button
        type="button"
        onClick={onClick}
        aria-label={compact ? 'Sign in' : undefined}
        className={compact ? only : full}
      >
        <span className="size-6 shrink-0 rounded-full bg-amber-bg text-amber-deep flex items-center justify-center" aria-hidden="true">
          <Icon name="users" size={12} />
        </span>
        {!compact && (
          <span className="flex-1 min-w-0">
            <span className="block truncate text-[13px] font-medium text-ink">Sign in</span>
            <span className="block truncate text-[11px] text-ink-3">One Beebeeb account for {appNames()}</span>
          </span>
        )}
      </button>
    )
  }

  return <ProfileRow profile={state.profile} onClick={onClick} compact={compact} />
}

function ProfileRow({ profile, onClick, compact }: { profile: AccountProfile; onClick: () => void; compact?: boolean }) {
  const other = profile.email !== profile.label ? profile.email : null
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={compact ? `Account: ${profile.label}` : undefined}
      className={compact ? only : full}
    >
      <span
        className="size-6 shrink-0 rounded-full bg-amber-bg text-amber-deep flex items-center justify-center text-[11px] font-semibold font-mono"
        aria-hidden="true"
      >
        {profile.initials}
      </span>
      {!compact && (
        <>
          <span className="flex-1 min-w-0">
            <span className="block truncate text-[13px] text-ink-2">{profile.label}</span>
            {other && <span className="block truncate text-[11px] text-ink-3">{other}</span>}
          </span>
          <Icon name="chevron-right" size={12} className="text-ink-3 shrink-0" />
        </>
      )}
    </button>
  )
}
