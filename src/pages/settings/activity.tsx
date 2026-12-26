// The settings activity page.
import { useEffect, useRef, useState, useCallback } from 'react'
import { Link } from 'react-router-dom'
import { SettingsShell, SettingsHeader } from '../../components/settings-shell'
import { BBButton, Icon } from '@beebeeb/shared'
import { getMyActivity, ApiError, type MyActivityEvent } from '../../lib/api'
import { known, knownEpoch, readKnown, remember } from '../../lib/account-known'
import { useKeys } from '../../lib/key-context'
import {
  decryptActivitySnapshotName,
  hydrateActivityEventDescriptions,
} from '../../lib/account-activity-names'
import { ACTIVITY_EVENT_TYPES, ALARMING_EVENTS, actionMeta } from '../../lib/activity-events'
import { formatDocumentDate } from '../../lib/dates'

const PAGE_SIZE = 50

/** Hard cap on auto-paging passes when filtering for security events, so a
 *  user whose entire audit log is file operations can't spin forever. */
const MAX_AUTO_PAGES = 20

/** The server's sentence for an event it has no own words for. The label
 *  already says what happened, so the row leaves this one out. */
const GENERIC_DESCRIPTION = 'Account activity'

function relativeTime(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime()
  const mins = Math.floor(diff / 60_000)
  if (mins < 1) return 'just now'
  if (mins < 60) return `${mins} min ago`
  const hrs = Math.floor(mins / 60)
  if (hrs < 24) return hrs === 1 ? '1 hour ago' : `${hrs} hours ago`
  const days = Math.floor(hrs / 24)
  if (days === 1) return 'yesterday'
  if (days < 30) return `${days} days ago`
  return formatDocumentDate(iso)
}

interface ActivityList {
  optedIn: boolean
  events: MyActivityEvent[]
  /** The raw server log has more rows, not the filtered subset, so "Load more" never outlives the log. */
  hasMore: boolean
  offset: number
  /** The file names in it are opened. */
  named?: boolean
}

const ACTIVITY_KEY = 'my-activity'

// The server endpoint cannot filter by our (multi-type) security set —
// `?type=` is exact-match only — so we page the raw audit log and filter
// client-side. Because a page of file-only events filters to nothing, we
// auto-page until we collect at least one security event or the server is
// exhausted (a short page < PAGE_SIZE).
async function readPage(startOffset: number): Promise<ActivityList> {
  const list: ActivityList = { optedIn: false, events: [], hasMore: false, offset: startOffset }
  for (let pass = 0; pass < MAX_AUTO_PAGES; pass++) {
    const res = await getMyActivity({ limit: PAGE_SIZE, offset: list.offset })
    list.optedIn = res.opted_in
    list.events.push(...res.events.filter(e => ACTIVITY_EVENT_TYPES.has(e.type)))
    list.offset += res.events.length

    // A short page means the server has no more rows.
    list.hasMore = res.events.length === PAGE_SIZE
    // Stop once we have something to show, or the log is exhausted.
    if (list.events.length > 0 || !list.hasMore) break
  }
  return list
}

const readFirstPage = () => readPage(0)

export function SettingsActivity() {
  const { getFileKey, isUnlocked } = useKeys()
  const [list, setList] = useState<ActivityList | undefined>(() => known<ActivityList>(ACTIVITY_KEY))
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [notDeployed, setNotDeployed] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)
  const events = list?.events ?? []
  /** Only the last request that was started may change the list. */
  const turn = useRef(0)

  /** `after`: the list the next page goes under; without it the first page is read. */
  const load = useCallback(async (after: ActivityList | null) => {
    const mine = ++turn.current
    const epoch = knownEpoch()
    if (after) setLoadingMore(true)
    else setLoading(true)
    setLoadFailed(false)

    try {
      const before = after ? undefined : known<ActivityList>(ACTIVITY_KEY)
      const page = after ? await readPage(after.offset) : await readKnown(ACTIVITY_KEY, readFirstPage)
      if (mine !== turn.current) return
      // A row that already showed its file name keeps it.
      const names = new Map(before?.named ? before.events.map(e => [e.id, e.description]) : [])
      const rows = page.named ? page.events : page.events.map(e => ({ ...e, description: names.get(e.id) ?? e.description }))
      const show = (pageEvents: MyActivityEvent[]) => {
        // Rows that came in meanwhile move the pages along: a row that is already there is not added again.
        const seen = new Set(after?.events.map(e => e.id))
        setList({ ...page, events: [...(after?.events ?? []), ...pageEvents.filter(e => !seen.has(e.id))] })
      }
      // The rows stand first; the names of the files in them follow.
      show(rows)
      setLoading(false)
      setLoadingMore(false)
      if (!isUnlocked || page.named) return
      const named = await hydrateActivityEventDescriptions(rows, async (fileId, encryptedName) => {
        const fileKey = await getFileKey(fileId)
        return decryptActivitySnapshotName(fileKey, encryptedName)
      })
      if (!after) remember<ActivityList>(epoch, ACTIVITY_KEY, { ...page, events: named, named: true })
      if (mine === turn.current) show(named)
    } catch (err) {
      if (mine !== turn.current) return
      if (err instanceof ApiError && err.status === 404) {
        setNotDeployed(true)
      } else {
        setLoadFailed(true)
      }
    } finally {
      if (mine === turn.current) {
        setLoading(false)
        setLoadingMore(false)
      }
    }
  }, [getFileKey, isUnlocked])

  useEffect(() => {
    void load(null)
    const turns = turn
    return () => { turns.current++ }
  }, [load])

  function handleLoadMore() {
    if (list) void load(list)
  }

  return (
    <SettingsShell activeSection="activity">
      <SettingsHeader
        title="Activity"
        subtitle="Approved devices, security changes and file activity on your account. Your last sign-ins are on the security page of your account."
      />

      <div className="px-7 py-6">
        {loading && !list ? (
          <div className="h-8 flex items-center">
            <span className="w-3.5 h-3.5 border-2 border-line-2 border-t-ink-3 rounded-full animate-spin" />
          </div>
        ) : notDeployed ? (
          <div className="flex items-start gap-2.5 p-4 rounded-md bg-paper-2 border border-line max-w-[600px]">
            <Icon name="clock" size={14} className="text-ink-3 shrink-0 mt-0.5" />
            <p className="text-[13px] text-ink-2 leading-relaxed">
              Activity history requires the latest server update. Your activity will appear here once the feature is available.
            </p>
          </div>
        ) : loadFailed && events.length === 0 ? (
          <div className="flex flex-col items-start gap-2" role="alert">
            <p className="text-[13px] text-ink-2">Your activity could not be loaded. Check your connection and try again.</p>
            <BBButton size="sm" onClick={() => { void load(null) }}>Try again</BBButton>
          </div>
        ) : !list?.optedIn ? (
          <div className="flex items-start gap-2.5 p-4 rounded-md bg-paper-2 border border-line max-w-[600px]">
            <Icon name="eye-off" size={14} className="text-ink-3 shrink-0 mt-0.5" />
            <div className="text-[13px] text-ink-2 leading-relaxed">
              <p>Activity tracking is not enabled.</p>
              <p className="mt-1">
                Enable it in{' '}
                <Link to="/settings/privacy" className="text-amber-deep hover:underline">
                  Privacy &amp; data
                </Link>{' '}
                to see your file activity history.
              </p>
            </div>
          </div>
        ) : (
          <div className="max-w-[860px]">
            <div className="border border-line rounded-md overflow-x-auto">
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
                      <td colSpan={4} className="px-3 py-6 text-center text-ink-3">
                        No activity events recorded yet.
                      </td>
                    </tr>
                  ) : (
                    events.map(ev => {
                      const meta = actionMeta(ev.type)
                      const alarming = ALARMING_EVENTS.has(ev.type)
                      const description = ev.description === GENERIC_DESCRIPTION ? '' : ev.description
                      return (
                        <tr key={ev.id} className={[
                          'border-b border-line last:border-b-0',
                          alarming ? 'bg-amber-bg/20' : '',
                        ].join(' ')}>
                          <td className="px-3 py-2 font-mono text-[11.5px] text-ink-3 whitespace-nowrap">
                            {relativeTime(ev.created_at)}
                          </td>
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
                            {ev.country_code ? (
                              <span className="text-amber-deep font-mono">{ev.country_code}</span>
                            ) : '—'}
                          </td>
                        </tr>
                      )
                    })
                  )}
                </tbody>
              </table>
            </div>

            {list.hasMore && (
              <div className="mt-3 flex flex-col items-center gap-2">
                {loadFailed && (
                  <p role="alert" className="text-xs text-red-text">More activity could not be loaded. Try again.</p>
                )}
                <button
                  onClick={handleLoadMore}
                  disabled={loadingMore}
                  className="text-[12.5px] text-ink-2 border border-line rounded-md px-4 py-1.5 hover:bg-paper-2 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {loadingMore ? 'Loading…' : 'Load more'}
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </SettingsShell>
  )
}
