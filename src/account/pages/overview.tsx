// / : who is signed in, the apps this account opens, and where the rest of the settings live.
import { Link } from 'react-router-dom'
import { BBChip, BBProductIcon, Icon, type IconName } from '@beebeeb/shared'
import { useSession } from '../session'
import { AccountShell, DRIVE_URL, PageHeader, Row } from '../shell'

interface App {
  name: string
  what: string
  host: string
  url: string
  mark: 'drive' | 'pass' | 'station'
}

const APPS: App[] = [
  { name: 'Drive', what: 'Your encrypted files and photos', host: 'app.beebeeb.io', url: 'https://app.beebeeb.io/', mark: 'drive' },
  { name: 'Pass', what: 'Your encrypted passwords', host: 'pass.beebeeb.io', url: 'https://pass.beebeeb.io/', mark: 'pass' },
  { name: 'Stations', what: 'The Beebeeb Stations you run at home or at work', host: 'station.beebeeb.io', url: 'https://station.beebeeb.io/', mark: 'station' },
]

function AppMark({ mark }: { mark: App['mark'] }) {
  if (mark === 'station') {
    // No product mark for Stations yet: a tile in the same size, radius and fixed brand colours
    // as the product marks (they do not switch with the theme either).
    return (
      <span
        className="w-8 h-8 flex items-center justify-center shrink-0"
        style={{ borderRadius: '20%', background: '#F5B800', color: '#1A1714' }}
        aria-hidden
      >
        <Icon name="cloud" size={15} />
      </span>
    )
  }
  return <BBProductIcon product={mark} size={32} />
}

const IN_DRIVE: { label: string; what: string; path: string; icon: IconName }[] = [
  { label: 'Plan and billing', what: 'Your plan, invoices and payment method', path: '/settings/billing', icon: 'cloud' },
  { label: 'Profile and e-mail', what: 'Your name and the e-mail you sign in with', path: '/settings/profile', icon: 'users' },
  { label: 'Password and master key', what: 'Change your password, or check your master key', path: '/settings/security', icon: 'key' },
  { label: 'Delete account', what: 'Remove your account and everything in it', path: '/settings/delete-account', icon: 'trash' },
]

export function Overview() {
  const { user } = useSession()
  const twoStep = !!user?.totp_enabled

  return (
    <AccountShell>
      <PageHeader
        title="Your account"
        subtitle={
          <>
            Signed in as <span className="text-ink-2 font-medium break-all">{user?.email}</span>. Drive and Stations
            share this sign-in; Pass signs in and out on its own.
          </>
        }
      />

      <Row label="Your apps" hint="Open an app. Drive asks for your password once more on a new device, to unlock your keys; Pass has its own sign-in.">
        <ul className="flex flex-col gap-2 max-w-[560px]">
          {APPS.map((app) => (
            <li key={app.name}>
              <a
                href={app.url}
                className="group flex items-center gap-3 px-3 py-2.5 bg-paper-2 border border-line rounded-md hover:border-line-2 hover:bg-paper-3/40 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-deep"
              >
                <AppMark mark={app.mark} />
                <span className="flex-1 min-w-0">
                  <span className="block text-[13px] font-medium text-ink">{app.name}</span>
                  <span className="block text-[12px] text-ink-3 truncate">{app.what}</span>
                </span>
                <span className="hidden md:block text-[11px] font-mono text-ink-4">{app.host}</span>
                <Icon name="chevron-right" size={14} className="text-ink-4 group-hover:text-ink-2 shrink-0" />
              </a>
            </li>
          ))}
        </ul>
      </Row>

      <Row label="Signing in" hint="How you prove it's you, and where you are signed in.">
        <div className="flex flex-col gap-2 max-w-[560px]">
          <Link
            to="/security"
            className="flex items-center gap-3 px-3 py-2.5 border border-line rounded-md hover:bg-paper-2 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-deep"
          >
            <Icon name="shield" size={14} className={twoStep ? 'text-green shrink-0' : 'text-ink-3 shrink-0'} />
            <span className="flex-1 text-[13px] text-ink">Two-step sign-in</span>
            {twoStep ? <BBChip variant="green">On</BBChip> : <BBChip>Off</BBChip>}
            <Icon name="chevron-right" size={14} className="text-ink-4 shrink-0" />
          </Link>
          {!twoStep && (
            <p className="text-[12px] text-ink-3 leading-relaxed px-1">
              Turn it on so a stolen password alone can't get into your account.
            </p>
          )}
          <Link
            to="/sessions"
            className="flex items-center gap-3 px-3 py-2.5 border border-line rounded-md hover:bg-paper-2 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-deep"
          >
            <Icon name="clock" size={14} className="text-ink-3 shrink-0" />
            <span className="flex-1 text-[13px] text-ink">Devices and browsers that are signed in</span>
            <Icon name="chevron-right" size={14} className="text-ink-4 shrink-0" />
          </Link>
        </div>
      </Row>

      <Row label="In Drive settings" hint="These use your encryption keys, so for now you change them in Drive.">
        <ul className="flex flex-col max-w-[560px] border border-line rounded-md overflow-hidden">
          {IN_DRIVE.map((item) => (
            <li key={item.path} className="border-b border-line last:border-b-0">
              <a
                href={`${DRIVE_URL}${item.path}`}
                className="flex items-center gap-3 px-3 py-2.5 hover:bg-paper-2 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-amber-deep"
              >
                <Icon name={item.icon} size={13} className="text-ink-3 shrink-0" />
                <span className="flex-1 min-w-0">
                  <span className="block text-[13px] text-ink">{item.label}</span>
                  <span className="block text-[11.5px] text-ink-3">{item.what}</span>
                </span>
                <span className="text-[11px] text-amber-deep shrink-0">Open in Drive</span>
              </a>
            </li>
          ))}
        </ul>
      </Row>
    </AccountShell>
  )
}
