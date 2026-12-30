// Shares the drive's file data with panels rendered outside the drive page.
import { createContext, useCallback, useContext, useEffect, useMemo, useReducer, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import {
  getPreference,
  setPreference,
  getStorageUsage,
  fetchUsage,
  getSubscription,
  getIncomingInvites,
  type StorageUsage,
  type Plan,
  type Subscription,
} from './api'
import { readPlans } from './account-plans'
import { useAuth } from './auth-context'
import { useKeys } from './key-context'
import { sameAccount } from './account-known'
import { useWsEvent, useCoalescedWsEvent } from './ws-context'
import { FEATURE_ONBOARDING_DOCUMENT } from './flags'
import { fetchOnboardingDocument } from './onboarding/client'
import type { OnboardingDocument } from './onboarding/types'
import { accountDocumentBlocks, accountStateFromDocument, effectiveAccountState } from './account-state'
import {
  initialAccountDoc,
  invalidateAccountDoc,
  landAccountDoc,
  settleAccountDoc,
  type AccountDocSlice,
} from './account-doc-cache'
import type { AccountState, AuthUser } from '@beebeeb/shared'

const USAGE_DEBOUNCE_MS = 500
/**
 * Floor between two event-storm-driven usage refreshes (task 1700). The 500 ms
 * trailing debounce alone still lets a sustained op storm (a desktop bulk
 * sync emitting several events per file) refetch `GET /files/usage` every
 * ~500 ms; the floor caps that at one refresh per few seconds.
 */
const USAGE_MIN_INTERVAL_MS = 3_000

/** How long an answer from before the vault opened still counts when it opens. */
const EARLY_ANSWER_MS = 60_000

const PINNED_FOLDERS_PREF = 'pinned_folders'
const LEGACY_PINNED_FOLDERS_PREF = 'pinned_shared_folders'

/** The pinned folders. The older list counts only while this account never saved the newer one: an empty one was emptied. */
async function readPins(): Promise<string[]> {
  const saved = await getPreference<{ folder_ids?: string[] }>(PINNED_FOLDERS_PREF)
  if (saved?.folder_ids) return saved.folder_ids
  return (await getPreference<{ folder_ids?: string[] }>(LEGACY_PINNED_FOLDERS_PREF))?.folder_ids ?? []
}

/**
 * `GET /files/usage` plus the best-effort `/billing/usage` enrichment.
 *
 * `percentage` is the server's fraction 0.0–1.0 (spec §16.3 decision 4); it is
 * absent when the billing fetch failed or has not landed yet, so callers must
 * fall back to the bytes ratio rather than invent a percentage.
 */
export type DriveUsage = StorageUsage & { percentage?: number }

interface PlanDetails {
  plan: Plan | null
  subscription: Subscription | null
}

interface DriveDataState {
  pinnedFolderIds: string[]
  refreshPinnedFolders: () => void
  /**
   * Reads the saved pins, applies `change` and saves the result. False when they could not be read or saved: then nothing
   * was written over them. `change` gives back the same array when there is nothing to save.
   */
  changePins: (change: (ids: string[]) => string[]) => Promise<boolean>
  /**
   * Remove folder ids from Quick Access and persist. Used as the deletion hook
   * (a trashed folder must not linger as a pin) and as the self-heal path when
   * QuickAccess discovers a pinned id that no longer resolves. No-op (no PUT)
   * when none of the ids are actually pinned.
   */
  unpinFolders: (folderIds: string[]) => void

  usage: DriveUsage | null
  /** Task 1706 review #132-A — resolves true when the primary /files/usage
   * fetch delivered a value into context, false when it failed. Existing
   * fire-and-forget callers are unaffected (a statement call ignores it). */
  refreshUsage: () => Promise<boolean>

  planDetails: PlanDetails
  refreshPlanDetails: () => void
  /**
   * True once the first `GET /billing/subscription` for the signed-in account
   * has settled (success OR failure). The needs_plan route gate (task 1037)
   * waits for it so a new account never flashes the drive before being sent
   * to /choose-plan. A failure settles with `subscription: null` → "ok".
   */
  subscriptionSettled: boolean
  /**
   * Put a freshly-fetched subscription into the shared cache immediately
   * (task 1037: /choose-plan does this once the trial is live, so the route
   * gate sees the new state before it navigates to the drive).
   */
  applySubscription: (subscription: Subscription) => void
  /**
   * What the route gate, lapsed banner and upload entry points act on (task
   * 1816): the onboarding document's account state when the document is
   * available (flag on, signed in, drawable), else the legacy subscription's.
   * `source` says which one answered.
   */
  accountState: AccountState
  accountStateSource: 'document' | 'legacy'
  /** Task 1816 round 2: the account document is `blocking` (a required step is open); the route gate sends the account to /account-status. */
  accountBlocking: boolean
  /** The document's raw `account.state` label (e.g. `allowance`), or null without a document. */
  accountStateLabel: string | null
  /**
   * The account-stage onboarding document the gate decided on (task 1757: the trial
   * offer, the running trial and the trial-ended screens read it), or null when the flag
   * is off or the server serves none. Refreshed with `refreshPlanDetails`.
   */
  accountDocument: OnboardingDocument | null

  incomingCount: number
  refreshIncoming: () => void

  /** True while the drive is serving file lists from the offline cache. */
  isOffline: boolean
  setOffline: (offline: boolean) => void
}

const DriveDataContext = createContext<DriveDataState | null>(null)

export function useDriveData(): DriveDataState {
  const ctx = useContext(DriveDataContext)
  if (!ctx) throw new Error('useDriveData must be used inside DriveDataProvider')
  return ctx
}

export function DriveDataProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth()
  const { isUnlocked, vaultChecked, vaultExists } = useKeys()
  // Whose answers may land: one that was asked for an earlier account is dropped.
  const userId = user?.user_id ?? null
  const accountRef = useRef(userId)
  accountRef.current = userId

  const [pinnedFolderIds, setPinnedFolderIds] = useState<string[]>([])
  const [usage, setUsage] = useState<DriveUsage | null>(null)
  const [planDetails, setPlanDetails] = useState<PlanDetails>({ plan: null, subscription: null })
  const [subSettled, setSubSettled] = useState(false)
  // Task 1816: the account-stage onboarding document, when the flag is on and the
  // server serves a drawable one. Null = unavailable -> the legacy subscription
  // state decides (spec 5.8 rule 6). Settled is vacuously true with the flag off.
  const [docSlice, dispatchDoc] = useReducer(
    (
      prev: AccountDocSlice,
      action:
        | { type: 'invalidate' }
        | { type: 'land'; seq: number; doc: OnboardingDocument | null }
        | { type: 'settle' },
    ): AccountDocSlice => {
      switch (action.type) {
        case 'invalidate':
          return invalidateAccountDoc(prev, FEATURE_ONBOARDING_DOCUMENT)
        case 'land':
          return landAccountDoc(prev, action.seq, action.doc)
        case 'settle':
          return settleAccountDoc(prev)
      }
    },
    FEATURE_ONBOARDING_DOCUMENT,
    initialAccountDoc,
  )
  const accountDoc = docSlice.doc
  const docSettled = docSlice.settled
  // Mirrors docSlice.seq so a request can capture the id its invalidation minted.
  const docSeqRef = useRef(0)
  const subscriptionSettled = subSettled && docSettled
  const [incomingCount, setIncomingCount] = useState(0)
  const [isOffline, setIsOffline] = useState(false)

  // Reset the offline flag whenever the browser reports it's online again.
  // The drive page will overwrite it explicitly on next failed/successful
  // listFiles, but listening here keeps the banner from getting stuck if the
  // user reconnects without navigating.
  useEffect(() => {
    function onOnline() {
      setIsOffline(false)
    }
    window.addEventListener('online', onOnline)
    return () => window.removeEventListener('online', onOnline)
  }, [])

  // ── Pinned folders ────────────────────────────────────────────────────────

  const refreshPinnedFolders = useCallback(() => {
    const account = accountRef.current
    readPins()
      .then((ids) => {
        if (accountRef.current === account) setPinnedFolderIds(ids)
      })
      .catch(() => {})
  }, [])

  const changePins = useCallback(async (change: (ids: string[]) => string[]): Promise<boolean> => {
    const mine = sameAccount()
    try {
      const ids = await readPins()
      if (!mine()) return false
      const next = change(ids)
      if (next !== ids) await setPreference(PINNED_FOLDERS_PREF, { folder_ids: next })
      if (mine()) setPinnedFolderIds(next)
      return true
    } catch (err) {
      console.error('[DriveData] Failed to save pinned folders:', err)
      return false
    }
  }, [])

  const unpinFolders = useCallback((folderIds: string[]) => {
    if (folderIds.length === 0) return
    const removeSet = new Set(folderIds)
    setPinnedFolderIds((prev) => {
      const next = prev.filter((id) => !removeSet.has(id))
      if (next.length === prev.length) return prev // nothing was pinned → no PUT
      setPreference(PINNED_FOLDERS_PREF, { folder_ids: next }).catch(() => {})
      // Notify other consumers (the sidebar keeps a local optimistic copy).
      window.dispatchEvent(new Event('beebeeb:pins-changed'))
      return next
    })
  }, [])

  // ── Usage ─────────────────────────────────────────────────────────────────

  /**
   * Task 1706 review #132-A — awaitable outcome. Resolves true when the
   * primary `/files/usage` fetch DELIVERED a value into context, false when it
   * failed; callers that need to know whether the shared usage is now fresh
   * (billing.tsx's post-add-on-apply authority decision) await this, while
   * every existing fire-and-forget caller keeps working unchanged (a bare
   * statement call ignores the promise). The `/billing/usage` merge stays
   * best-effort enrichment that never flips the outcome.
   */
  const refreshUsage = useCallback((): Promise<boolean> => {
    const account = accountRef.current
    // The billing endpoint (may 404 when not yet deployed), asked together with the
    // primary one: its data is merged in so the sidebar shows the billing-aware
    // numbers. Enrichment failure does not un-freshen the primary fetch.
    const billing = fetchUsage().catch(() => null)
    return getStorageUsage()
      .then(async (u) => {
        if (accountRef.current !== account) return false
        setUsage(u)
        const b = await billing
        if (!b || accountRef.current !== account) return true
        setUsage((prev) => {
          if (!prev) return prev
          return { ...prev, used_bytes: b.used_bytes, plan_limit_bytes: b.quota_bytes, percentage: b.percentage }
        })
        return true
      })
      .catch(() => false)
  }, [])

  // ── Plan + subscription ───────────────────────────────────────────────────

  const refreshAccountDocument = useCallback(() => {
    if (!FEATURE_ONBOARDING_DOCUMENT) return
    // Invalidate first (Codex P2): drop the cached document and mark it
    // unsettled so a stalled request can never leave a stale document
    // overriding a fresher subscription; the 8 s safety net still bounds it.
    const seq = ++docSeqRef.current
    dispatchDoc({ type: 'invalidate' })
    void fetchOnboardingDocument()
      .then((outcome) => (outcome.kind === 'document' ? outcome.doc : null))
      .catch(() => null)
      .then((doc) => {
        // A newer request (or an applySubscription reset) supersedes this one.
        if (seq !== docSeqRef.current) return
        dispatchDoc({ type: 'land', seq, doc })
      })
  }, [])

  const refreshPlanDetails = useCallback(() => {
    refreshAccountDocument()
    const account = accountRef.current
    // The subscription lands on its own (task 1037) — the route gate reads
    // `account_state` from it and must not wait on, or fail with, the plans
    // catalogue. The plan match follows once both are in.
    const subPromise = getSubscription()
    subPromise
      .then((subscription) => {
        if (accountRef.current !== account) return
        setPlanDetails((prev) => ({
          plan: prev.plan && prev.plan.id === subscription.plan ? prev.plan : null,
          subscription,
        }))
      })
      .catch(() => {})
      .finally(() => { if (accountRef.current === account) setSubSettled(true) })
    Promise.all([readPlans(), subPromise])
      .then(([plans, subscription]) => {
        if (accountRef.current !== account) return
        const plan = plans.find((p) => p.id === subscription.plan) ?? null
        setPlanDetails({ plan, subscription })
      })
      .catch(() => {})
  }, [refreshAccountDocument])

  const applySubscription = useCallback(
    (subscription: Subscription) => {
      setPlanDetails((prev) => ({
        plan: prev.plan && prev.plan.id === subscription.plan ? prev.plan : null,
        subscription,
      }))
      setSubSettled(true)
      if (FEATURE_ONBOARDING_DOCUMENT) {
        // The cached document predates this change (e.g. the trial just started):
        // refreshAccountDocument() drops it so the fresh subscription decides
        // until a new document lands.
        refreshAccountDocument()
      }
    },
    [refreshAccountDocument],
  )

  /** The signed-in account as it was when the plan, the usage and the pins were asked; null when they have to be asked (again). */
  const askedFor = useRef<AuthUser | null>(null)

  // Signed out (or a different account signs in): drop the previous account's
  // data, so the route gate never decides on someone else's state and nothing of
  // it shows in the sidebar.
  useEffect(() => {
    askedFor.current = null
    setUsage(null)
    setPinnedFolderIds([])
    setIncomingCount(0)
    setPlanDetails({ plan: null, subscription: null })
    setSubSettled(false)
    docSeqRef.current += 1
    dispatchDoc({ type: 'invalidate' })
  }, [userId])

  // Safety net: a subscription request that never answers must not hold every
  // protected route on a blank screen. After 8s the gate proceeds as "ok".
  useEffect(() => {
    if (subscriptionSettled || !isUnlocked || !user) return
    const t = setTimeout(() => {
      setSubSettled(true)
      dispatchDoc({ type: 'settle' })
    }, 8_000)
    return () => clearTimeout(t)
  }, [subscriptionSettled, isUnlocked, user])

  // ── Incoming share invites count ──────────────────────────────────────────

  const refreshIncoming = useCallback(() => {
    if (!isUnlocked) return
    const account = accountRef.current
    getIncomingInvites()
      .then((invites) => { if (accountRef.current === account) setIncomingCount(invites.length) })
      .catch(() => {})
  }, [isUnlocked])

  // ── Initial fetch ────────────────────────────────────────────────────────

  // The plan, the usage and the pins do not wait for the vault: they are asked as
  // soon as the account is known, and are here once the password is typed. Only
  // an account that has no vault in this browser yet (signing up, a new browser)
  // is asked for when that is made, because its plan can still change on the way.
  const canAsk = isUnlocked || !vaultChecked || vaultExists
  useEffect(() => {
    if (!user || !canAsk || askedFor.current === user) return
    askedFor.current = user
    refreshPinnedFolders()
    void refreshUsage()
    refreshPlanDetails()
  }, [user, canAsk, isUnlocked, refreshPinnedFolders, refreshUsage, refreshPlanDetails])

  // A vault that stays closed for longer: what was answered is too old to decide on, so it is asked again when it opens.
  useEffect(() => {
    if (isUnlocked || !user) return
    const timer = setTimeout(() => {
      askedFor.current = null
      setSubSettled(false)
    }, EARLY_ANSWER_MS)
    return () => clearTimeout(timer)
  }, [isUnlocked, user])

  useEffect(() => {
    if (user) refreshIncoming()
  }, [user, refreshIncoming])

  // ── React to plan changes (e.g. after upgrade) ────────────────────────────

  useEffect(() => {
    function onPlanChanged() {
      refreshUsage()
      refreshPlanDetails()
    }
    window.addEventListener('beebeeb:plan-changed', onPlanChanged)
    return () => window.removeEventListener('beebeeb:plan-changed', onPlanChanged)
  }, [refreshUsage, refreshPlanDetails])

  // ── Real-time quota refresh on file mutation events (debounced) ──────────
  // A mobile backup can fire 50+ file.uploaded events in a burst — coalesce.

  const usageDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastUsageRefreshAtRef = useRef(0)
  const debouncedRefreshUsage = useCallback(() => {
    if (usageDebounceRef.current) clearTimeout(usageDebounceRef.current)
    // Keep the trailing debounce, plus a floor since the last refresh so a
    // sustained event storm cannot refetch usage every window (task 1700).
    const sinceLast = Date.now() - lastUsageRefreshAtRef.current
    const delay = Math.max(USAGE_DEBOUNCE_MS, USAGE_MIN_INTERVAL_MS - sinceLast)
    usageDebounceRef.current = setTimeout(() => {
      usageDebounceRef.current = null
      lastUsageRefreshAtRef.current = Date.now()
      refreshUsage()
    }, delay)
  }, [refreshUsage])

  useWsEvent(['file.uploaded', 'file.deleted', 'file.trashed', 'file.restored'], debouncedRefreshUsage)

  // ── Real-time subscription refresh on billing events ─────────────────────

  // `subscription.changed` (legacy billing event) and `billing_updated` (task
  // 0943 — the per-user event the Mollie grant/provision/renewal paths emit) both
  // mean "your billing state moved" → refresh plan + quota app-wide so storage UI
  // updates live no matter which page is open.
  useWsEvent(['subscription.changed', 'billing_updated'], useCallback(() => {
    refreshPlanDetails()
    refreshUsage()
  }, [refreshPlanDetails, refreshUsage]))

  // ── Shares that arrive, end or change: the sidebar and its count follow ──
  useCoalescedWsEvent(
    ['share.created', 'share.revoked', 'share_invite.changed', 'share_invite.ended'],
    300,
    refreshIncoming,
  )
  useEffect(() => {
    window.addEventListener('beebeeb:shares-changed', refreshIncoming)
    return () => window.removeEventListener('beebeeb:shares-changed', refreshIncoming)
  }, [refreshIncoming])

  // ── React to pin changes so all consumers stay in sync ───────────────────

  useEffect(() => {
    function onPinsChanged() {
      refreshPinnedFolders()
    }
    window.addEventListener('beebeeb:pins-changed', onPinsChanged)
    return () => window.removeEventListener('beebeeb:pins-changed', onPinsChanged)
  }, [refreshPinnedFolders])

  const value = useMemo<DriveDataState>(() => {
    const fromDocument = accountStateFromDocument(accountDoc)
    return {
      pinnedFolderIds,
      refreshPinnedFolders,
      changePins,
      unpinFolders,
      usage,
      refreshUsage,
      planDetails,
      refreshPlanDetails,
      subscriptionSettled,
      applySubscription,
      accountState: effectiveAccountState(accountDoc, planDetails.subscription),
      accountBlocking: accountDocumentBlocks(accountDoc),
      accountStateSource: fromDocument ? 'document' : 'legacy',
      accountStateLabel: fromDocument ? (accountDoc?.account?.state ?? null) : null,
      accountDocument: accountDoc,
      incomingCount,
      refreshIncoming,
      isOffline,
      setOffline: setIsOffline,
    }
  }, [
    pinnedFolderIds,
    refreshPinnedFolders,
    changePins,
    unpinFolders,
    usage,
    refreshUsage,
    planDetails,
    refreshPlanDetails,
    subscriptionSettled,
    applySubscription,
    accountDoc,
    incomingCount,
    refreshIncoming,
    isOffline,
  ])

  return <DriveDataContext.Provider value={value}>{children}</DriveDataContext.Provider>
}
