// /sessions: every device and browser signed in to the account; end one, or all others.
import { useCallback, useEffect, useState } from 'react'
import { BBButton, BBChip, Icon, type AccountSession, type IconName } from '@beebeeb/shared'
import { useToast } from '../../components/toast'
import { endOtherSessions, endSession, getSessions } from '../api'
import { AccountShell, PageHeader, Row, Spinner } from '../shell'
import { formatDocumentDate } from '../../lib/dates'

function kindIcon(kind: string): IconName {
  switch (kind) {
    case 'cli': return 'file-code'
    case 'desktop': return 'settings'
    case 'api': return 'link'
    case 'ios':
    case 'android': return 'shield'
    default: return 'cloud'
  }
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

export function Sessions() {
  const { showToast } = useToast()
  const [sessions, setSessions] = useState<AccountSession[] | null | 'error'>(null)
  const [ending, setEnding] = useState<string | null>(null)
  const [endingAll, setEndingAll] = useState(false)
  const [confirmAll, setConfirmAll] = useState(false)

  useEffect(() => {
    getSessions().then(setSessions).catch(() => setSessions('error'))
  }, [])

  const confirmEnd = useCallback(async (id: string) => {
    try {
      await endSession(id)
      setSessions((prev) => (Array.isArray(prev) ? prev.filter((s) => s.id !== id) : prev))
      setEnding(null)
      showToast({ icon: 'check', title: 'Device signed out' })
    } catch {
      showToast({ icon: 'x', title: 'Could not sign out that device. Try again.', danger: true })
    }
  }, [showToast])

  const endAll = useCallback(async () => {
    setEndingAll(true)
    try {
      const n = await endOtherSessions()
      setSessions((prev) => (Array.isArray(prev) ? prev.filter((s) => s.is_current) : prev))
      setConfirmAll(false)
      showToast({ icon: 'check', title: `Signed out of ${n} other ${n === 1 ? 'session' : 'sessions'}` })
    } catch {
      showToast({ icon: 'x', title: 'Could not sign out the other sessions. Try again.', danger: true })
    } finally {
      setEndingAll(false)
    }
  }, [showToast])

  const others = (Array.isArray(sessions) ? sessions : []).filter((s) => !s.is_current).length

  return (
    <AccountShell>
      <PageHeader
        title="Sessions"
        subtitle="Every device and browser signed in to your account. Sign out any you don't recognise, then change your password in Drive."
      />
      <Row
        label="Signed in now"
        hint="Signing out a device works at once. Its files stay safe; it just has to sign in again."
      >
        <div className="flex flex-col gap-2 max-w-[520px]">
          {sessions === null ? (
            <Spinner />
          ) : sessions === 'error' ? (
            <p className="text-[12.5px] text-ink-3 py-2">Could not load your sessions. Reload to try again.</p>
          ) : sessions.length === 0 ? (
            <p className="text-[12.5px] text-ink-3 py-2">No sessions to show.</p>
          ) : (
            <ul className="flex flex-col gap-2">
              {sessions.map((s) => (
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
                        <span className="truncate">{s.device_name}</span>
                        {s.is_current && <BBChip variant="amber">This browser</BBChip>}
                      </div>
                      <div className="text-[11px] font-mono text-ink-3">
                        {lastActive(s.last_active_at ?? s.created_at)}
                        {s.country_code && <> · {s.country_code}</>}
                      </div>
                    </div>
                    {!s.is_current && (
                      <BBButton size="sm" variant="ghost" onClick={() => setEnding(s.id)}>Sign out</BBButton>
                    )}
                  </div>
                  {ending === s.id && (
                    <div className="flex flex-wrap items-center gap-2 px-3 py-2 rounded-md border border-red/30 bg-red/5">
                      <span className="text-xs text-ink-2 flex-1 min-w-[10rem]">{s.device_name} will be signed out.</span>
                      <BBButton size="sm" variant="danger" onClick={() => void confirmEnd(s.id)}>Sign out</BBButton>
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
                  {others === 1 ? 'The other session' : `All ${others} other sessions`} will be signed out. This browser stays signed in.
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
    </AccountShell>
  )
}
