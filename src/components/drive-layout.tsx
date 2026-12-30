// The drive shell: sidebar, header, and the content outlet.
import { createContext, useContext, useEffect, useRef, useState } from 'react'
import type { ReactNode, DragEvent, MouseEvent as ReactMouseEvent } from 'react'
import { Link, Outlet, useLocation } from 'react-router-dom'
import { useFrozen } from '../hooks/use-frozen'
import { useFocusTrap } from '../hooks/use-focus-trap'
import { maySignOut } from '../hooks/use-leave-warning'
import { BBLogo } from '@beebeeb/shared'
import { Icon, type IconName } from './icons'
import { useToast } from './toast'
import { useAuth } from '../lib/auth-context'
import { useRegionChoices } from '../lib/use-region-choices'
import { sidebarRegionLabel } from '../lib/storage-regions'
import { useKeys } from '../lib/key-context'
import {
  getIncomingInvites,
  getFolderKeys,
  requestAdminHandoff,
  type ShareInvite,
} from '../lib/api'
import { useDriveData } from '../lib/drive-data-context'
import { SidebarStorageFooter } from './sidebar-storage-footer'
import { memberFolderCustody, openFolderChild } from '../lib/folder-share-crypto'
import { markCustodySeen } from '../lib/custody-memory'
import { resolveRecipientFolderKey } from '../lib/recipient-folder-key'
import { makeSentFoldersReady } from '../lib/shared-folder-ready'
import { decryptFileMetadata } from '../lib/crypto'
import { useSync } from '../lib/sync-context'
import { useCoalescedWsEvent } from '../lib/ws-context'
import { useSearchIndex, type NodeNamesResolver } from '../hooks/use-search-index'
import { QuotaWarning } from './quota-warning'
import { QuickAccess } from './quick-access'
import { readNames } from '../lib/read-names'
import { startPhotoDatesMove } from '../lib/photo-dates-move'
import { EmailVerifyBanner } from './email-verify-banner'
import { EraseRequestBanner } from './erase-request-banner'
import { TrialBanner } from './trial-banner'
import { TrialEndedAllowanceNotice } from './trial-ended-notice'
import { AnnouncementBanner } from './announcement-banner'
import { IosAppBanner } from './ios-app-banner'
import { NotificationInbox, useNotifications } from './notification-inbox'

// ─── PWA install prompt ──────────────────────────────────────────────────────

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>
  readonly userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>
}

const INSTALL_DISMISS_KEY = 'beebeeb_pwa_install_dismissed'

function PwaInstallBanner() {
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(null)
  const [dismissed, setDismissed] = useState(false)

  useEffect(() => {
    try {
      if (sessionStorage.getItem(INSTALL_DISMISS_KEY) === '1') {
        setDismissed(true)
        return
      }
    } catch { /* ignore */ }

    function onBeforeInstall(e: Event) {
      e.preventDefault()
      setDeferredPrompt(e as BeforeInstallPromptEvent)
    }
    window.addEventListener('beforeinstallprompt', onBeforeInstall)
    return () => window.removeEventListener('beforeinstallprompt', onBeforeInstall)
  }, [])

  if (!deferredPrompt || dismissed) return null

  async function handleInstall() {
    if (!deferredPrompt) return
    await deferredPrompt.prompt()
    await deferredPrompt.userChoice
    setDeferredPrompt(null)
  }

  function handleDismiss() {
    try { sessionStorage.setItem(INSTALL_DISMISS_KEY, '1') } catch { /* ignore */ }
    setDismissed(true)
  }

  return (
    <div className="mx-3 mb-2 flex items-center gap-2 px-2 py-1.5 rounded-md bg-amber-bg text-amber-deep text-[12px]">
      <Icon name="cloud" size={12} className="shrink-0" />
      <button
        type="button"
        onClick={handleInstall}
        className="flex-1 text-left font-medium hover:opacity-80 transition-opacity cursor-pointer"
      >
        Install app
      </button>
      <button
        type="button"
        onClick={handleDismiss}
        className="shrink-0 hover:opacity-60 transition-opacity cursor-pointer"
        aria-label="Dismiss install prompt"
      >
        <Icon name="x" size={10} />
      </button>
    </div>
  )
}

// ─── Sidebar storage footer lives in ./sidebar-storage-footer (task 1705:
// exactly ONE storage bar + at most one compact warning line; the old
// duplicate ≥80% SidebarQuotaBar was removed). ──────────────────────────────

const navItems: { path: string; icon: IconName; label: string }[] = [
  { path: '/', icon: 'folder', label: 'All files' },
  { path: '/shared', icon: 'users', label: 'Shared' },
  { path: '/photos', icon: 'image', label: 'Photos' },
  { path: '/starred', icon: 'star', label: 'Starred' },
  { path: '/recent', icon: 'clock', label: 'Recent' },
  { path: '/trash', icon: 'trash', label: 'Trash' },
  { path: '/devices', icon: 'cloud', label: 'Devices' },
]

// ─── Vault switcher ──────────────────────────────────────────────────────────

function VaultSwitcher() {
  const { user } = useAuth()

  const email = user?.email ?? ''
  const username = email.split('@')[0] ?? ''
  const vaultName = username
    ? `${username.charAt(0).toUpperCase()}${username.slice(1)}'s vault`
    : 'My vault'

  // One personal vault today. Business/team vaults are deferred post-launch
  // (spec 032 decision, task 0258), so this is a non-interactive vault identity
  // pill — NOT a switcher. A dropdown that opens to reveal only your own vault
  // is a placeholder affordance, and a disabled "Coming soon" row violates the
  // brand bar. The switcher returns when shared vaults actually ship.
  return (
    <div className="px-3 pb-2">
      <div className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-full border border-line bg-paper-2 text-[13px] font-medium text-ink-2">
        <svg
          width="13"
          height="13"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="shrink-0 text-amber-deep"
        >
          <rect x="2" y="7" width="20" height="14" rx="2" ry="2" />
          <path d="M16 21V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16" />
        </svg>
        <span className="flex-1 text-left truncate">{vaultName}</span>
      </div>
    </div>
  )
}

function UserCard() {
  const { user, logout } = useAuth()
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    function onDown(e: MouseEvent) {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  const email = user?.email ?? ''
  const initial = email.trim().charAt(0).toUpperCase() || '?'

  const itemClass =
    'w-full flex items-center gap-2.5 px-2 py-[7px] rounded-md text-[13px] text-ink-2 hover:bg-paper-3/50 transition-colors text-left cursor-pointer'

  return (
    <div ref={wrapRef} className="relative px-3 pb-3 pt-2">
      {open && (
        <div
          role="menu"
          className="absolute bottom-full left-3 right-3 mb-1 rounded-md border border-line bg-paper-2 shadow-2 p-1"
        >
          <Link
            to="/settings/profile"
            role="menuitem"
            onClick={() => setOpen(false)}
            className={itemClass}
          >
            <Icon name="settings" size={13} className="shrink-0 text-ink-3" />
            <span className="flex-1">Profile</span>
          </Link>
          <Link
            to="/settings/billing"
            role="menuitem"
            onClick={() => setOpen(false)}
            className={itemClass}
          >
            <Icon name="cloud" size={13} className="shrink-0 text-ink-3" />
            <span className="flex-1">Billing</span>
          </Link>
          <div className="my-1 mx-1 h-px bg-line" />
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false)
              if (maySignOut()) logout()
            }}
            className={itemClass}
          >
            <Icon name="x" size={13} className="shrink-0 text-ink-3" />
            <span className="flex-1">Sign out</span>
          </button>
        </div>
      )}
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        className={`w-full flex items-center gap-2.5 px-2 py-[7px] rounded-md text-[13px] transition-colors cursor-pointer ${
          open ? 'bg-paper-3' : 'hover:bg-paper-3/50'
        }`}
      >
        <div className="size-6 shrink-0 rounded-full bg-amber-bg text-amber-deep flex items-center justify-center text-[11px] font-semibold font-mono">
          {initial}
        </div>
        <span className="flex-1 truncate text-left text-ink-2">{email}</span>
        <Icon
          name="chevron-down"
          size={11}
          className={`shrink-0 text-ink-3 transition-transform ${open ? 'rotate-180' : ''}`}
        />
      </button>
    </div>
  )
}

// ─── Recent-upload badge ─────────────────────────────────────────────────────
// Each entry records when a batch completed; entries older than 10 min are
// pruned on every new upload event and when the user visits /recent.
const RECENT_BADGE_TTL_MS = 10 * 60 * 1000

interface RecentUploadEntry {
  count: number
  at: number
}

function useRecentUploadBadge(pathname: string) {
  const [entries, setEntries] = useState<RecentUploadEntry[]>([])

  // Prune entries older than 10 minutes
  function pruned(list: RecentUploadEntry[]): RecentUploadEntry[] {
    const cutoff = Date.now() - RECENT_BADGE_TTL_MS
    return list.filter((e) => e.at > cutoff)
  }

  // Listen for upload completion events
  useEffect(() => {
    function onFileUploaded(e: Event) {
      const count = (e as CustomEvent<{ count?: number }>).detail?.count ?? 1
      setEntries((prev) => pruned([...prev, { count, at: Date.now() }]))
    }
    window.addEventListener('beebeeb:file-uploaded', onFileUploaded)
    return () => window.removeEventListener('beebeeb:file-uploaded', onFileUploaded)
  }, [])

  // Clear badge when user visits /recent
  useEffect(() => {
    if (pathname === '/recent') {
      setEntries([])
    }
  }, [pathname])

  // Also prune stale entries on a 60s interval so the badge disappears
  // automatically after 10 minutes even if the user stays on the same page.
  useEffect(() => {
    const id = setInterval(() => {
      setEntries((prev) => pruned(prev))
    }, 60_000)
    return () => clearInterval(id)
  }, [])

  const badgeCount = pruned(entries).reduce((sum, e) => sum + e.count, 0)
  return badgeCount
}

// ─── What the frame asks the server ──────────────────────────────────────────
const ASK_AGAIN_MS = 60_000

/**
 * The frame stays while the pages change. What it shows from the server is asked again on the way to another
 * page, at most once a minute. This counts those times.
 */
function useAskAgain(pathname: string): number {
  const [round, setRound] = useState(0)
  const last = useRef({ at: Date.now(), pathname })
  useEffect(() => {
    const { at, pathname: from } = last.current
    if (from === pathname) return
    // On the pages of shares one gets and leaves folders: the sidebar follows at once.
    const again = from.startsWith('/shared') || pathname.startsWith('/shared') || Date.now() - at > ASK_AGAIN_MS
    last.current = { at: again ? Date.now() : at, pathname }
    if (again) setRound((n) => n + 1)
  }, [pathname])
  return round
}

type SharedFolderEntry = ShareInvite & { decryptedName?: string }
const NAMELESS = 'Shared folder'

/** The folders somebody else shared with this person, with their opened names. */
function useSharedFolders(isUnlocked: boolean, getMasterKey: () => Uint8Array, round: number): SharedFolderEntry[] {
  const [sharedFolders, setSharedFolders] = useState<SharedFolderEntry[]>([])
  const [changes, setChanges] = useState(0)
  useCoalescedWsEvent(['share.created', 'share.revoked', 'share_invite.changed', 'share_invite.ended'], 300, () => setChanges((n) => n + 1))
  useEffect(() => {
    const onSharesChanged = () => setChanges((n) => n + 1)
    window.addEventListener('beebeeb:shares-changed', onSharesChanged)
    return () => window.removeEventListener('beebeeb:shares-changed', onSharesChanged)
  }, [])
  /** The invites the list was made of, when every folder in it has its name: the same invites give the same list. */
  const madeOf = useRef<string | null>(null)
  /** The opened folder entry of an invite asked before: keys and custody are not asked again. */
  const opened = useRef<Map<string, SharedFolderEntry>>(new Map())

  useEffect(() => {
    if (!isUnlocked) return
    let outdated = false
    getIncomingInvites().then(async (invites) => {
      const folderInvites = invites
        .filter((i) => i.is_folder_share && i.status === 'approved')
        // Newest first: somebody invited again sees the folder once, with the newest invite.
        .filter((i, n, all) => all.findIndex((o) => o.file_id === i.file_id) === n)
      const content = JSON.stringify(folderInvites)
      if (outdated || content === madeOf.current) return
      const withNames = await Promise.all(folderInvites.map(async (invite) => {
        const key = JSON.stringify(invite)
        const known = opened.current.get(key)
        if (known) return known
        try {
          if (!invite.sender_public_key || !invite.file_name_encrypted) {
            return { ...invite, decryptedName: NAMELESS }
          }
          const keys = await getFolderKeys(invite.id)
          // L7b: the folder's format comes from its custody record, never a guess.
          const { shared } = await memberFolderCustody(invite.file_id)
          const format = shared ? 'l7' : 'legacy_invite'
          const resolved = await resolveRecipientFolderKey(invite, getMasterKey(), keys, format)
          if (resolved.status !== 'ok') {
            return { ...invite, decryptedName: NAMELESS }
          }
          const folderKey = resolved.folderKey
          if (format === 'l7') markCustodySeen(invite.file_id)
          const folderEntry = keys.find(k => k.file_id === invite.file_id)
          if (folderEntry) {
            const fileKey = await openFolderChild(
              format,
              folderKey,
              { rootId: invite.file_id, itemId: invite.file_id, isFolder: true },
              folderEntry.encrypted_file_key,
            )
            const { name } = await decryptFileMetadata(fileKey, invite.file_name_encrypted)
            const entry = { ...invite, decryptedName: name }
            opened.current.set(key, entry)
            return entry
          }
          return { ...invite, decryptedName: NAMELESS }
        } catch {
          return { ...invite, decryptedName: NAMELESS }
        }
      }))
      if (outdated) return
      madeOf.current = withNames.some((folder) => folder.decryptedName === NAMELESS) ? null : content
      setSharedFolders(withNames)
    }).catch((err) => {
      console.error('[DriveLayout] Failed to load shared folders:', err)
    })
    return () => { outdated = true }
  }, [isUnlocked, getMasterKey, round, changes])

  return sharedFolders
}

// ─── The frame ───────────────────────────────────────────────────────────────

/** True for what stands inside `DriveFrame`. */
const InsideFrame = createContext(false)

/** The frame around a page. Inside `DriveFrame` it is there already, and this is only the page. */
export function DriveLayout({ children }: { children: ReactNode }) {
  return useContext(InsideFrame) ? <>{children}</> : <Frame>{children}</Frame>
}

/** One frame around all pages of the drive: it stays while they change. */
export function DriveFrame() {
  return (
    <Frame>
      <InsideFrame.Provider value={true}>
        <Outlet />
      </InsideFrame.Provider>
    </Frame>
  )
}

function Frame({ children }: { children: ReactNode }) {
  const location = useLocation()
  const { user } = useAuth()
  const { showToast } = useToast()
  const { isUnlocked, isUnlockedFor, getMasterKey, getFileKeyForFile, cryptoReady } = useKeys()
  const sync = useSync()
  const { reconcileFromTree } = useSearchIndex()
  const { isFrozen } = useFrozen()
  const adminUrl = import.meta.env.VITE_ADMIN_URL ?? 'https://admin.beebeeb.io'
  const { usage, planDetails: contextPlanDetails, pinnedFolderIds, changePins, isOffline, accountStateLabel } = useDriveData()
  const askAgain = useAskAgain(location.pathname)
  const sharedFolders = useSharedFolders(isUnlocked, getMasterKey, askAgain)
  const regions = useRegionChoices(user?.user_id)
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const sidebarTrapRef = useFocusTrap<HTMLElement>(sidebarOpen)
  const [quickAccessDragOver, setQuickAccessDragOver] = useState(false)
  // Admin status comes from /me's `role` field — never probe /admin/stats
  // from the user-app origin: CORS rejects it (admin routes are restricted to
  // the admin origin) and the rejection cascades into a "flaky connection"
  // banner + spurious session-expired logouts.
  const isAdmin = user?.role === 'admin' || user?.role === 'superadmin'
  const recentUploadCount = useRecentUploadBadge(location.pathname)
  const { notifications, unreadCount, markRead, markAllRead, refresh: refreshNotifications } = useNotifications(user?.user_id)
  useEffect(() => {
    if (askAgain > 0) void refreshNotifications()
  }, [askAgain, refreshNotifications])

  // Close sidebar on navigation (mobile)
  useEffect(() => {
    setSidebarOpen(false)
  }, [location.pathname])

  function handleSidebarLinkClick(e: ReactMouseEvent<HTMLElement>) {
    const target = e.target as HTMLElement
    const link = target.closest('a[href]')
    const button = target.closest('button')
    // A button inside a link does its own work and opens no page.
    if (link && !(button && link.contains(button))) setSidebarOpen(false)
  }

  // Full-vault search backfill (task 0840). The on-upload indexFile path only
  // ever indexes files created in THIS web client, so files from desktop/CLI/
  // mobile — or in folders never browsed here — were unsearchable. Reconcile the
  // encrypted index against the complete sync snapshot whenever the tree settles
  // (debounced past the initial op burst). Lives in the layout so it runs on
  // every authenticated file surface (drive, /search, trash), not just the drive
  // page. reconcileFromTree adds missing nodes, prunes dead ones, and emits
  // `beebeeb:search-index-updated` so open search surfaces reload.
  //
  // Task 1700: reconcileFromTree now diffs names against a ciphertext-keyed
  // cache and single-flights passes, so an unchanged pass performs zero
  // upserts and zero shard PUTs — this 1.5 s debounce may keep firing under a
  // foreign op storm without re-encrypting the whole index every window.
  const backfillTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    if (!isUnlocked || !cryptoReady || !sync.treeComplete) return
    if (backfillTimerRef.current) clearTimeout(backfillTimerRef.current)
    backfillTimerRef.current = setTimeout(() => {
      const resolveName: NodeNamesResolver = async (nodes) => {
        const read = await readNames(nodes, getFileKeyForFile)
        return new Map([...read].map(([id, { name }]) => [id, name]))
      }
      void reconcileFromTree(sync.allNodes(), resolveName)
    }, 1500)
    return () => { if (backfillTimerRef.current) clearTimeout(backfillTimerRef.current) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isUnlocked, cryptoReady, sync.treeComplete, sync.treeVersion, reconcileFromTree])

  // Files from older apps get their day in their sealed record. What runs lives outside React: a second call for the
  // same account does nothing.
  const userId = user?.user_id
  useEffect(() => {
    if (!userId || !isUnlocked || !cryptoReady || !sync.treeComplete) return
    startPhotoDatesMove(userId, {
      getNode: sync.getNode,
      keyFor: (row) => getFileKeyForFile(row, { expectedUserId: userId }),
      stillOpen: () => isUnlockedFor(userId),
    })
  }, [userId, isUnlocked, cryptoReady, sync.treeComplete, sync.getNode, getFileKeyForFile, isUnlockedFor])

  function handleQuickAccessDragOver(e: DragEvent<HTMLDivElement>) {
    if (e.dataTransfer.types.includes('application/beebeeb-folder')) {
      e.preventDefault()
      e.dataTransfer.dropEffect = 'move'
      setQuickAccessDragOver(true)
    }
  }

  function handleQuickAccessDragLeave(e: DragEvent<HTMLDivElement>) {
    const related = e.relatedTarget as Node | null
    if (related && (e.currentTarget as HTMLElement).contains(related)) return
    setQuickAccessDragOver(false)
  }

  async function savePins(change: (ids: string[]) => string[]) {
    if (!(await changePins(change))) {
      showToast({ icon: 'x', title: 'Could not change the pinned folders', description: 'Check your connection and try again.', danger: true })
    }
    window.dispatchEvent(new Event('beebeeb:pins-changed'))
  }

  async function handleQuickAccessDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault()
    setQuickAccessDragOver(false)
    const folderId = e.dataTransfer.getData('application/beebeeb-folder')
    if (!folderId) return
    if (!pinnedFolderIds.includes(folderId)) {
      await savePins((ids) => (ids.includes(folderId) ? ids : [...ids, folderId]))
    }
  }

  async function togglePin(folderId: string) {
    const pin = !pinnedFolderIds.includes(folderId)
    await savePins((ids) => (!pin ? ids.filter((id) => id !== folderId) : ids.includes(folderId) ? ids : [...ids, folderId]))
  }

  // Folders this account shared earlier are made ready in the background. A run
  // that fails is done again the next time the vault opens, so nothing is shown.
  useEffect(() => {
    if (!isUnlocked) return
    makeSentFoldersReady(() => getMasterKey()).catch(() => {})
  }, [isUnlocked, getMasterKey])

  // Derive storage display values from the context's usage object.
  // The context already merges billing-endpoint overrides when available.
  const storageLimit = usage?.plan_limit_bytes ?? contextPlanDetails.plan?.storage_bytes ?? 5_368_709_120
  const resolvedUsedBytes  = usage?.used_bytes  ?? 0
  const resolvedQuotaBytes = storageLimit
  const planName = usage?.plan_name ?? contextPlanDetails.plan?.name ?? 'Free'
  // Task 1037: the server's internal no-plan slug is "none" (needs_plan /
  // lapsed) — never render it as "none plan".
  // Task 1816: an allowance account has no plan but a working vault; say what
  // the meter measures instead of "No plan".
  const planLabel =
    accountStateLabel === 'allowance'
      ? 'Allowance'
      : accountStateLabel === 'trialing_no_card'
        ? 'Trial'
        : planName === 'none'
          ? 'No plan'
          : `${planName} plan`

  return (
    <div className="h-screen flex overflow-hidden bg-paper">
      <a href="#main-content" className="skip-to-content">
        Skip to main content
      </a>

      {/* Mobile sidebar backdrop */}
      {sidebarOpen && (
        <div
          className="fixed inset-0 z-40 bg-black/30 md:hidden"
          onClick={() => setSidebarOpen(false)}
          aria-hidden="true"
        />
      )}

      <aside
        ref={sidebarTrapRef}
        onClickCapture={handleSidebarLinkClick}
        className={`fixed inset-y-0 left-0 z-50 w-[220px] border-r border-line bg-paper-2 flex flex-col transition-transform duration-200 md:static md:translate-x-0 md:shrink-0 ${
          sidebarOpen ? 'translate-x-0' : '-translate-x-full'
        }`}
        aria-label="Sidebar"
      >
        <div className="px-4 pt-4 pb-3 flex items-center justify-between">
          <BBLogo size={14} />
          <button
            onClick={() => setSidebarOpen(false)}
            className="md:hidden p-1 text-ink-3 hover:text-ink transition-colors cursor-pointer"
            aria-label="Close sidebar"
          >
            <Icon name="x" size={16} />
          </button>
        </div>

        <VaultSwitcher />

        <nav aria-label="Main navigation" className="px-3 py-1.5">
          {navItems.map((item) => {
            const isActive = location.pathname === item.path
            return (
              <Link
                key={item.path}
                to={item.path}
                style={{ paddingTop: 'var(--sidebar-item-py, 7px)', paddingBottom: 'var(--sidebar-item-py, 7px)' }}
                className={`w-full flex items-center gap-2.5 px-2 rounded-md text-[13px] transition-colors ${
                  isActive
                    ? 'bg-paper-3 font-semibold text-ink'
                    : 'text-ink-2 hover:bg-paper-3/50'
                }`}
                {...(item.path === '/shared' ? { 'data-tour': 'share' } : {})}
              >
                <Icon name={item.icon} size={13} className="shrink-0" />
                <span className="flex-1">{item.label}</span>
                {item.label === 'Recent' && recentUploadCount > 0 && (
                  <span className="ml-auto flex h-4 min-w-4 items-center justify-center rounded-full bg-amber px-1 text-[10px] font-semibold text-on-amber">
                    {recentUploadCount > 99 ? '99+' : recentUploadCount}
                  </span>
                )}
              </Link>
            )
          })}
        </nav>

        <div
          onDragOver={handleQuickAccessDragOver}
          onDragLeave={handleQuickAccessDragLeave}
          onDrop={handleQuickAccessDrop}
          className={quickAccessDragOver ? 'ring-1 ring-amber/40 rounded-md bg-amber-bg/20 mx-1' : ''}
        >
          <QuickAccess sharedFolders={sharedFolders} />
          {quickAccessDragOver && (
            <div className="px-4 pb-2 text-[11px] text-amber-deep text-center">
              Drop to pin
            </div>
          )}
        </div>

        {sharedFolders.length > 0 && (
          <>
            <div className="mx-4 my-2.5 h-px bg-line" />
            <div className="px-4 py-1">
              <div className="text-[10px] font-medium uppercase tracking-wider text-ink-3 mb-1">
                Pinned shares
              </div>
            </div>
            <nav aria-label="Shared folders" className="px-3 pb-1.5 overflow-y-auto max-h-[200px]">
              {sharedFolders.map((folder) => {
                const isActive = location.pathname === `/shared-folder/${folder.file_id}`
                return (
                  <Link
                    key={folder.id}
                    to={`/shared-folder/${folder.file_id}?invite=${folder.id}`}
                    style={{ paddingTop: 'var(--sidebar-item-py, 7px)', paddingBottom: 'var(--sidebar-item-py, 7px)' }}
                    className={`group w-full flex items-center gap-2.5 px-2 rounded-md text-[13px] transition-colors ${
                      isActive
                        ? 'bg-paper-3 font-semibold text-ink'
                        : 'text-ink-2 hover:bg-paper-3/50'
                    }`}
                  >
                    <div className="relative shrink-0">
                      <Icon name="folder" size={13} className="text-amber-deep" />
                    </div>
                    <span className="flex-1 truncate">{folder.decryptedName}</span>
                    <button
                      onClick={(e) => { e.preventDefault(); e.stopPropagation(); togglePin(folder.file_id) }}
                      className={`shrink-0 transition-opacity focus-visible:opacity-100 [@media(hover:none)]:opacity-100 ${pinnedFolderIds.includes(folder.file_id) ? 'opacity-100 text-amber-deep' : 'opacity-0 group-hover:opacity-100 text-ink-3 hover:text-ink'}`}
                      title={pinnedFolderIds.includes(folder.file_id) ? 'Unpin from sidebar' : 'Pin to sidebar'}
                      aria-label={pinnedFolderIds.includes(folder.file_id) ? 'Unpin from sidebar' : 'Pin to sidebar'}
                    >
                      <Icon name="star" size={11} />
                    </button>
                  </Link>
                )
              })}
            </nav>
          </>
        )}

        <div className="mx-4 my-2.5 h-px bg-line" />

        <SidebarStorageFooter
          usedBytes={resolvedUsedBytes}
          quotaBytes={resolvedQuotaBytes}
          planLabel={planLabel}
          regionLabel={sidebarRegionLabel(regions.preferred, regions.choices)}
        />

        {isAdmin && (
          <div className="px-3 pt-2">
            <a
              href={adminUrl}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(e) => {
                // The bare href would open admin's /login unauthenticated (the
                // standalone OPAQUE page). Instead: open the admin tab
                // synchronously inside the click gesture (so it isn't
                // popup-blocked), then point it at the handoff redeem once the
                // 60s single-use OTP is minted — so the admin lands signed-in.
                e.preventDefault()
                const adminTab = window.open('about:blank', '_blank')
                if (adminTab) adminTab.opener = null
                void (async () => {
                  try {
                    const handoff = await requestAdminHandoff()
                    const dest = `${adminUrl}/auth/handoff?token=${encodeURIComponent(handoff.token)}`
                    if (adminTab) adminTab.location.replace(dest)
                    else window.location.href = dest
                  } catch {
                    // Fall back to a plain navigation — admin's own login
                    // page handles unauthenticated visitors.
                    if (adminTab) adminTab.location.replace(adminUrl)
                    else window.location.href = adminUrl
                  }
                })()
              }}
              className="w-full flex items-center gap-2.5 px-2 py-[7px] rounded-md text-[13px] transition-colors text-ink-2 hover:bg-paper-3/50 cursor-pointer"
            >
              <Icon name="shield" size={13} className="shrink-0" />
              <span className="flex-1 text-left">Admin</span>
              <Icon name="link" size={11} className="text-ink-4 shrink-0" />
            </a>
          </div>
        )}

        <PwaInstallBanner />
        <UserCard />
      </aside>

      <main id="main-content" className="relative flex-1 flex flex-col min-w-0 min-h-0 overflow-hidden" style={{ fontSize: 'var(--display-font-size, 15px)' }}>
        {/* Mobile header with hamburger */}
        <div className="md:hidden flex items-center gap-3 px-4 py-2.5 border-b border-line bg-paper-2">
          <button
            onClick={() => setSidebarOpen(true)}
            className="p-1 text-ink-2 hover:text-ink transition-colors cursor-pointer"
            aria-label="Open sidebar"
          >
            <Icon name="menu" size={18} />
          </button>
          <BBLogo size={12} />
          <div className="ml-auto">
            <NotificationInbox
              notifications={notifications}
              unreadCount={unreadCount}
              onMarkRead={markRead}
              onMarkAllRead={markAllRead}
            />
          </div>
        </div>

        {/* Desktop notification bar — bell in top-right, hidden on mobile */}
        <div className="hidden md:flex items-center justify-end px-5 py-1.5 border-b border-line bg-paper">
          <NotificationInbox
            notifications={notifications}
            unreadCount={unreadCount}
            onMarkRead={markRead}
            onMarkAllRead={markAllRead}
          />
        </div>
        {isOffline && (
          <div
            className="bg-amber/10 border-b border-amber/20 px-4 py-1.5 flex items-center justify-center gap-2 text-[12px] text-ink-2"
            role="status"
            aria-live="polite"
          >
            <Icon name="cloud" size={12} className="text-amber-deep shrink-0" />
            <span>Offline mode — showing cached data</span>
          </div>
        )}
        <IosAppBanner />
        {/* Asks for itself when it is made; what it knows it shows at once. */}
        <AnnouncementBanner key={askAgain} />
        <EmailVerifyBanner />
        {/* Task 1918 round 4: a pending "erase all files" request, with Cancel. */}
        <EraseRequestBanner />
        <TrialBanner />
        <TrialEndedAllowanceNotice />
        {isFrozen && (
          <div className="bg-amber/10 border-b border-amber/20 px-4 py-2.5 text-center text-[13px] text-ink-2">
            Your account is frozen. You can view and download files but cannot upload, delete, or share.{' '}
            <Link to="/settings/privacy" className="text-amber-deep hover:underline font-medium">
              Unfreeze in Settings
            </Link>
          </div>
        )}
        {usage && accountStateLabel !== 'trial_ended' && (
          <QuotaWarning
            usedBytes={usage.used_bytes}
            limitBytes={usage.plan_limit_bytes}
            planSlug={contextPlanDetails.subscription?.plan}
            subscription={contextPlanDetails.subscription}
          />
        )}
        {children}
      </main>
    </div>
  )
}
