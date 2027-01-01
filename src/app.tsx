// The router and protected-route shell for every page.
import React, { useState, useCallback, useRef, useEffect, Suspense } from 'react'
import { BrowserRouter, Navigate, Route, Routes, useNavigate, useLocation, useSearchParams } from 'react-router-dom'
import type { ReactNode } from 'react'
import { getAuthStamp, reportError } from '@beebeeb/shared'
import { AuthProvider, useAuth } from './lib/auth-context'
import { KeyProvider, useKeys } from './lib/key-context'
import { sanitizeRedirect } from './lib/safe-redirect'
import { readPlanIntent, guestRouteFallback } from './lib/plan-intent'
import { planGateRedirect } from './lib/account-state'
import { askFirstRows, forgetFirstRows } from './lib/first-rows'
import { gateWasOpenFor, rememberGate } from './lib/plan-gate-memory'
import { WsProvider } from './lib/ws-context'
import { SyncProvider } from './lib/sync-context'
import { OnboardingProvider } from './lib/onboarding-context'
import { FEATURE_TEAMS, FEATURE_ONBOARDING_DOCUMENT } from './lib/flags'
import { isOfficeLabsEnabled, OFFICE_ROUTE_MARKER } from './lib/office/office-labs'
import { forgetProvision } from './lib/provision-resume'
import { ToastProvider, useToast } from './components/toast'
import { ErrorBoundary } from './components/error-boundary'
import { WasmGuard } from './components/wasm-guard'
import { VaultUnlock } from './components/vault-unlock'
import { VaultLockedImpersonated } from './components/vault-locked-impersonated'
import { VaultLockedNoKey } from './components/vault-locked-no-key'
import {
  clearPostResetLock,
  isPostResetLockedDevice,
  resolveLockedVaultSurface,
} from './lib/post-reset-lock'
import { OfflineBanner } from './components/offline-banner'
import { ImpersonationProvider, isImpersonationSessionActive } from './lib/impersonation-context'
import { ImpersonationBanner } from './components/impersonation-banner'
import { DevAuthGate } from './components/dev-auth-gate'
import { getEmail, getMe, getToken, registerAccountDeletedHandler, registerErrorNotifier, registerSessionExpiredHandler } from './lib/api'
import { formatAccountDeletedMessage } from './lib/user-friendly-error'
import { stashAccountDeletedNotice } from './lib/account-deleted-notice'
import { sessionEndHeld } from './lib/session-end-hold'
import { endSessionWhenOver } from './lib/session-end-check'
import { clearSavedTree } from './lib/sync/saved-tree'
import { signedOutDestination, useSignedOutInactive } from './lib/account-inactive'
import { AccountInactiveScreen } from './components/account-inactive'
import { useKeyboardShortcuts } from './hooks/use-keyboard-shortcuts'
import { SessionTimeoutWarning } from './components/session-timeout-warning'
import { LateSpinner } from './components/late-spinner'
import { StartUnreachable } from './components/start-unreachable'
import { fetchPreviewCode } from './components/file-preview-later'
import { lazyPage, type LazyPage } from './lib/lazy-page'
import { ensureWasm, isWasmReady } from './lib/format'
// ── In the first chunk: where everybody who is not signed in lands ───────────
import { Login, useSignInSwitch } from './pages/login'
import { signInSwitchState, startSignInSwitchCheck } from './lib/sign-in-switch'
import { SignInReturn } from './pages/signin-return'
import { heldCouponRedirect, readHeldCoupon } from './lib/coupon'
import { isVaultFreePath } from './lib/vault-free-paths'
import { hasSavedTrip } from './lib/account-signin'

// ── Split into separate chunks, loaded on demand ─────────────────────────────
type PageModule<T> = () => Promise<{ [K in keyof T]: T[K] }>

/** A page that shows sizes, prices or share links while it renders. Core makes those on the page itself, so its module comes with the page's code. */
function lazyNamed<T>(factory: PageModule<T>, name: keyof T): LazyPage {
  return lazyPage(() => Promise.all([factory(), ensureWasm()]).then(([m]) => m[name] as React.ComponentType))
}

/** A page with none of those: it opens as soon as its own code is here. */
function lazyPlain<T>(factory: PageModule<T>, name: keyof T): LazyPage {
  return lazyPage(() => factory().then((m) => m[name] as React.ComponentType))
}

const Signup         = lazyPlain(() => import('./pages/signup'),         'Signup')
const Onboarding     = lazyPlain(() => import('./pages/onboarding'),     'Onboarding')
const Coupon         = lazyPlain(() => import('./pages/coupon'),         'Coupon')
const Drive          = lazyNamed(() => import('./pages/drive'),          'Drive')
const Starred        = lazyNamed(() => import('./pages/starred'),        'Starred')
const Recent         = lazyNamed(() => import('./pages/recent'),         'Recent')
const Shared         = lazyNamed(() => import('./pages/shared'),         'Shared')
const SharedFolder   = lazyNamed(() => import('./pages/shared-folder'),  'SharedFolder')
const Trash          = lazyNamed(() => import('./pages/trash'),          'Trash')
const Search         = lazyNamed(() => import('./pages/search'),         'Search')
const Photos         = lazyNamed(() => import('./pages/photos'),         'Photos')
const Pricing        = lazyNamed(() => import('./pages/pricing'),        'Pricing')
const Billing        = lazyNamed(() => import('./pages/billing'),        'Billing')
const ChoosePlan     = lazyNamed(() => import('./pages/choose-plan'),    'ChoosePlan')
const ReturnToApp    = lazyPlain(() => import('./pages/return-to-app'),  'ReturnToApp')
const SurveyPage     = lazyPlain(() => import('./pages/survey'),         'SurveyPage')
const EraseRequestCancelPage = lazyPlain(() => import('./pages/erase-request-cancel'), 'EraseRequestCancelPage')
const EraseRequestVerifyPage = lazyPlain(() => import('./pages/erase-request-verify'), 'EraseRequestVerifyPage')
const AccountDeleteConfirmPage = lazyPlain(() => import('./pages/account-delete-confirm'), 'AccountDeleteConfirmPage')
const ShareViewPage  = lazyNamed(() => import('./pages/share-view'),     'ShareViewPage')
const FolderLinkPage = lazyNamed(() => import('./pages/folder-link'),    'FolderLinkPage')
const ForgotPassword = lazyPlain(() => import('./pages/forgot-password'),'ForgotPassword')
const ResetPassword  = lazyPlain(() => import('./pages/reset-password'), 'ResetPassword')
const SetPassword    = lazyPlain(() => import('./pages/set-password'),   'SetPassword')
const RecoverWithPhrase = lazyPlain(() => import('./pages/recover-with-phrase'), 'RecoverWithPhrase')
const VerifyEmail    = lazyPlain(() => import('./pages/verify-email'),   'VerifyEmail')
const OfficeEditorPage = lazyNamed(() => import('./pages/office-editor-page'), 'OfficeEditorPage')
const Unlock         = lazyPlain(() => import('./pages/unlock'),         'Unlock')
const Migration      = lazyNamed(() => import('./pages/migration'),      'Migration')
const Team           = lazyNamed(() => import('./pages/team'),           'Team')
const AcceptInvite   = lazyNamed(() => import('./pages/accept-invite'),  'AcceptInvite')
const PasskeySetup   = lazyNamed(() => import('./pages/passkey-setup'),  'PasskeySetup')
const DeleteAccount  = lazyNamed(() => import('./pages/delete-account'), 'DeleteAccount')
const Receive        = lazyNamed(() => import('./pages/receive'),        'Receive')
const CliAuth        = lazyPlain(() => import('./pages/cli-auth'),       'CliAuth')
const Cookies        = lazyPlain(() => import('./pages/cookies'),        'Cookies')
const ImpersonateRedeem = lazyPlain(
  () => import('./pages/auth/impersonate'),
  'ImpersonateRedeem',
)
const JoinPage       = lazyPlain(() => import('./pages/join'),            'JoinPage')
// Dev-only harness for the office loading skeleton (task 1567) — never
// imported, let alone routed to, in a production build (see the
// `import.meta.env.DEV`-gated Route below). Vite constant-folds that check
// and Rollup tree-shakes both the import and the chunk out of `bun run build`.
const DevOfficePreview = import.meta.env.DEV
  ? lazyNamed(() => import('./pages/dev-office-preview'), 'DevOfficePreview')
  : null
// Task 1745: document-driven signup + account view. Behind
// FEATURE_ONBOARDING_DOCUMENT (default off), so the flag-off build has no route
// to them and `/signup` is the legacy page unchanged. Both fall back to the
// legacy page on a 404 / network failure / malformed document (spec 5.8 rule 6).
const SignupFromDocument = FEATURE_ONBOARDING_DOCUMENT
  ? lazyPlain(() => import('./pages/onboarding-document'), 'SignupFromDocument')
  : null
const AccountStatusFromDocument = FEATURE_ONBOARDING_DOCUMENT
  ? lazyNamed(() => import('./pages/onboarding-document'), 'AccountStatusFromDocument')
  : null
// Dev-only fixture harness for the onboarding renderer (task 1745). Same
// `import.meta.env.DEV` gating as DevOfficePreview: absent from `bun run build`.
const DevOnboardingFixtures = import.meta.env.DEV
  ? lazyNamed(() => import('./pages/dev-onboarding-fixtures'), 'DevOnboardingFixtures')
  : null
const NotFound       = lazyPlain(() => import('./pages/errors/not-found'),   'NotFound')
const Logout         = lazyPlain(() => import('./pages/logout'),             'Logout')
const ServerError    = lazyPlain(() => import('./pages/errors/server-error'), 'ServerError')
const PublicProfilePage = lazyNamed(() => import('./pages/public-profile'), 'PublicProfilePage')

// Settings (grouped — lazy-loaded as a settings bundle)
const SettingsAccount       = lazyNamed(() => import('./pages/settings/account'),       'SettingsAccount')
const SettingsProfile       = lazyNamed(() => import('./pages/settings/profile'),       'SettingsProfile')
const SettingsSecurity      = lazyNamed(() => import('./pages/settings/security'),      'SettingsSecurity')
const SettingsActivity      = lazyNamed(() => import('./pages/settings/activity'),      'SettingsActivity')
const SettingsDataResidency = lazyNamed(() => import('./pages/settings/data-residency'), 'SettingsDataResidency')
const SettingsNotifications = lazyNamed(() => import('./pages/settings/notifications'), 'SettingsNotifications')
const SettingsPrivacy       = lazyNamed(() => import('./pages/settings/privacy'),       'SettingsPrivacy')
const SettingsAppearance    = lazyNamed(() => import('./pages/settings/appearance'),    'SettingsAppearance')
const SettingsDeveloper     = lazyNamed(() => import('./pages/settings/developer'),     'SettingsDeveloper')
const SettingsReferrals     = lazyNamed(() => import('./pages/settings/referrals'),     'SettingsReferrals')
const SettingsSupport       = lazyNamed(() => import('./pages/settings/support'),        'SettingsSupport')
const SettingsSupportTicket = lazyNamed(() => import('./pages/settings/support-ticket'), 'SettingsSupportTicket')
const SettingsImport        = lazyNamed(() => import('./pages/settings/import'),        'SettingsImport')
const DropboxCallback       = lazyNamed(() => import('./pages/settings/import/dropbox-callback'), 'DropboxCallback')
const GoogleCallback        = lazyNamed(() => import('./pages/settings/import/google-callback'),  'GoogleCallback')
const DevicesPage           = lazyNamed(() => import('./pages/devices'),                           'DevicesPage')
const ScanPage              = lazyNamed(() => import('./pages/scan'),                             'ScanPage')
const FileRequestPage       = lazyNamed(() => import('./pages/file-request'),                     'FileRequestPage')
const UploadRequestPage     = lazyNamed(() => import('./pages/upload-request'),                   'UploadRequestPage')

/** Whether somebody was signed in here: the address is kept from signing in to signing out. */
function wasSignedInHere(): boolean {
  try {
    return getEmail() !== null || getToken() !== null
  } catch {
    return false // no storage in this browser
  }
}

/** What an address inside the frame opens. */
const FRAME_PAGES: Partial<Record<string, LazyPage>> = {
  '/': Drive,
  '/photos': Photos,
  '/recent': Recent,
  '/starred': Starred,
  '/shared': Shared,
  '/trash': Trash,
  '/search': Search,
  '/devices': DevicesPage,
  '/file-requests': FileRequestPage,
  '/settings': SettingsProfile,
  '/settings/profile': SettingsProfile,
  '/settings/security': SettingsSecurity,
  '/settings/activity': SettingsActivity,
  '/settings/data-residency': SettingsDataResidency,
  '/settings/privacy': SettingsPrivacy,
  '/settings/notifications': SettingsNotifications,
  '/settings/billing': Billing,
  '/settings/appearance': SettingsAppearance,
  '/settings/developer': SettingsDeveloper,
  '/settings/referrals': SettingsReferrals,
  '/settings/support': SettingsSupport,
  '/settings/import': SettingsImport,
  '/settings/passkeys': PasskeySetup,
  '/scan': ScanPage,
  '/migration': Migration,
}

/** An address without the slash somebody typed behind it. */
const plainPath = (pathname: string): string => pathname.replace(/(.)\/+$/, '$1')

function framePageAt(pathname: string): LazyPage | undefined {
  const path = plainPath(pathname)
  if (path.startsWith('/shared-folder/')) return SharedFolder
  if (path.startsWith('/settings/support/')) return SettingsSupportTicket
  return FRAME_PAGES[path]
}

const SettingsFrame = lazyNamed(() => import('./components/settings-shell'), 'SettingsFrame')

const loadPalette = () => import('./components/command-palette').then((m) => m.CommandPalette)
const loadCheatsheet = () => import('./components/shortcuts-cheatsheet').then((m) => m.ShortcutsCheatsheet)
const CommandPaletteCode = lazyPage(() => import('./components/command-palette').then((m) => m.CommandPalette as React.ComponentType))
const ShortcutsCode = lazyPage(() => import('./components/shortcuts-cheatsheet').then((m) => m.ShortcutsCheatsheet as React.ComponentType))

/** The frame around the pages of the drive. It comes with the page this address opens, so that they show together. */
const DriveFrame = lazyPage(async () => {
  const ahead = [SettingsFrame, framePageAt(window.location.pathname)]
  const [layout] = await Promise.all([
    import('./components/drive-layout'),
    ensureWasm(),
    // What does not come now is asked again as it opens.
    ...ahead.map((page) => page?.fetchCode().catch(() => {})),
  ])
  return layout.DriveFrame
})

/** The pages behind the menu, the most used first. The frame around them goes ahead. */
const MENU_PAGES: LazyPage[] = [DriveFrame, Drive, Photos, Shared, Recent, Starred, Search, Trash, SettingsProfile]

/** What an address opens for a guest. */
const GUEST_PAGES: Partial<Record<string, LazyPage>> = {
  '/signup': SignupFromDocument ?? Signup,
  '/onboarding': Onboarding,
  '/forgot-password': ForgotPassword,
}

/**
 * Called as the app starts, beside the question who is signed in: the code of the page this address opens.
 * Without somebody signed in here the first page is the sign-in page, which is in the first chunk.
 */
export function fetchFirstPage(pathname: string, search = ''): void {
  const path = plainPath(pathname)
  const page = framePageAt(path) ? DriveFrame : path === '/choose-plan' ? ChoosePlan : undefined
  if (path === '/login' || (page && !wasSignedInHere())) {
    startSignInSwitchCheck()
    return
  }
  // When it does not come, the page asks again as it opens.
  void (page ?? GUEST_PAGES[path])?.fetchCode().catch(() => {})
  if (framePageAt(path) && wasSignedInHere()) askFirstRows(path, search)
}

// Admin pages live at admin.beebeeb.io now (own repo, own subdomain) —
// see docs/superpowers/specs/2026-05-07-admin-portal-separation.md.
// The /admin/* catch-all below redirects any leftover deep links there.
import { ThemeProvider } from './lib/theme-context'
import { DisplayProvider } from './lib/display-context'
import { BillingBanner } from './components/billing-banner'
import { AccountNoticeBanner } from './components/account-notice-banner'
import { ScheduledDeletionBanner } from './components/scheduled-deletion-banner'
import { IncidentBanner } from './components/incident-banner'
import { BillingSuspendedOverlay } from './components/billing-suspended-overlay'
import { CookieBanner } from './components/cookie-banner'
import { DriveUploadsProvider } from './pages/drive/drive-uploads-context'
import { DriveDataProvider, useDriveData } from './lib/drive-data-context'
import { SearchIndexProvider } from './lib/search-index-context'

/**
 * Task 1693 Part B renders this as the explicit, metadata-only "Vault
 * locked" state for an impersonated session (ruling D-2026-10-02, option A:
 * "net zoals in iOS dat er staat 'vault locked', de rest hetzelfde").
 * Exported for `bun test` (this repo has no jsdom/@testing-library; see
 * test/1693-impersonated-vault-locked.test.tsx for the render harness).
 * NOT exported from the app bundle elsewhere.
 */
export function ProtectedRoute({ children }: { children: ReactNode }) {
  const { user, loading, startProblem } = useAuth()
  const signedOutInactive = useSignedOutInactive()
  const { isUnlocked, vaultExists, vaultChecked, cryptoLoading, cryptoError } = useKeys()
  const location = useLocation()
  // Task 1704 SLICE 2 — the escape hatch out of the no-key surface: once the
  // user asks for the password form ("I remember my previous password"), this
  // instance renders VaultUnlock for the rest of its life. The marker itself
  // is cleared by the surface's handler, so sibling route instances agree.
  const [unlockFormRequested, setUnlockFormRequested] = useState(false)

  // Once the vault IS unlocked (e.g. the /recover-with-phrase ceremony
  // re-wrapped the key under the fresh password), the post-reset marker has
  // served its purpose — clear it so any LATER lock in this tab returns to
  // the normal password form, not the no-key surface.
  useEffect(() => {
    if (isUnlocked && isPostResetLockedDevice()) clearPostResetLock()
    if (isUnlocked) forgetProvision()
  }, [isUnlocked])

  // Nobody is signed in here: the next account should not open on this one's plan or rows.
  useEffect(() => {
    if (loading || user) return
    rememberGate(null)
    forgetFirstRows()
  }, [loading, user])

  if (startProblem) return <StartUnreachable />
  if (loading) return <LateSpinner />

  // Preserve the intended destination so the login flow can return here after
  // auth — notably the CLI device-auth round-trip to /cli-auth (the code is
  // typed on that page, never carried in the URL), which is bounced here before
  // login.tsx ever sees the URL. login.tsx validates
  // `next` against a strict allowlist (safe-redirect.ts), so a non-allowlisted
  // path simply falls back to "/" — safe to set for every protected route.
  const loginTo = `/login?next=${encodeURIComponent(location.pathname + location.search)}`

  if (!user) {
    // Task 1948 (1c): this page load signed out a login whose account is no longer
    // active. Say so here, with Sign out and the support address, instead of a
    // silent bounce to the sign-in page.
    if (signedOutDestination(signedOutInactive) === 'account_inactive') return <AccountInactiveScreen />
    // Encryption did not load, and signing in needs it: say so. Nothing else here waits for it.
    if (cryptoError) return <WasmGuard>{null}</WasmGuard>
    return <Navigate to={loginTo} replace />
  }
  // Encryption did not load, and no page here works without it: say so instead of a blank page.
  if (cryptoError) return <WasmGuard>{null}</WasmGuard>
  if (!vaultChecked) return <LateSpinner />
  if (!isUnlocked) {
    if (!vaultExists) return <Navigate to={loginTo} replace />
    // Task 1693 (Part B, ruling D-2026-10-02 — option A, "net zoals in iOS
    // dat er staat vault locked, de rest hetzelfde"): an impersonated
    // session must NOT render the password form. VaultUnlock's submit calls
    // unlockVault(password, <target user_id>) — the admin would be typing
    // their own password against the TARGET account's vault entry (tagged
    // to a different user_id; after task 1531 it correctly refuses, so the
    // form is not just wrong, it can never succeed). Zero-knowledge means
    // no key material for the target exists in this session, period. Show
    // the explicit, metadata-only "Vault locked" state instead. Normal
    // (non-impersonated) users keep the existing VaultUnlock flow untouched.
    //
    // Task 1704 SLICE 2 (decision doc D-2026-10-02, Amendment + §4c): a
    // NON-impersonated user who just completed the email password reset
    // holds a FRESH account credential but no vault key — the device's
    // wrapped vault can never open under the new password, so VaultUnlock's
    // form is a dead end for them. The /set-password completion stamps a
    // marker (src/lib/post-reset-lock.ts — no key-context/crypto change);
    // with it present, render the honest locked-state surface instead:
    // re-entry via the 12-word phrase plus the self-service exits (cancel
    // billing, delete all data, delete account). The decision itself is
    // factored into resolveLockedVaultSurface() — impersonation keeps
    // priority exactly as 1693 shipped it, and users without the marker
    // (a normal lock, or a tab where the old password may still work) get
    // VaultUnlock byte-for-byte unchanged.
    const surface = resolveLockedVaultSurface({
      impersonating: isImpersonationSessionActive(),
      postResetMarker: isPostResetLockedDevice(),
      unlockFormRequested,
    })
    if (surface === 'impersonated') return <VaultLockedImpersonated />
    if (surface === 'no_key') {
      return (
        <VaultLockedNoKey onTryPreviousPassword={() => setUnlockFormRequested(true)} />
      )
    }
    return <VaultUnlock />
  }
  // The key is known before the engine has started: the pages wait for the engine.
  if (cryptoLoading) return <LateSpinner />

  return (
    <PlanGate>
      <SessionTimeoutWarning />
      <WasmGuard>{children}</WasmGuard>
    </PlanGate>
  )
}

/**
 * Task 1037 — no free signups. A `needs_plan` account (never started a trial
 * or plan) is sent to /choose-plan from every protected route except the few
 * it still needs (the chooser, account settings/deletion, billing, logout —
 * see `planGateRedirect`). Waits for the first subscription fetch so a new
 * account never flashes the drive; the shared cache in DriveDataProvider is
 * refreshed on `billing_updated` / plan-changed, so the gate lifts itself the
 * moment the trial is live. A missing `account_state` (older server) is "ok".
 *
 * Task 1816: `accountState` is the onboarding document's when it is available
 * (an allowance account is `ok` and reaches the drive; only `needs_plan` WITHOUT
 * an allowance goes to the chooser), else the legacy subscription's.
 */
function PlanGate({ children }: { children: ReactNode }) {
  const { accountState, accountBlocking, subscriptionSettled, planDetails } = useDriveData()
  const location = useLocation()
  // A billing refresh re-opens `subscriptionSettled` while the document is
  // re-fetched (1816 round 2). Once the gate has decided for this account, keep
  // the app mounted through that window — never a spinner that remounts the
  // drive, never a redirect decided on the half-refreshed state.
  const decidedFor = useRef<string | null>(gateWasOpenFor())
  const { user } = useAuth()
  const { getMasterKey } = useKeys()
  // A welcome file onboarding deferred while the account had no plan is
  // uploaded once the account is entitled — here for every later page (another
  // tab, a later visit); /choose-plan's success path does it inline. Deduped +
  // "pending"-guarded in src/lib/welcome-file.ts, so this is one preference
  // GET per session for everyone else.
  const userId = user?.user_id
  const subscription = planDetails.subscription
  useEffect(() => {
    if (!subscriptionSettled || accountState !== 'ok' || !userId) return
    let masterKey: Uint8Array
    try {
      masterKey = getMasterKey(userId)
    } catch {
      return
    }
    // The uploader comes with the rest of the page's code, not with the first file.
    void import('./lib/welcome-file-upload')
      .then((m) => m.flushDeferredWelcomeFile(userId, masterKey))
      .catch(() => {})
  }, [subscriptionSettled, accountState, userId, getMasterKey])
  useEffect(() => {
    if (!subscriptionSettled || !userId || subscription === null || isImpersonationSessionActive()) return
    rememberGate(accountState === 'ok' && !accountBlocking ? userId : null)
  }, [subscriptionSettled, accountState, accountBlocking, subscription, userId])
  if (subscriptionSettled) decidedFor.current = userId ?? null
  if (!subscriptionSettled && userId && decidedFor.current === userId) {
    return <>{children}</>
  }
  if (!subscriptionSettled) return <LateSpinner />
  // Task 1814: an account that arrived through a coupon link and holds no plan claims it
  // before anything else (including the chooser, and including an allowance account, which
  // 1816 counts as `ok`). The hold ends on any final answer (see pages/coupon.tsx).
  // An unreadable subscription is "unknown", never "no plan": it redirects nobody.
  const sub = subscription
  const couponTo = sub ? heldCouponRedirect(accountState, sub.plan, readHeldCoupon()) : null
  if (couponTo && location.pathname !== couponTo.split('?')[0]) return <Navigate to={couponTo} replace />
  const to = planGateRedirect(location.pathname, accountState, accountBlocking)
  if (to) return <Navigate to={to} replace />
  return <>{children}</>
}

/**
 * External redirect to the standalone admin portal. Used by the legacy
 * /admin/* routes — the user app no longer hosts admin pages, so we
 * bounce any deep link to admin.beebeeb.io. The admin app's login page
 * handles unauthenticated visitors.
 *
 * `useEffect` runs the navigation as a side-effect so the browser does a
 * real cross-origin GET (react-router's `<Navigate>` only manipulates
 * the in-app history stack — it can't leave the origin).
 */
function AdminRedirect() {
  useEffect(() => {
    window.location.href = 'https://admin.beebeeb.io/'
  }, [])
  return null
}

/**
 * Redirect that preserves the query string. A plain `<Navigate to="/path" />`
 * with a static string `to` drops the current `?search` (react-router v7), so a
 * checkout return like `/billing?upgraded=true` would land on `/settings/billing`
 * with the param stripped — and the billing page's `?upgraded` finalize/poll flow
 * (and legacy checkout `?success`/`?session_id` returns) would never fire.
 * Carrying `location.search` through the hop keeps the return params intact (0865).
 *
 * `state={location.state}` (task 1518 part C): `<Navigate>` does NOT forward
 * router state on its own, so a `navigate('/billing', { state: {...} })` call
 * (e.g. upgrade-nudge-modal.tsx carrying a billing-reset explanation across
 * the nav) would silently lose it at this hop without this — the receiving
 * `/settings/billing` page would read `useLocation().state` as `null`.
 */
function RedirectPreservingSearch({ to }: { to: string }) {
  const location = useLocation()
  return <Navigate to={{ pathname: to, search: location.search }} state={location.state} replace />
}

/** Exported for `bun test` only, like ProtectedRoute. */
export function GuestRoute({ children }: { children: ReactNode }) {
  const { user, loading, startProblem } = useAuth()
  const { isUnlocked } = useKeys()
  const [searchParams] = useSearchParams()
  const location = useLocation()
  // Nobody was signed in here: the page shows at once, and the session is asked meanwhile.
  // Read once, so that signing in on this page does not take the page down.
  const [asksFirst] = useState(wasSignedInHere)

  if (startProblem) return <StartUnreachable />
  if (loading && asksFirst) return <LateSpinner />
  // Only redirect to app if user is fully authenticated AND vault is unlocked.
  // An authenticated user with a locked vault needs to stay on login to
  // unlock or provision their device.
  if (user && isUnlocked) {
    // Task 1437 — this branch can fire a STALE render after login.tsx's
    // navigateAfterLogin() has ALREADY navigated the user to their real
    // `?next=` destination (notably the CLI device-auth round-trip,
    // /cli-auth): `isUnlocked` flipping true (inside setMasterKey /
    // unlockVault, on the OPAQUE-login or device-provision success path)
    // and the router committing the new location land in separate React
    // render passes, so GuestRoute — still matched against its own
    // (by-then-stale) `/login?next=…` location — can render ONE MORE TIME
    // after the URL has already moved on. Hard-coding "/" here would let
    // that stale render win the race with its own `replace` navigation,
    // silently bouncing the user off the CLI-authorize prompt onto the
    // drive (the exact bug: reaches /cli-auth correctly, then ~1s
    // later re-navigates to "/"). Honouring the SAME allowlisted `next`
    // login.tsx itself would follow (safe-redirect.ts) makes both
    // navigations agree on the destination, so whichever one the render
    // race lands on, the user still ends up where they were headed —
    // eliminating the race as a user-visible symptom rather than trying to
    // win a timing contest against React's scheduling.
    const fromQuery = sanitizeRedirect(searchParams.get('next'))
    // Same race for a brand-new account leaving /onboarding: its final
    // refreshUser() re-renders this guard before onboarding's own navigate()
    // to the plan chooser (plan picked on the site, src/lib/plan-intent.ts).
    // Compute the same destination so neither navigation can undo the other.
    return <Navigate to={fromQuery ?? guestRouteFallback(location.pathname, readPlanIntent())} replace />
  }
  // Signed in with a locked vault: "/" opens it with the password. A second sign-up form does not.
  if (user && !isUnlocked && location.pathname === '/signup') return <Navigate to="/" replace />
  return <>{children}</>
}

/**
 * Handles ?onboarding=force (spec 024 §3.1) and ?reset-onboarding=true.
 * Both reset the onboarding localStorage state to 'welcome_file' so the flow
 * can be re-triggered without a fresh signup. Production-safe (local UX only).
 */
function OnboardingResetHandler() {
  const navigate = useNavigate()
  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const forceOnboarding = params.get('onboarding') === 'force' || params.get('reset-onboarding') === 'true'
    if (forceOnboarding) {
      try {
        localStorage.setItem('beebeeb_onboarding_state', JSON.stringify({ step: 'welcome_file' }))
      } catch {
        // localStorage may be unavailable — ignore
      }
      // Strip the query param and reload
      params.delete('onboarding')
      params.delete('reset-onboarding')
      const newSearch = params.toString()
      navigate({ search: newSearch ? `?${newSearch}` : '' }, { replace: true })
    }
  }, [navigate])
  return null
}

// Public routes an anonymous visitor must be able to use — a 401 (e.g. the boot
// getMe() with no session) must NEVER bounce them off these to /login. Defense
// in depth with request.ts's anonymous-401 gate (task 0741).
const PUBLIC_ROUTE_PATTERNS: RegExp[] = [
  /^\/s\//, // share recipient view
  /^\/r\//, // file-request upload
  /^\/receive(\/|$)/,
  /^\/p\//, // public profile
  /^\/join\//,
  /^\/invite\//,
  /^\/auth\/impersonate(\/|$)/,
  /^\/cookies(\/|$)/,
  /^\/return-to-app(\/|$)/, // checkout return page for native apps (task 1743)
  /^\/surveys\//, // exit survey: the emailed link is the credential (task 1920)
  /^\/erase-request\/cancel(\/|$)/, // erase-request cancel link (task 1918)
  /^\/erase-request\/verify(\/|$)/, // erase-request confirmation link (task 1918 round 3)
  /^\/account\/delete\/confirm(\/|$)/, // the link in the account deletion email
]
// Read once per page load: the saved trip is cleared while the page finishes.
const cameBackToSignIn = typeof window !== 'undefined' && /^\/signin\/?$/.test(window.location.pathname) && hasSavedTrip()
function isPublicPath(pathname: string): boolean {
  // The account page's return address is public only while the server's switch is on.
  if (/^\/signin(\/|$)/.test(pathname)) return cameBackToSignIn || signInSwitchState() === 'on'
  return PUBLIC_ROUTE_PATTERNS.some((re) => re.test(pathname))
}

/** Wire API error hooks into the toast + routing system. */
function ApiErrorWiring() {
  const { showToast } = useToast()
  const { endSession } = useAuth()
  const navigate = useNavigate()
  const endSessionRef = useRef(endSession)
  endSessionRef.current = endSession

  useEffect(() => {
    registerErrorNotifier((message) => {
      showToast({ key: 'connection-error', icon: 'cloud', title: 'Connection error', description: message, danger: true })
    })
    registerSessionExpiredHandler(() => {
      if (sessionEndHeld()) return
      // Somebody is signed in here: the server is asked once more first, and a session that is over closes the key
      // on every page. Ending it does not navigate, so a public page stays where it is.
      const { userId } = getAuthStamp()
      if (userId) {
        void endSessionWhenOver(userId, {
          ask: getMe,
          currentUserId: () => getAuthStamp().userId,
          held: sessionEndHeld,
          pathname: () => window.location.pathname,
          toSignIn: () => navigate('/login', { replace: true }),
          endSession: () => endSessionRef.current(),
        })
        return
      }
      // Never redirect off a public route — an anonymous share/file-request
      // recipient must not be
      // yanked to /login by a 401 (task 0741).
      if (isPublicPath(window.location.pathname)) return
      // Already on the sign-in page: stay there. Anywhere else the session ends and the guard sends the person on.
      if (window.location.pathname === '/login') navigate('/login', { replace: true })
      else endSessionRef.current()
    })
    // Task 1404 — the CENTRAL account_deleted handler. `request()` (shared)
    // fires this on ANY authenticated call that gets the account_deleted 403
    // — not just login.tsx's own login-finish calls — so a tab that was
    // already open when the account got deleted elsewhere (another device,
    // or the delete-account flow in a second tab) also gets signed out with
    // the exact copy, not a generic error. The token is already cleared by
    // request() itself before this fires. Stash the formatted message
    // (login.tsx reads it on mount) then redirect, same public-route guard
    // as session-expiry above — account_deleted can only ever originate from
    // an authenticated call, but stay consistent regardless.
    registerAccountDeletedHandler((body) => {
      void clearSavedTree()
      const msg = formatAccountDeletedMessage(body.deleted_at, body.shred_after)
      if (msg) stashAccountDeletedNotice(msg)
      if (isPublicPath(window.location.pathname)) return
      navigate('/login', { replace: true })
    })
    return () => {
      registerErrorNotifier(null as unknown as (m: string) => void)
      registerSessionExpiredHandler(null as unknown as () => void)
      registerAccountDeletedHandler(null as unknown as (b: Record<string, unknown>) => void)
    }
  }, [showToast, navigate])

  // Global handler for unhandled promise rejections (useEffect async errors,
  // fire-and-forget fetches, etc.). These do NOT trigger the React ErrorBoundary
  // — class component boundaries only catch render-phase errors. This handler
  // logs them in dev and reports to our own GlitchTip in Falkenstein when the
  // user has opted in.
  useEffect(() => {
    function handleUnhandledRejection(ev: PromiseRejectionEvent) {
      console.error('[unhandledRejection] Unhandled promise rejection:', ev.reason)
      reportError(ev.reason, { boundary: 'unhandledrejection' })
      // Do NOT call ev.preventDefault() — keep the browser's native
      // "Uncaught (in promise)" warning visible in DevTools.
    }
    // Uncaught synchronous errors (event handlers, timers) — neither the React
    // boundary nor the rejection handler sees these. Cross-origin "Script
    // error." events carry no Error object and nothing diagnosable: skipped.
    function handleWindowError(ev: ErrorEvent) {
      if (!ev.error) return
      reportError(ev.error, { boundary: 'window.onerror' })
    }
    window.addEventListener('unhandledrejection', handleUnhandledRejection)
    window.addEventListener('error', handleWindowError)
    return () => {
      window.removeEventListener('unhandledrejection', handleUnhandledRejection)
      window.removeEventListener('error', handleWindowError)
    }
  }, [])

  return null
}

/** A quiet moment. Safari has no `requestIdleCallback`. */
function whenQuiet(run: () => void): void {
  if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(run)
  else setTimeout(run, 200)
}

/**
 * Fetches the code of the pages behind the menu while the app is quiet, one by one, so that a click opens them in
 * the same frame. On the sign-in page only the drive and its frame, for the moment the password is right. Not on
 * a line that is slow or counted.
 */
function MenuPagesAhead() {
  const { isUnlocked } = useKeys()
  const signingIn = useLocation().pathname === '/login'
  useEffect(() => {
    if (!isUnlocked && !signingIn) return
    const line = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection
    if (line?.saveData || line?.effectiveType?.endsWith('2g')) return
    type Ahead = { fetchCode: () => Promise<void> }
    const pages: Ahead[] = isUnlocked ? [{ fetchCode: fetchPreviewCode }, ...MENU_PAGES, CommandPaletteCode, ShortcutsCode] : MENU_PAGES.slice(0, 2)
    const startedAt = Date.now()
    let stopped = false
    let wait: ReturnType<typeof setTimeout> | null = null
    const fetchFrom = (i: number) => {
      if (stopped || i >= pages.length) return
      // One that does not come ends it: the page asks again when it opens.
      whenQuiet(() => { if (!stopped) pages[i].fetchCode().then(() => fetchFrom(i + 1), () => {}) })
    }
    // The preview's code comes first, earlier than the rest; the rest waits until 2 s after the start.
    wait = setTimeout(() => {
      wait = null
      if (stopped) return
      whenQuiet(() => {
        if (stopped) return
        pages[0].fetchCode().then(
          () => {
            if (stopped || pages.length < 2) return
            const past = Date.now() - startedAt
            wait = setTimeout(() => { wait = null; fetchFrom(1) }, Math.max(0, 2_000 - past))
          },
          () => {},
        )
      })
    }, 600)
    return () => { stopped = true; if (wait) clearTimeout(wait) }
  }, [isUnlocked, signingIn])
  return null
}

/** The code of a window over the page: asked when it first opens and kept from then on. When it does not come, `failed` runs and the next opening asks again. */
function useWindowCode<T>(open: boolean, load: () => Promise<T>, failed: () => void): T | null {
  const [code, setCode] = useState<T | null>(null)
  const latest = useRef({ load, failed })
  latest.current = { load, failed }
  useEffect(() => {
    if (!open || code) return
    let here = true
    const ask = () => latest.current.load()
    ask().catch(ask).then(
      (part) => { if (here) setCode(() => part) },
      () => { if (here) latest.current.failed() },
    )
    return () => { here = false }
  }, [open, code])
  return code
}

function GlobalShortcuts() {
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  const { showToast } = useToast()
  const notOpened = () => showToast({ icon: 'x', title: 'This could not be opened', description: 'Check your connection and try again. Or load the page again.', danger: true })
  const Palette = useWindowCode(paletteOpen, loadPalette, () => { setPaletteOpen(false); notOpened() })
  const Cheatsheet = useWindowCode(shortcutsOpen, loadCheatsheet, () => { setShortcutsOpen(false); notOpened() })

  const closePalette = useCallback(() => setPaletteOpen(false), [])
  const closeShortcuts = useCallback(() => setShortcutsOpen(false), [])

  useKeyboardShortcuts({
    onCommandPalette: () => setPaletteOpen((v) => !v),
    onShortcuts: () => setShortcutsOpen((v) => !v),
    onEscape: () => {
      if (paletteOpen) setPaletteOpen(false)
      else if (shortcutsOpen) setShortcutsOpen(false)
    },
  })

  // Let any surface (e.g. the drive toolbar search field) open the palette
  // without prop-drilling the setter through the route tree (task 0842).
  useEffect(() => {
    function onOpen() { setPaletteOpen(true) }
    window.addEventListener('beebeeb:open-command-palette', onOpen)
    return () => window.removeEventListener('beebeeb:open-command-palette', onOpen)
  }, [])

  return (
    <>
      {Palette && <Palette open={paletteOpen} onClose={closePalette} />}
      {Cheatsheet && <Cheatsheet open={shortcutsOpen} onClose={closeShortcuts} />}
    </>
  )
}

/**
 * Task 1920: pages a person reaches from an email link with no account in sight. They render
 * OUTSIDE the auth/key/sync providers, so KeyProvider never starts the crypto worker, WASM or the
 * local vault for them (see `lib/vault-free-paths.ts`). The invitation id + token in the link are the
 * credential. Any other path mounts the full app exactly as before.
 */
function VaultFreePages({ children }: { children: ReactNode }) {
  const { pathname } = useLocation()
  if (!isVaultFreePath(pathname)) return <>{children}</>
  return (
    <Suspense fallback={<LateSpinner />}>
      <Routes>
        <Route path="/surveys/:id" element={<SurveyPage />} />
        <Route path="/erase-request/cancel" element={<EraseRequestCancelPage />} />
        <Route path="/erase-request/verify" element={<EraseRequestVerifyPage />} />
        <Route path="/account/delete/confirm" element={<AccountDeleteConfirmPage />} />
      </Routes>
    </Suspense>
  )
}

/** The notices about the account. Those about the plan name sizes, which core writes out, so they come once its module is on the page (or did not load). */
function AccountBanners() {
  const { user } = useAuth()
  const { isUnlocked } = useKeys()
  // The plan is known before the vault opens; the notices about it belong to the open app.
  const openedFor = useRef<string | null>(null)
  if (isUnlocked) openedFor.current = user?.user_id ?? null
  const [ready, setReady] = useState(isWasmReady)
  useEffect(() => {
    let here = true
    void ensureWasm().then(() => { if (here) setReady(true) })
    return () => { here = false }
  }, [])
  const plan = ready && !!user && openedFor.current === user.user_id
  return (
    <>
      {plan && <BillingBanner />}
      {plan && <AccountNoticeBanner />}
      <ScheduledDeletionBanner />
      {plan && <BillingSuspendedOverlay />}
    </>
  )
}

/** The return address exists only while the server's switch is on. Asked here, so that no other page asks for it. */
function SignInReturnRoute() {
  const on = useSignInSwitch() === 'on'
  return on || cameBackToSignIn ? <SignInReturn /> : <NotFound />
}

export function App() {
  return (
    <ErrorBoundary>
    <ThemeProvider>
    <BrowserRouter>
      <VaultFreePages>
      <ImpersonationProvider>
      <DevAuthGate>
      <AuthProvider>
        <OnboardingProvider>
        <KeyProvider>
        <WsProvider>
        <SyncProvider>
        <ToastProvider>
        <DriveDataProvider>
        <DriveUploadsProvider>
        <SearchIndexProvider>
        <DisplayProvider>
        {/* Skip link — first focusable element; visible only on keyboard focus */}
        <a href="#main-content" className="skip-to-content">
          Skip to main content
        </a>
        <ApiErrorWiring />
        <OnboardingResetHandler />
        <IncidentBanner />
        <ImpersonationBanner />
        <OfflineBanner />
        <AccountBanners />
        <GlobalShortcuts />
        <MenuPagesAhead />
        <CookieBanner />
        <Suspense fallback={<LateSpinner />}>
        <Routes>
          <Route
            path="/signup"
            element={
              <GuestRoute>
                {SignupFromDocument ? <SignupFromDocument /> : <Signup />}
              </GuestRoute>
            }
          />
          <Route
            path="/login"
            element={
              <GuestRoute>
                <Login />
              </GuestRoute>
            }
          />
          {/* The account page sends the browser back here with a one-time code (account-signin 25). */}
          <Route path="/signin" element={<SignInReturnRoute />} />
          <Route
            path="/forgot-password"
            element={
              <GuestRoute>
                <ForgotPassword />
              </GuestRoute>
            }
          />
          <Route
            path="/reset/:token"
            element={
              <GuestRoute>
                <ResetPassword />
              </GuestRoute>
            }
          />
          {/* Task 1704 — one-time set-password page. The emailed link is the
              entry proof; the token rides in the PATH (preview-safe). A user
              finishing here is logging OUT everywhere else and IN on this
              device, so no auth guard beyond GuestRoute's own semantics. */}
          <Route
            path="/set-password/:token"
            element={
              <GuestRoute>
                <SetPassword />
              </GuestRoute>
            }
          />
          {/* A link opened without its token → the page renders its own
              "incomplete link" state; route without param kept explicit. */}
          <Route
            path="/set-password"
            element={
              <GuestRoute>
                <SetPassword />
              </GuestRoute>
            }
          />
          {/* Public — a locked-out user can't authenticate, so no guard (0764A). */}
          <Route path="/unlock/:token" element={<Unlock />} />
          <Route
            path="/recover-with-phrase"
            element={
              <GuestRoute>
                <RecoverWithPhrase />
              </GuestRoute>
            }
          />
          <Route
            path="/verify-email"
            element={
              <ProtectedRoute>
                <VerifyEmail />
              </ProtectedRoute>
            }
          />
          {/* Office editor (task 1567) — its OWN top-level route, opened via
              window.open() from file-preview.tsx, never nested in the Drive
              page. See office-editor-page.tsx's header comment for why this
              must be a real navigation and not an in-app overlay. Path is
              `/office/:fileId` (not e.g. `/office-editor`) specifically to
              reuse nginx.conf's PRE-EXISTING `location /office/` block,
              which the task 1567 delivery-groundwork phase already wrote for
              exactly this — "office page route itself (e.g. /office/<fileId>)
              is client-rendered — SPA fallback... carrying the SAME
              isolation headers" — rather than inventing a second one. */}
          <Route
            path="/office/:fileId"
            element={
              // Task 1567: the build flag (FEATURE_OFFICE_EDITOR, via
              // isOfficeLabsEnabled() — a pure alias since Guus dropped the
              // Labs opt-in, see office-labs.ts) is the only gate. The key
              // is the prod image gate's bundle marker (OFFICE_ROUTE_MARKER).
              isOfficeLabsEnabled() ? (
                <ProtectedRoute key={OFFICE_ROUTE_MARKER}>
                  <OfficeEditorPage />
                </ProtectedRoute>
              ) : (
                <Navigate to="/" replace />
              )
            }
          />
          <Route
            path="/onboarding"
            element={
              <GuestRoute>
                <Onboarding />
              </GuestRoute>
            }
          />
          {/* The drive and its settings: one frame, which stays while its pages change. */}
          <Route element={<ProtectedRoute><DriveFrame /></ProtectedRoute>}>
            <Route path="/" element={<Drive />} />
            <Route path="/scan" element={<ScanPage />} />
            <Route path="/starred" element={<Starred />} />
            <Route path="/recent" element={<Recent />} />
            <Route path="/photos" element={<Photos />} />
            <Route path="/trash" element={<Trash />} />
            <Route path="/devices" element={<DevicesPage />} />
            <Route path="/search" element={<Search />} />
            <Route path="/migration" element={<Migration />} />
            <Route path="/shared" element={<Shared />} />
            <Route path="/shared-folder/:folderId" element={<SharedFolder />} />
            {/* E2EE File Requests — creation page (auth required) */}
            <Route path="/file-requests" element={<FileRequestPage />} />
            {/* Settings — all under /settings/* */}
            <Route element={<SettingsFrame />}>
              <Route path="/settings" element={<Navigate to="/settings/profile" replace />} />
              <Route path="/settings/profile" element={<SettingsProfile />} />
              <Route path="/settings/security" element={<SettingsSecurity />} />
              <Route path="/settings/activity" element={<SettingsActivity />} />
              <Route path="/settings/account" element={<SettingsAccount />} />
              <Route path="/settings/data-residency" element={<SettingsDataResidency />} />
              <Route path="/settings/privacy" element={<SettingsPrivacy />} />
              <Route path="/settings/notifications" element={<SettingsNotifications />} />
              <Route path="/settings/billing" element={<Billing />} />
              <Route path="/settings/appearance" element={<SettingsAppearance />} />
              <Route path="/settings/developer" element={<SettingsDeveloper />} />
              <Route path="/settings/referrals" element={<SettingsReferrals />} />
              <Route path="/settings/support" element={<SettingsSupport />} />
              <Route path="/settings/support/:id" element={<SettingsSupportTicket />} />
              <Route path="/settings/import" element={<SettingsImport />} />
              <Route path="/settings/passkeys" element={<PasskeySetup />} />
            </Route>
          </Route>
          <Route path="/settings/import/dropbox/callback" element={<ProtectedRoute><DropboxCallback /></ProtectedRoute>} />
          <Route path="/settings/import/google/callback" element={<ProtectedRoute><GoogleCallback /></ProtectedRoute>} />

          {/* Redirects for old routes */}
          <Route path="/settings/storage" element={<RedirectPreservingSearch to="/settings/billing" />} />
          <Route path="/settings/devices" element={<Navigate to="/settings/security" replace />} />
          <Route path="/settings/language" element={<Navigate to="/settings/appearance" replace />} />
          <Route path="/settings/2fa" element={<Navigate to="/settings/security" replace />} />
          <Route path="/security" element={<Navigate to="/settings/security" replace />} />
          {/* Task 1037 — trial with a payment mandate. Every new account lands
              here after onboarding; Mollie returns here (?returned=1). */}
          <Route
            path="/choose-plan"
            element={
              <ProtectedRoute>
                <ChoosePlan />
              </ProtectedRoute>
            }
          />
          <Route path="/pricing" element={<Pricing />} />
          <Route path="/billing" element={<RedirectPreservingSearch to="/settings/billing" />} />
          {/* Admin moved to admin.beebeeb.io. Redirect any /admin/* URL
              there so old bookmarks keep working. The admin app's login
              page handles unauthenticated visitors. See
              docs/superpowers/specs/2026-05-07-admin-portal-separation.md. */}
          <Route path="/admin" element={<AdminRedirect />} />
          <Route path="/admin/*" element={<AdminRedirect />} />
          {/* CLI web auth — `bb login --browser` */}
          <Route path="/cli-auth" element={<ProtectedRoute><CliAuth /></ProtectedRoute>} />
          <Route
            path="/team"
            element={
              FEATURE_TEAMS ? (
                <ProtectedRoute>
                  <Team />
                </ProtectedRoute>
              ) : (
                <Navigate to="/" replace />
              )
            }
          />
          <Route path="/invite/:token" element={<AcceptInvite />} />
          <Route
            path="/settings/delete-account"
            element={
              <ProtectedRoute>
                <DeleteAccount />
              </ProtectedRoute>
            }
          />
          {/* Admin impersonation redemption — public; the token in the
              query string is the credential. See task 0161. */}
          <Route path="/auth/impersonate" element={<ImpersonateRedeem />} />
          <Route path="/s/:token" element={<ShareViewPage />} />
          {/* Task 2237b: a shared folder link. Public; the fragment carries the
              link key and never reaches a server. */}
          <Route path="/f/:token" element={<FolderLinkPage />} />
          {/* Public user profile — no auth required */}
          <Route path="/p/:username" element={<PublicProfilePage />} />
          <Route path="/join/:code" element={<JoinPage />} />
          {/* Task 1814: coupon links. Public; the page routes to signup / login / claim. */}
          <Route path="/c/:code" element={<Coupon />} />
          <Route path="/cookies" element={<Cookies />} />
          {/* Task 1743: where a native app's Mollie checkout returns the system browser. Public;
              the path is fixed server-side (checkout_return::APP_RETURN_PATH). */}
          <Route path="/return-to-app" element={<ReturnToApp />} />
          <Route path="/receive" element={<Receive />} />
          {/* E2EE File Requests — public upload page (no auth) */}
          <Route path="/r/:token" element={<UploadRequestPage />} />
          <Route path="/logout" element={<Logout />} />
          <Route path="/500" element={<ServerError />} />
          {/* Dev-only: task 1567 office loading-skeleton harness. Not present in prod. */}
          {DevOfficePreview && <Route path="/dev/office-preview" element={<DevOfficePreview />} />}
          {/* Dev-only: task 1745 onboarding fixture harness. Not present in prod. */}
          {DevOnboardingFixtures && <Route path="/dev/onboarding/:fixture" element={<DevOnboardingFixtures />} />}
          {AccountStatusFromDocument && (
            <Route
              path="/account-status"
              element={
                <ProtectedRoute>
                  <AccountStatusFromDocument />
                </ProtectedRoute>
              }
            />
          )}
          <Route path="*" element={<NotFound />} />
        </Routes>
        </Suspense>
        </DisplayProvider>
        </SearchIndexProvider>
        </DriveUploadsProvider>
        </DriveDataProvider>
        </ToastProvider>
        </SyncProvider>
        </WsProvider>
        </KeyProvider>
        </OnboardingProvider>
      </AuthProvider>
      </DevAuthGate>
      </ImpersonationProvider>
      </VaultFreePages>
    </BrowserRouter>
    </ThemeProvider>
    </ErrorBoundary>
  )
}
