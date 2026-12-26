// / : who is signed in, the apps this account opens, and where the rest of the settings live.
import { Link } from 'react-router-dom'
import { BBChip, BBProductIcon, Icon, type IconName } from '@beebeeb/shared'
import { useVisit } from '../return'
import { useSession } from '../session'
import { StationMark } from '../station-mark'
import { AccountShell, DRIVE_URL, PageHeader, Row, useSignInSwitch } from '../shell'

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
  { name: 'Station', what: 'The Beebeeb Stations you run at home or at work', host: 'station.beebeeb.io', url: 'https://station.beebeeb.io/', mark: 'station' },
]

function AppMark({ mark }: { mark: App['mark'] }) {
  if (mark === 'station') return <StationMark size={32} />
  return <BBProductIcon product={mark} size={32} />
}

const IN_DRIVE: { label: string; what: string; path: string; icon: IconName }[] = [
  { label: 'Plan and billing', what: 'Your plan, invoices and payment method', path: '/settings/billing', icon: 'cloud' },
  { label: 'Profile and email', what: 'Your name and the email you sign in with', path: '/settings/profile', icon: 'users' },
  { label: 'Password and master key', what: 'Change your password, or check your master key', path: '/settings/security', icon: 'key' },
  { label: 'Delete account', what: 'Confirm with a link we email you, then 30 days to change your mind', path: '/settings/delete-account', icon: 'trash' },
]

/** With the server's switch on, the password and the email are changed here; the rest stays in Drive. */
const IN_DRIVE_SWITCH_ON = IN_DRIVE.filter((item) => item.path !== '/settings/security' && item.path !== '/settings/profile')

const HERE: { label: string; what: string; to: string; icon: IconName }[] = [
  { label: 'Change password', what: 'Change the password you sign in with', to: '/password', icon: 'key' },
  { label: 'Change email', what: 'The email you sign in with', to: '/email', icon: 'mail' },
]

export function Overview() {
  const { user } = useSession()
  const switchOn = useSignInSwitch() === 'on'
  const twoStep = !!user?.totp_enabled
  // A visit from an -ios app shows no plan or price link (App Review 3.1.1).
  const { ios } = useVisit()

  return (
    <AccountShell>
      <PageHeader
        title="Your account"
        subtitle={
          <>
            Signed in as <span className="text-ink-2 font-medium break-all">{user?.email}</span>.{' '}
            {switchOn
              ? 'You sign in to Drive and Pass with this account.'
              : 'Drive and Station share this sign-in; Pass signs in and out on its own.'}
          </>
        }
      />

      <Row
        label="Your apps"
        hint={switchOn ? 'Open an app. You sign in to Drive and Pass here.' : 'Open an app. Drive asks for your password once more on a new device, to unlock your keys; Pass has its own sign-in.'}
      >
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
            <Icon name="shield" size={14} className={twoStep ? 'text-green-text shrink-0' : 'text-ink-3 shrink-0'} />
            <span className="flex-1 text-[13px] text-ink">Two-factor authentication</span>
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

      {switchOn && (
        <Row label="Your account" hint="Change the password and the email you sign in with.">
          <ul className="flex flex-col max-w-[560px] border border-line rounded-md overflow-hidden">
            {HERE.map((item) => (
              <li key={item.to} className="border-b border-line last:border-b-0">
                <Link
                  to={item.to}
                  className="flex items-center gap-3 px-3 py-2.5 hover:bg-paper-2 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-amber-deep"
                >
                  <Icon name={item.icon} size={13} className="text-ink-3 shrink-0" />
                  <span className="flex-1 min-w-0">
                    <span className="block text-[13px] text-ink">{item.label}</span>
                    <span className="block text-[11.5px] text-ink-3">{item.what}</span>
                  </span>
                  <Icon name="chevron-right" size={14} className="text-ink-4 shrink-0" />
                </Link>
              </li>
            ))}
          </ul>
        </Row>
      )}

      <Row
        label={switchOn ? 'In Drive' : 'In Drive settings'}
        hint={switchOn ? 'Your plan, invoices and account removal are in Drive.' : 'These use your encryption keys, so for now you change them in Drive.'}
      >
        <ul className="flex flex-col max-w-[560px] border border-line rounded-md overflow-hidden">
          {(switchOn ? IN_DRIVE_SWITCH_ON : IN_DRIVE).filter((item) => !(ios && item.path === '/settings/billing')).map((item) => (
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
