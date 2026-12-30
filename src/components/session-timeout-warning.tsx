// The countdown warning shown before an idle session expires.
import { useCallback, useEffect, useRef, useState } from 'react'
import { BBButton } from '@beebeeb/shared'
import { Icon } from '@beebeeb/shared'
import { ApiError, getMe, listSessions } from '../lib/api'
import { useAuth } from '../lib/auth-context'
import { useFocusTrap } from '../hooks/use-focus-trap'
import { maySignOut } from '../hooks/use-leave-warning'
import { useNavigate } from 'react-router-dom'

// How many ms before expiry to show the warning dialog.
const WARN_BEFORE_MS = 5 * 60 * 1000 // 5 minutes

// JS setTimeout delay is stored as a 32-bit signed int. Delays > 2^31-1 ms
// (~24.8 days) silently overflow and fire immediately. Cap timers at this limit;
// the 30-minute liveness ping will reschedule if the expiry is further out.
const MAX_TIMEOUT_MS = 2147483647

// How often to re-check the session expiry (when no expiry is known, we fall
// back to a liveness ping via getMe to catch silent 401s).
const LIVENESS_INTERVAL_MS = 30 * 60 * 1000 // 30 minutes

// Countdown tick interval.
const TICK_MS = 1000

/**
 * SessionTimeoutWarning — mounts inside ProtectedRoute, invisible until the
 * session is about to expire.
 *
 * The current session's expires_at (from GET /api/v1/auth/sessions) schedules the
 * warning and the end; without it a liveness ping asks GET /api/v1/auth/me every
 * 30 minutes. At the end the server's answer decides: a 401 or no answer calls
 * `endSession()`, which locks this browser and asks to sign in again.
 *
 * "Stay logged in" confirms the session and asks the sessions list itself. If the
 * end did not move the dialog says the session can't be made longer and offers to
 * sign in again; a failure to reach the server leaves the dialog open with a note.
 */
export function SessionTimeoutWarning() {
  const [open, setOpen] = useState(false)
  const [secondsLeft, setSecondsLeft] = useState(0)
  const [busy, setBusy] = useState(false)
  const [cannotExtend, setCannotExtend] = useState(false)
  const [stayError, setStayError] = useState(false)
  const navigate = useNavigate()
  const { logout, endSession } = useAuth()

  // Refs so timers can always read the latest values without stale closures.
  const warnTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const expireTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const countdownTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const livenessTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const expiresAtRef = useRef<Date | null>(null)
  const expiredRef = useRef(false)

  const focusTrapRef = useFocusTrap<HTMLDivElement>(open)

  // The session is over: close the dialog, then ask the server once. A 401 (or no answer)
  // ends the session here. An answer means the clock of this computer runs ahead.
  const expired = useCallback(async () => {
    if (expiredRef.current) return
    expiredRef.current = true
    setOpen(false)
    let failed = false
    try {
      await getMe()
    } catch (err) {
      if (err instanceof ApiError && err.status !== 401 && err.status !== 0) {
        // The server answered something else: this computer's clock runs ahead, so do nothing more.
      } else {
        failed = true
      }
    }
    try {
      if (failed) endSession()
    } finally {
      expiredRef.current = false
    }
  }, [endSession])

  // Clear the timers of one expiry. The liveness ping goes on beside them.
  const clearExpiry = useCallback(() => {
    if (warnTimerRef.current) clearTimeout(warnTimerRef.current)
    if (expireTimerRef.current) clearTimeout(expireTimerRef.current)
    if (countdownTimerRef.current) clearInterval(countdownTimerRef.current)
    warnTimerRef.current = null
    expireTimerRef.current = null
    countdownTimerRef.current = null
  }, [])

  // Clear all timers.
  const clearAll = useCallback(() => {
    clearExpiry()
    if (livenessTimerRef.current) clearInterval(livenessTimerRef.current)
    livenessTimerRef.current = null
  }, [clearExpiry])

  // Start countdown ticker and the hard-expiry timer from the stored expiresAt.
  const startCountdown = useCallback((expiresAt: Date) => {
    // Clear any previous countdown.
    if (countdownTimerRef.current) clearInterval(countdownTimerRef.current)
    if (expireTimerRef.current) clearTimeout(expireTimerRef.current)

    const updateSeconds = () => {
      const remaining = Math.max(0, Math.floor((expiresAt.getTime() - Date.now()) / 1000))
      setSecondsLeft(remaining)
    }
    updateSeconds()

    countdownTimerRef.current = setInterval(updateSeconds, TICK_MS)

    const msUntilExpiry = expiresAt.getTime() - Date.now()
    if (msUntilExpiry > 0 && msUntilExpiry <= MAX_TIMEOUT_MS) {
      expireTimerRef.current = setTimeout(() => {
        // The countdown is over: ask the server whether the session ran out.
        void expired()
      }, msUntilExpiry)
    }
  }, [expired])

  // Schedule the warning dialog and expiry check from a known expiry time.
  const scheduleFromExpiry = useCallback((expiresAt: Date) => {
    clearExpiry()
    expiresAtRef.current = expiresAt

    const now = Date.now()
    const msUntilExpiry = expiresAt.getTime() - now

    if (msUntilExpiry <= 0) {
      // Already expired: ask the server.
      void expired()
      return
    }

    const msUntilWarn = msUntilExpiry - WARN_BEFORE_MS

    if (msUntilExpiry <= WARN_BEFORE_MS) {
      // Less than 5 minutes left — show warning immediately.
      setOpen(true)
      startCountdown(expiresAt)
      return
    }
    // The session was extended while the dialog was open: nothing expires now.
    setOpen(false)
    if (msUntilWarn <= MAX_TIMEOUT_MS) {
      // Warn time is within the safe setTimeout range — schedule it.
      warnTimerRef.current = setTimeout(() => {
        setOpen(true)
        startCountdown(expiresAt)
      }, msUntilWarn)
    }
    // else: expiry is > ~24.8 days out; the 30-min liveness ping will
    // reschedule before we need to show a warning.
  }, [clearExpiry, expired, startCountdown])

  // Fetch the current session's expiry from the server and schedule timers.
  const fetchAndSchedule = useCallback(async () => {
    try {
      const { sessions } = await listSessions()
      const current = sessions.find((s) => s.is_current)
      if (current?.expires_at) {
        scheduleFromExpiry(new Date(current.expires_at))
      }
      // If no current session found, fall back to liveness pings (already set
      // up in useEffect below).
    } catch {
      // Endpoint unavailable or network error — fall back to liveness pings.
      // The registerSessionExpiredHandler in app.tsx handles 401s globally.
    }
  }, [scheduleFromExpiry])

  useEffect(() => {
    // Initial fetch.
    void fetchAndSchedule()

    // Liveness ping: even when expiry is known, re-confirm every 30 minutes
    // so we catch server-side session revocations.
    livenessTimerRef.current = setInterval(async () => {
      try {
        await getMe()
        // Session still valid — re-fetch expiry and reschedule.
        void fetchAndSchedule()
      } catch {
        // 401 handled globally by registerSessionExpiredHandler.
      }
    }, LIVENESS_INTERVAL_MS)

    return () => clearAll()
  }, [fetchAndSchedule, clearAll])

  // "Stay logged in" — confirm the session and ask the sessions list itself.
  const handleStayLoggedIn = useCallback(async () => {
    if (busy) return
    setBusy(true)
    setStayError(false)
    try {
      await getMe()
      const { sessions } = await listSessions()
      const current = sessions.find((s) => s.is_current)
      const next = current?.expires_at ? new Date(current.expires_at) : null
      if (next && next.getTime() > Date.now() + WARN_BEFORE_MS) {
        setCannotExtend(false)
        setOpen(false)
        scheduleFromExpiry(next)
      } else {
        // The end did not move: the dialog stays and the countdown goes on.
        setCannotExtend(true)
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        endSession()
      } else {
        setStayError(true)
      }
    } finally {
      setBusy(false)
    }
  }, [busy, endSession, scheduleFromExpiry])

  const handleLogout = useCallback(async () => {
    if (!maySignOut()) return
    setOpen(false)
    clearAll()
    try {
      await logout()
    } finally {
      navigate('/login', { replace: true })
    }
  }, [clearAll, logout, navigate])

  if (!open) return null

  const minutes = Math.floor(secondsLeft / 60)
  const seconds = secondsLeft % 60
  const countdownDisplay =
    minutes > 0
      ? `${minutes} minute${minutes !== 1 ? 's' : ''}`
      : `${seconds} second${seconds !== 1 ? 's' : ''}`

  return (
    <div className="fixed inset-0 z-[200] flex items-center justify-center">
      {/* Backdrop */}
      <div className="absolute inset-0 bg-ink/20" />

      {/* Dialog */}
      <div
        ref={focusTrapRef}
        role="alertdialog"
        aria-modal="true"
        aria-label="Session expiring"
        className="relative w-full max-w-[400px] bg-paper border border-line-2 rounded-xl shadow-3 overflow-hidden"
      >
        {/* Header */}
        <div className="px-xl py-lg border-b border-line">
          <div className="flex items-center gap-2.5">
            <Icon name="clock" size={14} className="text-amber-deep" />
            <span className="text-sm font-semibold text-ink">Your session is expiring</span>
          </div>
        </div>

        {/* Body */}
        <div className="p-xl">
          <p className="text-sm text-ink-2 mb-lg leading-relaxed">
            {secondsLeft > 0
              ? <>You will be signed out in <span className="font-semibold text-ink">{countdownDisplay}</span>.</>
              : 'Your session has expired.'}
          </p>

          {cannotExtend && (
            <p className="text-xs text-ink-3 mb-sm leading-relaxed">
              This session can't be made longer. Sign in again to go on.
            </p>
          )}

          {stayError && (
            <p role="alert" className="text-xs text-red-text mb-sm leading-relaxed">
              We could not reach Beebeeb. Check your connection and try again.
            </p>
          )}

          {cannotExtend ? (
            <BBButton
              variant="amber"
              size="md"
              className="w-full justify-center mb-sm"
              onClick={() => {
                setOpen(false)
                endSession()
              }}
            >
              Sign in again
            </BBButton>
          ) : (
            <BBButton
              variant="amber"
              size="md"
              className="w-full justify-center mb-sm"
              disabled={busy}
              onClick={() => { void handleStayLoggedIn() }}
            >
              {busy ? 'One moment...' : 'Stay signed in'}
            </BBButton>
          )}

          <div className="text-center">
            <button
              onClick={() => { void handleLogout() }}
              className="text-xs text-ink-3 hover:text-ink underline transition-colors"
            >
              Sign out now
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
