/**
 * /file-requests — File-request owner management (auth required).
 *
 * File requests are the inverse of sharing: a self-contained link anyone can
 * use to upload file(s) INTO the owner's encrypted vault, no account needed.
 * The owner creates a request here, gets a link, and shares it. Uploaded files
 * land in a chosen folder and only the owner can decrypt them.
 *
 * Crypto (per-request sealed keypair, all via beebeeb-core WASM):
 *   - On create: generate an X25519 keypair (R_pub, R_priv); wrap R_priv under
 *     the master key; POST only the wrapped private key. R_pub never touches the
 *     server — it rides in the link fragment `…/r/<token>#<R_pub>`.
 *   - "Copy link" later: unwrap R_priv (master key) → derive R_pub → rebuild the
 *     link. Zero pubkey is stored server-side.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { DriveLayout } from '../components/drive-layout'
import { BBButton, Icon } from '@beebeeb/shared'
import { useKeys } from '../lib/key-context'
import { useToast } from '../components/toast'
import { displayNameFrom, useDecryptedNames } from '../components/file-list/use-decrypted-names'
import {
  listFilesPage,
  listFileRequests,
  createFileRequest,
  closeFileRequest,
  hideFileRequest,
  type DriveFile,
  type FileRequest,
} from '../lib/api'
import {
  generateRequestKeypair,
  wrapRequestPrivate,
  unwrapRequestPrivate,
  derivePublicFromPrivate,
  toBase64,
  toBase64url,
  fromBase64,
  zeroize,
} from '../lib/crypto'
import { formatBytes } from '../lib/format'
import { formatDocumentDate } from '../lib/dates'
import { userFriendlyError } from '../lib/user-friendly-error'

// ─── Small helpers ──────────────────────────────────────────────────────────

type RequestStatus = 'open' | 'closed' | 'expired'

function statusOf(r: FileRequest): RequestStatus {
  if (r.closed) return 'closed'
  if (r.expires_at && new Date(r.expires_at).getTime() < Date.now()) return 'expired'
  return 'open'
}

function buildLink(token: string, rPub: Uint8Array): string {
  return `${window.location.origin}/r/${token}#${toBase64url(rPub)}`
}

const EXPIRY_OPTIONS: { label: string; secs: number | null }[] = [
  { label: 'Never', secs: null },
  { label: '1 day', secs: 86400 },
  { label: '7 days', secs: 7 * 86400 },
  { label: '30 days', secs: 30 * 86400 },
]

const SIZE_OPTIONS: { label: string; bytes: number | null }[] = [
  { label: 'No limit', bytes: null },
  { label: '100 MB', bytes: 100_000_000 },
  { label: '500 MB', bytes: 500_000_000 },
  { label: '1 GB', bytes: 1_000_000_000 },
  { label: '5 GB', bytes: 5_000_000_000 },
]

const MAX_FILES = 1000

/** What is typed in "Max files", as a number the server takes. */
const fileCount = (typed: string) => Math.max(1, Math.min(MAX_FILES, Math.floor(Number(typed)) || 1))

// ─── Inline folder picker (drill-down; selected target = current folder) ─────

interface Crumb { id: string | null; name: string }

const NO_FOLDERS: DriveFile[] = []

function FolderPicker({
  value,
  onChange,
}: {
  value: Crumb[]
  onChange: (path: Crumb[]) => void
}) {
  /** Null while they are read. */
  const [subfolders, setSubfolders] = useState<DriveFile[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const names = useDecryptedNames(subfolders ?? NO_FOLDERS)
  const current = value[value.length - 1]
  const loading = !failed && (subfolders === null || subfolders.some((f) => names[f.id] === undefined))

  useEffect(() => {
    let live = true
    setSubfolders(null)
    setFailed(false)
    void (async () => {
      const folders: DriveFile[] = []
      let cursor: string | undefined
      do {
        const page = await listFilesPage({ parentId: current.id ?? undefined, trashed: false, cursor })
        if (!live) return
        folders.push(...page.files.filter((f) => f.is_folder))
        // Folders come first in a listing: after a file there are no more of them.
        cursor = page.files.at(-1)?.is_folder ? page.next_cursor ?? undefined : undefined
      } while (cursor)
      setSubfolders(folders)
    })().catch(() => { if (live) setFailed(true) })
    return () => { live = false }
  }, [current.id, attempt])

  return (
    <div className="rounded-lg border border-line bg-paper">
      {/* Breadcrumb */}
      <div className="flex flex-wrap items-center gap-1 px-3 py-2 border-b border-line text-[12px]">
        {value.map((c, i) => {
          const isLast = i === value.length - 1
          return (
            <span key={`${c.id ?? 'root'}-${i}`} className="flex items-center gap-1">
              {i > 0 && <Icon name="chevron-right" size={11} className="text-ink-4" />}
              {isLast ? (
                <span className="font-semibold text-ink">{c.name}</span>
              ) : (
                <button
                  type="button"
                  onClick={() => onChange(value.slice(0, i + 1))}
                  className="text-amber-deep font-medium hover:underline cursor-pointer"
                >
                  {c.name}
                </button>
              )}
            </span>
          )
        })}
      </div>
      {/* Subfolder list */}
      <div className="max-h-40 overflow-y-auto">
        {loading ? (
          <div className="px-3 py-4 text-center text-[12px] text-ink-3">Loading…</div>
        ) : !subfolders ? (
          <div className="px-3 py-4 text-center text-[12px] text-ink-3" role="alert">
            These folders could not be loaded.{' '}
            <button
              type="button"
              onClick={() => setAttempt((n) => n + 1)}
              className="text-amber-deep font-medium hover:underline cursor-pointer"
            >
              Try again
            </button>
          </div>
        ) : subfolders.length === 0 ? (
          <div className="px-3 py-4 text-center text-[12px] text-ink-4">No subfolders here</div>
        ) : (
          subfolders.map((f) => {
            const name = displayNameFrom(names, f) ?? ''
            return (
              <button
                key={f.id}
                type="button"
                onClick={() => onChange([...value, { id: f.id, name }])}
                className="w-full text-left flex items-center gap-2 px-3 py-2 hover:bg-paper-2 transition-colors cursor-pointer"
              >
                <Icon name="folder" size={13} className="text-ink-3" />
                <span className="text-[12px] text-ink truncate">{name}</span>
                <Icon name="chevron-right" size={11} className="text-ink-4 ml-auto" />
              </button>
            )
          })
        )}
      </div>
    </div>
  )
}

// ─── Status pill ────────────────────────────────────────────────────────────

function StatusPill({ status }: { status: RequestStatus }) {
  const map: Record<RequestStatus, { label: string; cls: string }> = {
    open: { label: 'Open', cls: 'bg-green/10 text-green-text' },
    closed: { label: 'Closed', cls: 'bg-paper-3 text-ink-3' },
    expired: { label: 'Expired', cls: 'bg-paper-3 text-ink-3' },
  }
  const { label, cls } = map[status]
  return (
    <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-[10.5px] font-medium ${cls}`}>
      {label}
    </span>
  )
}

// ─── Page ─────────────────────────────────────────────────────────────────

export function FileRequestPage() {
  const { getMasterKey, isUnlocked } = useKeys()
  const { showToast } = useToast()

  /** Null until the list was read once; from then on it stays while it is read again. */
  const [requests, setRequests] = useState<FileRequest[] | null>(null)
  const [listError, setListError] = useState<string | null>(null)
  const lastRead = useRef(0)
  const [showForm, setShowForm] = useState(false)

  // Form state
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [folderPath, setFolderPath] = useState<Crumb[]>([{ id: null, name: 'All files' }])
  const [maxFiles, setMaxFiles] = useState('1')
  const [maxBytes, setMaxBytes] = useState<number | null>(null)
  const [expirySecs, setExpirySecs] = useState<number | null>(null)
  const [creating, setCreating] = useState(false)
  const [createError, setCreateError] = useState<string | null>(null)
  const [justCreated, setJustCreated] = useState<{ link: string; copied: boolean } | null>(null)

  const [closingId, setClosingId] = useState<string | null>(null)
  const [confirmCloseId, setConfirmCloseId] = useState<string | null>(null)

  const targetFolderId = folderPath[folderPath.length - 1]?.id ?? null

  const refresh = useCallback(async () => {
    const read = ++lastRead.current
    setListError(null)
    try {
      const { file_requests } = await listFileRequests()
      if (read === lastRead.current) setRequests(file_requests)
    } catch (e) {
      if (read === lastRead.current) setListError(userFriendlyError(e))
    }
  }, [])

  /** What the server just said yes to shows at once; the list is read again behind it. */
  const patchRequest = useCallback((id: string, change: Partial<FileRequest>) => {
    setRequests((prev) => prev?.map((r) => (r.id === id ? { ...r, ...change } : r)) ?? null)
  }, [])

  useEffect(() => { void refresh() }, [refresh])

  const copyLinkToClipboard = useCallback(async (link: string): Promise<boolean> => {
    try {
      await navigator.clipboard.writeText(link)
      showToast({ icon: 'check', title: 'Link copied to clipboard' })
      return true
    } catch {
      showToast({ icon: 'link', title: 'Could not copy automatically', description: 'Select the link and copy it manually.', danger: true })
      return false
    }
  }, [showToast])

  const resetForm = useCallback(() => {
    setTitle('')
    setDescription('')
    setFolderPath([{ id: null, name: 'All files' }])
    setMaxFiles('1')
    setMaxBytes(null)
    setExpirySecs(null)
    setCreateError(null)
  }, [])

  const handleCreate = useCallback(async () => {
    if (!title.trim()) {
      setCreateError('Give your request a title so people know what to send.')
      return
    }
    if (!isUnlocked) {
      setCreateError('Your vault is locked. Unlock it to create a request.')
      return
    }
    setCreating(true)
    setCreateError(null)
    setJustCreated(null)

    const secrets: Uint8Array[] = []
    try {
      const keypair = await generateRequestKeypair()
      secrets.push(keypair.privateKey)
      const masterKey = getMasterKey()
      secrets.push(masterKey)
      const { wrapped, nonce } = await wrapRequestPrivate(masterKey, keypair.privateKey)
      const result = await createFileRequest({
        title: title.trim(),
        description: description.trim() || undefined,
        target_folder_id: targetFolderId ?? undefined,
        max_files: fileCount(maxFiles),
        max_total_bytes: maxBytes ?? undefined,
        expires_in_secs: expirySecs ?? undefined,
        wrapped_private_key: toBase64(wrapped),
        wrap_nonce: toBase64(nonce),
      })
      const link = buildLink(result.token, keypair.publicKey)
      setJustCreated({ link, copied: false })
      resetForm()
      setShowForm(false)
      void refresh()
      void copyLinkToClipboard(link).then((copied) => {
        setJustCreated((shown) => (shown?.link === link ? { link, copied } : shown))
      })
    } catch (e) {
      setCreateError(userFriendlyError(e))
    } finally {
      secrets.forEach(zeroize)
      setCreating(false)
    }
  }, [title, description, targetFolderId, maxFiles, maxBytes, expirySecs, isUnlocked, getMasterKey, copyLinkToClipboard, resetForm, refresh])

  /** Rebuild R_pub from the stored wrapped private key and copy the link. */
  const handleCopyExisting = useCallback(async (r: FileRequest) => {
    if (!r.token || !r.wrapped_private_key || !r.wrap_nonce) {
      showToast({ icon: 'shield', title: 'Missing key material', description: 'This request cannot have its link rebuilt.', danger: true })
      return
    }
    if (!isUnlocked) {
      showToast({ icon: 'lock', title: 'Vault locked', description: 'Unlock your vault to rebuild the link.', danger: true })
      return
    }
    const secrets: Uint8Array[] = []
    try {
      const masterKey = getMasterKey()
      secrets.push(masterKey)
      const rPriv = await unwrapRequestPrivate(masterKey, fromBase64(r.wrapped_private_key), fromBase64(r.wrap_nonce))
      secrets.push(rPriv)
      const rPub = await derivePublicFromPrivate(rPriv)
      await copyLinkToClipboard(buildLink(r.token, rPub))
    } catch (e) {
      console.error('[file-requests] rebuild link failed', e)
      showToast({ icon: 'link', title: 'Could not rebuild the link', danger: true })
    } finally {
      secrets.forEach(zeroize)
    }
  }, [isUnlocked, getMasterKey, copyLinkToClipboard, showToast])

  const handleClose = useCallback(async (id: string) => {
    setClosingId(id)
    try {
      await closeFileRequest(id)
      patchRequest(id, { closed: true })
      showToast({ icon: 'check', title: 'Request closed', description: 'No new uploads will be accepted. Received files are kept.' })
      setConfirmCloseId(null)
      void refresh()
    } catch (e) {
      showToast({ icon: 'shield', title: 'Could not close the request', description: userFriendlyError(e), danger: true })
    } finally {
      setClosingId(null)
    }
  }, [patchRequest, refresh, showToast])

  // Task 2512: Remove = server-side hide. The row (and the key inside it) stays
  // in the list response and in `requests`, only the visible list leaves it out.
  const handleRemove = useCallback(async (id: string) => {
    patchRequest(id, { hidden: true })
    try {
      await hideFileRequest(id)
      showToast({ icon: 'check', title: 'Removed from your list', description: 'Files already received stay in your vault.' })
      void refresh()
    } catch (e) {
      patchRequest(id, { hidden: false })
      showToast({ icon: 'shield', title: 'Could not remove the request', description: userFriendlyError(e), danger: true })
    }
  }, [patchRequest, refresh, showToast])

  const visibleRequests = useMemo(() => (requests ?? []).filter((r) => !r.hidden), [requests])
  const openCount = useMemo(() => visibleRequests.filter((r) => statusOf(r) === 'open').length, [visibleRequests])

  return (
    <DriveLayout>
      <div className="flex-1 min-h-0 overflow-y-auto">
        <div className="max-w-3xl mx-auto px-4 py-8">
          {/* Header */}
          <div className="flex items-start gap-3 mb-6">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-amber/25 bg-amber-bg">
              <Icon name="link" size={18} className="text-amber-deep" />
            </div>
            <div className="flex-1">
              <h1 className="text-[22px] font-semibold text-ink">File requests</h1>
              <p className="text-[13px] leading-relaxed text-ink-2 mt-1">
                Create a link anyone can use to send files straight into your vault — no account
                needed. Files are encrypted in their browser and sealed so only you can open them.
              </p>
            </div>
            {!showForm && (
              <BBButton onClick={() => { setShowForm(true); setJustCreated(null) }}>
                New request
              </BBButton>
            )}
          </div>

          {/* Just-created link banner */}
          {justCreated && (
            <div className="mb-6 rounded-xl border border-amber/30 bg-amber-bg p-4">
              <div className="flex items-center gap-1.5 mb-2">
                <Icon name="check" size={13} className="text-amber-deep" />
                <span className="text-[12px] font-semibold text-ink">
                  {justCreated.copied ? 'Request created — link copied' : 'Request created'}
                </span>
              </div>
              <div className="flex items-center gap-2">
                <code className="flex-1 min-w-0 truncate rounded-md bg-paper border border-line px-2.5 py-1.5 text-[11px] font-mono text-ink-2">
                  {justCreated.link}
                </code>
                <BBButton size="sm" onClick={() => copyLinkToClipboard(justCreated.link)}>Copy</BBButton>
              </div>
              <p className="text-[11px] text-ink-3 mt-2">
                Keep the whole link intact — the part after <span className="font-mono">#</span> is the
                encryption key and is never sent to our servers.
              </p>
            </div>
          )}

          {/* Create form */}
          {showForm && (
            <div className="mb-6 rounded-xl border border-line-2 bg-paper shadow-2 p-5">
              <h2 className="text-[15px] font-semibold text-ink mb-4">New file request</h2>

              <label className="block mb-3">
                <span className="text-[12px] font-medium text-ink-2">Title</span>
                <input
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="e.g. Send me your signed contract"
                  maxLength={200}
                  className="mt-1 w-full rounded-md border border-line bg-paper px-3 py-2 text-[13px] text-ink outline-none focus:ring-2 focus:ring-amber/30 focus:border-amber-deep"
                />
              </label>

              <label className="block mb-3">
                <span className="text-[12px] font-medium text-ink-2">Description <span className="text-ink-4">(optional)</span></span>
                <textarea
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="A short note shown on the upload page"
                  maxLength={2000}
                  rows={2}
                  className="mt-1 w-full rounded-md border border-line bg-paper px-3 py-2 text-[13px] text-ink outline-none resize-none focus:ring-2 focus:ring-amber/30 focus:border-amber-deep"
                />
              </label>

              <div className="mb-3">
                <span className="text-[12px] font-medium text-ink-2">Where files land</span>
                <div className="mt-1">
                  <FolderPicker value={folderPath} onChange={setFolderPath} />
                </div>
                <p className="text-[11px] text-ink-3 mt-1">
                  Uploads land in <span className="font-medium text-ink-3">{folderPath[folderPath.length - 1].name}</span>.
                  Open a subfolder above to change it.
                </p>
              </div>

              <div className="grid grid-cols-3 gap-3 mb-4">
                <label className="block">
                  <span className="text-[12px] font-medium text-ink-2">Max files</span>
                  <input
                    type="number"
                    min={1}
                    max={MAX_FILES}
                    value={maxFiles}
                    onChange={(e) => setMaxFiles(e.target.value)}
                    onBlur={() => setMaxFiles(String(fileCount(maxFiles)))}
                    className="mt-1 w-full rounded-md border border-line bg-paper px-3 py-2 text-[13px] text-ink outline-none focus:ring-2 focus:ring-amber/30 focus:border-amber-deep"
                  />
                </label>
                <label className="block">
                  <span className="text-[12px] font-medium text-ink-2">Total size</span>
                  <select
                    value={maxBytes ?? ''}
                    onChange={(e) => setMaxBytes(e.target.value === '' ? null : Number(e.target.value))}
                    className="mt-1 w-full rounded-md border border-line bg-paper px-3 py-2 text-[13px] text-ink outline-none focus:ring-2 focus:ring-amber/30 focus:border-amber-deep"
                  >
                    {SIZE_OPTIONS.map((o) => (
                      <option key={o.label} value={o.bytes ?? ''}>{o.label}</option>
                    ))}
                  </select>
                </label>
                <label className="block">
                  <span className="text-[12px] font-medium text-ink-2">Expires</span>
                  <select
                    value={expirySecs ?? ''}
                    onChange={(e) => setExpirySecs(e.target.value === '' ? null : Number(e.target.value))}
                    className="mt-1 w-full rounded-md border border-line bg-paper px-3 py-2 text-[13px] text-ink outline-none focus:ring-2 focus:ring-amber/30 focus:border-amber-deep"
                  >
                    {EXPIRY_OPTIONS.map((o) => (
                      <option key={o.label} value={o.secs ?? ''}>{o.label}</option>
                    ))}
                  </select>
                </label>
              </div>

              {createError && (
                <div className="mb-3 rounded-lg bg-red/5 border border-red/20 px-3 py-2 text-[12px] text-red-text">
                  {createError}
                </div>
              )}

              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => { setShowForm(false); resetForm() }}
                  className="text-[12px] text-ink-3 hover:text-ink px-3 py-2 transition-colors cursor-pointer"
                >
                  Cancel
                </button>
                <BBButton onClick={handleCreate} disabled={creating}>
                  {creating ? (
                    <span className="flex items-center gap-2">
                      <span className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" />
                      Creating…
                    </span>
                  ) : 'Create & copy link'}
                </BBButton>
              </div>
            </div>
          )}

          {/* Requests list */}
          {!requests && listError ? (
            <div className="py-12 text-center" role="alert">
              <p className="text-[14px] font-medium text-ink">Your file requests could not be loaded</p>
              <p className="text-[12px] text-ink-3 mt-1 mb-4">{listError}</p>
              <BBButton size="sm" onClick={refresh}>Try again</BBButton>
            </div>
          ) : !requests ? (
            <div className="py-12 text-center text-[13px] text-ink-3">Loading your requests…</div>
          ) : visibleRequests.length === 0 ? (
            !showForm && (
              <div className="rounded-xl border border-dashed border-line-2 bg-paper-2 p-10 text-center">
                <div className="w-12 h-12 mx-auto mb-3 rounded-xl bg-paper-3 flex items-center justify-center">
                  <Icon name="link" size={20} className="text-ink-3" />
                </div>
                <p className="text-[14px] font-medium text-ink">No file requests yet</p>
                <p className="text-[12px] text-ink-3 mt-1 mb-4">
                  Create one to start collecting files from anyone — securely.
                </p>
                <BBButton onClick={() => setShowForm(true)}>New request</BBButton>
              </div>
            )
          ) : (
            <div className="space-y-3">
              {openCount > 0 && (
                <p className="text-[11px] text-ink-4 font-mono">{openCount} open · {visibleRequests.length} total</p>
              )}
              {visibleRequests.map((r) => {
                const status = statusOf(r)
                const confirming = confirmCloseId === r.id
                return (
                  <div key={r.id} className="rounded-xl border border-line-2 bg-paper p-4">
                    <div className="flex items-start gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <h3 className="text-[14px] font-semibold text-ink truncate">{r.title}</h3>
                          <StatusPill status={status} />
                        </div>
                        {r.description && (
                          <p className="text-[12px] text-ink-3 mt-0.5 line-clamp-2">{r.description}</p>
                        )}
                        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 mt-2 text-[11px] text-ink-3 font-mono">
                          <span>{r.files_received} / {r.max_files} files</span>
                          <span>
                            {formatBytes(r.total_bytes_received)}
                            {r.max_total_bytes != null && ` / ${formatBytes(r.max_total_bytes)}`} received
                          </span>
                          {r.expires_at && (
                            <span>
                              {status === 'expired' ? 'expired ' : 'expires '}
                              {formatDocumentDate(r.expires_at)}
                            </span>
                          )}
                        </div>
                      </div>
                    </div>

                    {/* Actions */}
                    <div className="flex items-center gap-2 mt-3 pt-3 border-t border-line">
                      {status === 'open' && (
                        <button
                          type="button"
                          onClick={() => handleCopyExisting(r)}
                          className="inline-flex items-center gap-1.5 text-[12px] font-medium text-amber-deep hover:underline cursor-pointer"
                        >
                          <Icon name="link" size={12} />
                          Copy link
                        </button>
                      )}
                      <div className="ml-auto flex items-center gap-2">
                        {status === 'open' && !confirming && (
                          <button
                            type="button"
                            onClick={() => setConfirmCloseId(r.id)}
                            className="text-[12px] text-ink-3 hover:text-red-text transition-colors cursor-pointer"
                          >
                            Close
                          </button>
                        )}
                        {status !== 'open' && (
                          <button
                            type="button"
                            onClick={() => handleRemove(r.id)}
                            className="text-[12px] text-ink-3 hover:text-ink transition-colors cursor-pointer"
                          >
                            Remove from list
                          </button>
                        )}
                        {confirming && (
                          <div className="flex items-center gap-2">
                            <span className="text-[11px] text-ink-3">
                              Close this request? Received files are kept.
                            </span>
                            <button
                              type="button"
                              onClick={() => setConfirmCloseId(null)}
                              className="text-[12px] text-ink-3 hover:text-ink cursor-pointer"
                            >
                              Cancel
                            </button>
                            <button
                              type="button"
                              onClick={() => handleClose(r.id)}
                              disabled={closingId === r.id}
                              className="text-[12px] font-medium text-red-text hover:underline cursor-pointer"
                            >
                              {closingId === r.id ? 'Closing…' : 'Close request'}
                            </button>
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </div>
    </DriveLayout>
  )
}
