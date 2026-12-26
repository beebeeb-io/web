// Who is signed in, from GET /auth/me. Nothing is stored: the cookie on the API is the session.
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import {
  ApiError,
  bumpAuthGeneration,
  clearSessionConfirmed,
  isCurrentAuthStamp,
  registerSessionExpiredHandler,
  type AuthUser,
} from '@beebeeb/shared'
import { clearSignedOutInactive, markSignedOut } from '../lib/account-inactive'
import { registerDeviceRevokedHandler } from '../lib/device-revoked'
import { getMe, signOut as apiSignOut } from './api'

interface SessionState {
  user: AuthUser | null
  loading: boolean
  /** Ask the API again who is signed in. Resolves to the user, or null when signed out. */
  refresh: () => Promise<AuthUser | null>
  signOut: () => Promise<void>
}

const SessionContext = createContext<SessionState | null>(null)

export function SessionProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null)
  const [loading, setLoading] = useState(true)

  const refresh = useCallback(async () => {
    try {
      const u = await getMe()
      clearSignedOutInactive()
      setUser(u)
      return u
    } catch (err) {
      // Only a 401 means signed out. A network error keeps what we had.
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        setUser(null)
        return null
      }
      throw err
    }
  }, [])

  useEffect(() => {
    refresh()
      .catch(() => setUser(null))
      .finally(() => setLoading(false))
  }, [refresh])

  // A 401 on any call after a confirmed session: the session ended (here, in Drive or elsewhere).
  useEffect(() => {
    registerSessionExpiredHandler(() => setUser(null))
  }, [])

  // Another device signed this browser out: the sign-in page says so.
  useEffect(() => {
    registerDeviceRevokedHandler((stamp) => {
      if (!isCurrentAuthStamp(stamp)) return
      bumpAuthGeneration()
      clearSessionConfirmed()
      markSignedOut('device_revoked')
      setUser(null)
    })
    return () => registerDeviceRevokedHandler(null)
  }, [])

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
    setUser(null)
  }, [])

  const value = useMemo(() => ({ user, loading, refresh, signOut }), [user, loading, refresh, signOut])
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>
}

export function useSession(): SessionState {
  const ctx = useContext(SessionContext)
  if (!ctx) throw new Error('useSession must be used within a SessionProvider')
  return ctx
}
