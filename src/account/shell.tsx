// The account app's frame: wordmark + "Account", the three pages, and the page rows.
// Same tokens, type sizes and row layout as Drive's settings (settings-shell.tsx), without Drive.
import { useSyncExternalStore, type ReactNode } from 'react'
import { Link, useLocation } from 'react-router-dom'
import { BBLogo, Icon, type IconName } from '@beebeeb/shared'
import { useSession } from './session'

export const DRIVE_URL = 'https://app.beebeeb.io'

// ── The server's switch for the one sign-in (BB_ACCOUNT_SIGNIN), read once per page load ──
// The API's public discovery document says whether the switch is on (authorization_endpoint,
// authorization_code, account:session). Nothing else on the API says so without a session, and
// the web app itself is built the same either way. While checking, or when anything fails, the
// page stays as it was before the switch: the old password and two-step sign-in.
export type SignInSwitch = 'checking' | 'on' | 'off'

let switchState: SignInSwitch = 'checking'
let switchStarted: Promise<void> | null = null
const switchListeners = new Set<() => void>()

function setSwitchState(next: SignInSwitch): void {
  switchState = next
  for (const l of switchListeners) l()
}

function startSwitchCheck(): void {
  if (switchStarted) return
  const base = (import.meta.env.VITE_API_URL as string | undefined) || 'https://api.beebeeb.io'
  if (typeof fetch !== 'function') {
    setSwitchState('off')
    switchStarted = Promise.resolve()
    return
  }
  switchStarted = fetch(`${base}/.well-known/oauth-authorization-server`, {
    headers: { Accept: 'application/json' },
    credentials: 'omit',
    cache: 'no-store',
  })
    .then(async (res) => {
      if (!res.ok) return 'off' as const
      const d = (await res.json()) as {
        authorization_endpoint?: unknown
        grant_types_supported?: unknown
        scopes_supported?: unknown
      }
      const grants = Array.isArray(d.grant_types_supported) ? d.grant_types_supported : []
      const scopes = Array.isArray(d.scopes_supported) ? d.scopes_supported : []
      const on =
        typeof d.authorization_endpoint === 'string' &&
        d.authorization_endpoint.length > 0 &&
        grants.includes('authorization_code') &&
        scopes.includes('account:session')
      return on ? ('on' as const) : ('off' as const)
    })
    .catch(() => 'off' as const)
    .then(setSwitchState)
}

function subscribeSwitch(cb: () => void): () => void {
  switchListeners.add(cb)
  startSwitchCheck()
  return () => {
    switchListeners.delete(cb)
  }
}

function switchSnapshot(): SignInSwitch {
  return switchState
}

/** 'on' only when the server's switch answered; otherwise (checking, off, no network) 'off'. */
export function useSignInSwitch(): SignInSwitch {
  return useSyncExternalStore(subscribeSwitch, switchSnapshot, () => 'off')
}

const NAV: { href: string; label: string; icon: IconName }[] = [
  { href: '/', label: 'Overview', icon: 'users' },
  { href: '/security', label: 'Security', icon: 'shield' },
  { href: '/sessions', label: 'Devices', icon: 'clock' },
]

function NavLinks({ mobile, switchOn }: { mobile?: boolean; switchOn: boolean }) {
  const { pathname } = useLocation()
  return (
    <>
      {NAV.map((item) => {
        const active = pathname === item.href
        const label = item.href === '/sessions' && !switchOn ? 'Sessions' : item.label
        return (
          <Link
            key={item.href}
            to={item.href}
            aria-current={active ? 'page' : undefined}
            className={`flex items-center gap-1.5 shrink-0 px-3 ${mobile ? 'py-1.5' : 'py-[7px]'} rounded-md text-[13px] whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-deep ${
              active ? 'bg-paper-3 font-semibold text-ink' : 'text-ink-2 hover:bg-paper-3/50'
            }`}
          >
            <Icon name={item.icon} size={12} className={`shrink-0 ${active ? 'text-ink' : 'text-ink-3'}`} />
            <span>{label}</span>
          </Link>
        )
      })}
    </>
  )
}

export function AccountShell({ children }: { children: ReactNode }) {
  const { user } = useSession()
  const switchOn = useSignInSwitch() === 'on'
  return (
    <div className="min-h-screen flex flex-col bg-paper">
      <a href="#main-content" className="skip-to-content">Skip to main content</a>
      <header className="border-b border-line bg-paper-2">
        <div className="max-w-[880px] mx-auto flex items-center gap-3 px-4 md:px-7 h-14">
          <Link to="/" className="flex items-center gap-2.5 rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-deep">
            <BBLogo size={15} />
            <span className="h-4 w-px bg-line-2" aria-hidden />
            <span className="text-[13px] font-semibold text-ink">Account</span>
          </Link>
          <nav aria-label="Account" className="hidden md:flex items-center gap-1 ml-2">
            <NavLinks switchOn={switchOn} />
          </nav>
          <div className="ml-auto flex items-center gap-3 min-w-0">
            {user && (
              <span className="hidden md:block text-[12px] text-ink-3 truncate max-w-[220px]" title={user.email}>
                {user.email}
              </span>
            )}
            <Link
              to="/sign-out"
              className="shrink-0 text-[13px] font-medium text-ink-2 hover:text-ink px-2.5 py-1.5 rounded-md hover:bg-paper-3/60 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-deep"
            >
              Sign out
            </Link>
          </div>
        </div>
        <nav
          aria-label="Account"
          className="md:hidden flex overflow-x-auto gap-1 border-t border-line px-2 py-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          <NavLinks mobile switchOn={switchOn} />
        </nav>
      </header>

      <main id="main-content" className="flex-1 w-full max-w-[880px] mx-auto md:border-l md:border-r border-line">
        {children}
      </main>

      <footer className="border-t border-line bg-paper-2">
        <div className="max-w-[880px] mx-auto px-4 md:px-7 py-4 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 text-[11px] text-ink-4">
          <span className="flex items-center gap-1.5">
            <Icon name="shield" size={12} className="text-amber-deep" />
            End-to-end encrypted · EU servers · Zero-knowledge
          </span>
          <span className="flex flex-wrap gap-x-4 gap-y-1">
            <a href={`${DRIVE_URL}/settings/support`} className="hover:text-ink-2">Help</a>
            <a href="https://beebeeb.io/privacy" className="hover:text-ink-2">Privacy</a>
            <a href="https://beebeeb.io/terms" className="hover:text-ink-2">Terms</a>
          </span>
        </div>
      </footer>
    </div>
  )
}

export function PageHeader({ title, subtitle }: { title: string; subtitle?: ReactNode }) {
  return (
    <div className="px-4 md:px-7 pt-5 pb-4 border-b border-line">
      <h1 className="text-xl font-bold text-ink">{title}</h1>
      {subtitle && <p className="text-[13px] text-ink-3 mt-0.5 leading-relaxed">{subtitle}</p>}
    </div>
  )
}

export function Row({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <section className="grid grid-cols-1 md:grid-cols-[240px_1fr] gap-2 md:gap-5 px-4 md:px-7 py-4 border-b border-line">
      <div>
        <h2 className="text-[13px] font-medium text-ink">{label}</h2>
        {hint && <div className="text-[11px] text-ink-3 mt-0.5 leading-relaxed">{hint}</div>}
      </div>
      <div className="min-w-0">{children}</div>
    </section>
  )
}

export function Spinner() {
  return (
    <div className="h-8 flex items-center">
      <span className="w-3.5 h-3.5 border-2 border-line-2 border-t-ink-3 rounded-full animate-spin" />
    </div>
  )
}
