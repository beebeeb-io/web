// The review of a request (AS-07, AS-07b, AS-08) and its results (AS-09 to AS-09d). What Beebeeb
// measured is kept apart from what the device says about itself, which can be wrong.
import { BBButton, BBInput, BBToggle, Icon } from '@beebeeb/shared'
import { AuthShellFrame as AuthShell } from '../../components/auth-shell-frame'
import { withClient } from '../return'
import { FactTable, Notice, TextAction } from './card'
import { browserSystem, clientLabel, signedInName, type EndCode, type RequestFacts } from './flow'

function place(country?: string | null): string {
  if (!country) return 'Unknown'
  try {
    return new Intl.DisplayNames(['en'], { type: 'region' }).of(country.toUpperCase()) ?? country
  } catch {
    return country
  }
}

function clock(iso?: string | null): string {
  if (!iso) return 'Just now'
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? 'Just now' : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

const KIND: Record<string, string> = {
  web: 'Browser',
  browser: 'Browser',
  extension: 'Browser extension',
  desktop: 'Computer',
  ios: 'iPhone or iPad',
  android: 'Phone',
  cli: 'Command line',
  station: 'Station',
  app: 'App',
}

/** Browser and System when the device's name carries them (the lookup has no field of its own); else Kind. */
export function saidRows(f: RequestFacts) {
  const bs = browserSystem(f.device_name)
  if (bs && ['web', 'browser', 'extension'].includes(f.device_kind)) {
    return [
      { label: 'Browser', value: bs.browser },
      { label: 'System', value: bs.system },
    ]
  }
  return [{ label: 'Kind', value: KIND[f.device_kind] ?? f.device_kind }]
}

export function measuredRows(f: RequestFacts) {
  const same = f.measured.same_network
  return [
    { label: 'Approximate place', value: place(f.measured.country), tone: same === false ? ('red' as const) : undefined },
    {
      label: 'Network',
      value: same === true ? 'Same as yours' : same === false ? 'Not the one you use now' : 'Unknown',
      nowrap: true,
      tone: same === false ? ('red' as const) : undefined,
    },
    ...(f.measured.address ? [{ label: 'Network address', value: f.measured.address, mono: true }] : []),
    { label: 'Asked at', value: clock(f.measured.at) },
  ]
}

/** The Station app on a phone: no keys either, but it asks to see the Stations, which a Station never does. */
export function isStationAppFacts(f: RequestFacts): boolean {
  return f.client_id !== 'station' && f.via === 'none' && (f.scopes ?? []).includes('account:stations')
}

/** A Station's request: keyless (via none) and carrying its four check words. Nothing else shows Station words. */
export function isStationFacts(f: RequestFacts): boolean {
  return !isStationAppFacts(f) && f.via === 'none' && Array.isArray(f.check_words) && f.check_words.length === 4
}

export function ReviewCard({
  facts,
  error,
  onApprove,
  onDeny,
  onOther,
  busy,
}: {
  facts: RequestFacts
  error?: string
  onApprove: () => void
  onDeny: () => void
  /** "Type another code" (the /device page). */
  onOther?: () => void
  busy?: boolean
}) {
  const stationApp = isStationAppFacts(facts)
  const notOnNetwork = facts.measured.same_network === false
  return (
    <AuthShell wide title={`Sign in ${facts.device_name}?`} subtitle="Someone asked to sign in. Approve only if that was you, just now.">
      {notOnNetwork && (
        <Notice tone="red" icon="shield" className="mb-6">
          That device is not on your network. If someone sent you its code, or asked you to approve it, choose Deny.
        </Notice>
      )}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <FactTable title="Measured by Beebeeb" rows={measuredRows(facts)} />
        <FactTable
          title="Said by the device, can be wrong"
          rows={[
            { label: 'Name', value: facts.device_name },
            { label: 'App', value: `${clientLabel(facts.client_label)}${facts.version ? ' ' + facts.version : ''}` },
            ...saidRows(facts),
          ]}
        />
      </div>
      {stationApp && facts.scopes && (
        <div className="mt-4"><ScopeList scopes={facts.scopes} /></div>
      )}
      <p className="text-xs text-ink-2 mt-4 leading-relaxed">
        {stationApp
          ? 'It gets no keys. It cannot open your files, your passwords or your notes.'
          : 'It gets your keys, encrypted for that device, and can open all your data.'}
      </p>
      {error && <Notice tone="red" icon="shield" className="mt-3">{error}</Notice>}
      <div className="grid grid-cols-2 gap-3 mt-4">
        <BBButton type="button" size="lg" onClick={onDeny} disabled={busy}>Deny</BBButton>
        <BBButton type="button" variant="amber" size="lg" onClick={onApprove} disabled={busy}>Approve</BBButton>
      </div>
      {onOther && <TextAction onClick={onOther}>Type another code</TextAction>}
    </AuthShell>
  )
}

export const STATION_SCOPES: Record<string, { title: string; hint: string; always?: boolean }> = {
  'account:device': { title: 'Keep its own record', hint: 'Name, model and version', always: true },
  'app:status': { title: 'Send its status', hint: 'Online, and open alarms' },
  'app:alerts': { title: 'Send alerts', hint: 'Kind and count, no text' },
  'account:stations': { title: 'See your Stations', hint: 'And connect to them', always: true },
  'drive:backup': { title: 'Keep encrypted backups', hint: 'It cannot read your files' },
}

/** The scopes left on: every one asked for except those toggled off. null when none were asked for. */
export function chosenScopes(asked: string[] | null, off: Record<string, boolean>): string[] | null {
  if (!asked || asked.length === 0) return null
  return asked.filter((s) => STATION_SCOPES[s]?.always || !off[s])
}

/** The approve request with the chosen scopes in its body; the request is core's, unchanged otherwise. */
export function withScopes<T extends { body?: unknown }>(req: T, scopes: string[] | null): T {
  if (!scopes) return req
  return { ...req, body: { ...((req.body as object | undefined) ?? {}), scopes } }
}

/** The scopes to send: null when nothing was asked or nothing was turned off (core's request is used as is). */
export function scopesToSend(asked: string[] | null, chosen: string[] | null): string[] | null {
  if (!asked || !chosen) return null
  const same = asked.length === chosen.length && asked.every((s) => chosen.includes(s))
  return same ? null : chosen
}

/** What a request without keys may do; with `setOff`, a scope that is not always on has a switch. */
function ScopeList({ scopes, off = {}, setOff }: { scopes: string[]; off?: Record<string, boolean>; setOff?: (off: Record<string, boolean>) => void }) {
  return (
    <div className="min-w-0">
      <h3 className="text-[13px] font-medium text-ink-2 mb-2">What it may do</h3>
      <ul className="border border-line rounded-md divide-y divide-line bg-paper">
        {scopes.map((s) => {
          const m = STATION_SCOPES[s]
          return (
            <li key={s} className="px-3 py-3 flex items-center justify-between gap-3">
              <span className="min-w-0">
                <span className="block text-[13px] text-ink">{m?.title ?? s}</span>
                {m && <span className="block text-[12px] text-ink-3">{m.hint}</span>}
              </span>
              {m?.always || !setOff ? (
                <span className="text-[12px] text-ink-3 shrink-0">Always</span>
              ) : (
                <BBToggle on={!off[s]} onChange={(on) => setOff({ ...off, [s]: !on })} aria-label={m?.title ?? s} />
              )}
            </li>
          )
        })}
      </ul>
    </div>
  )
}

/** A Station asks for no keys (AS-08): check its name and words, name it, connect. */
export function StationCard({
  facts,
  name,
  setName,
  off,
  setOff,
  onConnect,
  onDiffer,
  onOther,
}: {
  facts: RequestFacts
  name: string
  setName: (name: string) => void
  off: Record<string, boolean>
  setOff: (off: Record<string, boolean>) => void
  onConnect: (name: string, scopes: string[] | null) => void
  onDiffer: () => void
  onOther?: () => void
}) {
  const words = facts.check_words ?? []
  return (
    <AuthShell wide title="Is this a Station of yours?" subtitle="It gets no keys. It cannot open your files, your passwords or your notes.">
      <div data-testid="station-review" className="rounded-md border border-line bg-paper-2 px-3.5 py-3 mb-5">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <span className="text-[12px] uppercase tracking-wide text-ink-3">Station</span>
          <span data-testid="station-name" className="text-[15px] font-medium text-ink">{facts.device_name}</span>
        </div>
        <h3 className="text-[14px] font-medium text-ink mt-3">Check words</h3>
        <p className="text-[13px] text-ink-3 mt-0.5">The Station shows the same four. If they differ, stop.</p>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-x-8 gap-y-1 mt-3 font-mono text-[20px] text-ink" aria-label="Check words">
          {words.map((w, i) => (
            <span key={i}>{w}</span>
          ))}
        </div>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div className="flex flex-col gap-4 min-w-0">
          <FactTable title="Measured by Beebeeb" rows={measuredRows(facts).filter((r) => r.label !== 'Network address')} />
          <div>
            <BBInput
              label="Name, said by the Station"
              value={name}
              onChange={(e) => setName(e.currentTarget.value)}
              maxLength={60}
              trailing={<Icon name="edit" size={14} className="text-ink-3" />}
            />
          </div>
        </div>
        {facts.scopes && facts.scopes.length > 0 && (
          <ScopeList scopes={facts.scopes} off={off} setOff={setOff} />
        )}
      </div>
      <div className="grid grid-cols-2 gap-3 mt-5">
        <BBButton type="button" size="lg" data-testid="station-differ" onClick={onDiffer}>They differ: stop</BBButton>
        <BBButton type="button" variant="amber" size="lg" data-testid="station-mine" onClick={() => onConnect(name, chosenScopes(facts.scopes, off))}>Yes, it is mine</BBButton>
      </div>
      {onOther && <TextAction onClick={onOther}>Type another code</TextAction>}
    </AuthShell>
  )
}

/** The result screens. */
export function ResultCard({
  kind,
  facts,
  scopes,
  onAgain,
  onRetry,
  retryLabel,
  devicesHref = withClient('/sessions'),
}: {
  kind: 'approved' | EndCode
  facts: RequestFacts | null
  /** The scopes a Station was given (shown after approval). */
  scopes?: string[] | null
  onAgain: () => void
  /** A refused request whose refusal did not reach the server: offer the same answer again. */
  onRetry?: () => void
  retryLabel?: string
  devicesHref?: string
}) {
  if (kind === 'approved') {
    return (
      <AuthShell title="Approved" subtitle={facts ? `${signedInName(facts)} is signed in on ${facts.device_name}.` : 'The device is signed in.'}>
        <div data-testid="signin-done" className="mb-5"><Notice tone="green" icon="check">You can remove that device any time in Devices.</Notice></div>
        {scopes && scopes.length > 0 && (
          <div data-testid="granted-scopes" className="mb-5">
            <h3 className="text-[13px] font-medium text-ink-2 mb-2">What it may do</h3>
            <ul className="border border-line rounded-md divide-y divide-line bg-paper">
              {scopes.map((s) => (
                <li key={s} className="px-3 py-2 text-[13px] text-ink">{STATION_SCOPES[s]?.title ?? s}</li>
              ))}
            </ul>
          </div>
        )}
        <a href={devicesHref}><BBButton type="button" variant="amber" size="lg" className="w-full">See your devices</BBButton></a>
      </AuthShell>
    )
  }
  if (kind === 'denied') {
    return (
      <AuthShell title="Denied" subtitle="Nothing was signed in.">
        <div data-testid="signin-refused" className="mb-5"><Notice tone="neutral" icon="x">If someone sent you that code, don't use their next one.</Notice></div>
        <a href={devicesHref}><BBButton type="button" variant="amber" size="lg" className="w-full">See your devices</BBButton></a>
      </AuthShell>
    )
  }
  if (kind === 'expired') {
    return (
      <AuthShell title="This request expired" subtitle="A request lasts 10 minutes. Nothing was approved.">
        <div data-testid="signin-refused" className="mb-5"><Notice tone="neutral" icon="clock">If it was you, ask for a new code on the other device.</Notice></div>
        <BBButton type="button" variant="amber" size="lg" className="w-full" onClick={onAgain}>Type a new code</BBButton>
        <TextAction href={devicesHref}>Back to Devices</TextAction>
      </AuthShell>
    )
  }
  if (kind === 'wrong_code') {
    return (
      <AuthShell title="The code did not match" subtitle="No keys were shared.">
        <div data-testid="signin-refused" className="mb-5"><Notice tone="red" icon="shield">The new device now shows a fresh code. Type that one, all 12 characters.</Notice></div>
        <BBButton type="button" variant="amber" size="lg" className="w-full" onClick={onAgain}>Type the new code</BBButton>
        <TextAction href={devicesHref}>Back to Devices</TextAction>
      </AuthShell>
    )
  }
  if (kind === 'product_off') {
    return (
      <AuthShell title="That app is not available" subtitle="Nothing was signed in.">
        <div data-testid="signin-refused" className="mb-5"><Notice tone="neutral" icon="info">This app is not open for your account yet. You can close this window.</Notice></div>
        <TextAction href={devicesHref}>Back to Devices</TextAction>
      </AuthShell>
    )
  }
  if (kind === 'key_in_use') {
    return (
      <AuthShell title="This Station belongs to another account" subtitle="Nothing was connected.">
        <div data-testid="signin-refused" className="mb-5">
          <Notice tone="neutral" icon="info">It is still connected to another Beebeeb account. Remove it there first, then ask for a new code on the Station.</Notice>
        </div>
        <BBButton type="button" variant="amber" size="lg" className="w-full" onClick={onAgain}>Type a new code</BBButton>
        <TextAction href={devicesHref}>Back to Devices</TextAction>
      </AuthShell>
    )
  }
  if (kind === 'already_handled') {
    return (
      <AuthShell title="This request was already handled" subtitle="Nothing was changed here.">
        <div data-testid="signin-refused" className="mb-5"><Notice tone="neutral" icon="info">Someone answered this request already, or it has ended. Check the other device for a fresh code.</Notice></div>
        <BBButton type="button" variant="amber" size="lg" className="w-full" onClick={onAgain}>Type a new code</BBButton>
        <TextAction href={devicesHref}>Back to Devices</TextAction>
      </AuthShell>
    )
  }
  return (
    <AuthShell title="That did not work" subtitle="Nothing was signed in.">
      <div data-testid="signin-refused" className="mb-5">
        <Notice tone="red" icon="shield">
          {onRetry ? 'The request could not be finished. Try again in a moment.' : 'The request could not be finished. Ask for a new code on the other device.'}
        </Notice>
      </div>
      {onRetry && (
        <BBButton type="button" variant="amber" size="lg" className="w-full" onClick={onRetry}>{retryLabel ?? 'Try again'}</BBButton>
      )}
      {onRetry ? (
        <TextAction onClick={onAgain}>Type a new code</TextAction>
      ) : (
        <BBButton type="button" variant="amber" size="lg" className="w-full" onClick={onAgain}>Type a new code</BBButton>
      )}
      <TextAction href={devicesHref}>Back to Devices</TextAction>
    </AuthShell>
  )
}
