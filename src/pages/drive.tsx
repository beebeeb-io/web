// The /drive route: composes the drive hooks and views into the file browser.
import {useState, useEffect, useLayoutEffect, useCallback, useRef} from 'react'
import {useLocation, useNavigate} from 'react-router-dom'

import {DriveLayout} from '../components/drive-layout'







import {useBrowseFiles, useBrowseFolders} from '../components/upload-zone'



import {DriveTopBar} from './drive/drive-top-bar'
import {DriveBanners, type FolderSuggestion} from './drive/drive-banners'
import {DriveFileList} from './drive/drive-file-list'
import {DriveCreationOverlays} from './drive/drive-creation-overlays'
import {DriveFileOverlays} from './drive/drive-file-overlays'
import {DriveGuideOverlays} from './drive/drive-guide-overlays'
import {attemptsOf, useDriveUploads} from './drive/use-drive-uploads'
import {useDriveUploadsState} from './drive/drive-uploads-context'
import {FirstFiles, firstFilesPending} from '../components/onboarding/first-files'
import {StartCard, sendLineVisible} from '../components/onboarding/start-card'
import {DoneUploadCard} from '../components/upload-progress-card'
import type {UploadItem} from '../components/upload-progress'
import {fileStorageCountry} from '../lib/storage-regions'
import {WELCOME_FILE_NAME} from '../lib/welcome-file'
import {useDriveCommands} from './drive/use-drive-commands'
import {useDriveActions} from './drive/use-drive-actions'
import {useDriveFiles} from './drive/use-drive-files'
import {ShareDialog} from '../components/share-dialog'
import {useClosedForOthers} from '../lib/closed-for-others'

import { BACKUPS_READ_ONLY, BACKUPS_ROOT_REFUSAL, BACKUPS_STEP_UP, backupsDepth, isProtectedBackupsRoot } from '../lib/backups-root'
import { ConfirmPasswordModal } from '../components/confirm-password-modal'
import {getNewDocumentType, type NewDocumentType} from '../lib/new-document'

import {FEATURE_OFFICE_EDITOR} from '../lib/flags'






import {useFilePreview} from '../hooks/use-file-preview'
import {useOnboarding} from '../lib/onboarding-context'
import {sameAccount} from '../lib/account-known'
import {getPreference, setPreference} from '../lib/api'


import {useDriveData} from '../lib/drive-data-context'
import {useToast} from '../components/toast'
import {useWsEvent} from '../lib/ws-context'
import {useSelfHealRefetch} from '../hooks/use-self-heal-refetch'
import {useSync} from '../lib/sync-context'
import {useKeys} from '../lib/key-context'
import {noteDriveUrlFolder} from '../lib/drive-anchors'
import {useKeyboardShortcuts} from '../hooks/use-keyboard-shortcuts'
import {useFrozen} from '../hooks/use-frozen'
import {useAuth} from '../lib/auth-context'
import {getFile, getPendingApprovals, getSentInvites, type DriveFile, type MyShare, type StorageUsage, type SyncNode} from '../lib/api'


import {usePlanBlock} from '../hooks/use-plan-block'
import type {FileActivityEntry} from '../components/file-details-panel'


import {siblingLowercaseNames} from '../lib/name-collision'
import {shouldShowUpgradeNudge} from '../components/upgrade-nudge-modal'





import {getActiveUploads, removeUploadState, type UploadState} from '../lib/upload-resume'
import {runningUploads} from '../lib/running-uploads'
import {cachedName} from '../lib/name-cache'
import {readNames} from '../lib/read-names'
import {incomingInviteAbove} from '../lib/shared-parent-context'



import {useSearchIndex} from '../hooks/use-search-index'







const FOLDER_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

/** The folder the address names, when it gives a folder id; else null. */
function folderInUrl(search: string): string | null {
  const folder = new URLSearchParams(search).get('folder')
  return folder && FOLDER_ID.test(folder) ? folder : null
}

// ─── Drive component ────────────────────────────────
// Folders are always grouped before files; the chosen key only orders
// within each group. localStorage key: 'bb_drive_sort'.

export function Drive() {
  const { isFrozen } = useFrozen()
  const { user } = useAuth()
  const keys = useKeys()
  const { isUnlocked, cryptoError } = keys
  const driveData = useDriveData()
  const { usage: driveUsage, planDetails: drivePlanDetails, incomingCount: driveIncomingCount, setOffline: setDriveOffline, accountDocument: driveAccountDocument } = driveData
  const search = useSearchIndex()
  const { unindexFiles } = search
  const sync = useSync()
  const { refresh: refreshOnboarding } = useOnboarding()
  const { previewFile, openPreview, closePreview } = useFilePreview()
  const location = useLocation()
  const navigate = useNavigate()
  const [files, setFiles] = useState<DriveFile[]>([])
  const [loading, setLoading] = useState(true)
  // The path of a folder out of what this tab already has: the tree's folders and
  // the names it opened. Null when a part is missing, or the vault is locked.
  const { getNode } = sync
  const knownTrail = useCallback((folderId: string | null) => {
    const trail: { id: string | null; name: string }[] = []
    let id = folderId
    for (let depth = 0; depth < 50 && id; depth++) {
      const node = getNode(id)
      const name = node && cachedName(node.id, node.name_encrypted)?.name
      if (!node || !name) return null
      trail.unshift({ id, name })
      id = node.parent_id ?? null
    }
    return [{ id: null, name: 'All files' }, ...trail]
  }, [getNode])
  const keysRef = useRef(keys)
  useEffect(() => { keysRef.current = keys }, [keys])
  const urlFolder = folderInUrl(location.search)
  const [breadcrumbs, setBreadcrumbs] = useState<{ id: string | null; name: string }[]>(
    // Coming back to a folder starts in that folder, not in the root, and its
    // own list is the first one asked.
    () => {
      if (!urlFolder) return [{ id: null, name: 'All files' }]
      return knownTrail(urlFolder) ?? [{ id: null, name: 'All files' }, { id: urlFolder, name: '' }]
    },
  )
  // True when the trail in the address bar is whole, out of the tree or a read.
  const trailWholeRef = useRef(!urlFolder || knownTrail(urlFolder) !== null)
  const [folderDialogOpen, setFolderDialogOpen] = useState(false)
  // "+ New" document (task 1582): the type whose name prompt is open, and the
  // id of a just-created text file whose preview should open in edit mode.
  const [newDocType, setNewDocType] = useState<NewDocumentType | null>(null)
  const [previewEditFileId, setPreviewEditFileId] = useState<string | null>(null)
  // Office types need the editor to be reachable: the build flag, the one
  // gate for the office editor (office-labs.ts; the Labs opt-in was dropped,
  // task 1567) — the same gate as the preview's Edit button and the route.
  const officeAvailable = FEATURE_OFFICE_EDITOR
  const {
    uploads, setUploads, uploadAbortRef, uploadFilesRef, quotaLedgerRef,
    pendingConflict, setPendingConflict, dedupWarnings, setDedupWarnings, checking, setChecking, onScreenRef,
  } = useDriveUploadsState()
  const [syncedAt, setSyncedAt] = useState(() => Date.now())
  const [selectedFileId, setSelectedFileId] = useState<string | null>(null)
  // Rows in the order they are drawn, for the preview arrows.
  const [ordered, setOrdered] = useState<DriveFile[] | null>(null)
  // A file to bring into view: opened from Search or the palette.
  const [revealId, setRevealId] = useState<string | null>(null)
  const [shareFileId, setShareFileId] = useState<string | null>(null)
  // Bundle share (task 0417): the ordered set of file ids selected for a single
  // "Share with Beebeeb" link. Non-empty (length > 1) ⇒ the ShareDialog opens
  // in bundle mode over these files instead of a single-file share.
  const [bundleFileIds, setBundleFileIds] = useState<string[]>([])
  // File whose Manage-shares modal is currently open.
  const [manageSharesFileId, setManageSharesFileId] = useState<string | null>(null)
  // Active shares owned by the current user, used to flag rows in the file
  // list and seed the ShareInfoModal so it doesn't have to refetch from
  // scratch every time it opens.
  const [myShares, setMyShares] = useState<MyShare[]>([])
  const [moveFileId, setMoveFileId] = useState<string | null>(null)
  const [renameFileId, setRenameFileId] = useState<string | null>(null)
  const [versionFileId, setVersionFileId] = useState<string | null>(null)
  // Pending trash of the Backups root, awaiting the extra confirmation (0838).
  const [backupsDeleteRequest, setBackupsDeleteRequest] = useState<
    { kind: 'single'; file: DriveFile } | { kind: 'bulk'; ids: string[] } | null
  >(null)
  const [trustFileId, setTrustFileId] = useState<string | null>(null)
  // Ids of files that finished uploading in this visit, refreshed by the file list.
  const [recentlyUploaded, setRecentlyUploaded] = useState<Set<string>>(new Set())
  // The first-files card stands until dismissed; the Get started card waits for it.
  const [firstFilesOpen, setFirstFilesOpen] = useState(() => firstFilesPending(user?.user_id))
  const [tourCompleted, setTourCompleted] = useState<Set<string>>(new Set())
  // The newest set, for callbacks that were made in an earlier render.
  const tourCompletedRef = useRef<Set<string>>(new Set())
  // The persisted `welcome_tour.seen` value as the card reads it: true (closed
  // for good), false (reopened from Settings), undefined (never saw a guide).
  const [tourSeen, setTourSeen] = useState<boolean | undefined>(undefined)
  // False until the first read returns: the card waits, so who closed the old
  // board never sees it even for one frame.
  const [tourPrefLoaded, setTourPrefLoaded] = useState(false)
  // The same value mirrored for the writes below; undefined (never saw a guide) is never written as false.
  const tourSeenRef = useRef<boolean | undefined>(undefined)
  // Whether the first read of `welcome_tour` has come back. Until it has,
  // tourSeenRef/tourCompleted are defaults, not the person's real state:
  // writing them would persist `seen:false` over a closed card and drop every
  // earlier finished step. Signals that land in that window are parked in
  // pendingTourStepsRef and merged into the real preference once it arrives.
  const tourPrefLoadedRef = useRef(false)
  const pendingTourStepsRef = useRef<Set<string>>(new Set())

  // Mark a step done from a REAL signal only (a file that finished uploading,
  // a link or invite that was made, an app on the list of devices). Writes
  // the persisted `seen` value back UNCHANGED (tourSeenRef, above) — only
  // closing the card persists `seen: true`.
  //
  // The next `tourCompleted` set is computed here, outside the setState
  // updater, and written once — StrictMode double-invokes updater functions.
  const markTourStepDone = useCallback((id: string) => {
    if (!tourPrefLoadedRef.current) {
      if (pendingTourStepsRef.current.has(id)) return
      pendingTourStepsRef.current.add(id)
      setTourCompleted((prev) => (prev.has(id) ? prev : new Set(prev).add(id)))
      return
    }
    if (tourCompletedRef.current.has(id)) return
    const next = new Set(tourCompletedRef.current)
    next.add(id)
    tourCompletedRef.current = next
    setTourCompleted(next)
    setPreference('welcome_tour', {
      seen: tourSeenRef.current,
      completed: [...next],
    }).catch(() => {})
  }, [])

  // Single files, whole folders and created documents all send this event once they have arrived.
  useEffect(() => {
    const onArrived = () => markTourStepDone('upload')
    window.addEventListener('beebeeb:file-uploaded', onArrived)
    return () => window.removeEventListener('beebeeb:file-uploaded', onArrived)
  }, [markTourStepDone])

  // Finished uploads seen in this visit: the first one leaves the card whose send line asks for the first link while exactly
  // one file was uploaded.
  const prevUploadsRef = useRef<UploadItem[]>([])
  const departedUploadsRef = useRef<{ item: UploadItem; at: number }[]>([])
  const recentSeenRef = useRef<Set<string>>(new Set())
  const [finishedUploads, setFinishedUploads] = useState<{ fileId: string; item: UploadItem | null }[]>([])
  const [doneCardClosed, setDoneCardClosed] = useState(false)
  useEffect(() => {
    const prev = prevUploadsRef.current
    if (prev !== uploads) {
      const nextIds = new Set(uploads.map((u) => u.id))
      for (const item of prev) {
        if (!nextIds.has(item.id) && item.stage !== 'Error') {
          departedUploadsRef.current.push({ item, at: Date.now() })
        }
      }
      prevUploadsRef.current = uploads
    }
    const fresh: string[] = []
    for (const id of recentlyUploaded) {
      if (!recentSeenRef.current.has(id)) {
        recentSeenRef.current.add(id)
        fresh.push(id)
      }
    }
    if (fresh.length === 0) return
    const now = Date.now()
    const arrivals = fresh.map((fileId) => {
      departedUploadsRef.current = departedUploadsRef.current.filter((d) => now - d.at < 5_000)
      const match = departedUploadsRef.current.pop()
      return { fileId, item: match?.item ?? null }
    })
    setFinishedUploads((prev) => [...prev, ...arrivals])
  }, [uploads, recentlyUploaded])

  // A first invite sent in an earlier visit is a real invite too.
  const sentInvitesChecked = useRef(false)
  useEffect(() => {
    if (sentInvitesChecked.current) return
    sentInvitesChecked.current = true
    const mine = sameAccount()
    getSentInvites()
      .then((list) => {
        if (!mine()) return
        const sent = Array.isArray(list) ? list : ((list as { invites?: unknown[] } | null)?.invites ?? [])
        if (sent.length > 0) markTourStepDone('share')
      })
      .catch(() => {})
  }, [markTourStepDone])
  const [pausedUploads, setPausedUploads] = useState<UploadState[]>([])
  const [uploadMenuOpen, setUploadMenuOpen] = useState(false)

  // ─── Offline cache state ─────────────────────────────
  // The "is the drive serving cached data right now?" flag lives in
  // DriveDataContext (isOffline / setOffline). The DriveLayout reads it to
  // render the offline banner so the indicator is consistent across routes.
  //
  // Inline banner for a failed initial list load when no cache is available.
  // Surfaced beside the file grid with a Try again button so the user is not
  // stranded on an empty page after a flaky load.
  const [loadError, setLoadError] = useState<string | null>(null)

  // ─── Pending shares state ────────────────────────────
  // incomingInviteCount comes from DriveDataContext (deduplicated).
  const incomingInviteCount = driveIncomingCount
  const [pendingApprovalCount, setPendingApprovalCount] = useState(0)
  const [bulkZipProgress, setBulkZipProgress] = useState<{ done: number; total: number } | null>(null)
  const [pendingSharesDismissed, setPendingSharesDismissed] = useState(false)

  // ─── Bulk move state ─────────────────────────────────
  const [bulkMoveIds, setBulkMoveIds] = useState<string[]>([])
  const [bulkMoveOpen, setBulkMoveOpen] = useState(false)

  // ─── Micro-interaction state ───────────────────────
  const [trashingIds, setTrashingIds] = useState<Set<string>>(new Set())
  const [starPulseId, setStarPulseId] = useState<string | null>(null)

  // ─── Folder viewer counts (presence) ─────────────────
  // Maps folderId → { count, emails } for shared folders visible in the current view.
  const [folderViewerCounts, setFolderViewerCounts] = useState<
    Record<string, { count: number; emails: string[] }>
  >({})

  // ─── External selection + decrypted names (for keyboard shortcuts + dialogs) ─
  const [externalSelectedIds, setExternalSelectedIds] = useState<Set<string>>(new Set())
  const [externalDecryptedNames, setExternalDecryptedNames] = useState<Record<string, string | null>>({})
  // Tracked via ref so fetchFiles/refreshFromSync can read the current map
  // when persisting to the offline cache without listing the names in their
  // dep arrays (which would re-run them on every decrypted name update).
  const externalDecryptedNamesRef = useRef(externalDecryptedNames)
  useEffect(() => {
    externalDecryptedNamesRef.current = externalDecryptedNames
  }, [externalDecryptedNames])

  // ─── Smart folder suggestion state ───────────────────
  const DISMISSED_SUGGESTIONS_KEY = 'bb_dismissed_folder_suggestions'

  function getDismissedSuggestions(): Set<string> {
    try {
      const raw = localStorage.getItem(DISMISSED_SUGGESTIONS_KEY)
      if (!raw) return new Set()
      const parsed = JSON.parse(raw)
      return Array.isArray(parsed) ? new Set(parsed as string[]) : new Set()
    } catch {
      return new Set()
    }
  }

  function dismissSuggestion(key: string) {
    try {
      const current = getDismissedSuggestions()
      current.add(key)
      localStorage.setItem(DISMISSED_SUGGESTIONS_KEY, JSON.stringify([...current]))
    } catch { /* quota */ }
  }

  const [folderSuggestion, setFolderSuggestion] = useState<FolderSuggestion | null>(null)
  const [suggestionCreating, setSuggestionCreating] = useState(false)

  // ─── Shortcuts cheatsheet ────────────────────────────
  const [showShortcuts, setShowShortcuts] = useState(false)

  // ─── Storage quota state (from shared DriveDataContext) ──────────────────
  const storageUsage: StorageUsage | null = driveUsage
  const [showUpgradeNudge, setShowUpgradeNudge] = useState(false)

  // ─── File activity feed (for FileDetailsPanel right rail) ────────────────
  const [fileActivity, setFileActivity] = useState<FileActivityEntry[]>([])

  const currentParentId = breadcrumbs[breadcrumbs.length - 1]?.id ?? undefined
  const selectedFile = files.find((f) => f.id === selectedFileId) ?? null

  const {
    syncReadyRef, syncTreeCompleteRef, currentParentIdRef, wsRefetchTimer,
    rowsFromTree, refreshFromSync, fetchFiles, fetchFilesRef, fetchMyShares, listedFolder, takeOut,
  } = useDriveFiles({
    isUnlocked,
    sync,
    pathname: location.pathname,
    currentParentId,
    files,
    setFiles,
    setLoading,
    setLoadError,
    setDriveOffline,
    setSyncedAt,
    setExternalDecryptedNames,
    externalDecryptedNamesRef,
    userId: user?.user_id ?? null,
    myShares,
    setMyShares,
    setFolderViewerCounts,
  })

  // A link that exists already is a real first link, wherever and whenever it was made.
  useEffect(() => {
    if (myShares.length > 0) markTourStepDone('share')
  }, [myShares, markTourStepDone])

  // The rows of another folder come in the same frame as its name in the path:
  // from the tree when it knows the folder, else an empty list that is loading.
  const openFolderId = currentParentId ?? null
  const [shownFolderId, setShownFolderId] = useState<string | null | undefined>(undefined)
  if (shownFolderId !== openFolderId) {
    setShownFolderId(openFolderId)
    const rows = rowsFromTree(currentParentId)
    setFiles(rows ?? [])
    setLoading(rows === null)
  }

  // ─── Smart folder suggestion analysis ─────────────────
  // Only active at root (no parent). Detect 5+ images or 5+ PDFs without
  // a corresponding folder. Show at most one suggestion at a time.
  useEffect(() => {
    if (currentParentId || loading || files.length === 0) {
      setFolderSuggestion(null)
      return
    }
    const dismissed = getDismissedSuggestions()
    const folderNames = files
      .filter((f) => f.is_folder)
      .map((f) => {
        const dec = externalDecryptedNames[f.id]
        return dec ? dec.toLowerCase() : null
      })
      .filter(Boolean) as string[]

    const imageFiles = files.filter(
      (f) => !f.is_folder && (f.mime_type ?? '').startsWith('image/'),
    )
    const pdfFiles = files.filter(
      (f) => !f.is_folder && f.mime_type === 'application/pdf',
    )

    const hasPhotosFolder = folderNames.some((n) => n === 'photos')
    const hasDocumentsFolder = folderNames.some((n) => n === 'documents')

    if (imageFiles.length >= 5 && !hasPhotosFolder && !dismissed.has('images')) {
      setFolderSuggestion({ type: 'images', count: imageFiles.length })
    } else if (pdfFiles.length >= 5 && !hasDocumentsFolder && !dismissed.has('pdfs')) {
      setFolderSuggestion({ type: 'pdfs', count: pdfFiles.length })
    } else {
      setFolderSuggestion(null)
    }
  // externalDecryptedNames changes frequently; include it so folder names are resolved
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [files, loading, currentParentId, externalDecryptedNames])

  // Re-derive when the sync engine pushes an op affecting the visible folder.
  // Uses refreshFromSync (sync tree only, no API call) — fetchFiles is reserved
  // for navigation changes so SSE events don't hammer the server.
  // `treeComplete` is a dep so a snapshot-absence prune (which lands while
  // coverage is still false, and is then applied by refreshFromSync's
  // no-clobber guard) is re-derived once coverage completes. PR #130 review.
  useEffect(() => {
    if (!sync.ready) return
    refreshFromSync()
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sync.treeVersion, sync.ready, sync.treeComplete, refreshFromSync])

  // Command palette → "New …" from a page other than Drive (task 1582, PR
  // #117 review): the palette navigates here with the type in state.
  useEffect(() => {
    const id = (location.state as { newDocumentType?: NewDocumentType['id'] } | null)?.newDocumentType
    if (!id) return
    navigate(location.pathname + location.search, { replace: true, state: null })
    let t: NewDocumentType
    try {
      t = getNewDocumentType(id)
    } catch {
      return
    }
    if (t.editor === 'office' && !FEATURE_OFFICE_EDITOR) return
    setNewDocType(t)
  }, [location.state, navigate, location.pathname, location.search])

  // Deep-link into a folder when navigating from search results
  useEffect(() => {
    const state = location.state as {
      openFolderId?: string | null
      openFolderName?: string
      openFileId?: string | null
    } | null
    if (state?.openFolderId) {
      // Through the URL, so the path above it is rebuilt and the file is shown together with its folder.
      const found = state.openFileId ? `&highlight=${state.openFileId}` : ''
      navigate(`/?folder=${state.openFolderId}${found}`, { replace: true, state: null })
      return
    }
    if (state?.openFileId) {
      setSelectedFileId(state.openFileId)
      setRevealId(state.openFileId)
      navigate(location.pathname + location.search, { replace: true, state: null })
    }
  }, [location.state, navigate, location.pathname, location.search])

  // Deep-link via ?folder=<id> query param (used by the Quick Access sidebar
  // on the home route). Runs whenever the search string changes — the Quick
  // Access Link writes ?folder=<id>, this effect resolves the folder name and
  // sets breadcrumbs accordingly.
  const lastResolvedFolderRef = useRef<string | null>(breadcrumbs[breadcrumbs.length - 1].id)
  // Rows from getNode or getFile, and the key of a row that was read from the API.
  useLayoutEffect(() => {
    if (!isUnlocked) return
    const folderId = folderInUrl(location.search)
    // L15 (b)3: this effect renders what the URL says (a deep link, ?folder=, a
    // reload, Back/forward, the Quick Access jump). It NEVER anchors — it only
    // tells the trail where the URL is, so a navigation still in flight blocks
    // a publish until the user clicks again.
    noteDriveUrlFolder(folderId)

    // Palette/recent file results deep-link as ?folder=<parent>&highlight=<id>
    // (command-palette.tsx). Selecting the file opens the detail panel; for a
    // root file the parent is empty (?folder=&highlight=<id>), so apply this
    // regardless of whether folderId is set. The folder breadcrumb rebuild below
    // still runs as before.
    const params = new URLSearchParams(location.search)
    const highlightId = params.get('highlight')
    if (highlightId) {
      setSelectedFileId(highlightId)
      setRevealId(highlightId)
    }

    // Already in sync with this folder — covers optimistic in-app navigation
    // (handleFolderOpen / breadcrumb clicks set the ref before pushing the URL),
    // so we don't fight the optimistic breadcrumbs by rebuilding them.
    if (lastResolvedFolderRef.current === folderId && trailWholeRef.current) return

    if (!folderId) {
      // Navigated to the drive root (e.g. Back out of every folder).
      lastResolvedFolderRef.current = null
      trailWholeRef.current = true
      setBreadcrumbs([{ id: null, name: 'All files' }])
      return
    }

    // What the tree already knows shows at once, with its whole path.
    const known = knownTrail(folderId)
    if (known) {
      lastResolvedFolderRef.current = folderId
      trailWholeRef.current = true
      setBreadcrumbs(known)
      return
    }

    // Opening without the whole path: the folder itself opens at once and its
    // own list is asked, while the path above it is read behind.
    if (lastResolvedFolderRef.current !== folderId) {
      lastResolvedFolderRef.current = folderId
      setBreadcrumbs([{ id: null, name: 'All files' }, { id: folderId, name: '' }])
    }
    trailWholeRef.current = false

    let cancelled = false
    ;(async () => {
      // Rebuild the FULL breadcrumb trail by walking parent_id from the target
      // up to the root, so a pasted deep-link URL or a Back/forward jump restores
      // the complete path — not a flat [root, folder] pair (task 0839).
      const rows: (DriveFile | SyncNode)[] = []
      const ids: string[] = []
      let currentId: string | null = folderId
      const MAX_DEPTH = 50
      try {
        for (let depth = 0; depth < MAX_DEPTH && currentId; depth++) {
          const node = getNode(currentId)
          const row: DriveFile | SyncNode = node ?? await getFile(currentId)
          rows.push(row)
          ids.push(currentId)
          currentId = row.parent_id ?? null
        }
        if (cancelled) return
        const names = await readNames(rows, (row) => keysRef.current.getFileKeyForFile(row))
        if (cancelled) return
        const chain = ids.map((id, i) => {
          const name = names.get(id)?.name ?? cachedName(rows[i].id, rows[i].name_encrypted)?.name
          return { id, name: name || 'Folder' }
        }).reverse()
        setBreadcrumbs([{ id: null, name: 'All files' }, ...chain])
        trailWholeRef.current = true
        // Mark resolved ONLY after committing the breadcrumbs. Setting it earlier
        // is unsafe: if this run is cancelled (deps changed during crypto warm-up)
        // before the commit, the next run would see ref === folderId and skip the
        // rebuild, stranding the view at root.
        lastResolvedFolderRef.current = folderId
      } catch (err) {
        if (cancelled) return
        // Target folder deleted/unshared, or an ancestor is unreadable. Show the
        // part that was read, or the folder alone, so the view is still usable.
        // eslint-disable-next-line no-console
        console.error('[drive] Failed to resolve ?folder= deep link', err)
        const part = ids.map((id, i) => ({
          id,
          name: cachedName(rows[i].id, rows[i].name_encrypted)?.name || 'Folder',
        })).reverse()
        setBreadcrumbs([
          { id: null, name: 'All files' },
          ...(part.length > 0 ? part : [{ id: folderId, name: 'Folder' }]),
        ])
        trailWholeRef.current = true
        lastResolvedFolderRef.current = folderId
      }
    })()
    return () => { cancelled = true }
  }, [location.search, isUnlocked, getNode, knownTrail, sync.ready])

  useEffect(() => {
    const mine = sameAccount()
    getPreference<{ seen?: boolean; completed?: string[] }>('welcome_tour')
      .then((pref) => {
        if (!mine()) return
        const merged = new Set(pref?.completed ?? [])
        const pending = pendingTourStepsRef.current
        let hasNew = false
        pending.forEach((id) => {
          if (!merged.has(id)) {
            merged.add(id)
            hasNew = true
          }
        })
        pending.clear()
        // Unset stays unset: only Settings writes seen:false.
        const seen = pref?.seen === true ? true : pref?.seen === false ? false : undefined
        tourSeenRef.current = seen
        tourCompletedRef.current = merged
        setTourSeen(seen)
        tourPrefLoadedRef.current = true
        setTourPrefLoaded(true)
        setTourCompleted(merged)
        if (hasNew) setPreference('welcome_tour', { seen, completed: [...merged] }).catch(() => {})
      })
      // On a failed read we never learn the real state: no card is drawn, and nothing is written.
      .catch(() => {})
  }, [])

  // Check IndexedDB for this account's paused uploads
  useEffect(() => {
    let left = false
    setPausedUploads([])
    getActiveUploads(user?.user_id)
      .then(async (active) => {
        // What still runs, here or in another tab, is not paused; what failed has its card.
        const busy = await runningUploads()
        for (const upload of uploadFilesRef.current.values()) attemptsOf(upload).forEach((sent) => busy.add(sent.fileId))
        if (!left) setPausedUploads(active.filter((u) => !busy.has(u.fileId)))
      })
      .catch(() => {
        // IndexedDB unavailable — ignore
      })
    return () => { left = true }
  }, [uploadFilesRef, user?.user_id])

  // Show upgrade nudge once per session when approaching quota limit
  useEffect(() => {
    if (storageUsage && shouldShowUpgradeNudge(storageUsage.used_bytes, storageUsage.plan_limit_bytes)) {
      setShowUpgradeNudge(true)
    }
  }, [storageUsage])

  // Check for pending admin approvals on mount (incoming invites come from context)
  useEffect(() => {
    getPendingApprovals()
      .then((approvals) => setPendingApprovalCount(approvals.length))
      .catch(() => {})
  }, [])

  const { showToast } = useToast()
  // Task 1037 — needs_plan / lapsed accounts cannot upload (quota 0 by design):
  // a clear notice instead of the generic "Not enough storage" toast.
  const { blockUpload, handlePlanError } = usePlanBlock()

  // ─── Real-time WebSocket event handling ──────────

  // File list changes: refresh on create, upload, delete, trash, restore, move, rename
  // Task 1700: once tree coverage is complete, the tree already drives the
  // visible rows (refreshFromSync above). Only events touching the watched
  // folder need an API refetch; while coverage is incomplete every event
  // refetches. Both are coalesced, and a steady stream still refetches every
  // 5 s (task 2493: a bulk delete elsewhere is one event per row).
  useWsEvent(
    ['file.created', 'file.uploaded', 'file.deleted', 'file.trashed', 'file.restored', 'file.moved', 'file.renamed', 'version.restored'],
    useCallback((event) => {
      if (syncReadyRef.current && syncTreeCompleteRef.current) {
        const eventData = event.data as { id?: string } | undefined
        const nodeId = eventData?.id
        if (typeof nodeId === 'string') {
          const node = sync.getNode(nodeId)
          if (node && (node.parent_id ?? null) !== currentParentIdRef.current) {
            // A parent/deeper/unrelated folder changed — its tree update
            // already landed and must not redraw this list.
            return
          }
        }
        // The rows already come from the tree; the list is only a quiet check.
        wsRefetchTimer.schedule(2000, () => fetchFilesRef.current(), 30_000)
        return
      }
      wsRefetchTimer.schedule(500, () => fetchFilesRef.current(), 5_000)
    }, [sync, wsRefetchTimer]),
  )

  // Cross-client search-index pruning. The encrypted index is shared across a
  // user's clients, but `unindexFile` only ran on the client that performed the
  // delete (handleTrash / handleBulkTrash below) — so a file removed on client A
  // stayed in the index and surfaced as a stale hit in client B's search. When a
  // delete/trash event arrives for a file, prune it from the index too (the WS
  // event's `data` is `{ id }`). One event per row: a burst is pruned in one go,
  // because every prune writes the whole index.
  const removedRef = useRef<{ ids: Set<string>; timer: ReturnType<typeof setTimeout> | null }>({ ids: new Set(), timer: null })
  const pruneRemoved = useCallback(() => {
    const removed = removedRef.current
    if (removed.timer !== null) clearTimeout(removed.timer)
    removed.timer = null
    if (removed.ids.size === 0) return
    void unindexFiles([...removed.ids])
    removed.ids.clear()
  }, [unindexFiles])
  const pruneRemovedRef = useRef(pruneRemoved)
  useEffect(() => { pruneRemovedRef.current = pruneRemoved }, [pruneRemoved])
  useEffect(() => () => pruneRemovedRef.current(), [])
  useWsEvent(
    ['file.deleted', 'file.trashed'],
    useCallback((event) => {
      const data = event.data as { id?: string }
      if (!data.id) return
      removedRef.current.ids.add(data.id)
      removedRef.current.timer ??= setTimeout(() => pruneRemovedRef.current(), 350)
    }, []),
  )

  // Self-heal on realtime reconnect / tab refocus. The SSE sync engine has
  // gapless catch-up, but it isn't guaranteed live on every surface — a delete
  // performed on another client while this tab was disconnected/backgrounded
  // could otherwise leave a ghost row until manual navigation.
  useSelfHealRefetch(fetchFiles)

  // Star toggled on another device or by a collaborator — update in-place.
  //
  // Only while the sync engine is NOT ready. Once it is, the rows are derived
  // from the sync tree, and the tree's single realtime writer for stars is the
  // ordered `/sync/stream` connection (SyncClient.applyStarredFrame). The same
  // file.starred event also arrives here over the WebSocket, and the two
  // deliveries can be reordered against each other: a delayed older `true`
  // landing here after the newer `false` would re-star the row (PR #115
  // review). One ordered source per mode, never two.
  useWsEvent(
    ['file.starred'],
    useCallback((event) => {
      if (syncReadyRef.current) return
      // Server shape: `{ type: 'file.starred', data: { id, is_starred } }`
      // (event_bus.rs SyncEvent::FileStarred). This read `data.file_id`, which
      // the server never sends, so the handler was a silent no-op (task 1577).
      const data = event.data as { id?: string; is_starred?: boolean }
      if (typeof data.id === 'string' && typeof data.is_starred === 'boolean') {
        const id = data.id
        const isStarred = data.is_starred
        setFiles((prev) =>
          prev.map((f) =>
            f.id === id ? { ...f, is_starred: isStarred } : f,
          ),
        )
      }
    }, []),
  )

  // Share link opened — show toast
  useWsEvent(
    ['share.opened'],
    useCallback((event) => {
      const data = event.data as { open_count?: number }
      showToast({
        icon: 'share',
        title: 'Share link opened',
        description: `A file was viewed (${data.open_count ?? '?'} opens)`,
      })
    }, [showToast]),
  )

  const {
    browseResume,
    HiddenResumeInput,
    handleFilesSelected,
    handleFolderFilesSelected,
    handleRetryUpload,
    handleConflictReplace,
    handleConflictKeepBoth,
    handleConflictCancel,
    handleDedupAnswer,
    handleFileDownload,
  } = useDriveUploads({
    keys,
    search,
    driveData,
    files,
    setFiles,
    uploads,
    setUploads,
    pausedUploads,
    setPausedUploads,
    uploadAbortRef,
    uploadFilesRef,
    quotaLedgerRef,
    pendingConflict,
    setPendingConflict,
    setDedupWarnings,
    setChecking,
    onScreenRef,
    setRecentlyUploaded,
    // An upload can end after another folder was opened: refresh that one.
    fetchFiles: () => fetchFilesRef.current(),
    storageUsage,
    breadcrumbs,
    currentParentId,
    externalDecryptedNames,
    blockUpload,
    handlePlanError,
    refreshOnboarding,
  })


  // A folder that is not in this person's own tree may be somebody else's: that one opens on the shared
  // folder's own page, which seals what is added for its owner. Until that is known nothing is added here.
  const [ownFolderId, setOwnFolderId] = useState<string | null>(null)
  const openFolderIsOwn = !currentParentId || ownFolderId === currentParentId || sync.getNode(currentParentId) !== undefined
  const checkOpenFolder = useCallback(() => {
    if (!currentParentId) return
    incomingInviteAbove(currentParentId).then((invite) => {
      if (currentParentIdRef.current !== currentParentId) return
      if (invite) {
        const inside = invite.file_id === currentParentId ? '' : `&folder=${currentParentId}`
        navigate(`/shared-folder/${invite.file_id}?invite=${invite.id}${inside}`, { replace: true })
      }
      else setOwnFolderId(currentParentId)
    }).catch(() => {})
  }, [currentParentId, currentParentIdRef, navigate])
  useEffect(() => {
    if (!openFolderIsOwn) checkOpenFolder()
  }, [openFolderIsOwn, checkOpenFolder])

  // What the others can't open yet in the open folder, and the Share window of the shared folder it is in.
  const { closed: closedForOthers, recount: recountClosed, dismiss: dismissClosed } = useClosedForOthers(
    isUnlocked && openFolderIsOwn && location.pathname !== '/trash' ? currentParentId ?? null : null,
    files,
    loading,
  )
  const [shareRoot, setShareRoot] = useState<{ id: string; name: string } | null>(null)

  // LD-0113: nothing new is created under the Backups root (core's app rule: read-only).
  const refuseCreateHere = useCallback((): boolean => {
    if (!openFolderIsOwn) {
      checkOpenFolder()
      showToast({ icon: 'lock', title: 'Nothing was added', description: "We couldn't check yet whether this folder is yours. Try again in a moment.", danger: true })
      return true
    }
    if ((backupsDepth(currentParentId ?? null, sync.getNode) ?? -1) < 0) return false
    showToast({ icon: 'lock', title: 'Backups are read-only', description: BACKUPS_READ_ONLY, danger: true })
    return true
  }, [currentParentId, sync, showToast, openFolderIsOwn, checkOpenFolder])
  const openNewDocument = useCallback((type: NewDocumentType | null) => {
    if (!type || !refuseCreateHere()) setNewDocType(type)
  }, [refuseCreateHere])
  const guardedFilesSelected = useCallback((list: File[]) => {
    if (refuseCreateHere()) return
    return handleFilesSelected(list)
  }, [refuseCreateHere, handleFilesSelected])
  const guardedFolderFilesSelected: typeof handleFolderFilesSelected = useCallback((...args: Parameters<typeof handleFolderFilesSelected>) => {
    if (refuseCreateHere()) return undefined as unknown as ReturnType<typeof handleFolderFilesSelected>
    return handleFolderFilesSelected(...args)
  }, [refuseCreateHere, handleFolderFilesSelected])

  // Browse files hook
  const { browse, HiddenInput } = useBrowseFiles(guardedFilesSelected)
  const { browseFolder, HiddenFolderInput } = useBrowseFolders(guardedFolderFilesSelected)
  const openNewFolderDialog = useCallback(() => {
    if (refuseCreateHere()) return
    setFolderDialogOpen(true)
  }, [refuseCreateHere])

  // LD-0113: a backup delete the server holds for a fresh password.
  const [stepUpRetry, setStepUpRetry] = useState<((token: string) => void) | null>(null)
  const requestStepUp = useCallback((retry: (token: string) => void) => setStepUpRetry(() => retry), [])

  useEffect(() => {
    const handleUploadTrigger = () => browse()
    const handleNewFolderTrigger = () => openNewFolderDialog()
    // Command palette → "New document" etc. (task 1582). Office types are
    // re-checked against the gate here too — never trust the event's sender.
    const handleNewDocumentTrigger = (e: Event) => {
      const id = (e as CustomEvent<{ type?: NewDocumentType['id'] }>).detail?.type
      if (!id) return
      let t: NewDocumentType
      try {
        t = getNewDocumentType(id)
      } catch {
        return
      }
      if (t.editor === 'office' && !FEATURE_OFFICE_EDITOR) return
      e.preventDefault() // tells the palette Drive handled it
      openNewDocument(t)
    }
    window.addEventListener('beebeeb:upload-trigger', handleUploadTrigger)
    window.addEventListener('beebeeb:new-folder-trigger', handleNewFolderTrigger)
    window.addEventListener('beebeeb:new-document-trigger', handleNewDocumentTrigger)
    return () => {
      window.removeEventListener('beebeeb:upload-trigger', handleUploadTrigger)
      window.removeEventListener('beebeeb:new-folder-trigger', handleNewFolderTrigger)
      window.removeEventListener('beebeeb:new-document-trigger', handleNewDocumentTrigger)
    }
  }, [browse, openNewFolderDialog, openNewDocument])

  // Resume upload handler
  const {
    displayName,
    handleCreateFolder,
    handleCreateDocument,
    handleAcceptFolderSuggestion,
    handleDismissFolderSuggestion,
    isBackupsRoot,
    summarizeBackups,
    performSingleTrash,
    handleFolderOpen,
    handleBreadcrumbNav,
    handleCancelUpload,
    buildDetailsMeta,
    handleToggleStar,
  } = useDriveCommands({
    keys,
    search,
    driveData,
    sync,
    requestStepUp,
    user,
    showToast,
    navigate,
    openPreview,
    fetchFiles,
    markTourStepDone,
    refreshOnboarding,
    dismissSuggestion,
    lastResolvedFolderRef,
    files,
    setFiles,
    externalDecryptedNames,
    breadcrumbs,
    setBreadcrumbs,
    currentParentId,
    selectedFileId,
    setFileActivity,
    folderSuggestion,
    setFolderSuggestion,
    setSuggestionCreating,
    setPreviewEditFileId,
    setTrashingIds,
    setStarPulseId,
    setUploads,
    uploadAbortRef,
    uploadFilesRef,
    takeOut,
  })
  const {
    handleMoveConfirm,
    handleRenameConfirm,
    handleFileAction,
    handleDropToFolder,
    handleBulkTrash,
    performBulkTrash,
    handleBulkMoveConfirm,
    handleBulkShare,
    handleBulkDownload,
    cancelBulkDownload,
  } = useDriveActions({
    keys,
    search,
    driveData,
    sync,
    requestStepUp,
    user,
    showToast,
    files,
    setFiles,
    currentParentIdRef,
    moveFileId,
    renameFileId,
    bulkMoveIds,
    setMoveFileId,
    setRenameFileId,
    setVersionFileId,
    setShareFileId,
    setManageSharesFileId,
    setBundleFileIds,
    setBulkMoveIds,
    setBulkMoveOpen,
    setBulkZipProgress,
    setTrashingIds,
    setBackupsDeleteRequest,
    displayName,
    handleFolderOpen,
    handleToggleStar,
    performSingleTrash,
    handleFileDownload,
    openPreview,
    isBackupsRoot,
    fetchFiles,
    fetchMyShares,
    takeOut,
  })
  // ─── Keyboard shortcuts ─────────────────────────────

  useKeyboardShortcuts({
    onUpload: browse,
    onNewFolder: openNewFolderDialog,
    onSelectAll: () => {}, // handled inside FileList
    onTrashSelected: () => {
      if (externalSelectedIds.size > 0) handleBulkTrash(Array.from(externalSelectedIds))
    },
    onDownloadSelected: () => {
      if (externalSelectedIds.size > 0) handleBulkDownload(Array.from(externalSelectedIds))
    },
    onSearch: () => {
      // The dedicated search shortcut now opens the command palette (task 0842).
      window.dispatchEvent(new Event('beebeeb:open-command-palette'))
    },
    onShortcuts: () => setShowShortcuts((v) => !v),
    onOpenSelected: () => {
      // Prefer the active selection set; fall back to the inspector's pinned file.
      const ids = externalSelectedIds.size > 0
        ? Array.from(externalSelectedIds)
        : selectedFileId ? [selectedFileId] : []
      if (ids.length !== 1) return
      const file = files.find((f) => f.id === ids[0])
      if (!file) return
      if (file.is_folder) handleFolderOpen(file)
      else openPreview(file)
    },
    onEscape: () => {
      if (showShortcuts) setShowShortcuts(false)
      // Other escape handling is done inside FileList
    },
  })

  // ─── Derived data ───────────────────────────────────

  const moveFile = files.find((f) => f.id === moveFileId) ?? null
  const renameFile = files.find((f) => f.id === renameFileId) ?? null
  // Sibling names the rename dialog must block (task 1544 finding 3) — an
  // unguarded rename into an existing name is what created the duplicate-
  // name ambiguity buildNameToFileMap() above has to defend against.
  const renameSiblingNames = renameFileId
    ? siblingLowercaseNames(files, renameFileId, (f) => externalDecryptedNames[f.id])
    : new Set<string>()

  // The file currently shown in the share dialog
  const shareFile = files.find((f) => f.id === shareFileId) ?? null

  // Bundle share (task 0417): resolve the selected ids to ordered file objects,
  // preserving the SELECTION order (positions 0..N-1 in the bundle). Filtered to
  // non-folder files that still exist.
  const bundleFiles = bundleFileIds.length === 0
    ? []
    : (() => {
      const byId = new Map(files.map((f) => [f.id, f] as const))
      return bundleFileIds
        .map((id) => byId.get(id))
        .filter((f): f is DriveFile => !!f && !f.is_folder)
        // The row travels with each entry: a bundle must wrap the key that opens
        // it, not an id-derived one (2326 review2 P2-2).
        .map((f) => ({ id: f.id, name: displayName(f), size: f.size_bytes, file: f }))
    })()

  // Task 1700: while the sync client exists but its tree coverage is not
  // complete, an empty list is not proof of an empty vault — keep the boot
  // skeleton rather than rendering EmptyDrive. Only when there is nothing
  // else to show and no explicit load error.
  const syncHydrating =
    sync.ready && !sync.treeComplete && files.length === 0 && !loadError && listedFolder !== openFolderId

  // Closing the card hides it for good: the one path that persists `seen: true`.
  const closeStartCard = useCallback(() => {
    tourSeenRef.current = true
    setTourSeen(true)
    setPreference('welcome_tour', { seen: true, completed: [...tourCompletedRef.current] }).catch(() => {})
  }, [])

  // "Send somebody a link": the first uploaded file, else the first own file, else
  // the first own folder, else the picker (there is nothing to link yet).
  const shareFromStartCard = useCallback(() => {
    const firstFinished = finishedUploads[0]
    if (firstFinished && files.some((f) => f.id === firstFinished.fileId)) {
      setShareFileId(firstFinished.fileId)
      return
    }
    const firstOwn = files.find((f) => !f.is_folder && displayName(f) !== WELCOME_FILE_NAME)
    if (firstOwn) {
      setShareFileId(firstOwn.id)
      return
    }
    const firstFolder = files.find((f) => f.is_folder && !isProtectedBackupsRoot(f))
    if (firstFolder) {
      setShareFileId(firstFolder.id)
      return
    }
    browse()
  }, [finishedUploads, files, displayName, browse])

  // F5: the finished upload's card stands in the folder where the file is, once nothing is on its way any more,
  // while exactly one file was uploaded and no first link is made yet.
  const doneUpload = finishedUploads[0]
  const doneFile = doneUpload ? files.find((f) => f.id === doneUpload.fileId) : undefined
  const uploadsBusy = checking > 0 || uploads.some((u) => u.stage !== 'Done' && u.stage !== 'Error')
  const doneCardUpload: UploadItem | null =
    doneUpload && doneFile && tourPrefLoaded && !uploadsBusy && !doneCardClosed
      && sendLineVisible(tourCompleted, finishedUploads.length)
      ? {
          id: doneUpload.item?.id ?? doneUpload.fileId,
          name: displayName(doneFile) || doneUpload.item?.name || '',
          size: doneUpload.item?.size ?? doneFile.size_bytes ?? 0,
          progress: 100,
          stage: 'Done',
          storageRegion: doneUpload.item?.storageRegion ?? null,
          storageCountry: fileStorageCountry(doneFile) ?? doneUpload.item?.storageCountry,
        }
      : null

  return (
    <DriveLayout>
      <HiddenInput />
      <FirstFiles onFiles={guardedFilesSelected} onFolderFiles={guardedFolderFilesSelected} onShown={setFirstFilesOpen} />
      <HiddenFolderInput />
      <HiddenResumeInput />
      {/* Top bar */}
      {/* Top bar: breadcrumbs, presence, search, new/upload. */}
      <DriveTopBar
        breadcrumbs={breadcrumbs}
        onNavigate={handleBreadcrumbNav}
        folderId={currentParentId ?? null}
        sharedFolderIds={new Set(myShares.map((s) => s.file_id))}
        currentUserId={user?.user_id ?? null}
        officeAvailable={officeAvailable}
        frozen={isFrozen}
        uploadMenuOpen={uploadMenuOpen}
        onToggleUploadMenu={() => setUploadMenuOpen((v) => !v)}
        onNewFolder={openNewFolderDialog}
        onNewDocument={openNewDocument}
        onUpload={browse}
        onUploadFolder={browseFolder}
      />

        <DriveBanners
          pausedUploads={pausedUploads}
          onResumeSelect={browseResume}
          onDismissPaused={() => {
            setPausedUploads([])
            // One that another tab resumed since keeps its record.
            void runningUploads().then((busy) => {
              for (const u of pausedUploads) if (!busy.has(u.fileId)) removeUploadState(u.fileId)
            })
          }}
          loadError={loadError}
          onRetryLoad={fetchFiles}
          checking={checking}
          dedupWarnings={dedupWarnings}
          onDedupAnswer={handleDedupAnswer}
          storageUsage={storageUsage}
          accountState={driveAccountDocument?.account?.state}
          subscription={drivePlanDetails.subscription}
          onUpgrade={() => setShowUpgradeNudge(true)}
          incomingInviteCount={incomingInviteCount}
          pendingApprovalCount={pendingApprovalCount}
          pendingSharesDismissed={pendingSharesDismissed}
          onDismissPendingShares={() => setPendingSharesDismissed(true)}
          onViewPendingShares={() => navigate('/shared?tab=pending')}
          closedForOthersCount={closedForOthers?.count ?? 0}
          onShareClosed={() => {
            if (!closedForOthers) return
            const { rootId } = closedForOthers
            setShareRoot({ id: rootId, name: breadcrumbs.find((b) => b.id === rootId)?.name ?? 'Shared folder' })
          }}
          onDismissClosed={dismissClosed}
          folderSuggestion={folderSuggestion}
          suggestionCreating={suggestionCreating}
          isRoot={!currentParentId}
          onAcceptSuggestion={handleAcceptFolderSuggestion}
          onDismissSuggestion={handleDismissFolderSuggestion}
        />

        <DriveFileList
          // The one guide: above the list, never over it, and inside the drop zone.
          guide={
            <StartCard
              firstFilesOpen={firstFilesOpen}
              seen={tourPrefLoaded ? tourSeen : true}
              createdAt={(user as { created_at?: string } | null)?.created_at}
              completed={tourCompleted}
              onUpload={browse}
              onShare={shareFromStartCard}
              onClose={closeStartCard}
              markTourStepDone={markTourStepDone}
            />
          }
          doneCard={doneCardUpload && doneUpload ? (
            <DoneUploadCard
              upload={doneCardUpload}
              onSend={() => setShareFileId(doneUpload.fileId)}
              onClose={() => setDoneCardClosed(true)}
            />
          ) : null}
          files={files}
          loading={loading}
          syncHydrating={syncHydrating}
          currentParentId={currentParentId}
          officeAvailable={officeAvailable}
          isFrozen={isFrozen}
          onUpload={browse}
          onFiles={guardedFilesSelected}
          onFolderFiles={guardedFolderFilesSelected}
          onNewFolder={openNewFolderDialog}
          onNewDocument={openNewDocument}
          onNavigateFolder={handleFolderOpen}
          selectedFileId={selectedFileId}
          onSelectFile={(file) => file && setSelectedFileId(file.id)}
          onSelectionChange={setExternalSelectedIds}
          onDecryptedNamesChange={setExternalDecryptedNames}
          onFileAction={handleFileAction}
          onToggleStar={handleToggleStar}
          onDropToFolder={handleDropToFolder}
          onBulkTrash={handleBulkTrash}
          onBulkMove={(ids) => {
            // LD-0113: the server refuses to move its flagged Backups root.
            const rowsById = new Map(files.map((f) => [f.id, f] as const))
            if (ids.some((id) => { const f = rowsById.get(id); return !!f && isProtectedBackupsRoot(f) })) {
              showToast({ icon: 'lock', title: 'Not allowed', description: BACKUPS_ROOT_REFUSAL.move, danger: true })
              return
            }
            if (ids.some((id) => (backupsDepth(id, sync.getNode) ?? 0) >= 1)) {
              showToast({ icon: 'lock', title: 'Backups are read-only', description: BACKUPS_READ_ONLY, danger: true })
              return
            }
            setBulkMoveIds(ids)
            setBulkMoveOpen(true)
          }}
          onBulkShare={handleBulkShare}
          onBulkDownload={handleBulkDownload}
          onCancelBulkDownload={cancelBulkDownload}
          bulkZipProgress={bulkZipProgress}
          trashingIds={trashingIds}
          starPulseId={starPulseId}
          recentlyUploaded={recentlyUploaded}
          onShowTrustDetails={(file) => setTrustFileId(file.id)}
          myShares={myShares}
          folderViewerCounts={folderViewerCounts}
          uploads={uploads}
          onCancelUpload={handleCancelUpload}
          onRetryUpload={handleRetryUpload}
          unlocked={isUnlocked}
          hasCryptoError={!!cryptoError}
          syncedAt={syncedAt}
          onOrderChange={setOrdered}
          revealFileId={revealId}
          moreRowsComing={listedFolder !== openFolderId && !sync.treeComplete}
          onRevealed={() => setRevealId(null)}
        />

      {/* ─── Overlays ────────────────────────── */}
      {/* LD-0113: deleting a backup device or category folder needs a fresh password */}
      <ConfirmPasswordModal
        open={stepUpRetry !== null}
        title="Move this backup to Trash?"
        description={BACKUPS_STEP_UP}
        confirmLabel="Move to Trash"
        onConfirmed={(token) => {
          const retry = stepUpRetry
          setStepUpRetry(null)
          retry?.(token)
        }}
        onCancel={() => setStepUpRetry(null)}
      />
      <DriveCreationOverlays
        folderDialogOpen={folderDialogOpen}
        onCloseFolderDialog={() => setFolderDialogOpen(false)}
        onCreateFolder={handleCreateFolder}
        newDocType={newDocType}
        existingDocNames={files.map((f) => externalDecryptedNames[f.id]).filter((n): n is string => !!n)}
        namesReady={!loading && files.every((f) => externalDecryptedNames[f.id] !== undefined)}
        onCloseNewDocument={() => setNewDocType(null)}
        onCreateDocument={handleCreateDocument}
        backupsDeleteRequest={backupsDeleteRequest}
        files={files}
        isBackupsRoot={isBackupsRoot}
        summarizeBackups={summarizeBackups}
        onCancelBackups={() => setBackupsDeleteRequest(null)}
        onConfirmBackups={(req) => {
          setBackupsDeleteRequest(null)
          if (req.kind === 'single') performSingleTrash(req.file)
          else performBulkTrash(req.ids)
        }}
        pendingConflict={pendingConflict}
        onConflictReplace={handleConflictReplace}
        onConflictKeepBoth={handleConflictKeepBoth}
        onConflictCancel={handleConflictCancel}
      />

      <DriveFileOverlays
        selectedFile={selectedFile}
        onCloseDetails={() => setSelectedFileId(null)}
        buildDetailsMeta={buildDetailsMeta}
        fileActivity={fileActivity}
        onDownloadSelected={(file) => {
          if (file.is_folder) handleBulkDownload([file.id])
          else void handleFileDownload(file)
        }}
        onShareSelected={(file) => {
          setShareFileId(file.id)
          setSelectedFileId(null)
        }}
        onStarSelected={(file) => void handleToggleStar(file.id)}
        onMoveSelected={(file) => {
          setMoveFileId(file.id)
          setSelectedFileId(null)
        }}
        onTrashSelected={(file) => {
          handleFileAction('trash', file)
          setSelectedFileId(null)
        }}
        onVersionHistorySelected={(file) => {
          if (file.is_folder) return
          setVersionFileId(file.id)
          setSelectedFileId(null)
        }}
        onPreviewSelected={(file) => {
          if (file.is_folder) return
          openPreview(file)
          setSelectedFileId(null)
        }}
        previewFile={previewFile}
        externalDecryptedNames={externalDecryptedNames}
        orderedFiles={ordered ?? files}
        previewEditFileId={previewEditFileId}
        onClosePreview={() => {
          setPreviewEditFileId(null)
          closePreview()
        }}
        files={files}
        onOpenPreview={openPreview}
        onDeletePreview={performSingleTrash}
        trustFileId={trustFileId}
        onCloseTrust={() => setTrustFileId(null)}
        displayName={displayName}
        shareFileId={shareFileId}
        shareFile={shareFile}
        onCloseShare={() => setShareFileId(null)}
        onShared={() => markTourStepDone('share')}
        onShareCreated={() => {
          markTourStepDone('share')
          // Advance onboarding context (first_share_done might now be true)
          void refreshOnboarding()
          // Refresh share indicators on file rows.
          void fetchMyShares()
        }}
        bundleFiles={bundleFiles}
        onCloseBundle={() => setBundleFileIds([])}
        manageSharesFileId={manageSharesFileId}
        onCloseManageShares={() => setManageSharesFileId(null)}
        myShares={myShares}
        currentParentId={currentParentId ?? null}
        onCreateNewShare={(file) => setShareFileId(file.id)}
        onSharesRevoked={() => { void fetchMyShares() }}
        moveFileId={moveFileId}
        moveFile={moveFile}
        onCloseMove={() => setMoveFileId(null)}
        onMoveConfirm={handleMoveConfirm}
        bulkMoveOpen={bulkMoveOpen}
        bulkMoveIds={bulkMoveIds}
        onCloseBulkMove={() => { setBulkMoveOpen(false); setBulkMoveIds([]) }}
        onBulkMoveConfirm={handleBulkMoveConfirm}
        renameFileId={renameFileId}
        renameFile={renameFile}
        onCloseRename={() => setRenameFileId(null)}
        onRenameConfirm={handleRenameConfirm}
        renameSiblingNames={renameSiblingNames}
        versionFileId={versionFileId}
        onCloseVersionHistory={() => setVersionFileId(null)}
        onVersionRestored={fetchFiles}
      />

      {/* The shared folder itself is not in the open list, so its Share window has a state of its own. */}
      {shareRoot && (
        <ShareDialog
          open
          fileId={shareRoot.id}
          fileName={shareRoot.name}
          fileSize={0}
          isFolder
          onClose={() => {
            setShareRoot(null)
            recountClosed()
          }}
          onShareCreated={() => markTourStepDone('share')}
          onShared={() => markTourStepDone('share')}
        />
      )}

      <DriveGuideOverlays
        showUpgradeNudge={showUpgradeNudge}
        storageUsage={storageUsage}
        subscription={drivePlanDetails.subscription ?? null}
        onCloseUpgrade={() => setShowUpgradeNudge(false)}
        previewOpen={previewFile !== null}
        showShortcuts={showShortcuts}
        onToggleShortcuts={() => setShowShortcuts((v) => !v)}
        onCloseShortcuts={() => setShowShortcuts(false)}
      />
    </DriveLayout>
  )
}
