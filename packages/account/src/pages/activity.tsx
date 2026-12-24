// The recent activity at the bottom of "Sign-in and security": the tracking choice, the last sign-ins, and activity.
// Turning tracking off erases what is kept and cannot be undone: it asks first. Paging follows Drive's activity page.
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { ApiError, BBButton, BBToggle, BBChip, Icon } from '@beebeeb/shared'
import type { AccountClient } from '../types'
import { getActivity, getSignIns, getTracking, setTracking } from '../api/security'
import type { MyActivityEvent, MySignIn, MySignInsResponse, TrackingPreference } from '../api/security'
import {
  ACTIVITY_EVENT_TYPES,
  ALARMING_EVENTS,
  actionMeta,
  describeActivity,
  formatSignInTime,
  relativeTime,
  signInDevice,
} from '../activity-names'
import { Row, Note, errorText, useLoaded } from './parts'
import type { Loaded } from './parts'
import type { PageProps } from './account-page'

const PAGE_SIZE = 50
/** Hard cap on auto-paging passes when a page filters to nothing. */
const MAX_AUTO_PAGES = 20

function ActivityGroup({ children }: { children: ReactNode }) {
  return (
    <div>
      <h3 className="px-4 md:px-7 pt-5 pb-1.5 text-[11px] font-semibold uppercase tracking-wider text-ink-3">Recent activity</h3>
      {children}
    </div>
  )
}

/** The grey lines of something loading, or its error with "Try again", inside a row. */
function Pending({ state, again, rows }: { state: Loaded<unknown>; again: () => Promise<void>; rows?: number }) {
  if (state.kind === 'error') {
    return (
      <div className="flex flex-col items-start gap-2">
        <Note kind="error">{state.text}</Note>
        <BBButton type="button" size="sm" onClick={() => void again()}>Try again</BBButton>
      </div>
    )
  }
  return (
    <div className="flex flex-col gap-2" aria-busy="true" aria-label="Loading">
      {Array.from({ length: rows ?? 2 }, (_, i) => (
        <div key={i} className="h-4 rounded-sm bg-paper-3 animate-pulse" style={{ width: `${70 - i * 15}%` }} />
      ))}
    </div>
  )
}

function SignInsTable({ signIns }: { signIns: MySignIn[] }) {
  return (
    <div className="border border-line rounded-md overflow-x-auto max-w-[640px]">
      <table className="w-full text-[12.5px]">
        <thead className="bg-paper-2 border-b border-line">
          <tr className="text-left text-[11px] text-ink-3 uppercase tracking-wider">
            <th className="px-3 py-2 font-medium">Time</th>
            <th className="px-3 py-2 font-medium">Device</th>
            <th className="px-3 py-2 font-medium">Country</th>
            <th className="px-3 py-2 font-medium">Status</th>
          </tr>
        </thead>
        <tbody>
          {signIns.map((s, i) => (
            <tr key={`${s.at}-${i}`} className="border-b border-line last:border-b-0">
              <td className="px-3 py-2 font-mono text-[11.5px] text-ink-2 whitespace-nowrap">{formatSignInTime(s.at)}</td>
              <td className="px-3 py-2 text-ink-2">{signInDevice(s)}</td>
              <td className="px-3 py-2 font-mono text-ink-3">{s.country_code ?? '—'}</td>
              <td className="px-3 py-2">
                {s.success ? <BBChip variant="green">Success</BBChip> : <BBChip variant="red">Failed</BBChip>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function ActivityTable({ events }: { events: MyActivityEvent[] }) {
  return (
    <div className="border border-line rounded-md overflow-x-auto max-w-[860px]">
      <table className="w-full text-[12.5px]">
        <thead className="bg-paper-2 border-b border-line">
          <tr className="text-left text-[11px] text-ink-3 uppercase tracking-wider">
            <th className="px-3 py-2 font-medium">Time</th>
            <th className="px-3 py-2 font-medium">Event</th>
            <th className="px-3 py-2 font-medium">Details</th>
            <th className="px-3 py-2 font-medium">Location</th>
          </tr>
        </thead>
        <tbody>
          {events.length === 0 ? (
            <tr>
              <td colSpan={4} className="px-3 py-6 text-center text-ink-3">No activity events recorded yet.</td>
            </tr>
          ) : (
            events.map((ev) => {
              const meta = actionMeta(ev.type)
              const alarming = ALARMING_EVENTS.has(ev.type)
              const description = describeActivity(ev)
              return (
                <tr key={ev.id} className={`border-b border-line last:border-b-0 ${alarming ? 'bg-amber-bg/20' : ''}`}>
                  <td className="px-3 py-2 font-mono text-[11.5px] text-ink-3 whitespace-nowrap">{relativeTime(ev.created_at)}</td>
                  <td className="px-3 py-2 whitespace-nowrap">
                    <span className={`inline-flex items-center gap-1 px-sm py-xs text-xs font-medium rounded-sm ${meta.badgeClass}`}>
                      <Icon name={meta.icon} size={10} />
                      {meta.label}
                    </span>
                  </td>
                  <td className="px-3 py-2 text-ink-2 max-w-[260px] truncate">
                    {description && <span className="text-ink-3">{description}</span>}
                    {description && ev.device && <span className="text-ink-4"> · </span>}
                    {ev.device && <span className="font-mono text-[12px]">{ev.device}</span>}
                    {!description && !ev.device && '—'}
                  </td>
                  <td className="px-3 py-2 text-ink-3 max-w-[180px] truncate">
                    {ev.country_code ? <span className="text-amber-deep font-mono">{ev.country_code}</span> : '—'}
                  </td>
                </tr>
              )
            })
          )}
        </tbody>
      </table>
    </div>
  )
}

interface Feed {
  readonly loading: boolean
  readonly loadingMore: boolean
  readonly error: string | null
  readonly events: MyActivityEvent[]
  readonly hasMore: boolean
  readonly offset: number
  readonly optedIn: boolean
}

function useFeed(account: AccountClient, version: number) {
  const [feed, setFeed] = useState<Feed>({
    loading: true,
    loadingMore: false,
    error: null,
    events: [],
    hasMore: false,
    offset: 0,
    optedIn: true,
  })
  const run = useRef(0)

  const load = useCallback(
    async (start: number, append: boolean) => {
      const mine = ++run.current
      setFeed((now) => ({ ...now, loading: !append, loadingMore: append, error: null }))
      let offset = start
      const collected: MyActivityEvent[] = []
      let hasMore = false
      let optedIn = true
      try {
        for (let pass = 0; pass < MAX_AUTO_PAGES; pass += 1) {
          const answer = await getActivity(account, { limit: PAGE_SIZE, offset })
          optedIn = answer.opted_in
          collected.push(...answer.events.filter((e) => ACTIVITY_EVENT_TYPES.has(e.type)))
          offset += answer.events.length
          hasMore = answer.events.length === PAGE_SIZE
          if (collected.length > 0 || !hasMore) break
        }
        if (run.current !== mine) return
        setFeed((now) => ({
          loading: false,
          loadingMore: false,
          error: null,
          optedIn,
          hasMore,
          offset,
          events: append ? [...now.events, ...collected] : collected,
        }))
      } catch (e) {
        if (run.current !== mine) return
        setFeed((now) => ({ ...now, loading: false, loadingMore: false, error: errorText(e) }))
      }
    },
    [account],
  )

  useEffect(() => {
    void load(0, false)
    return () => {
      run.current += 1
    }
  }, [load, version])

  const reload = useCallback(() => load(0, false), [load])
  const loadMore = useCallback(() => load(feed.offset, true), [load, feed.offset])
  return { feed, reload, loadMore }
}

export function RecentActivity({ account }: PageProps) {
  const overview = useLoaded(async () => {
    const [signIns, tracking] = await Promise.all([
      getSignIns(account),
      getTracking(account),
    ])
    return { signIns, tracking }
  })
  const [version, setVersion] = useState(0)
  const { feed, reload, loadMore } = useFeed(account, version)
  const [saving, setSaving] = useState(false)
  const [trackingError, setTrackingError] = useState<string | null>(null)

  const toggle = async (on: boolean) => {
    if (saving) return
    setTrackingError(null)
    setSaving(true)
    try {
      if (on) {
        await setTracking(account, true)
      } else {
        const token = await account.confirm({
          title: 'Turn off activity tracking?',
          text: 'The sign-ins and activity kept for this page are erased for good. This cannot be undone.',
          action: 'Turn off and erase',
          danger: true,
        })
        if (token === null) return
        await setTracking(account, false, token)
      }
      setVersion((v) => v + 1)
      await overview.again()
    } catch (e) {
      if (e instanceof ApiError && e.code === 'confirmation_required') {
        setTrackingError('Confirm your password again and try once more.')
      } else {
        setTrackingError(errorText(e))
      }
    } finally {
      setSaving(false)
    }
  }

  const ready = overview.state.kind === 'ready' ? overview.state.value : null
  const tracking = ready?.tracking as TrackingPreference | undefined
  const signIns = ready?.signIns as MySignInsResponse | undefined

  return (
    <ActivityGroup>
      <Row label="Activity tracking" hint="Keep sign-ins and file activity for this page. Off by default.">
        {tracking !== undefined ? (
          <div className="flex flex-col gap-2 max-w-[460px]">
            <div className="flex items-center gap-2.5">
              <BBToggle
                aria-label="Activity tracking"
                on={tracking.tracking_opted_in}
                onChange={(on) => void toggle(on)}
                disabled={saving}
              />
              <span className="text-[12.5px] text-ink-3">
                {tracking.tracking_opted_in ? 'On. Sign-ins and activity are kept.' : 'Off. Nothing is kept.'}
              </span>
            </div>
            {trackingError !== null && <p role="alert" className="text-xs text-red">{trackingError}</p>}
            <p className="text-[11px] text-ink-4 leading-relaxed">
              When on, we keep which devices signed in and high-level file actions, never file contents. Turning it off erases
              what is kept at once.
            </p>
          </div>
        ) : (
          <Pending state={overview.state} again={overview.again} rows={2} />
        )}
      </Row>

      <Row label="Recent sign-ins" hint="The last 10 sign-ins on your account.">
        {signIns === undefined ? (
          <Pending state={overview.state} again={overview.again} rows={2} />
        ) : !signIns.opted_in ? (
          <Note>Activity tracking is off. Turn it on above to see sign-ins.</Note>
        ) : signIns.sign_ins.length === 0 ? (
          <p className="text-[12.5px] text-ink-3">No sign-ins recorded yet.</p>
        ) : (
          <SignInsTable signIns={signIns.sign_ins} />
        )}
      </Row>

      <Row label="Activity" hint="Sign-ins, security changes and file activity on your account.">
        {feed.loading ? (
          <Pending state={{ kind: 'loading' }} again={reload} rows={3} />
        ) : feed.error !== null && feed.events.length === 0 ? (
          <Pending state={{ kind: 'error', text: feed.error }} again={reload} rows={3} />
        ) : !feed.optedIn ? (
          <Note>Activity tracking is off. Turn it on above to see activity.</Note>
        ) : (
          <div className="flex flex-col gap-2 max-w-[860px]">
            {feed.error !== null && <Note kind="error">{feed.error}</Note>}
            <ActivityTable events={feed.events} />
            <div className="flex items-center gap-2">
              {feed.hasMore && (
                <BBButton
                  type="button"
                  size="sm"
                  variant="default"
                  onClick={() => void loadMore()}
                  disabled={feed.loadingMore}
                >
                  {feed.loadingMore ? 'Loading…' : 'Load more'}
                </BBButton>
              )}
              {feed.error !== null && (
                <BBButton type="button" size="sm" variant="ghost" onClick={() => void loadMore()}>Try again</BBButton>
              )}
            </div>
          </div>
        )}
      </Row>
    </ActivityGroup>
  )
}
