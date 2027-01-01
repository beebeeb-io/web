// Auth state provider: session restore, login/logout callbacks, and useAuth.
import { clearSignupDraft } from './onboarding/signup-draft'
import { resetDirectSession } from './direct/session'
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { ReactNode } from 'react'
import {
  ApiError,
  type AuthUser,
  type LoginResult,
  clearToken,
  getEmail,
  getMe,
  getToken,
  login as apiLogin,
  logout as apiLogout,
  setEmail,
  verify2fa as apiVerify2fa,
} from './api'
import {
  bumpAuthGeneration,
  clearLegacyBearer,
  clearSessionConfirmed,
  getAuthStamp,
  isCurrentAuthStamp,
  registerAccountSuspendedHandler,
  setAuthIdentity,
} from '@beebeeb/shared'
import { askWhoIsSignedIn, type StartProblem } from './account-start'
import {
  type AccountInactiveBroadcast,
  clearSignedOutInactive,
  createInactiveLoginGuard,
  markSignedOut,
  signOutLocally,
} from './account-inactive'
import { registerDeviceRevokedHandler } from './device-revoked'
import { clearSupportView, endSupportSession, isSupportSession, noteSupportSession } from './impersonation-context'
import { clearHeldCoupon } from './coupon'
import { clearAllDismissed } from './onboarding/notice-dismissal'
import { resetRegionStore } from './use-region-choices'

/** Same-origin pub/sub channel used to sync logout — and, since task 1531/
 *  1534's continuation (web PR #85), login — across tabs. */
const AUTH_CHANNEL_NAME = 'beebeeb-auth'

type AuthBroadcastMessage =
  /** `support`: the login that ended is a support view, so the keys and the vault here stay. */
  | { type: 'logout'; support?: boolean }
  /** Task 1948 (1c): this tab's login of account `userId` turned out to belong to
   *  an account that is no longer active. A tab whose CURRENT login is that same
   *  account signs it out locally too, WITHOUT the server logout a plain 'logout'
   *  receiver attempts (it would answer 403) and without a hard navigation. Any
   *  other tab ignores it (web#169 review: never sign out, or delete the vault of,
   *  a login the refusal was not about). See createInactiveLoginGuard. */
  | AccountInactiveBroadcast
  /** Task 1531/1534 (P0 continuation, crypto-security-reviewer P1): fired
   *  after EVERY successful signup/login/2FA-verify so other tabs can tell
   *  whether the shared session cookie just switched to a DIFFERENT
   *  account than whatever master key they have resident — see
   *  key-context.tsx's registered handler for what it does with this. */
  | { type: 'login'; userId: string }

/** Callback registered by KeyProvider to clear keys + vault on logout. */
let onLogoutCallback: (() => void | Promise<void>) | null = null

export function registerLogoutCallback(cb: () => void | Promise<void>): void {
  onLogoutCallback = cb
}

/** Clears this browser at a sign-out. After a support view the keys and the vault here are the colleague's own: only the view's markers go. */
function clearThisBrowser(support = isSupportSession()): void | Promise<void> {
  return support ? clearSupportView() : onLogoutCallback?.()
}

/** Whether the account this tab shows is a support view. Null until this tab knows an account. */
let tabShowsSupportView: boolean | null = null

/**
 * Whether signing out here leaves a support view. The mark is shared by every tab and stays after a view was closed, so
 * a tab that shows the colleague's own account goes by that: its sign-out clears the keys and the vault, in every tab.
 * A tab that does not know its account yet (a direct hit on /logout) asks the server; without an answer everything goes.
 */
async function signsOutOfSupportView(): Promise<boolean> {
  if (!isSupportSession()) return false
  if (tabShowsSupportView !== null) return tabShowsSupportView
  return (await getMe().catch(() => null))?.is_impersonation === true
}

/** The support banner asks the server who is signed in once its marker goes, and can hear the view that is just ending. So the marker goes again after the server's sign-out. */
function clearSupportViewAfterServer(): void {
  if (isSupportSession()) clearSupportView()
}

/** Ends the session on the server; a support view has its own way (see endSupportSession). */
async function endServerSession(): Promise<void> {
  if (!isSupportSession()) return apiLogout()
  return endSupportSession()
}

/** Callback registered by KeyProvider, fired on a same-origin 'login'
 *  broadcast from another tab (task 1531/1534 P0 continuation). */
let onLoginBroadcastCallback: ((userId: string) => void) | null = null

export function registerLoginBroadcastCallback(cb: (userId: string) => void): void {
  onLoginBroadcastCallback = cb
}

interface AuthState {
  user: AuthUser | null
  loading: boolean
  /** Why the server has not answered who is signed in here; null when it has. */
  startProblem: StartProblem | null
  /** Asks who is signed in now instead of waiting for the next try. */
  retryStart: () => void
  /** The session ran out on its own: the key leaves the memory, the locked box stays. */
  endSession: () => void
  login: (email: string, password: string) => Promise<LoginResult>
  /** `announce`: tell other tabs who is signed in, also when this page load knew it already. */
  refreshUser: (opts?: { announce?: boolean }) => Promise<void>
  verify2fa: (partialToken: string, code: string) => Promise<LoginResult>
  logout: () => Promise<void>
}

const AuthContext = createContext<AuthState | null>(null)

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUserState] = useState<AuthUser | null>(null)
  const [loading, setLoading] = useState(true)
  const [startProblem, setStartProblem] = useState<StartProblem | null>(null)
  // Ends the wait of the boot effect early; retryStart and the browser's online event call it.
  const wakeRef = useRef<(() => void) | null>(null)
  const retryStart = useCallback(() => {
    wakeRef.current?.()
  }, [])

  // Task 1948 (web#169 review): every change of this tab's signed-in account also
  // moves the shared login stamp, so a request issued under the previous login can
  // no longer sign the new one out when its 403 arrives late.
  const setUser = useCallback((u: AuthUser | null) => {
    const before = getAuthStamp()
    setAuthIdentity(u?.user_id ?? null)
    if (u) noteSupportSession(u.is_impersonation === true)
    if (u) tabShowsSupportView = u.is_impersonation === true
    // The colleague's own account in a tab that was a support view: its banner and markers go.
    if (u && !u.is_impersonation) clearSupportView()
    if (getAuthStamp().generation !== before.generation) resetDirectSession()
    setUserState(u)
    // Somebody is signed in: nothing of a half-made sign-up stays in this tab.
    if (u) clearSignupDraft()
    // Whichever way the account signed in (password, passkey, two-factor code), its address is kept here.
    // A support view leaves the colleague's own address alone.
    if (u && !u.is_impersonation) {
      try { setEmail(u.email) } catch { /* no storage in this browser: the sign-in itself still works */ }
    }
  }, [])

  // BroadcastChannel for multi-tab logout sync. Guard against environments
  // without support (Safari < 15.4, SSR) — the feature degrades to no-op.
  const channelRef = useRef<BroadcastChannel | null>(null)

  // Task 1948 (1c): a 403 `account_suspended` from ANY request (`request()` fires
  // this centrally, and also on the boot getMe() below, so it is registered first:
  // effects run in declaration order) signs the dead login out on this device.
  // Same local cleanup as `logout()`, minus `/auth/logout`, which needs a working
  // session and would answer the same 403. `account-inactive.ts` holds the flag
  // the notice and ProtectedRoute's screen read.
  //
  // web#169 review (Codex P1): only for the login the refusal was about. The guard
  // ignores a 403 of a request issued under an earlier login (its stamp is stale)
  // and a broadcast about any account other than this tab's current one.
  const signOutDeps = useMemo(
    () => ({
      clearToken,
      clearSessionConfirmed,
      clearAccountLocalState: () => {
        clearHeldCoupon()
        clearAllDismissed()
        resetRegionStore()
      },
      logoutCleanup: () => clearThisBrowser(),
      clearUser: () => setUser(null),
    }),
    [setUser],
  )
  const inactiveGuard = useMemo(
    () =>
      createInactiveLoginGuard({
        currentUserId: () => getAuthStamp().userId,
        broadcast: (msg) => {
          try {
            channelRef.current?.postMessage(msg satisfies AuthBroadcastMessage)
          } catch { /* channel may already be closed during teardown */ }
        },
        signOutDeps,
      }),
    [signOutDeps],
  )

  useEffect(() => {
    registerAccountSuspendedHandler((stamp) => {
      void inactiveGuard.onSuspended(stamp)
    })
    return () => registerAccountSuspendedHandler(null)
  }, [inactiveGuard])

  // Another device signed this one out: clear the login, the keys and the local vault here.
  // Other tabs hear it on their own next call, so each one says it itself.
  useEffect(() => {
    registerDeviceRevokedHandler((stamp) => {
      if (!isCurrentAuthStamp(stamp)) return // about an earlier login than the current one
      bumpAuthGeneration()
      // The ended cookie stays in the browser, so every later page load hears this again. Say it
      // only while there is something to sign out; the cleanup below removes the email.
      if (stamp.userId || getEmail()) markSignedOut(isSupportSession() ? 'support_ended' : 'device_revoked')
      void signOutLocally(signOutDeps)
    })
    return () => registerDeviceRevokedHandler(null)
  }, [signOutDeps])

  useEffect(() => {
    // task 0447 — session-cookie migration.
    //
    // Three startup shapes we must handle:
    //   (a) Brand-new visitor / logged out — no token in localStorage and
    //       no bb_session cookie. getMe() will 401 and we drop them on /login.
    //   (b) Returning user, already on cookies — localStorage is empty but
    //       the bb_session cookie is set. getMe() succeeds because the
    //       request carries the cookie.
    //   (c) Legacy user, still on localStorage — localStorage has a token
    //       but the cookie isn't set yet. Before calling getMe() we hand
    //       the token to POST /auth/upgrade-session, which sets the cookie
    //       and lets us drop localStorage. From then on, this device is
    //       indistinguishable from (b).
    let gone = false
    const legacyToken = getToken()
    // Ends when the wait is over, or early on the window's online event, when the page is visible again, or when retryStart is called.
    const wait = (ms: number) =>
      new Promise<void>((resolve) => {
        let done = false
        const finish = () => {
          if (done) return
          done = true
          clearTimeout(timer)
          if (typeof window !== 'undefined') window.removeEventListener('online', finish)
          if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible)
          if (wakeRef.current === finish) wakeRef.current = null
          resolve()
        }
        const onVisible = () => {
          if (document.visibilityState === 'visible') finish()
        }
        const timer = setTimeout(finish, ms)
        wakeRef.current = finish
        if (typeof window !== 'undefined') window.addEventListener('online', finish)
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible)
      })
    const boot = async () => {
      // Taken before the old token is handed over: that step can remove the address.
      let signedInHere = false
      try {
        signedInHere = getEmail() !== null || getToken() !== null
      } catch {
        signedInHere = false // no storage in this browser
      }
      if (legacyToken) {
        try {
          const apiUrl = import.meta.env.VITE_API_URL || 'https://api.beebeeb.io'
          // Bearer auth for this one call; the response sets the cookie.
          const res = await fetch(`${apiUrl}/api/v1/auth/upgrade-session`, {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${legacyToken}`,
              'Content-Type': 'application/json',
            },
            credentials: 'include',
            body: '{}',
          })
          if (res.ok) {
            // Cookie now set — drop localStorage so XSS can't read the
            // token from there any more.
            clearToken()
          } else if (res.status === 401) {
            // Token was already invalid. Wipe localStorage too — no point
            // keeping a dead value around.
            clearToken()
          }
          // Any other status: leave the localStorage token in place so the
          // user can still authenticate via Bearer until the next attempt.
        } catch {
          // Network error during upgrade — keep the localStorage token and
          // let the next normal request retry the upgrade implicitly via
          // its own bearer header.
        }
      }
      // Nobody was signed in here: one ask. Somebody was: ask until the server answers or says no.
      // `loading` stays true as long as there is no answer: the files' key stays only while the answer is still coming.
      if (!signedInHere) {
        try {
          const u = await getMe()
          if (gone) return
          setUser(u)
        } catch (err) {
          if (gone) return
          // Only clear session on genuine 401 expiry — not network errors or 5xx.
          // For transient failures, keep the token so the user can retry.
          if (err instanceof ApiError && err.status === 401) {
            clearToken()
          }
          // Task 1948 (1c) — a 403 account_suspended needs no handling here either:
          // `request()` already fired the handler registered above, which cleared
          // the login on this device and set `user` to null.
          // Task 1404 — a soft-deleted account (task 1403's account_deleted
          // 403) needs NO special handling here: `request()` (shared) already
          // clears the token and fires the central `registerAccountDeletedHandler`
          // (app.tsx) with the full body BEFORE this catch even runs, which
          // stashes the exact "deleted on <date>… shredded on <date>…" copy and
          // redirects to /login. `user` stays null either way, which is also
          // what ProtectedRoute needs to bounce here on its own. See
          // packages/shared/src/api/request.ts + src/lib/account-deleted-notice.ts.
        } finally {
          if (!gone) setLoading(false)
        }
        return
      }
      const stamp = getAuthStamp()
      const answer = await askWhoIsSignedIn({
        ask: getMe,
        wait,
        onProblem: (problem) => {
          if (!gone) setStartProblem(problem)
        },
        wanted: () => !gone && isCurrentAuthStamp(stamp),
      })
      if (answer === null) {
        if (gone) return
        setStartProblem(null)
        setLoading(false)
        return
      }
      if (gone) return
      if (answer.user !== null) {
        setUser(answer.user)
      } else {
        // Only clear session on genuine 401 expiry — not network errors or 5xx.
        if (answer.error instanceof ApiError && answer.error.status === 401) {
          clearToken()
        }
        // Task 1948 (1c) — a 403 account_suspended needs no handling here either:
        // `request()` already fired the handler registered above, which cleared
        // the login on this device and set `user` to null.
        // Task 1404 — a soft-deleted account (task 1403's account_deleted
        // 403) needs NO special handling here: `request()` (shared) already
        // clears the token and fires the central `registerAccountDeletedHandler`
        // (app.tsx) with the full body BEFORE this catch even runs, which
        // stashes the exact "deleted on <date>… shredded on <date>…" copy and
        // redirects to /login. `user` stays null either way, which is also
        // what ProtectedRoute needs to bounce here on its own. See
        // packages/shared/src/api/request.ts + src/lib/account-deleted-notice.ts.
      }
      setLoading(false)
    }
    void boot()
    return () => {
      gone = true
      wakeRef.current?.()
    }
  }, [setUser])

  // Open the BroadcastChannel for multi-tab logout sync. When another tab
  // posts { type: 'logout' }, this tab runs the local logout cleanup and
  // redirects to /login. We deliberately do NOT call the public logout()
  // function from the message handler — that would re-broadcast and loop.
  // Instead we invoke the registered logout cleanup directly and clear
  // local state, mirroring what logout() does minus the broadcast.
  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return
    const channel = new BroadcastChannel(AUTH_CHANNEL_NAME)
    channelRef.current = channel
    const onMessage = (event: MessageEvent<AuthBroadcastMessage>) => {
      if (event.data?.type === 'logout' || event.data?.type === 'login') {
        // 1948 (web#169 review): the shared cookie jar now holds another login (or
        // none); anything this tab still has in flight belongs to the old one.
        bumpAuthGeneration(); resetDirectSession()
      }
      if (event.data?.type === 'logout') {
        // Task 1814: another tab signed the account out; a coupon held here goes with it.
        clearHeldCoupon()
        clearAllDismissed() // 1822: dismissed account notices go with the session
        resetRegionStore() // 1919: the region list + preference were this session's
      }
      if (event.data?.type === 'account_inactive') {
        // Task 1948 (1c): local only, no re-broadcast, no server call; and only
        // when the message names this tab's CURRENT account (web#169 review).
        void inactiveGuard.onBroadcast(event.data)
        return
      }
      if (event.data?.type === 'login') {
        // Task 1531/1534 (P0 continuation): a DIFFERENT tab just
        // authenticated as `userId` — let KeyProvider's registered handler
        // decide whether a key resident HERE needs to be dropped. Never a
        // hard navigation on its own; the handler reloads only on an actual
        // mismatch (see its own doc comment in key-context.tsx).
        onLoginBroadcastCallback?.(event.data.userId)
        return
      }
      if (event.data?.type !== 'logout') return
      // Local cleanup only — no re-broadcast. fullLogout (registered by
      // KeyProvider) zeroes the master key + clears the IndexedDB vault.
      const { support } = event.data
      void (async () => {
        try {
          await clearThisBrowser(support)
        } finally {
          // Best-effort server-side logout in case the API token is still
          // present in this tab. We swallow errors — the local clear is
          // what matters for privacy and the redirect happens regardless.
          try { await endServerSession() } catch { /* ignore */ }
          clearSupportViewAfterServer()
          setUser(null)
          // Hard navigation forces a fresh app boot in the receiving tab,
          // guaranteeing no stale in-memory state survives the logout.
          if (typeof window !== 'undefined') {
            window.location.href = '/login'
          }
        }
      })()
    }
    channel.addEventListener('message', onMessage)
    return () => {
      channel.removeEventListener('message', onMessage)
      channel.close()
      channelRef.current = null
    }
  }, [inactiveGuard, setUser])

  // Task 1531/1534 (P0 continuation, web PR #85): best-effort — a channel
  // that failed to open (Safari < 15.4, SSR) just means no cross-tab signal,
  // never a reason to fail the auth call that succeeded.
  const broadcastLogin = useCallback((userId: string) => {
    try {
      channelRef.current?.postMessage({ type: 'login', userId } satisfies AuthBroadcastMessage)
    } catch { /* channel may already be closed during teardown */ }
  }, [])

  const login = useCallback(async (email: string, password: string): Promise<LoginResult> => {
    // 1948 (web#169 review): a new login starts; a refusal of anything issued
    // before it is about the previous login.
    bumpAuthGeneration(); resetDirectSession()
    const result = await apiLogin(email, password)
    if (!result.requires_2fa) {
      clearSignedOutInactive() // 1948: a working login replaces the dead one
      // Signing in to an EXISTING account is not the signup the coupon was held for
      // (task 1814, security review P2.7): the hold must not follow the person into it.
      clearHeldCoupon()
      // Full login — fetch user profile
      const u = await getMe()
      setUser(u)
      broadcastLogin(u.user_id)
    }
    return result
  }, [broadcastLogin, setUser])

  const verify2fa = useCallback(async (partialToken: string, code: string): Promise<LoginResult> => {
    bumpAuthGeneration(); resetDirectSession() // 1948: see login()
    const result = await apiVerify2fa(partialToken, code)
    clearSignedOutInactive() // 1948: a working login replaces the dead one
    clearHeldCoupon() // an existing account, not the signup the coupon was held for (1814)
    const u = await getMe()
    setUser(u)
    broadcastLogin(u.user_id)
    return result
  }, [broadcastLogin, setUser])

  const refreshUser = useCallback(async (opts?: { announce?: boolean }) => {
    const u = await getMe()
    // 1948: a signed-in user again (e.g. the account a signup just created): the
    // notice about the earlier, dead login has done its job.
    clearSignedOutInactive()
    const before = getAuthStamp().userId
    setUser(u)
    // The sign-in page and sign-up end here: other tabs hear that the shared cookie is another account's now.
    if (opts?.announce || before !== u.user_id) broadcastLogin(u.user_id)
  }, [broadcastLogin, setUser])

  const logout = useCallback(async () => {
    bumpAuthGeneration(); resetDirectSession() // 1948: nothing issued before the sign-out may act after it
    const support = await signsOutOfSupportView()
    // Notify other tabs first so they can clear their master key in parallel
    // with this tab's local cleanup. Receivers run the same local logout
    // path but do NOT re-broadcast (see the channel onMessage handler).
    try {
      channelRef.current?.postMessage({ type: 'logout', support } satisfies AuthBroadcastMessage)
    } catch { /* channel may already be closed during teardown */ }
    clearHeldCoupon() // a coupon held in this tab belongs to nobody once the account leaves (1814)
    clearAllDismissed() // 1822: so does a dismissed account notice
    resetRegionStore() // 1919: and the region list + preference (sign-out is a soft transition)
    await clearThisBrowser(support)
    // Best-effort server-side logout — the session may already be gone (e.g.
    // account deletion invalidates ALL of the user's sessions server-side
    // before this ever runs, task 1407) or the network may be down. Local
    // state must clear regardless: callers rely on `user` being null the
    // moment this resolves to decide whether it's safe to navigate to a
    // guest-only route. Mirrors the identical best-effort handling already
    // used by the BroadcastChannel receiver above.
    try {
      await endServerSession()
    } catch { /* ignore — local cleanup is what matters here */ }
    clearSupportViewAfterServer()
    setUser(null)
  }, [setUser])

  const endSession = useCallback(() => {
    if (!getAuthStamp().userId) return
    const support = isSupportSession()
    bumpAuthGeneration(); resetDirectSession()
    clearSessionConfirmed()
    clearLegacyBearer()
    clearHeldCoupon()
    clearAllDismissed()
    resetRegionStore()
    markSignedOut(support ? 'support_ended' : 'session_ended')
    if (support) clearSupportView()
    setUser(null)
    // The session is over, not the sign-in on this browser: the key leaves the memory (KeyProvider locks when `user`
    // turns null), the locked box stays and opens again with the password. No server call and no other tab is told:
    // each tab hears it on its own next call.
  }, [setUser])

  const value = useMemo<AuthState>(
    () => ({ user, loading, startProblem, retryStart, endSession, login, refreshUser, verify2fa, logout }),
    [user, loading, startProblem, retryStart, endSession, login, refreshUser, verify2fa, logout],
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext)
  if (!ctx) {
    throw new Error('useAuth must be used within an AuthProvider')
  }
  return ctx
}

/**
 * The correct "is this visitor logged in" signal — task 1471.
 *
 * Call sites used to read `!!getToken()` (the legacy `bb_session`
 * localStorage slot) for this. That slot only exists transiently: the boot
 * effect above hands it to `/auth/upgrade-session` and clears it (or wipes
 * it on a 401) almost immediately, and a normal login/signup/2FA-verify
 * flow never writes it at all (the server sets the httpOnly cookie
 * directly). So for a real, fully cookie-authenticated user `getToken()` is
 * effectively always `null` — any decision branching on it reads that user
 * as logged out.
 *
 * `useAuth().user` is the actual cookie-session truth (set from `getMe()`
 * in the boot effect / after login / after signup / after 2FA-verify).
 * Exported as a plain function of `user` — not only via the hook — so call
 * sites that just need the boolean (and unit tests) don't need a component
 * render. Callers that can render conditionally on `useAuth().loading`
 * should do so too: `user` is `null` while loading resolves, same as when
 * genuinely logged out, so a decision taken mid-load can still be wrong in
 * the other direction for a fraction of a second.
 */
export function isAuthenticated(user: AuthUser | null): boolean {
  return user !== null
}
