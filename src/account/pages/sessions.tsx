// /sessions: every device and browser signed in to the account. With the server's switch on (AS-10,
// Devices): "Sign in a new device" on top, connected Stations, remove one or sign out everywhere else.
// With it off it is main's Sessions page: end one, or all others.
import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { BBButton, BBChip, Icon, type AccountSession, type IconName } from '@beebeeb/shared'
import { useToast } from '../../components/toast'
import { endOtherSessions, endSession, getConnectedStations, getSessions, removeConnectedStation } from '../api'
import { AccountShell, PageHeader, Row, Spinner, useSignInSwitch } from '../shell'
import { formatDocumentDate } from '../../lib/dates'
import { needsConfirmation } from '../../lib/account-signin-changes'
import { PasswordStepUp } from '../password-step-up'

function kindIcon(kind: string): IconName {
  switch (kind) {
    case 'cli': return 'file-code'
    case 'desktop': return 'settings'
    case 'station':
    case 'station-app': return 'cloud'
    case 'api': return 'link'
    case 'ios':
    case 'android': return 'shield'
    default: return 'cloud'
  }
}

const KIND_LABEL: Record<string, string> = { cli: 'Command line', desktop: 'Desktop app', api: 'Access token', ios: 'iPhone app', android: 'Android app', station: 'Station', 'station-app': 'Station app', app: 'App', web: 'Browser', browser: 'Browser' }
function kindLabel(kind: string): string {
  return KIND_LABEL[kind] ?? 'Browser'
}

/** "Web (Chrome on Linux)" is how the browser names itself to the server; people read "Chrome on Linux". */
function deviceName(name: string): string {
  const m = /^Web \((.+)\)$/.exec(name.trim())
  return m ? m[1] : name
}

function lastActive(iso: string): string {
  const mins = Math.floor((Date.now() - new Date(iso).getTime()) / 60_000)
  if (mins < 1) return 'Active just now'
  if (mins < 60) return `Active ${mins} min ago`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `Active ${hours} h ago`
  const days = Math.floor(hours / 24)
  if (days < 30) return `Active ${days} ${days === 1 ? 'day' : 'days'} ago`
  return `Active ${formatDocumentDate(iso)}`
}

export function isStation(s: AccountSession): boolean {
  return ['station', 'station-app'].includes(s.device_kind)
}

export function Sessions() {
  const switchOn = useSignInSwitch() === 'on'
  const { showToast } = useToast()
  const [sessions, setSessions] = useState<AccountSession[] | null | 'error'>(null)
  const [ending, setEnding] = useState<string | null>(null)
  const [endingAll, setEndingAll] = useState(false)
  const [confirmAll, setConfirmAll] = useState(false)
  const [stepUpOpen, setStepUpOpen] = useState(false)

  useEffect(() => {
    if (switchOn) {
      Promise.all([getSessions(), getConnectedStations()])
        .then(([s, st]) => setSessions([...s, ...st]))
        .catch(() => setSessions('error'))
    } else {
      getSessions().then(setSessions).catch(() => setSessions('error'))
    }
  }, [switchOn])

  const confirmEnd = useCallback(async (id: string) => {
    try {
      if (switchOn) {
        const st = Array.isArray(sessions) ? sessions.find((x) => x.id === id) : undefined
        if (st && isStation(st)) await removeConnectedStation(id)
        else await endSession(id)
      } else {
        await endSession(id)
      }
      setSessions((prev) => (Array.isArray(prev) ? prev.filter((s) => s.id !== id) : prev))
      setEnding(null)
      showToast({ icon: 'check', title: switchOn ? 'Device removed' : 'Device signed out' })
    } catch {
      showToast({
        icon: 'x',
        title: switchOn ? 'Could not remove that device. Try again.' : 'Could not sign out that device. Try again.',
        danger: true,
      })
    }
  }, [showToast, sessions, switchOn])

  const endAll = useCallback(async (confirmToken?: string) => {
    setEndingAll(true)
    try {
      const n = await endOtherSessions(confirmToken)
      setSessions((prev) => (Array.isArray(prev) ? prev.filter((s) => s.is_current || (switchOn && isStation(s))) : prev))
      setConfirmAll(false)
      showToast({
        icon: 'check',
        title: n === null
          ? switchOn ? 'Signed out your other devices' : 'Signed out of your other sessions'
          : switchOn ? `Signed out ${n} other ${n === 1 ? 'device' : 'devices'}` : `Signed out of ${n} other ${n === 1 ? 'session' : 'sessions'}`,
      })
    } catch (err) {
      if (!confirmToken && needsConfirmation(err)) {
        setStepUpOpen(true)
        return
      }
      showToast({
        icon: 'x',
        title: switchOn ? 'Could not sign out the other devices. Try again.' : 'Could not sign out the other sessions. Try again.',
        danger: true,
      })
    } finally {
      setEndingAll(false)
    }
  }, [showToast, switchOn])

  const others = (Array.isArray(sessions) ? sessions : []).filter((s) => !s.is_current && !(switchOn && isStation(s))).length
  const list = Array.isArray(sessions) && switchOn ? [...sessions].sort((a, b) => Number(b.is_current) - Number(a.is_current)) : sessions

  return (
    <AccountShell>
      <PageHeader
        title={switchOn ? 'Devices' : 'Sessions'}
        subtitle={
          switchOn
            ? 'Every device and browser signed in to your account. Remove any you don\'t recognise, then change your password on the Security page.'
            : 'Every device and browser signed in to your account. Sign out any you don\'t recognise, then change your password in Drive.'
        }
      />
      {switchOn && (
        <Row label="New device" hint="Sign in an app, a browser or a Station that shows you a code.">
          <Link
            to="/device"
            className="flex items-center gap-3 max-w-[520px] px-3.5 py-2.5 bg-paper border border-line rounded-md hover:bg-paper-2 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-deep"
          >
            <Icon name="plus" size={14} className="text-ink-2 shrink-0" />
            <span className="flex-1 min-w-0">
              <span className="block text-[13px] leading-5 text-ink">Sign in a new device</span>
              <span className="block text-[12px] leading-4 text-ink-3">Type the code it shows</span>
            </span>
            <Icon name="chevron-right" size={14} className="text-ink-3 shrink-0" />
          </Link>
        </Row>
      )}
      <Row
        label="Signed in now"
        hint={
          switchOn
            ? 'Removing a device signs it out at once. It has to sign in again to come back.'
            : 'Signing out a device works at once. Its files stay safe; it just has to sign in again.'
        }
      >
        <div className="flex flex-col gap-2 max-w-[520px]">
          {sessions === null ? (
            <Spinner />
          ) : sessions === 'error' ? (
            <p className="text-[12.5px] text-ink-3 py-2">
              {switchOn ? 'Could not load your devices. Reload to try again.' : 'Could not load your sessions. Reload to try again.'}
            </p>
          ) : sessions.length === 0 ? (
            <p className="text-[12.5px] text-ink-3 py-2">{switchOn ? 'No devices to show.' : 'No sessions to show.'}</p>
          ) : (
            <ul className="flex flex-col gap-2">
              {(Array.isArray(list) ? list : []).map((s) => (
                <li key={s.id} className="flex flex-col gap-1">
                  <div className="flex items-center gap-2.5 px-3 py-2 bg-paper-2 border border-line rounded-md">
                    <div
                      className="w-6 h-6 rounded-md flex items-center justify-center border shrink-0"
                      style={{
                        background: s.is_current ? 'var(--color-ink)' : 'var(--color-paper-3)',
                        borderColor: s.is_current ? 'var(--color-ink)' : 'var(--color-line)',
                        color: s.is_current ? 'var(--color-amber)' : 'var(--color-ink-3)',
                      }}
                    >
                      <Icon name={kindIcon(s.device_kind)} size={11} />
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="text-[13px] font-medium text-ink flex items-center gap-1.5 min-w-0">
                        <span className="truncate">{switchOn ? deviceName(s.device_name) : s.device_name}</span>
                        {s.is_current && <BBChip variant="amber">This browser</BBChip>}
                      </div>
                      <div className="text-[11px] font-mono text-ink-3">
                        {switchOn && !['web', 'browser'].includes(s.device_kind) && <>{kindLabel(s.device_kind)}{' · '}</>}
                        {lastActive(s.last_active_at ?? s.created_at)}
                        {s.country_code && <> · {s.country_code}</>}
                        {switchOn && isStation(s) && <> · Has no keys</>}
                      </div>
                    </div>
                    {!s.is_current && (
                      <BBButton size="sm" variant="ghost" onClick={() => setEnding(s.id)}>{switchOn ? 'Remove' : 'Sign out'}</BBButton>
                    )}
                  </div>
                  {ending === s.id && (
                    <div className="flex flex-wrap items-center gap-2 px-3 py-2 rounded-md border border-red/30 bg-red/5">
                      <span className="text-xs text-ink-2 flex-1 min-w-[10rem]">
                        {switchOn ? deviceName(s.device_name) : s.device_name} will be signed out.
                      </span>
                      <BBButton size="sm" variant="danger" onClick={() => void confirmEnd(s.id)}>
                        {switchOn ? 'Remove device' : 'Sign out'}
                      </BBButton>
                      <BBButton size="sm" variant="ghost" onClick={() => setEnding(null)}>Cancel</BBButton>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
          {Array.isArray(sessions) && others > 0 && (
            confirmAll ? (
              <div className="flex flex-wrap items-center gap-2 px-3 py-2 rounded-md border border-red/30 bg-red/5">
                <span className="text-xs text-ink-2 flex-1 min-w-[10rem]">
                  {switchOn
                    ? `${others === 1 ? 'The other device' : `All ${others} other devices`} will be signed out. This browser stays signed in.`
                    : `${others === 1 ? 'The other session' : `All ${others} other sessions`} will be signed out. This browser stays signed in.`}
                </span>
                <BBButton size="sm" variant="danger" onClick={() => void endAll()} disabled={endingAll}>
                  {endingAll ? 'Signing out...' : 'Sign out everywhere else'}
                </BBButton>
                <BBButton size="sm" variant="ghost" onClick={() => setConfirmAll(false)} disabled={endingAll}>Cancel</BBButton>
              </div>
            ) : (
              <div className="pt-1">
                <BBButton size="sm" variant="ghost" onClick={() => setConfirmAll(true)} className="text-ink-3 hover:text-red-text">
                  Sign out everywhere else
                </BBButton>
              </div>
            )
          )}
        </div>
      </Row>
      <PasswordStepUp
        open={stepUpOpen}
        onConfirmed={(t) => {
          setStepUpOpen(false)
          void endAll(t)
        }}
        onClose={() => setStepUpOpen(false)}
        description="Enter your password to sign out your other devices."
        submitLabel="Sign out others"
      />
    </AccountShell>
  )
}
