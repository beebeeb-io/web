// The /trash route: deleted files and restore.
import { useState, useEffect, useCallback, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import { BBButton } from '@beebeeb/shared'
import { BBCheckbox } from '@beebeeb/shared'
import { DriveLayout } from '../components/drive-layout'
import { Icon } from '@beebeeb/shared'
import type { IconName } from '@beebeeb/shared'
import { listAllFiles, restoreFile, bulkPermanentDelete, confirmAction, ApiError, type DriveFile, type RestoreFileResult } from '../lib/api'
import { useToast } from '../components/toast'
import { runEach, type BulkFailure, type BulkOutcome } from '../lib/bulk-outcome'
import { bulkToast } from '../lib/bulk-toast'
import { useKeys } from '../lib/key-context'
import { useSync } from '../lib/sync-context'
import { userFriendlyError } from '../lib/user-friendly-error'
import { useFocusTrap } from '../hooks/use-focus-trap'
import { TrashRowSkeleton } from '@beebeeb/shared'
import { cachedName } from '../lib/name-cache'
import { readNames } from '../lib/read-names'
import { useCoalescedWsEvent } from '../lib/ws-context'
import { EmptyTrash } from '../components/empty-states/empty-trash'
import { RestoreFromEraseOffer } from '../components/restore-from-erase'
import { restoreToast, splitRestored } from '../lib/trash-restore-summary'
import { sharedEraseStatus } from '../lib/erase-status-store'
import { ConfirmPasswordModal } from '../components/confirm-password-modal'
import { formatBytes } from '../lib/format'
import { FileDetailsPanel, type FileDetailsMeta } from '../components/file-details-panel'
import { FilePreviewLater } from '../components/file-preview-later'
import { besidePreview } from '../components/preview/preview-pictures'
import { useFilePreview } from '../hooks/use-file-preview'
import { WindowedRows } from '../components/windowed-rows'

// ─── Helpers ─────────────────────────────────────


function daysUntilShred(deletedAt: string): number {
  const deleted = new Date(deletedAt).getTime()
  const shredDate = deleted + 30 * 24 * 60 * 60 * 1000
  const now = Date.now()
  return Math.max(0, Math.ceil((shredDate - now) / (24 * 60 * 60 * 1000)))
}

function timeAgo(dateStr: string): string {
  const diff = Date.now() - new Date(dateStr).getTime()
  const seconds = Math.floor(diff / 1000)
  if (seconds < 60) return 'just now'
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.floor(hours / 24)
  if (days < 7) return `${days} day${days !== 1 ? 's' : ''} ago`
  const weeks = Math.floor(days / 7)
  return `${weeks}w ago`
}

function getIconForName(name: string, isFolder: boolean): IconName {
  if (isFolder) return 'folder'
  const ext = name.split('.').pop()?.toLowerCase() ?? ''
  if (['jpg', 'jpeg', 'png', 'gif', 'heic', 'webp', 'svg'].includes(ext)) return 'image'
  return 'file'
}

/** Match the md breakpoint (768 px): below it the lists show one line under the name. */
const NARROW_VIEWPORT_QUERY = '(max-width: 767px)'

function isNarrowViewport(): boolean {
  try {
    return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(NARROW_VIEWPORT_QUERY).matches
  } catch {
    return false
  }
}

function useNarrowViewport(): boolean {
  const [narrow, setNarrow] = useState(isNarrowViewport)
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mql = window.matchMedia(NARROW_VIEWPORT_QUERY)
    const onChange = (e: MediaQueryListEvent) => setNarrow(e.matches)
    mql.addEventListener('change', onChange)
    return () => mql.removeEventListener('change', onChange)
  }, [])
  return narrow
}

// ─── Rows ───────────────────────────────────────

const TRASH_GRID =
  'grid gap-3.5 items-center grid-cols-[24px_minmax(0,1fr)_auto] md:grid-cols-[24px_1.4fr_1fr_110px_110px_110px_100px]'

export function TrashListHeader() {
  return (
    <div className={`${TRASH_GRID} px-5 py-2 border-b border-line bg-paper-2`}>
      <div />
      <span className="text-[10px] font-medium uppercase tracking-wider text-ink-3">Name</span>
      <span className="hidden md:block text-[10px] font-medium uppercase tracking-wider text-ink-3">Was in</span>
      <span className="hidden md:block text-[10px] font-medium uppercase tracking-wider text-ink-3">Deleted</span>
      <span className="hidden md:block text-[10px] font-medium uppercase tracking-wider text-ink-3">Time left</span>
      <span className="hidden md:block text-[10px] font-medium uppercase tracking-wider text-ink-3">Size</span>
      <span />
    </div>
  )
}

export interface TrashRowProps {
  file: DriveFile
  name: string
  /** The folder it was in, when its name is known. */
  folder: string | undefined
  selected: boolean
  disabled: boolean
  highlighted: boolean
  last: boolean
  onSelect: () => void
  onToggleSelect: () => void
  onRestore: () => void
  onDelete: () => void
}

export function TrashRow({
  file,
  name,
  folder,
  selected,
  disabled,
  highlighted,
  last,
  onSelect,
  onToggleSelect,
  onRestore,
  onDelete,
}: TrashRowProps) {
  const days = daysUntilShred(file.updated_at)
  const urgent = days < 7
  const iconName = getIconForName(name, file.is_folder)
  const folderLabel = !file.parent_id ? 'All files' : folder ?? 'A folder'
  const size = file.is_folder ? '--' : formatBytes(file.size_bytes)
  const daysLabel = `${days} day${days !== 1 ? 's' : ''}`

  return (
    <div
      className={`group hover:bg-paper-2 transition-colors cursor-pointer ${TRASH_GRID} px-5 py-[10px]${highlighted ? ' bg-paper-2' : ''}`}
      onClick={onSelect}
      style={{ borderBottom: last ? 'none' : '1px solid var(--color-line)' }}
    >
      <div onClick={(e) => e.stopPropagation()}>
        <BBCheckbox checked={selected} onChange={onToggleSelect} />
      </div>
      <div className="min-w-0">
        <div className="flex items-center gap-2.5 min-w-0">
          <Icon
            name={iconName}
            size={14}
            className={`shrink-0 ${iconName === 'folder' ? 'text-amber-deep' : 'text-ink-3'}`}
          />
          <span className="text-[13px] text-ink-2 truncate">{name}</span>
        </div>
        <span className="md:hidden block text-[11px] text-ink-3 truncate">
          {folderLabel}{' · '}
          <span className={urgent ? 'font-semibold text-red-text' : undefined}>{daysLabel} left</span>
          {!file.is_folder && ` · ${size}`}
        </span>
      </div>
      <span
        className="hidden md:block font-mono text-[11px] text-ink-3 truncate"
        title={file.parent_id ? folder : undefined}
      >
        {folderLabel}
      </span>
      <span className="hidden md:block font-mono text-[11px] text-ink-3">{timeAgo(file.updated_at)}</span>
      <span
        className={`hidden md:block font-mono text-[11px] ${
          urgent ? 'font-semibold text-red-text' : 'text-ink-3'
        }`}
      >
        {daysLabel}
      </span>
      <span className="hidden md:block font-mono text-[11px] text-ink-3">{size}</span>
      <div className="flex items-center md:items-stretch gap-1.5 justify-end" onClick={(e) => e.stopPropagation()}>
        <button
          onClick={onRestore}
          disabled={disabled}
          className="text-amber-deep text-[11.5px] font-medium cursor-pointer hover:underline inline-flex items-center min-h-10 md:min-h-0"
        >
          Restore
        </button>
        <span className="text-ink-4 text-[11px]">|</span>
        <button
          onClick={onDelete}
          disabled={disabled}
          title="Delete permanently"
          aria-label="Delete permanently"
          className="text-red-text text-[11.5px] font-medium cursor-pointer hover:underline inline-flex items-center min-h-10 md:min-h-0"
        >
          Delete
        </button>
      </div>
    </div>
  )
}

/** The description of the permanent-delete message: a delete that stopped after some files went says how many. */
export function permanentDeleteDescription(
  deleted: number,
  total: number,
  stoppedByError: boolean,
  serverWords: string | undefined,
): string | undefined {
  if (stoppedByError && deleted > 0) {
    return `${deleted} of ${total} were deleted for good. The rest is still in the Trash.`
  }
  return serverWords
}

// ─── Confirmation dialog ────────────────────────

interface ConfirmDeleteDialogProps {
  open: boolean
  count: number
  /** Emptying the whole Trash, not deleting chosen files. */
  all: boolean
  onConfirm: () => void
  onCancel: () => void
}

function ConfirmDeleteDialog({ open, count, all, onConfirm, onCancel }: ConfirmDeleteDialogProps) {
  const focusTrapRef = useFocusTrap<HTMLDivElement>(open)
  if (!open) return null

  const title = all ? 'Empty Trash?' : 'Delete permanently?'

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center" onClick={onCancel}>
      <div className="absolute inset-0 bg-ink/20" />
      <div
        ref={focusTrapRef}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault()
            onCancel()
          }
        }}
        className="relative w-full max-w-[440px] bg-paper border border-line-2 rounded-xl shadow-3 overflow-hidden"
      >
        <div className="px-xl py-lg border-b border-line">
          <div className="flex items-center gap-2.5">
            <Icon name="trash" size={14} className="text-red-text" />
            <span className="text-sm font-semibold text-ink">{title}</span>
            <button
              onClick={onCancel}
              aria-label="Close"
              className="ml-auto text-ink-3 hover:text-ink transition-colors cursor-pointer"
            >
              <Icon name="x" size={14} />
            </button>
          </div>
        </div>
        <div className="p-xl">
          <div className="flex items-start gap-2.5 px-3 py-2.5 mb-lg rounded-md border border-red-border bg-red-bg">
            <Icon name="shield" size={12} className="text-red-text mt-0.5 shrink-0" />
            <p className="text-[12px] text-ink-2 leading-relaxed">
              This will permanently delete {count} file{count !== 1 ? 's' : ''}. {count !== 1 ? 'They' : 'It'} can't be restored by you or by Beebeeb.
            </p>
          </div>
          <div className="flex gap-2 justify-end">
            <BBButton size="md" onClick={onCancel}>Cancel</BBButton>
            <BBButton size="md" variant="danger" onClick={onConfirm}>
              Delete permanently
            </BBButton>
          </div>
        </div>
      </div>
    </div>
  )
}

// ─── Trash page ──────────────────────────────────

export function Trash() {
  const navigate = useNavigate()
  const { showToast } = useToast()
  const { getFileKeyForFile, isUnlocked } = useKeys()
  const { getNode, treeVersion } = useSync()
  const { previewFile, openPreview, closePreview } = useFilePreview()
  const [files, setFiles] = useState<DriveFile[]>([])
  const narrow = useNarrowViewport()
  const scrollRef = useRef<HTMLDivElement>(null)
  /** Rows whose restore is on its way: a list asked before it does not bring them back. */
  const leavingRef = useRef<Set<string>>(new Set())
  /** Where a row was, to put it back there when its restore fails. */
  const leavingIndexRef = useRef<Map<string, number>>(new Map())
  const [decryptedNames, setDecryptedNames] = useState<Record<string, string>>({})
  const [selected, setSelected] = useState<Set<string>>(new Set())
  // `loading`: the first list is not there yet. `busy`: an own action runs; the rows stay on screen.
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [selectedFileId, setSelectedFileId] = useState<string | null>(null)
  const [confirmDialog, setConfirmDialog] = useState<{
    open: boolean
    fileIds: string[]
    all?: boolean
  }>({ open: false, fileIds: [] })
  const [pwPrompt, setPwPrompt] = useState<{ open: boolean; fileIds: string[] }>({
    open: false,
    fileIds: [],
  })
  const [deleteProgress, setDeleteProgress] = useState<{ current: number; total: number } | null>(
    null,
  )
  // Task 2493: while an erase runs it owns the list. Live events in that window
  // (its own batches' included) are deferred to one refetch when it ends.
  const erasingRef = useRef(false)
  const refreshAfterEraseRef = useRef(false)

  // Fetch trashed files from API
  const listingRef = useRef(0)
  const fetchTrash = useCallback(async () => {
    // A later list replaces the rows when it is there; of two, the newest counts.
    const listing = ++listingRef.current
    try {
      // Enumerate EVERY trashed row (follows next_cursor), not just the first
      // page — so the displayed list, "empty trash", and "restore all" all cover
      // the entire trash even when it holds more than one server page (~200).
      const data = await listAllFiles(undefined, { trashed: true })
      if (listing === listingRef.current) {
        const leaving = leavingRef.current
        // A list asked before a row's restore does not bring that row back.
        setFiles(data.filter((f) => !leaving.has(f.id)))
        // After this list the set answers for nothing more: a later one is the truth.
        for (const id of [...leaving]) leavingIndexRef.current.delete(id)
        leaving.clear()
      }
    } catch (err) {
      if (listing !== listingRef.current) return
      console.error('[Trash] Failed to load trashed files:', err)
      showToast({ icon: 'x', title: 'Could not load Trash', danger: true })
    } finally {
      if (listing === listingRef.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    fetchTrash()
  }, [fetchTrash])

  // Real-time: refresh trash when files are trashed, restored, or permanently deleted. Task 1918
  // round 4d: the erase status (what of the erase is left in the trash) changed too; the restore
  // offer re-reads it (coalesced) when the shared cache is invalidated. Task 2493: Empty Trash is
  // one event per erased row, and each refetch re-lists the whole trash; once per burst. A refetch
  // between two erase batches would re-list the trash while it is being emptied.
  useCoalescedWsEvent(
    ['file.trashed', 'file.restored', 'file.deleted'],
    500,
    useCallback(() => {
      sharedEraseStatus.invalidate()
      if (erasingRef.current) {
        refreshAfterEraseRef.current = true
        return
      }
      fetchTrash()
    }, [fetchTrash]),
  )

  // Decrypt file names when files or unlock state change
  useEffect(() => {
    if (!isUnlocked) {
      setDecryptedNames({})
      return
    }
    let cancelled = false

    async function decryptAll() {
      // Also the folders the rows were in: the row among the trashed ones, else the tree.
      const all = new Map(files.map((f) => [f.id, f]))
      for (const file of files) {
        const parentId = file.parent_id
        if (!parentId || all.has(parentId)) continue
        const node = getNode(parentId)
        if (node) all.set(parentId, { ...node, chunk_count: node.chunk_count ?? 1 })
      }
      let waiting: DriveFile[] = [...all.values()]
      // Retry transient failures (WASM init race, key cache warm-up).
      const MAX_ATTEMPTS = 4
      const RETRY_DELAY_MS = 300
      for (let attempt = 0; attempt < MAX_ATTEMPTS && waiting.length > 0; attempt++) {
        if (attempt > 0) await new Promise((r) => setTimeout(r, RETRY_DELAY_MS * attempt))
        if (cancelled) return
        // All names together, and none that this tab opened before.
        const read = await readNames(waiting, (row) => getFileKeyForFile(row))
        if (cancelled) return
        waiting = waiting.filter((f) => !read.has(f.id))
        const names: Record<string, string> = {}
        for (const [id, { name }] of read) names[id] = name.trim() || name
        setDecryptedNames((prev) => ({ ...prev, ...names }))
      }
      if (cancelled || waiting.length === 0) return
      console.error('[trash] decryption failed', { rows: waiting.length })
      const gone = new Set(files.map((f) => f.id))
      // A folder that cannot be named says "A folder"; only a row of the list says this.
      const unread = Object.fromEntries(waiting.filter((f) => gone.has(f.id)).map((f) => [f.id, 'Encrypted file']))
      if (Object.keys(unread).length > 0) setDecryptedNames((prev) => ({ ...prev, ...unread }))
    }
    decryptAll()
    return () => { cancelled = true }
  }, [files, isUnlocked, getFileKeyForFile, getNode, treeVersion])

  /** Get the display name for a file (decrypted if available, raw otherwise). */
  function displayName(file: DriveFile): string {
    return decryptedNames[file.id] ?? cachedName(file.id, file.name_encrypted)?.name ?? 'Encrypted file'
  }
  const nameOf = (id: string) => decryptedNames[id]

  const toggleSelect = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  /**
   * Task 1918 round 4c: an own action changed the trash (restore, delete forever, empty trash),
   * so the app's cached erase status (what is left in the trash) is out of date. Called in each
   * handler's `finally`: whatever happened, the next read goes to the server.
   */
  const trashChanged = () => {
    sharedEraseStatus.invalidate()
  }

  const handleRestore = async (id: string) => {
    // One row's restore does not hold the others: it leaves at once, and comes back only if it fails.
    const index = files.findIndex((f) => f.id === id)
    const row = index >= 0 ? files[index] : undefined
    leavingRef.current.add(id)
    leavingIndexRef.current.set(id, index)
    setFiles((prev) => prev.filter((f) => f.id !== id))
    setSelected((prev) => {
      const next = new Set(prev)
      next.delete(id)
      return next
    })
    try {
      const result = await restoreFile(id)
      if (result.complete) {
        showToast({ icon: 'check', title: 'File restored', description: 'Moved back to your vault' })
      } else {
        // Task 1918 round 4: a folder too large for one request (202) comes back in batches.
        showToast({
          icon: 'check',
          title: 'Restoring in the background',
          description:
            result.remaining != null
              ? `${result.remaining} more items come back over the next minutes; Trash updates as they do.`
              : 'The rest comes back over the next minutes; Trash updates as it does.',
        })
      }
    } catch (err) {
      // Already gone on the server: it stays away and the list is read again.
      if (err instanceof ApiError && err.status === 404) {
        void fetchTrash()
      } else {
        const at = leavingIndexRef.current.get(id) ?? index
        leavingRef.current.delete(id)
        leavingIndexRef.current.delete(id)
        if (row) {
          setFiles((prev) => {
            if (prev.some((f) => f.id === id)) return prev
            const place = Math.min(Math.max(at, 0), prev.length)
            return [...prev.slice(0, place), row, ...prev.slice(place)]
          })
        }
        showToast({ icon: 'x', title: 'Restore failed', description: userFriendlyError(err), danger: true })
      }
    } finally {
      trashChanged()
    }
  }

  /** Show confirmation before permanent delete of a single file. */
  const requestPermanentDelete = (id: string) => {
    setConfirmDialog({ open: true, fileIds: [id] })
  }

  /** Show confirmation before emptying trash (all files). */
  const requestEmptyTrash = () => {
    setConfirmDialog({ open: true, fileIds: files.map((f) => f.id), all: true })
  }

  /** Show confirmation before permanent delete of selected files. */
  const requestDeleteSelected = () => {
    setConfirmDialog({ open: true, fileIds: Array.from(selected) })
  }

  /** Step 1 — confirm intent, then prompt for password to step up. */
  const executePermanentDelete = () => {
    const ids = confirmDialog.fileIds
    setConfirmDialog({ open: false, fileIds: [] })
    if (ids.length === 0) return
    setPwPrompt({ open: true, fileIds: ids })
  }

  /**
   * Step 2 — erase the batch. The server (`POST /files/permanent`) caps each
   * request at 500 ids (MAX_BULK_TRASH_IDS), so >500 ids are split into chunks
   * of 500. The first chunk uses the modal's confirmation token; each later
   * chunk mints a fresh single-use token from the verified password — one
   * password entry, invisible re-mint per 500. The ≤500 case is the fast path:
   * exactly one request with the modal token, no extra mint.
   *
   * NOTE: the per-chunk `confirmAction(password)` re-mint is interim — it will
   * be replaced by the OPAQUE step-up (task 0854) so we don't hold the password
   * in memory across chunks.
   */
  const performPermanentDelete = async (confirmToken: string, password: string) => {
    const ids = pwPrompt.fileIds
    setPwPrompt({ open: false, fileIds: [] })
    if (ids.length === 0) return

    const CHUNK_SIZE = 500
    const chunks: string[][] = []
    for (let i = 0; i < ids.length; i += CHUNK_SIZE) {
      const chunk = ids.slice(i, i + CHUNK_SIZE)
      if (chunk.length > 0) chunks.push(chunk)
    }

    setDeleteProgress({ current: 0, total: ids.length })
    setBusy(true)
    erasingRef.current = true

    // Erased now, or already gone: a folder in an earlier batch takes its contents along.
    const gone = new Set<string>()
    const failed: BulkFailure[] = []
    let stoppedByError = false
    try {
      for (let c = 0; c < chunks.length; c++) {
        const chunk = chunks[c]
        // First chunk reuses the modal's token; subsequent chunks mint a fresh
        // single-use token (the X-Confirm-Token is consumed per request).
        const token = c === 0 ? confirmToken : (await confirmAction(password)).confirmation_token
        const answer = await bulkPermanentDelete(chunk, token)
        for (const id of [...answer.deleted, ...answer.missing]) gone.add(id)
        for (const item of answer.skipped_not_trashed) failed.push({ item, reason: 'No longer in Trash.' })
        for (const item of answer.kept) {
          failed.push({ item, reason: 'It still holds items that are not in Trash. Restore it to see what is inside.' })
        }
        for (const item of answer.cycles) {
          failed.push({ item, reason: 'It sits in a loop of folders. Move it into another folder first.' })
        }
        setDeleteProgress({ current: gone.size, total: ids.length })
      }
    } catch (error) {
      stoppedByError = true
      const reason = error instanceof ApiError && (error.status === 403 || error.status === 401)
        ? 'Re-authentication expired — please try again.'
        : undefined
      const answered = new Set(failed.map((f) => f.item))
      for (const item of ids) if (!gone.has(item) && !answered.has(item)) failed.push({ item, error, reason })
    }

    try {
      setFiles((prev) => prev.filter((f) => !gone.has(f.id)))
      setSelected((prev) => new Set([...prev].filter((id) => !gone.has(id))))
      const toast = bulkToast({ done: [...gone], failed }, {
        icon: 'trash',
        all: {
          title: `Permanently deleted ${gone.size} file${gone.size !== 1 ? 's' : ''}`,
          description: `${gone.size !== 1 ? 'They' : 'It'} can't be restored by you or by Beebeeb.`,
        },
        none: 'Permanent delete failed',
        did: 'permanently deleted',
        nameOf,
      })
      if (stoppedByError && gone.size > 0) {
        toast.description = permanentDeleteDescription(gone.size, ids.length, stoppedByError, toast.description)
      }
      showToast(toast)
      // The list may differ from what the server holds: read it again.
      if (failed.length > 0) refreshAfterEraseRef.current = true
    } finally {
      trashChanged()
      erasingRef.current = false
      setDeleteProgress(null)
      setBusy(false)
      if (refreshAfterEraseRef.current) {
        refreshAfterEraseRef.current = false
        fetchTrash()
      }
    }
  }

  /**
   * Restore every id, at most WAVE_SIZE at a time so restoring thousands of
   * trashed rows doesn't fire thousands of parallel requests at once. Returns
   * which ids came back now, which are large folders the server restores in the
   * background (202), and which failed.
   */
  const restoreInWaves = async (ids: string[]): Promise<BulkOutcome & { background: string[] }> => {
    const WAVE_SIZE = 20
    const results = new Map<string, RestoreFileResult>()
    const { done, failed } = await runEach(ids, async (id) => results.set(id, await restoreFile(id)), WAVE_SIZE)
    return { ...splitRestored(done, done.map((id) => results.get(id)!)), failed }
  }

  /** Rows that came back leave the list; large folders restoring in the background stay. */
  const applyBulkRestore = (outcome: BulkOutcome & { background: string[] }) => {
    const gone = new Set(outcome.done)
    setFiles((prev) => prev.filter((f) => !gone.has(f.id)))
    setSelected((prev) => new Set([...prev].filter((id) => !gone.has(id))))
    const { done, background, failed } = outcome
    showToast(bulkToast(outcome, {
      icon: 'check',
      all: restoreToast(done.length, background.length),
      none: 'Restore failed',
      did: 'restored',
      nameOf,
      total: done.length + background.length + failed.length,
      note: background.length > 0 ? `${restoreToast(0, background.length).title}.` : undefined,
    }))
    if (failed.length > 0) fetchTrash()
  }

  const handleRestoreSelected = async () => {
    const ids = Array.from(selected)
    if (ids.length === 0) return
    setBusy(true)
    try {
      applyBulkRestore(await restoreInWaves(ids))
    } finally {
      trashChanged()
      setBusy(false)
    }
  }

  const handleRestoreAll = async () => {
    const ids = files.map((f) => f.id)
    if (ids.length === 0) return
    setBusy(true)
    try {
      applyBulkRestore(await restoreInWaves(ids))
    } finally {
      trashChanged()
      setBusy(false)
    }
  }

  function buildDetailsMeta(file: DriveFile): FileDetailsMeta {
    const name = displayName(file)
    const ext = name.includes('.') ? name.split('.').pop() ?? '' : ''
    return {
      id: file.id,
      name,
      extension: ext,
      mimeType: file.mime_type || null,
      sizeBytes: file.size_bytes,
      isFolder: file.is_folder,
      hasThumbnail: file.has_thumbnail ?? false,
      createdAt: file.created_at,
      updatedAt: file.updated_at,
      location: 'Trash',
      cipher: isUnlocked ? 'AES-256-GCM' : undefined,
      keyId: isUnlocked ? file.id : undefined,
      nameEncrypted: file.name_encrypted,
      writeTarget: file,
    }
  }

  const selectedFile = files.find((f) => f.id === selectedFileId) ?? null

  return (
    <DriveLayout>
        {/* Confirmation dialog */}
        <ConfirmDeleteDialog
          open={confirmDialog.open}
          count={confirmDialog.fileIds.length}
          all={confirmDialog.all ?? false}
          onConfirm={executePermanentDelete}
          onCancel={() => setConfirmDialog({ open: false, fileIds: [] })}
        />

        {/* Step-up re-auth prompt */}
        <ConfirmPasswordModal
          open={pwPrompt.open}
          title="Confirm permanent delete"
          description="Re-enter your password to permanently delete. This cannot be undone."
          confirmLabel="Delete permanently"
          onConfirmed={performPermanentDelete}
          onCancel={() => setPwPrompt({ open: false, fileIds: [] })}
        />

        {/* Header */}
        <div className="px-5 py-3 border-b border-line flex items-center gap-2.5">
          <Icon name="trash" size={14} />
          <div className="flex-1">
            <div className="text-sm font-semibold text-ink">Trash</div>
            <div className="text-[11px] text-ink-3">
              Items are permanently deleted after 30 days in Trash
            </div>
          </div>
          <div className="flex gap-2">
            <BBButton size="sm" onClick={handleRestoreAll} disabled={loading || busy || files.length === 0}>
              Restore all
            </BBButton>
            <BBButton
              size="sm"
              variant="danger"
              onClick={requestEmptyTrash}
              disabled={loading || busy || files.length === 0}
            >
              Empty Trash
            </BBButton>
          </div>
        </div>

        {/* Task 1918 round 4: "Restore everything from the erase on <date>", while something of
            the last erase is still in the trash. */}
        <RestoreFromEraseOffer className="px-5 pt-3" onDone={fetchTrash} />

        {/* Table header */}
        <TrashListHeader />

        {/* File list */}
        <div ref={scrollRef} className="flex-1 overflow-y-auto min-h-0">
          {loading ? (
            <div>{Array.from({ length: 6 }, (_, i) => <TrashRowSkeleton key={i} />)}</div>
          ) : files.length === 0 ? (
            <EmptyTrash onGoToDrive={() => navigate('/')} />
          ) : (
            <WindowedRows rows={files} keyOf={(file) => file.id} scrollRef={scrollRef} estimate={narrow ? 56 : 41}>
              {(file, _index, last) => {
                const name = displayName(file)
                const folderName = file.parent_id ? nameOf(file.parent_id) : undefined
                const folder = folderName && folderName !== 'Encrypted file' ? folderName : undefined

                return (
                  <TrashRow
                    file={file}
                    name={name}
                    folder={folder}
                    selected={selected.has(file.id)}
                    disabled={loading || busy}
                    highlighted={selectedFileId === file.id}
                    last={last}
                    onSelect={() => setSelectedFileId(selectedFileId === file.id ? null : file.id)}
                    onToggleSelect={() => toggleSelect(file.id)}
                    onRestore={() => handleRestore(file.id)}
                    onDelete={() => requestPermanentDelete(file.id)}
                  />
                )
              }}
            </WindowedRows>
          )}
        </div>

        <FileDetailsPanel
          open={selectedFile !== null}
          onClose={() => setSelectedFileId(null)}
          file={selectedFile ? buildDetailsMeta(selectedFile) : null}
          onPreview={() => {
            if (selectedFile && !selectedFile.is_folder) {
              openPreview(selectedFile)
              setSelectedFileId(null)
            }
          }}
        />

        {previewFile && (
          <FilePreviewLater
            file={previewFile}
            decryptedName={decryptedNames[previewFile.id] ?? undefined}
            onClose={closePreview}
            {...besidePreview(files, previewFile, openPreview)}
          />
        )}

        {/* Status bar */}
        <div className="px-5 py-2 border-t border-line bg-paper-2 flex items-center gap-3.5 text-[11px] text-ink-3">
          {deleteProgress ? (
            <span className="font-mono text-red-text flex items-center gap-1.5">
              <Icon name="trash" size={12} className="text-red-text" />
              Deleting {deleteProgress.total} file{deleteProgress.total !== 1 ? 's' : ''}…
            </span>
          ) : (
            <>
              <span className="font-mono">{files.length} item{files.length !== 1 ? 's' : ''} in Trash</span>
              <span>--</span>
              <span className="flex items-center gap-1.5">
                <Icon name="shield" size={12} className="text-amber-deep" />
                Encrypted at rest -- AES-256-GCM
              </span>
            </>
          )}
          {selected.size > 0 && !deleteProgress && (
            <span className="ml-auto flex items-center gap-2">
              <span className="font-mono">{selected.size} selected</span>
              <BBButton
                size="sm"
                onClick={handleRestoreSelected}
                disabled={loading || busy}
              >
                Restore selected
              </BBButton>
              <BBButton
                size="sm"
                variant="danger"
                onClick={requestDeleteSelected}
                disabled={loading || busy}
              >
                Delete permanently
              </BBButton>
            </span>
          )}
        </div>
    </DriveLayout>
  )
}
