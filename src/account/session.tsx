// Who is signed in, from GET /auth/me. Nothing is stored: the cookie on the API is the session.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import {
  ApiError,
  bumpAuthGeneration,
  clearSessionConfirmed,
  isCurrentAuthStamp,
  registerAccountDeletedHandler,
  registerSessionExpiredHandler,
  type AuthUser,
} from '@beebeeb/shared'
import { clearSignedOutInactive, markSignedOut } from '../lib/account-inactive'
import { registerDeviceRevokedHandler } from '../lib/device-revoked'
import { getMe, signOut as apiSignOut } from './api'
import { dropAccountKey } from './key'

interface SessionState {
  user: AuthUser | null
  loading: boolean
  /** The first question who is signed in got no answer: not the same as signed out. */
  noAnswer: boolean
  /** Ask the API again who is signed in. Resolves to the user, or null when signed out. */
  refresh: () => Promise<AuthUser | null>
  signOut: () => Promise<void>
}

const SessionContext = createContext<SessionState | null>(null)

export function SessionProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null)
  const [loading, setLoading] = useState(true)
  const [noAnswer, setNoAnswer] = useState(false)
  const accountId = useRef<string | null>(null)

  /** An open account key goes with its account: when the session ends, or another account answers. */
  const endHere = useCallback(() => {
    dropAccountKey()
    accountId.current = null
    setUser(null)
    setNoAnswer(false)
  }, [])

  const refresh = useCallback(async () => {
    try {
      const u = await getMe()
      clearSignedOutInactive()
      if (accountId.current !== null && accountId.current !== u.user_id) dropAccountKey()
      accountId.current = u.user_id
      setUser(u)
      setNoAnswer(false)
      return u
    } catch (err) {
      // Only a 401 means signed out. A network error keeps what we had.
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        endHere()
        return null
      }
      throw err
    }
  }, [endHere])

  useEffect(() => {
    refresh()
      .catch(() => setNoAnswer(true))
      .finally(() => setLoading(false))
  }, [refresh])

  // A 401 on any call after a confirmed session: the session ended (here, in Drive or elsewhere).
  useEffect(() => {
    registerSessionExpiredHandler(endHere)
    // The account was deleted elsewhere: the server tells this page so with a 403, not with a 401.
    registerAccountDeletedHandler(endHere)
  }, [endHere])

  // Another device signed this browser out: the sign-in page says so.
  useEffect(() => {
    registerDeviceRevokedHandler((stamp) => {
      if (!isCurrentAuthStamp(stamp)) return
      bumpAuthGeneration()
      clearSessionConfirmed()
      markSignedOut('device_revoked')
      endHere()
    })
    return () => registerDeviceRevokedHandler(null)
  }, [endHere])

  // Drive's sign-out ends this session too; check again when the tab comes back.
  useEffect(() => {
    const onFocus = () => {
      if (document.visibilityState === 'visible') void refresh().catch(() => {})
    }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onFocus)
    return () => {
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onFocus)
    }
  }, [refresh])

  const signOut = useCallback(async () => {
    try {
      await apiSignOut()
    } catch (err) {
      // A 401 means the session had already ended. Anything else: still signed in.
      if (!(err instanceof ApiError && err.status === 401)) throw err
    }
    endHere()
  }, [endHere])

  const value = useMemo(() => ({ user, loading, noAnswer, refresh, signOut }), [user, loading, noAnswer, refresh, signOut])
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>
}

export function useSession(): SessionState {
  const ctx = useContext(SessionContext)
  if (!ctx) throw new Error('useSession must be used within a SessionProvider')
  return ctx
}
