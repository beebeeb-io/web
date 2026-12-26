// Admin impersonation state: session detection, lock reconciliation, and useImpersonation.
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import { clearSessionConfirmed, getApiUrl, provenanceHeaders } from '@beebeeb/shared'
import { clearToken, getMe, getToken } from './api'

const IMPERSONATING_EMAIL_KEY = 'bb_impersonating_email'
const IMPERSONATING_ADMIN_ID_KEY = 'bb_impersonating_admin_id'
const SUPPORT_VIEW_ENDED = 'beebeeb:support-view-ended'

/**
 * Whether the login the server last confirmed in this browser was a support view. Every tab shares
 * the session, so this is kept per browser: when that session ends, the vault stored here is the
 * colleague's own and stays, in every tab and after a reload.
 */
const SUPPORT_SESSION_KEY = 'bb_support_session'

export function noteSupportSession(support: boolean): void {
  try {
    if (support) localStorage.setItem(SUPPORT_SESSION_KEY, '1')
    else localStorage.removeItem(SUPPORT_SESSION_KEY)
  } catch {
    /* no storage: a sign-out then clears everything, as for any login */
  }
}

export function isSupportSession(): boolean {
  try {
    return localStorage.getItem(SUPPORT_SESSION_KEY) !== null
  } catch {
    return false
  }
}

/** The support view is over: this tab's markers go, and the banner with them. */
export function clearSupportView(): void {
  try {
    sessionStorage.removeItem(IMPERSONATING_EMAIL_KEY)
    sessionStorage.removeItem(IMPERSONATING_ADMIN_ID_KEY)
    window.dispatchEvent(new Event(SUPPORT_VIEW_ENDED))
  } catch {
    /* no storage or no window: there was no marker */
  }
}

/**
 * Ends the support view's session on the server, which also clears its cookie. The view is another account than the key
 * in this browser, and `request()` names the key's account on every POST, which the server refuses for any other
 * session. So this goes out without that name. It goes on when the tab closes.
 */
export async function endSupportSession(): Promise<void> {
  const token = getToken()
  try {
    await fetch(`${getApiUrl()}/api/v1/auth/logout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...provenanceHeaders(), ...(token && { Authorization: `Bearer ${token}` }) },
      credentials: 'include',
      keepalive: true,
      signal: AbortSignal.timeout(5000),
    })
  } finally {
    clearToken()
    clearSessionConfirmed()
  }
}

/**
 * Task 1693 (Part A): is THIS tab currently inside an admin impersonation
 * ("support view") session? Read from the sessionStorage markers the
 * redemption page (`/auth/impersonate`) and `ImpersonationProvider` already
 * maintain — deliberately NOT a hook: key-context.tsx's reconciliation effect
 * needs this answer synchronously inside an effect and unit tests exercise it
 * without a React render. `bb_impersonating_email` is set by BOTH flows
 * (token-based redemption page and legacy in-tab swap); the admin-id marker
 * is belt and braces for direct-link boots where only the /me fallback has
 * run. Absent markers + no sessionStorage at all (SSR/tests) reads as false.
 */
export function isImpersonationSessionActive(): boolean {
  try {
    if (typeof sessionStorage === 'undefined') return false
    return (
      sessionStorage.getItem(IMPERSONATING_EMAIL_KEY) !== null ||
      sessionStorage.getItem(IMPERSONATING_ADMIN_ID_KEY) !== null
    )
  } catch {
    // sessionStorage can throw in private mode / sandboxed frames — fail
    // closed to "not impersonating" so the pre-existing reconciliation
    // behavior is unchanged rather than silently disabled.
    return false
  }
}

/**
 * Task 1693 (Part A): the reconciliation effect's decision, factored out of
 * KeyProvider (which can't be unit-tested directly — no DOM/React-rendering
 * harness under `bun test`; same pattern as `isKeyBoundToUser` above and
 * key-cache.ts). Given the settled boot state, decide whether the cross-
 * account watchdog should lock() the resident key.
 *
 * - Boot unsettled (vault not checked, or auth still loading) → never judge.
 * - Key ids match (both null included) → nothing to protect.
 * - No key resident → nothing to misattribute.
 * - Mismatch + key resident → lock — UNLESS this tab is impersonating
 *   (support view): the mismatch is then the TARGET session resolving under
 *   the admin's own still-resident key, and locking it would destroy the
 *   admin's unlock (the exact clobber 1693 fixes). The admin's key is
 *   untouched while impersonating; the target account has its own locked
 *   vault (Part B's honest locked surface). A NON-impersonated identity
 *   change locks exactly as before — that lock is intentional for account
 *   switching (task 1531/1534).
 */
export function shouldReconcileLock(input: {
  vaultChecked: boolean
  authLoading: boolean
  hasResidentKey: boolean
  residentUserId: string | null
  currentUserId: string | null
  impersonating: boolean
}): boolean {
  if (!input.vaultChecked || input.authLoading) return false
  if (input.residentUserId === input.currentUserId) return false
  if (!input.hasResidentKey) return false
  if (input.impersonating) return false
  return true
}

interface ImpersonationState {
  /** The email of the user currently being impersonated, or null. */
  impersonatingEmail: string | null
  /** Stop impersonating: signs the impersonated session out and closes the tab. */
  stopImpersonation: () => void | Promise<void>
}

const ImpersonationContext = createContext<ImpersonationState | null>(null)

export function ImpersonationProvider({ children }: { children: ReactNode }) {
  // Restore from sessionStorage. The token-based flow (task 0161) opens this
  // app in a brand-new tab from admin.beebeeb.io; the email marker dropped by
  // /auth/impersonate is what shows the banner. (The in-tab admin-token swap
  // was retired with the admin session path, task 1785.)
  const [impersonatingEmail, setImpersonatingEmail] = useState<string | null>(() => {
    return sessionStorage.getItem(IMPERSONATING_EMAIL_KEY)
  })

  useEffect(() => {
    const ended = () => setImpersonatingEmail(null)
    window.addEventListener(SUPPORT_VIEW_ENDED, ended)
    return () => window.removeEventListener(SUPPORT_VIEW_ENDED, ended)
  }, [])

  // If the email marker isn't set (e.g. the admin landed in this tab via a
  // direct link without going through /auth/impersonate, or sessionStorage
  // was cleared), fall back to /me which now reports `is_impersonation` and
  // the user's email server-side. Single-shot: only run when no email is set.
  useEffect(() => {
    if (impersonatingEmail) return
    let cancelled = false
    ;(async () => {
      try {
        const me = await getMe()
        if (cancelled) return
        if (me.is_impersonation && me.email) {
          sessionStorage.setItem(IMPERSONATING_EMAIL_KEY, me.email)
          if (me.admin_user_id) {
            sessionStorage.setItem(IMPERSONATING_ADMIN_ID_KEY, me.admin_user_id)
          }
          setImpersonatingEmail(me.email)
        }
      } catch {
        /* unauthenticated or offline — banner stays hidden */
      }
    })()
    return () => {
      cancelled = true
    }
  }, [impersonatingEmail])

  const stopImpersonation = useCallback(async () => {
    // The server first, then the marker: once that goes, the banner asks the server who is signed in. Only for a
    // support session, not for a colleague who signed in as themselves meanwhile. The mark of the support session
    // stays: other tabs read it, and the next sign-in sets it.
    if (isSupportSession()) {
      try { await endSupportSession() } catch { /* no connection: the exit goes on in this browser */ }
    }
    // Always clear impersonation markers regardless of which flow we used.
    sessionStorage.removeItem(IMPERSONATING_EMAIL_KEY)
    sessionStorage.removeItem(IMPERSONATING_ADMIN_ID_KEY)
    setImpersonatingEmail(null)

    // Token-based flow (task 0161): the admin opened us in a new tab from
    // admin.beebeeb.io. Sign out the
    // impersonated session and close the tab so the admin returns to their
    // already-open admin tab. If the browser refuses window.close() (only
    // tabs the script opened may close themselves), fall back to a redirect
    // so the user is at least no longer authenticated as the target.
    clearToken()
    const closed = (() => {
      try {
        window.close()
        return window.closed
      } catch {
        return false
      }
    })()
    if (!closed) {
      window.location.href = 'https://admin.beebeeb.io/'
    }
  }, [])

  const value = useMemo<ImpersonationState>(
    () => ({ impersonatingEmail, stopImpersonation }),
    [impersonatingEmail, stopImpersonation],
  )

  return (
    <ImpersonationContext.Provider value={value}>
      {children}
    </ImpersonationContext.Provider>
  )
}

export function useImpersonation(): ImpersonationState {
  const ctx = useContext(ImpersonationContext)
  if (!ctx) {
    throw new Error('useImpersonation must be used within an ImpersonationProvider')
  }
  return ctx
}
