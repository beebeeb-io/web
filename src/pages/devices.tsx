// The /devices route: signed-in sessions and their live SSE updates.
import { useState, useEffect, useRef, useCallback } from 'react'
import type { AuthUser } from '@beebeeb/shared'
import { DriveLayout } from '../components/drive-layout'
import { Icon } from '../components/icons'
import { BBToggle } from '../components/bb-toggle'
import { useToast } from '../components/toast'
import { useAuth, isAuthenticated } from '../lib/auth-context'
import { amendKnown, forgetKnown, useKnown } from '../lib/account-known'
import { userFriendlyError } from '../lib/user-friendly-error'
import { useClientNames } from '../lib/client-names'
import {
  ApiError,
  listClientDevices,
  listClientSessions,
  deleteClientSession,
  deleteClientDevice,
  setDeviceNotifications,
  getApiUrl,
  getStreamToken,
  type ClientDevice,
  type ClientSession,
} from '../lib/api'

// ─── Helpers ─────────────────────────────────────

function timeAgo(dateStr: string | null): string {
  if (!dateStr) return 'never'
  const diff = Date.now() - new Date(dateStr).getTime()
  const seconds = Math.floor(diff / 1000)
  if (seconds < 0) return 'just now'
  if (seconds < 60) return `${seconds}s ago`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.floor(hours / 24)
  if (days < 7) return `${days}d ago`
  const weeks = Math.floor(days / 7)
  return `${weeks}w ago`
}

import { formatSize } from '../lib/format'

function platformLabel(platform: string): string {
  const map: Record<string, string> = {
    macos: 'macOS',
    linux: 'Linux',
    windows: 'Windows',
    ios: 'iOS',
    android: 'Android',
  }
  return map[platform.toLowerCase()] ?? platform
}

type HeartbeatStatus = 'active' | 'stale' | 'offline'

function resolveHeartbeatStatus(session: ClientSession): HeartbeatStatus {
  if (session.heartbeat_status === 'error' || session.status === 'stopped') return 'offline'
  if (!session.last_heartbeat) return 'offline'

  const elapsed = Date.now() - new Date(session.last_heartbeat).getTime()
  const intervalMs = (session.heartbeat_interval_secs || 60) * 1000

  if (elapsed > intervalMs * 15) return 'offline'
  if (elapsed > intervalMs * 5) return 'stale'
  return 'active'
}

function statusDot(status: HeartbeatStatus | 'none') {
  const colors: Record<HeartbeatStatus | 'none', string> = {
    active: 'bg-green',
    stale: 'bg-amber',
    offline: 'bg-red',
    none: 'bg-line-2',
  }
  return (
    <span
      className={`inline-block size-2 rounded-full shrink-0 ${colors[status]}`}
      aria-label={status === 'none' ? 'no sync' : status}
    />
  )
}

function heartbeatStatusLabel(session: ClientSession): string {
  const hs = session.heartbeat_status
  if (hs === 'watching') return 'Watching'
  if (hs === 'syncing') return 'Syncing'
  if (hs === 'paused') return 'Paused'
  if (hs === 'error') return 'Error'
  if (hs === 'idle') return 'Idle'
  if (session.status === 'stopped') return 'Stopped'
  if (session.status === 'paused') return 'Paused'
  return 'Active'
}

function sessionTypeLabel(type: string): string {
  const map: Record<string, string> = {
    sync: 'Sync',
    backup: 'Backup',
    mount: 'FUSE mount',
    webdav: 'WebDAV',
  }
  return map[type] ?? type
}

// ─── SSE hook ───────────────────────────────────

const SSE_BASE_BACKOFF_MS = 1_000
const SSE_MAX_BACKOFF_MS = 30_000

/**
 * Task 1474 — builds the `/clients/sessions/live` URL from a freshly minted
 * stream token (server PR #68: the endpoint now takes a required `token`
 * query param, the same short-lived token type `/sync/stream-token` mints
 * for the WS path — no more Bearer/cookie fallback, and the legacy
 * `getToken()` localStorage slot is never read here). Pure so it's
 * unit-testable without a network stack or EventSource polyfill.
 */
export function buildSessionSSEUrl(streamToken: string): string {
  return `${getApiUrl()}/api/v1/clients/sessions/live?token=${encodeURIComponent(streamToken)}`
}

/**
 * Task 1474 — the async connect decision extracted into a pure, injectable
 * function (same shape as `attemptConnect` in `hooks/use-websocket.ts` /
 * task 1471's Codex finding on PR #55, thread PRRT_kwDOSLX6Nc6k3xUz): the
 * caller re-checks `isCurrent()` after the `await getStreamToken()` so a
 * connect attempt started while authenticated can't open a stream on behalf
 * of an effect that has since torn down (logout, unmount, a fresh
 * reconnect superseding it).
 *
 * Gates on `isAuthenticated(user)` — the auth-context truth task 1471
 * introduced — never the legacy `bb_session` localStorage slot, which reads
 * a real cookie-session user as logged out (see `isAuthenticated`'s doc
 * comment in `lib/auth-context.tsx`).
 */
export async function attemptSessionSSEConnect(deps: {
  user: AuthUser | null
  getStreamToken: () => Promise<{ stream_token: string }>
  openSource: (url: string) => void
  scheduleRetry: () => void
  isCurrent: () => boolean
}): Promise<void> {
  const { user, getStreamToken: fetchStreamToken, openSource, scheduleRetry, isCurrent } = deps

  if (!isAuthenticated(user)) return

  let streamToken: string
  try {
    const { stream_token } = await fetchStreamToken()
    streamToken = stream_token
  } catch {
    if (!isCurrent()) return
    scheduleRetry()
    return
  }

  if (!isCurrent()) return
  openSource(buildSessionSSEUrl(streamToken))
}

/** The server sends the whole list, first as `snapshot` and then every few seconds as `update`. */
function useSessionSSE(
  onSessions: (sessions: ClientSession[]) => void,
) {
  const { user } = useAuth()
  const authed = isAuthenticated(user)
  const callbackRef = useRef(onSessions)
  callbackRef.current = onSessions
  const userRef = useRef(user)
  userRef.current = user

  // Effect keys off the boolean, not the `user` object reference — `user`
  // can get a fresh identity from a `refreshUser()` call without becoming
  // un/re-authenticated, and that must not tear down and reopen a live
  // stream for no reason.
  useEffect(() => {
    if (!authed) return

    let cancelled = false
    const isCurrent = () => !cancelled

    let es: EventSource | null = null
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null
    let backoff = SSE_BASE_BACKOFF_MS

    let last = ''
    const handleEvt = (e: Event) => {
      const data = (e as MessageEvent<string>).data
      if (data === last) return
      last = data
      try {
        const { sessions } = JSON.parse(data) as { sessions?: ClientSession[] }
        if (Array.isArray(sessions)) callbackRef.current(sessions)
      } catch {
        // ignore malformed events
      }
    }

    const scheduleReconnect = () => {
      const delay = backoff
      backoff = Math.min(backoff * 2, SSE_MAX_BACKOFF_MS)
      reconnectTimer = setTimeout(connect, delay)
    }

    const connect = () => {
      void attemptSessionSSEConnect({
        user: userRef.current,
        getStreamToken,
        isCurrent,
        scheduleRetry: scheduleReconnect,
        openSource: (url) => {
          if (es) {
            es.close()
            es = null
          }

          const opened = new EventSource(url)
          es = opened

          opened.addEventListener('snapshot', handleEvt)
          opened.addEventListener('update', handleEvt)

          opened.onopen = () => {
            backoff = SSE_BASE_BACKOFF_MS
          }

          // Task 1474 — the stream token is short-lived (1h TTL) and native
          // EventSource auto-retries the SAME URL on error, which would
          // replay a now-stale token forever. Close it ourselves and run
          // the full `connect()` flow again (fresh token via
          // `getStreamToken()`) instead of letting the browser retry.
          opened.onerror = () => {
            if (es === opened) {
              opened.close()
              es = null
            }
            if (!isCurrent()) return
            scheduleReconnect()
          }
        },
      })
    }

    connect()

    return () => {
      cancelled = true
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer)
        reconnectTimer = null
      }
      if (es) {
        es.close()
        es = null
      }
    }
  }, [authed])
}

// ─── Component ──────────────────────────────────

interface DeviceLists {
  devices: ClientDevice[]
  sessions: ClientSession[]
}

const DEVICES_KEY = 'client-devices'

async function readDevices(): Promise<DeviceLists> {
  const [devRes, sessRes] = await Promise.all([
    listClientDevices(),
    listClientSessions(),
  ])
  return { devices: devRes.devices, sessions: sessRes.sessions }
}

const amendDevices = (change: (lists: DeviceLists) => DeviceLists) => amendKnown(DEVICES_KEY, change)

/** Nothing to forget any more: removed on another device, or by the request whose answer got lost. */
const alreadyGone = (err: unknown) => err instanceof ApiError && err.status === 404

const NO_DEVICES: DeviceLists = { devices: [], sessions: [] }

export function DevicesPage() {
  const { showToast } = useToast()
  const { value: lists, loading, error: loadError, reload } = useKnown(DEVICES_KEY, readDevices)
  const { devices, sessions } = lists ?? NO_DEVICES
  const error = lists || !loadError ? null : userFriendlyError(loadError)
  const [showStopped, setShowStopped] = useState(false)
  const [forgettingId, setForgettingId] = useState<string | null>(null)
  const [forgettingDeviceId, setForgettingDeviceId] = useState<string | null>(null)
  const [togglingNotificationsDeviceId, setTogglingNotificationsDeviceId] = useState<string | null>(null)

  const handleForget = useCallback(
    async (session: ClientSession, name: string) => {
      if (
        !confirm(
          `Forget ${name ? `"${name}"` : 'this session'}? The session and its sync history will be permanently removed.`,
        )
      )
        return
      setForgettingId(session.id)
      try {
        await deleteClientSession(session.id).catch((err) => {
          if (!alreadyGone(err)) throw err
        })
        amendDevices((l) => ({ ...l, sessions: l.sessions.filter((s) => s.id !== session.id) }))
      } catch (err) {
        showToast({
          icon: 'x',
          title: 'Failed to forget session',
          description: userFriendlyError(err),
          danger: true,
        })
      } finally {
        setForgettingId(null)
      }
    },
    [showToast],
  )

  const handleForgetDevice = useCallback(
    async (device: ClientDevice) => {
      if (
        !confirm(
          `Forget this device? This removes the device and all its folder syncs.`,
        )
      )
        return
      setForgettingDeviceId(device.id)
      try {
        await deleteClientDevice(device.id).catch((err) => {
          if (!alreadyGone(err)) throw err
        })
        amendDevices((l) => ({
          devices: l.devices.filter((d) => d.id !== device.id),
          sessions: l.sessions.filter((s) => s.device_id !== device.id),
        }))
        // The device is signed out with it: the list on the security page is read again.
        forgetKnown('account-sessions')
      } catch (err) {
        showToast({
          icon: 'x',
          title: 'Failed to forget device',
          description: userFriendlyError(err),
          danger: true,
        })
      } finally {
        setForgettingDeviceId(null)
      }
    },
    [showToast],
  )

  const handleToggleNotifications = useCallback(
    async (device: ClientDevice, enabled: boolean) => {
      const set = (on: boolean) =>
        amendDevices((l) => ({
          ...l,
          devices: l.devices.map((d) => d.id === device.id ? { ...d, notifications_enabled: on } : d),
        }))
      // Optimistic update
      set(enabled)
      setTogglingNotificationsDeviceId(device.id)
      try {
        await setDeviceNotifications(device.id, enabled)
      } catch (err) {
        // Revert on error
        set(!enabled)
        showToast({
          icon: 'x',
          title: 'Failed to update notifications',
          description: userFriendlyError(err),
          danger: true,
        })
      } finally {
        setTogglingNotificationsDeviceId(null)
      }
    },
    [showToast],
  )

  // Real-time updates via SSE
  useSessionSSE((live) => amendDevices((l) => ({ ...l, sessions: live })))

  // Update relative timestamps every 30s
  const [, setTick] = useState(0)
  useEffect(() => {
    const id = setInterval(() => setTick((t) => t + 1), 30_000)
    return () => clearInterval(id)
  }, [])

  // Group sessions by device
  const deviceMap = new Map<string, { device: ClientDevice; sessions: ClientSession[] }>()
  for (const device of devices) {
    deviceMap.set(device.id, { device, sessions: [] })
  }
  for (const session of sessions) {
    const entry = deviceMap.get(session.device_id)
    if (entry) {
      entry.sessions.push(session)
    } else {
      // Session for an unknown device -- create a placeholder
      deviceMap.set(session.device_id, {
        device: {
          id: session.device_id,
          hostname: session.device_hostname,
          client_key: session.device_client_key,
          hostname_encrypted: session.device_hostname_encrypted,
          platform: session.device_platform,
          bb_version: null,
          last_seen: session.last_heartbeat ?? session.created_at,
          created_at: session.created_at,
          session_count: 1,
        },
        sessions: [session],
      })
    }
  }

  const names = useClientNames(Array.from(deviceMap.values(), (entry) => entry.device), sessions)

  // Stopped sessions are hidden by default; active/paused always show.
  const stoppedCount = sessions.filter((s) => s.status === 'stopped').length

  const deviceEntries = Array.from(deviceMap.values())
    .map((entry) => ({
      ...entry,
      sessions: showStopped
        ? entry.sessions
        : entry.sessions.filter((s) => s.status !== 'stopped'),
    }))
    .sort(
      (a, b) =>
        new Date(b.device.last_seen).getTime() -
        new Date(a.device.last_seen).getTime(),
    )

  return (
    <DriveLayout>
      <div className="flex-1 overflow-y-auto">
        <div className="max-w-3xl mx-auto px-4 py-8 sm:px-6">
          {/* Header */}
          <div className="mb-8 flex items-start justify-between gap-4">
            <div>
              <h1 className="text-xl font-semibold text-ink">Devices</h1>
              <p className="mt-1 text-[13px] text-ink-3">
                All registered devices and their sync sessions
              </p>
            </div>
            {!loading && !error && stoppedCount > 0 && (
              <button
                type="button"
                onClick={() => setShowStopped((v) => !v)}
                className="shrink-0 mt-0.5 text-[12px] text-ink-3 hover:text-ink transition-colors"
              >
                {showStopped ? 'Hide stopped' : `Show stopped (${stoppedCount})`}
              </button>
            )}
          </div>

          {/* Loading */}
          {loading && (
            <div className="flex items-center justify-center py-20">
              <div className="h-5 w-5 animate-spin rounded-full border-2 border-line border-t-amber" />
            </div>
          )}

          {/* Error */}
          {error && !loading && (
            <div className="rounded-lg border border-red/20 bg-red/5 px-4 py-3 text-[13px] text-red-text">
              <div>{error}</div>
              <button
                type="button"
                onClick={() => void reload()}
                className="mt-2 text-[12px] font-medium underline underline-offset-2 hover:opacity-80 cursor-pointer"
              >
                Try again
              </button>
            </div>
          )}

          {/* Empty state */}
          {!loading && !error && deviceEntries.length === 0 && (
            <div className="text-center py-20">
              <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-paper-3">
                <Icon name="cloud" size={20} className="text-ink-3" />
              </div>
              <h2 className="text-[15px] font-medium text-ink mb-1">No devices registered</h2>
              <p className="text-[13px] text-ink-3 max-w-[24rem] mx-auto">
                Sign in to Beebeeb on a phone or computer, or run <span className="font-mono text-ink-2">bb sync</span> with the CLI. The device then shows here.
              </p>
            </div>
          )}

          {/* Device list */}
          {!loading && !error && deviceEntries.length > 0 && (
            <div className="space-y-4">
              {deviceEntries.map(({ device, sessions: deviceSessions }) => {
                // Determine worst-case status across all sessions that are not stopped for the device
                const liveSessions = deviceSessions.filter((s) => s.status !== 'stopped')
                const statuses = liveSessions.map(resolveHeartbeatStatus)
                const worstStatus: HeartbeatStatus | 'none' = statuses.length === 0
                  ? 'none'
                  : statuses.includes('offline')
                    ? 'offline'
                    : statuses.includes('stale')
                      ? 'stale'
                      : 'active'

                return (
                  <div
                    key={device.id}
                    className="rounded-lg border border-line bg-paper-2 overflow-hidden"
                  >
                    {/* Device header */}
                    <div className="flex items-center gap-3 px-4 py-3 border-b border-line bg-paper-2">
                      {statusDot(worstStatus)}
                      <div className="flex-1 min-w-0">
                        <div className="flex items-baseline gap-2">
                          <span className="font-medium text-[14px] text-ink truncate">
                            {names.device(device)}
                          </span>
                          <span className="text-[11px] text-ink-3 font-mono shrink-0">
                            {platformLabel(device.platform)}
                          </span>
                        </div>
                        <div className="flex items-center gap-3 mt-0.5 text-[11px] text-ink-4">
                          {device.bb_version && (
                            <span className="font-mono">v{device.bb_version}</span>
                          )}
                          <span>Last seen {timeAgo(device.last_seen)}</span>
                          {liveSessions.length > 0 && (
                            <span>{liveSessions.length} session{liveSessions.length !== 1 ? 's' : ''}</span>
                          )}
                        </div>
                      </div>
                      {/* Notifications toggle */}
                      <div className="shrink-0 flex flex-col items-end gap-0.5">
                        {device.notifications_enabled == null ? (
                          <span className="text-[11px] text-ink-4">No notifications</span>
                        ) : (
                          <div className="flex items-center gap-1.5">
                            <span className="text-[11px] text-ink-3">Notifications</span>
                            <BBToggle
                              on={device.notifications_enabled}
                              onChange={(val) => void handleToggleNotifications(device, val)}
                              disabled={togglingNotificationsDeviceId === device.id}
                              aria-label={`Push notifications for ${names.device(device) || 'this device'}`}
                            />
                          </div>
                        )}
                      </div>

                      <button
                        type="button"
                        onClick={() => void handleForgetDevice(device)}
                        disabled={forgettingDeviceId === device.id}
                        className="shrink-0 inline-flex items-center gap-1 text-[11px] text-ink-4 hover:text-red-text transition-colors disabled:opacity-50"
                        title="Forget this device — removes the device and all its folder syncs"
                      >
                        <Icon name="trash" size={13} />
                        {forgettingDeviceId === device.id ? 'Forgetting…' : 'Forget device'}
                      </button>
                    </div>

                    {/* Sessions */}
                    {deviceSessions.length === 0 ? (
                      <div className="px-4 py-3 text-[12px] text-ink-4 italic">
                        No active sessions
                      </div>
                    ) : (
                      <div className="divide-y divide-line">
                        {deviceSessions.map((session) => {
                          const hbStatus = resolveHeartbeatStatus(session)
                          const progressPct =
                            session.bytes_total && session.bytes_total > 0
                              ? Math.min(100, ((session.bytes_synced ?? 0) / session.bytes_total) * 100)
                              : null

                          return (
                            <div key={session.id} className="px-4 py-3">
                              <div className="flex items-center gap-2">
                                {statusDot(hbStatus)}
                                <span className="font-medium text-[13px] text-ink truncate">
                                  {names.session(session)}
                                </span>
                                <span className="text-[11px] text-ink-4 font-mono shrink-0">
                                  {sessionTypeLabel(session.session_type)}
                                </span>
                                <span className="ml-auto text-[11px] text-ink-3 shrink-0">
                                  {heartbeatStatusLabel(session)}
                                </span>
                                {session.session_type === 'sync' && (
                                  <button
                                    type="button"
                                    onClick={() => void handleForget(session, names.session(session))}
                                    disabled={forgettingId === session.id}
                                    className="shrink-0 inline-flex items-center gap-1 text-[11px] text-ink-4 hover:text-red-text transition-colors disabled:opacity-50"
                                    title="Forget this session — permanently removes the row and its history"
                                  >
                                    <Icon name="trash" size={13} />
                                    {forgettingId === session.id ? 'Forgetting…' : 'Forget'}
                                  </button>
                                )}
                              </div>

                              <div className="mt-1 flex items-center gap-3 text-[11px] text-ink-4 font-mono">
                                <span className="truncate">{names.folder(session)}</span>
                              </div>

                              {/* Progress bar for active syncs */}
                              {progressPct != null && session.heartbeat_status === 'syncing' && (
                                <div className="mt-2">
                                  <div className="h-[3px] w-full rounded-full bg-line overflow-hidden">
                                    <div
                                      className="h-full rounded-full bg-amber transition-all duration-500 ease-out"
                                      style={{ width: `${progressPct}%` }}
                                    />
                                  </div>
                                </div>
                              )}

                              <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-0.5 text-[11px] text-ink-4">
                                {session.last_heartbeat && (
                                  <span>Last heartbeat {timeAgo(session.last_heartbeat)}</span>
                                )}
                                {session.files_synced != null && (
                                  <span>
                                    {session.files_synced.toLocaleString()}
                                    {session.files_total != null && ` / ${session.files_total.toLocaleString()}`}
                                    {' '}files
                                  </span>
                                )}
                                {session.bytes_synced != null && (
                                  <span>
                                    {formatSize(session.bytes_synced)}
                                    {session.bytes_total != null && ` / ${formatSize(session.bytes_total)}`}
                                  </span>
                                )}
                                {session.speed_bps != null && session.speed_bps > 0 && (
                                  <span>{formatSize(session.speed_bps)}/s</span>
                                )}
                                {session.current_file && (
                                  <span className="truncate max-w-[200px]" title={session.current_file}>
                                    {session.current_file}
                                  </span>
                                )}
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </div>
    </DriveLayout>
  )
}
