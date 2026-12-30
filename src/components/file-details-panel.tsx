// The file details side panel: metadata, access, and activity.
import { useEffect, useRef, useState, useCallback } from 'react'
import { Icon } from '@beebeeb/shared'
import type { IconName } from '@beebeeb/shared'
import { BBButton } from '@beebeeb/shared'
import { formatBytes } from '../lib/format'
import { FILE_COLORS, getFileType } from './file-icon'
import { getFile, listVersions, type VersionListItem } from '../lib/api'
import { canDeleteVersion, versionContentBytes, versionDeleteCopy } from '../lib/version-delete-copy'
import { useVersionDelete, VersionDeleteConfirm } from './version-delete'
import { useKeys } from '../lib/key-context'
import { fetchAndDecryptThumbnail } from '../lib/thumbnail'
import { isPreviewable } from '../lib/preview'
import { openFileNote, writeFileNote, UNVERIFIED_NOTE_OWNER_COPY } from '../lib/file-note'
import { isForeignId, ownerWriteRefusal, type WriteTarget } from '../lib/owner-write-guard'
import { UnverifiedFileMetadataError } from '../lib/crypto'
import { contentKeyBytes } from '../lib/request-row'
import { loadItemAccess, type FileAccessEntry } from '../lib/item-access'
import { useWsEvent } from '../lib/ws-context'

// ─── Versions tab (inline, inside the detail panel) ─────────────────────────

function timeAgoPanel(dateStr: string): string {
  const diff = Date.now() - new Date(dateStr).getTime()
  const mins = Math.floor(diff / 60000)
  if (mins < 1) return 'just now'
  if (mins < 60) return `${mins}m ago`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.floor(hours / 24)
  return `${days}d ago`
}

function VersionsTab({
  fileId,
  onOpenFullHistory,
}: {
  fileId: string
  onOpenFullHistory?: () => void
}) {
  const [versions, setVersions] = useState<VersionListItem[]>([])
  const [currentVersion, setCurrentVersion] = useState(1)
  const [countsTowardQuota, setCountsTowardQuota] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(false)
  const removeVersion = useCallback(
    (versionId: string) => setVersions((prev) => prev.filter((v) => v.id !== versionId)),
    [],
  )
  const del = useVersionDelete(fileId, countsTowardQuota, removeVersion)

  /** Counts "Try again": each press asks the server anew. */
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (!fileId) return
    // Another file can be chosen before this answer comes: it is not shown then.
    let left = false
    setLoading(true)
    setError(false)
    listVersions(fileId)
      .then((data) => {
        if (left) return
        setVersions(data.versions)
        setCurrentVersion(data.current_version)
        setCountsTowardQuota(data.versions_count_toward_quota === true)
      })
      .catch(() => { if (!left) setError(true) })
      .finally(() => { if (!left) setLoading(false) })
    return () => { left = true }
  }, [fileId, attempt])

  if (loading) {
    return (
      <div className="px-xl py-10 text-center text-[12px] text-ink-3">
        Loading versions...
      </div>
    )
  }

  if (error) {
    return (
      <div className="flex flex-col items-center gap-2 py-10 text-center px-xl" role="alert">
        <Icon name="clock" size={20} className="text-ink-3" />
        <p className="text-[13px] text-ink-2 font-medium">The versions could not be loaded</p>
        <p className="text-[12px] text-ink-3">Check your connection and try again.</p>
        <BBButton size="sm" onClick={() => setAttempt((n) => n + 1)}>Try again</BBButton>
      </div>
    )
  }

  if (versions.length === 0) {
    return (
      <div className="flex flex-col items-center gap-2 py-10 text-center px-xl">
        <Icon name="clock" size={20} className="text-ink-3" />
        <p className="text-[13px] text-ink-2 font-medium">No previous versions</p>
        <p className="text-[12px] text-ink-3">
          Versions are created when you re-upload a file with the same name.
        </p>
      </div>
    )
  }

  return (
    <div className="flex flex-col">
      {/* Version list */}
      <div className="py-1 relative">
        {/* Timeline connector */}
        <div
          className="absolute bg-line-2"
          style={{ left: 36, top: 14, bottom: 14, width: 1 }}
        />

        {versions.map((v) => {
          const isCurrent = v.is_current ?? v.version_number === currentVersion
          const deletable = !isCurrent && canDeleteVersion(v, currentVersion)
          const contentBytes = versionContentBytes(v)
          return (
            <div
              key={v.id}
              data-testid={`version-row-${v.version_number}`}
              className="relative flex items-start gap-3 px-xl py-2.5"
            >
              {/* Timeline dot */}
              <div
                className="rounded-full border-2 shrink-0 z-[1]"
                style={{
                  width: 10,
                  height: 10,
                  marginTop: 4,
                  background: isCurrent ? 'var(--color-amber)' : 'var(--color-paper)',
                  borderColor: isCurrent ? 'var(--color-amber-deep)' : 'var(--color-line-2)',
                }}
              />

              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="font-mono text-[11.5px] font-semibold text-ink">
                    v{v.version_number}
                  </span>
                  {isCurrent && (
                    <span className="px-1.5 py-px rounded text-[9.5px] font-semibold bg-amber/20 text-amber-deep">
                      Current
                    </span>
                  )}
                  <span className="text-[10.5px] text-ink-3 font-mono ml-auto">
                    {formatBytes(contentBytes)}
                  </span>
                </div>
                <div className="text-[10.5px] text-ink-4 mt-0.5 flex items-center gap-1">
                  <span>
                    {timeAgoPanel(v.created_at)}
                    {' · '}
                    {new Date(v.created_at).toLocaleDateString('en-GB', {
                      day: 'numeric',
                      month: 'short',
                      year: 'numeric',
                    })}
                  </span>
                  {deletable && del.pendingId !== v.id && (
                    <button
                      type="button"
                      onClick={() => del.request(v.id)}
                      aria-label={`Delete version ${v.version_number}`}
                      className="ml-auto text-[10.5px] text-red-text hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-deep rounded-sm"
                    >
                      Delete
                    </button>
                  )}
                </div>
                {deletable && del.pendingId === v.id && (
                  <VersionDeleteConfirm
                    copy={versionDeleteCopy({
                      versionNumber: v.version_number,
                      contentBytes,
                      countsTowardQuota,
                    })}
                    busy={del.busy}
                    onConfirm={() => void del.confirm(v)}
                    onCancel={del.cancel}
                  />
                )}
              </div>
            </div>
          )
        })}
      </div>

      {/* Link to full version history overlay */}
      {onOpenFullHistory && (
        <div className="px-xl pb-lg pt-1 border-t border-line mt-1">
          <BBButton
            size="sm"
            variant="ghost"
            className="w-full justify-center gap-1.5"
            onClick={onOpenFullHistory}
          >
            <Icon name="clock" size={11} /> Full version history
          </BBButton>
        </div>
      )}
    </div>
  )
}

// ─── Encrypted note section (server-synced, E2EE) ────────────────────────────

const NOTE_NOT_SAVED = 'Your note was not saved. To try again, click in the note and then next to it.'
const NOTE_NOT_OPENED = "This note could not be opened, so you can't change it now. Close these details and open them again."

function EncryptedNoteSection({
  fileId,
  nameEncrypted,
  writeTarget,
  getFileKey,
}: {
  fileId: string
  /** The file's current `name_encrypted`: its pin decides how the note is sealed (task 1943). */
  nameEncrypted: string
  /** The row the note belongs to, for the write-time read-only check (SF-0002). */
  writeTarget: WriteTarget
  getFileKey: (id: string) => Promise<Uint8Array>
}) {
  const { getMasterKey, getResidentUserId, isUnlocked } = useKeys()
  const [text, setText] = useState('')
  /** The note as it is stored; null while it is not open. Only a change to it is saved. */
  const [stored, setStored] = useState<string | null>(null)
  const [openFailed, setOpenFailed] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [refused, setRefused] = useState(false)
  // SF-0002: the honest copy when the row is read-only or could not be checked.
  const [writeRefusal, setWriteRefusal] = useState<string | null>(null)
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const savingRef = useRef(false)
  const savingTextRef = useRef('')
  const againRef = useRef(false)
  /** The note of this file as the save reads it, also from the clean-up after this component is gone. */
  const noteRef = useRef({
    text,
    stored,
    writeTarget,
    nameEncrypted,
    isUnlocked,
    getMasterKey,
    getResidentUserId,
    getFileKey,
  })

  const getFileKeyRef = useRef(getFileKey)
  useEffect(() => { getFileKeyRef.current = getFileKey }, [getFileKey])

  // After the clean-up of the effect on fileId: what it saves are the values of the file they belonged to.
  useEffect(() => {
    noteRef.current = { text, stored, writeTarget, nameEncrypted, isUnlocked, getMasterKey, getResidentUserId, getFileKey }
  }, [text, stored, writeTarget, nameEncrypted, isUnlocked, getMasterKey, getResidentUserId, getFileKey])

  const save = useCallback(async () => {
    const note = noteRef.current
    if (note.stored === null || note.text === note.stored) return
    if (savingRef.current) {
      // A save runs and the text changed again: it saves once more after.
      if (note.text !== savingTextRef.current) againRef.current = true
      return
    }
    savingRef.current = true
    const textToSave = note.text
    savingTextRef.current = textToSave
    setSaving(true)
    setRefused(false)
    setWriteRefusal(null)
    try {
      // SF-0002 round 2 (W4): the write-time read-only check runs before the
      // note is sealed or cleared (lib/file-note.ts writeFileNote).
      await writeFileNote({
        target: note.writeTarget,
        text: textToSave,
        owner: { nameEncrypted: note.nameEncrypted },
        masterKey: note.isUnlocked ? note.getMasterKey() : undefined,
        residentUserId: note.getResidentUserId(),
        getFileKey: note.getFileKey,
      })
      noteRef.current.stored = textToSave
      setStored(textToSave)
      setSaved(true)
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current)
      savedTimerRef.current = setTimeout(() => setSaved(false), 1500)
    } catch (err) {
      // A refused owner is permanent: say so. A read-only or unchecked row
      // says so too. Anything else (no connection, no key here) can be tried
      // again by leaving the box once more.
      if (err instanceof UnverifiedFileMetadataError) setRefused(true)
      else setWriteRefusal(ownerWriteRefusal(err) ?? NOTE_NOT_SAVED)
    } finally {
      savingRef.current = false
      setSaving(false)
      if (againRef.current) {
        againRef.current = false
        void save()
      }
    }
  }, [])

  // The note comes from the server's row: a row built from the sync tree carries none.
  useEffect(() => {
    let cancelled = false
    setOpenFailed(false)
    const open = async () => {
      const { note_encrypted: sealed } = await getFile(fileId)
      // Core's note reader: the note subkey, then the legacy raw key, so
      // notes stored before task 1943 keep opening.
      return sealed ? openFileNote(await getFileKeyRef.current(fileId), sealed) : ''
    }
    open().then(
      (plain) => {
        if (cancelled) return
        setText(plain)
        setStored(plain)
      },
      () => { if (!cancelled) setOpenFailed(true) },
    )
    return () => { cancelled = true }
  }, [fileId])

  // A note still typed in when the panel closes or shows another file is saved with that file's values.
  useEffect(() => {
    return () => {
      void save()
    }
  }, [fileId, save])

  // Clean up saved timer on unmount
  useEffect(() => {
    return () => {
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current)
    }
  }, [])

  const handleBlur = useCallback(() => {
    void save()
  }, [save])

  return (
    <div className="px-xl pt-lg pb-lg border-b border-line">
      <div className="text-[10px] font-semibold uppercase tracking-wider text-ink-3 mb-2">
        Note
      </div>
      <div className="relative">
        <textarea
          rows={3}
          value={text}
          maxLength={254}
          readOnly={stored === null}
          onChange={(e) => {
            noteRef.current.text = e.target.value
            setText(e.target.value)
          }}
          onBlur={() => { void handleBlur() }}
          placeholder={stored !== null ? 'Add a note...' : openFailed ? '' : 'Opening note...'}
          className="w-full resize-none rounded-md border border-line bg-paper-2 px-2.5 py-2 font-sans text-[11.5px] text-ink placeholder:text-ink-4"
          style={{ lineHeight: 1.5 }}
        />
        {/* Saved confirmation */}
        <span
          className="absolute bottom-2 right-2 text-[10px] text-ink-3 font-mono transition-opacity duration-300"
          style={{ opacity: saved ? 1 : 0 }}
        >
          Saved
        </span>
      </div>
      <div className="mt-1.5 text-[10px] text-ink-3 flex items-center gap-1">
        <Icon name="lock" size={9} />
        {saving ? 'Saving...' : 'Encrypted · synced across devices'}
      </div>
      {openFailed && (
        <div role="alert" className="mt-1.5 text-[10px] text-red-text">
          {NOTE_NOT_OPENED}
        </div>
      )}
      {refused && (
        <div role="alert" className="mt-1.5 text-[10px] text-red-text">
          {UNVERIFIED_NOTE_OWNER_COPY}
        </div>
      )}
      {writeRefusal && (
        <div role="alert" className="mt-1.5 text-[10px] text-red-text" data-testid="note-write-refused">
          {writeRefusal}
        </div>
      )}
    </div>
  )
}

export interface FileDetailsMeta {
  id: string
  name: string
  extension: string
  mimeType: string | null
  sizeBytes: number
  sizeOnDisk?: number
  isFolder: boolean
  hasThumbnail?: boolean
  createdAt: string
  updatedAt: string
  location: string
  cipher?: string
  keyId?: string
  region?: string
  /** The file's (or folder's) current `name_encrypted`; the note writer reads its pin from it. */
  nameEncrypted: string
  /** The listed row: a note write runs the SF-0002 write-time read-only check on it. */
  writeTarget: WriteTarget
}

export interface FileActivityEntry {
  label: string
  when: string
  icon: IconName
}

interface FileDetailsPanelProps {
  open: boolean
  onClose: () => void
  file: FileDetailsMeta | null
  activity?: FileActivityEntry[]
  onDownload?: () => void
  onShare?: () => void
  onMove?: () => void
  onStar?: () => void
  onTrash?: () => void
  onVersionHistory?: () => void
  onPreview?: () => void
  isStarred?: boolean
}

function typeLabel(ext: string, mime: string | null): string {
  const map: Record<string, string> = {
    pdf: 'PDF document',
    md: 'Markdown',
    txt: 'Plain text',
    zip: 'ZIP archive',
    m4a: 'Audio (M4A)',
    mp3: 'Audio (MP3)',
    mp4: 'Video (MP4)',
    mov: 'Video (MOV)',
    png: 'Image (PNG)',
    jpg: 'Image (JPEG)',
    jpeg: 'Image (JPEG)',
    svg: 'Image (SVG)',
    docx: 'Word document',
    xlsx: 'Spreadsheet',
  }
  return map[ext.toLowerCase()] ?? mime ?? 'File'
}

const accessColors = [
  'oklch(0.7 0.1 55)',
  'oklch(0.7 0.1 220)',
  'oklch(0.7 0.1 155)',
  'oklch(0.7 0.1 320)',
  'oklch(0.7 0.1 90)',
]

export function FileDetailsPanel({
  open,
  onClose,
  file,
  activity = [],
  onDownload,
  onShare,
  onMove,
  onStar,
  onTrash,
  onVersionHistory,
  onPreview,
  isStarred = false,
}: FileDetailsPanelProps) {
  const panelRef = useRef<HTMLDivElement>(null)
  const [activeTab, setActiveTab] = useState<'info' | 'versions'>('info')
  const { getFileKey: deriveKey, getFileKeyForFile, isUnlocked } = useKeys()
  // A file a guest or member added is not sealed under a key of its id.
  const getFileKey = useCallback(
    async (id: string) =>
      (await isForeignId(id)) ? contentKeyBytes(await getFileKeyForFile(await getFile(id))) : deriveKey(id),
    [deriveKey, getFileKeyForFile],
  )

  // ─── Who has access ───────────────────────────────
  // Null while loading or when the answer is not known: the panel then says
  // nothing about access, never "Only you".
  const [access, setAccess] = useState<{ fileId: string; entries: FileAccessEntry[] } | null>(null)
  const [accessRead, setAccessRead] = useState(0)
  const fileId = file?.id
  useEffect(() => {
    setAccess(null)
    if (!open || !fileId) return
    let cancelled = false
    void loadItemAccess(fileId).then((entries) => {
      if (!cancelled && entries) setAccess({ fileId, entries })
    })
    return () => { cancelled = true }
  }, [open, fileId, accessRead])
  useWsEvent(['share.created', 'share.revoked'], () => setAccessRead((n) => n + 1))

  // ─── Thumbnail loading ────────────────────────────
  const [thumbnailUrl, setThumbnailUrl] = useState<string | null>(null)
  const [thumbnailLoading, setThumbnailLoading] = useState(false)

  // Reset tab to info when the selected file changes
  useEffect(() => {
    setActiveTab('info')
    setThumbnailUrl(null)
  }, [file?.id])

  // Load thumbnail when file has one and vault is unlocked
  useEffect(() => {
    if (!file || !file.hasThumbnail || file.isFolder || !isUnlocked || !open) return
    let cancelled = false
    setThumbnailLoading(true)
    getFileKey(file.id)
      .then((fileKey) => fetchAndDecryptThumbnail(file.id, fileKey))
      .then((url) => {
        if (!cancelled) {
          setThumbnailUrl(url)
          setThumbnailLoading(false)
        }
      })
      .catch(() => {
        if (!cancelled) setThumbnailLoading(false)
      })
    return () => { cancelled = true }
  }, [file?.id, file?.hasThumbnail, isUnlocked, open, getFileKey])

  // Escape leaves the note first (which saves it), then closes the panel
  useEffect(() => {
    if (!open) return
    const handleKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      const active = document.activeElement
      if (active instanceof HTMLTextAreaElement && panelRef.current?.contains(active)) {
        active.blur()
        return
      }
      onClose()
    }
    document.addEventListener('keydown', handleKey)
    return () => document.removeEventListener('keydown', handleKey)
  }, [open, onClose])

  if (!open || !file) return null

  const accessList = access?.fileId === file.id ? access.entries : null
  const ext = file.extension.toUpperCase()
  const color = FILE_COLORS[getFileType(file.name, file.isFolder)]

  const details: [string, string][] = [
    ['Type', typeLabel(file.extension, file.mimeType)],
    ['Location', file.location],
    ['Created', new Date(file.createdAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })],
    ['Modified', new Date(file.updatedAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })],
    ['Size on disk', file.sizeOnDisk
      ? `${formatBytes(file.sizeBytes)} (ciphertext ${formatBytes(file.sizeOnDisk)})`
      : formatBytes(file.sizeBytes)],
  ]
  if (file.cipher) details.push(['Cipher', file.cipher])
  if (file.region) details.push(['Region', file.region])

  return (
    <div
      className="fixed inset-0 z-40 flex justify-end"
      onClick={onClose}
    >
      {/* Backdrop */}
      <div className="absolute inset-0 bg-ink/10" />

      {/* Panel */}
      <div
        ref={panelRef}
        onClick={(e) => e.stopPropagation()}
        className="relative w-[420px] h-full bg-paper border-l border-line-2 shadow-3 flex flex-col animate-slide-in-right overflow-hidden"
      >
        {/* Header: file icon + name + close */}
        <div className="px-xl py-lg border-b border-line">
          {/* Thumbnail hero — full-width when available */}
          {!file.isFolder && file.hasThumbnail && (
            <div className="w-full rounded-md overflow-hidden mb-3 bg-paper-3 border border-line" style={{ aspectRatio: '16/9' }}>
              {thumbnailLoading ? (
                <div className="w-full h-full animate-pulse bg-paper-3" />
              ) : thumbnailUrl ? (
                <img
                  src={thumbnailUrl}
                  alt=""
                  className="w-full h-full object-contain"
                />
              ) : (
                /* Fallback: file type badge at larger size */
                <div
                  className="w-full h-full flex items-center justify-center"
                  style={{ color }}
                >
                  <div
                    className="rounded-md border flex items-center justify-center"
                    style={{
                      width: 56,
                      height: 68,
                      background: `color-mix(in oklch, ${color} 8%, var(--color-paper))`,
                      borderColor: `color-mix(in oklch, ${color} 25%, var(--color-line))`,
                      color,
                      fontSize: 11,
                      fontWeight: 700,
                      letterSpacing: 0.5,
                    }}
                  >
                    {ext.slice(0, 4)}
                  </div>
                </div>
              )}
            </div>
          )}

          <div className="flex items-start gap-3">
            {/* File type badge — only shown when no thumbnail hero above */}
            {(file.isFolder || !file.hasThumbnail) && (
              <div
                className="w-[44px] h-[52px] rounded-md border flex items-center justify-center shrink-0"
                style={{
                  background: `color-mix(in oklch, ${color} 8%, var(--color-paper))`,
                  borderColor: `color-mix(in oklch, ${color} 25%, var(--color-line))`,
                  color,
                  fontSize: 10,
                  fontWeight: 700,
                  letterSpacing: 0.5,
                }}
              >
                {file.isFolder ? '' : ext.slice(0, 4)}
              </div>
            )}
            <div className="flex-1 min-w-0">
              <div className="text-sm font-semibold text-ink leading-tight break-words">
                {file.name}
              </div>
              <div className="text-[11px] text-ink-3 font-mono mt-1">
                {formatBytes(file.sizeBytes)}
              </div>
            </div>
            <button
              onClick={onClose}
              aria-label="Close"
              className="text-ink-3 hover:text-ink transition-colors shrink-0 mt-0.5"
            >
              <Icon name="x" size={14} />
            </button>
          </div>

          {/* Action buttons */}
          <div className="flex gap-1.5 mt-3">
            {/* Preview button — only for non-folder files */}
            {!file.isFolder && (
              isPreviewable(file.mimeType, file.name) ? (
                <BBButton
                  size="sm"
                  variant="ghost"
                  className="gap-1.5"
                  onClick={onPreview}
                  aria-label="Preview"
                >
                  <Icon name="file" size={11} /> Preview
                </BBButton>
              ) : (
                <BBButton
                  size="sm"
                  variant="ghost"
                  className="gap-1.5 opacity-40 cursor-not-allowed"
                  disabled
                  aria-label="Preview not available for this file type"
                  title="Preview not available for this file type"
                >
                  <Icon name="file" size={11} /> Preview
                </BBButton>
              )
            )}
            <BBButton
              variant="amber"
              size="sm"
              className="flex-1 justify-center gap-1.5"
              onClick={onShare}
            >
              <Icon name="share" size={11} /> Share
            </BBButton>
            <BBButton size="sm" variant="ghost" onClick={onDownload} aria-label="Download">
              <Icon name="download" size={11} />
            </BBButton>
            <BBButton
              size="sm"
              variant="ghost"
              onClick={onStar}
              aria-label={isStarred ? 'Remove star' : 'Star'}
              className={isStarred ? 'text-amber-deep' : ''}
            >
              <Icon name="star" size={11} />
            </BBButton>
          </div>
        </div>

        {/* Tab bar — only shown for files (not folders) */}
        {!file.isFolder && (
          <div className="flex border-b border-line px-xl">
            {(['info', 'versions'] as const).map((tab) => (
              <button
                key={tab}
                onClick={() => setActiveTab(tab)}
                className={[
                  'py-2.5 mr-4 text-[11.5px] font-medium border-b-2 -mb-px transition-colors',
                  activeTab === tab
                    ? 'border-amber-deep text-ink'
                    : 'border-transparent text-ink-3 hover:text-ink',
                ].join(' ')}
              >
                {tab === 'info' ? 'Info' : 'Versions'}
              </button>
            ))}
          </div>
        )}

        {/* Scrollable content */}
        <div className="flex-1 overflow-y-auto">
          {activeTab === 'versions' && !file.isFolder ? (
            /* ── Versions tab ─────────────────────────────────────────────── */
            <VersionsTab
              fileId={file.id}
              onOpenFullHistory={onVersionHistory}
            />
          ) : (
            /* ── Info tab (default) ───────────────────────────────────────── */
            <>
              {/* Who has access: only when we know it */}
              {accessList && <div className="px-xl py-lg border-b border-line">
                <div className="text-[10px] font-semibold uppercase tracking-wider text-ink-3 mb-2.5">
                  Who has access
                </div>
                {accessList.length > 0 ? (
                  <>
                    <div className="flex flex-col gap-2">
                      {[{ name: 'You', role: 'Owner' } as FileAccessEntry, ...accessList].map((p, i) => (
                        <div key={i} className="flex items-center gap-2.5">
                          <div
                            className="w-6 h-6 rounded-full flex items-center justify-center shrink-0 text-white text-[9.5px] font-semibold"
                            style={{ background: accessColors[i % accessColors.length] }}
                          >
                            {p.icon ? <Icon name={p.icon} size={11} /> : p.name.slice(0, 1).toUpperCase()}
                          </div>
                          <div className="flex-1 min-w-0">
                            <div className="text-[11.5px] font-medium text-ink truncate">{p.name}</div>
                            <div className="text-[10px] text-ink-3">{p.role}</div>
                          </div>
                        </div>
                      ))}
                    </div>
                    <BBButton
                      size="sm"
                      variant="ghost"
                      className="w-full justify-center mt-2.5 gap-1.5"
                      onClick={onShare}
                    >
                      <Icon name="plus" size={11} /> Add people
                    </BBButton>
                  </>
                ) : (
                  <div className="flex items-center gap-2.5">
                    <div className="w-6 h-6 rounded-full bg-paper-2 border border-line flex items-center justify-center shrink-0">
                      <Icon name="lock" size={10} className="text-ink-3" />
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="text-[11.5px] font-medium text-ink">Only you</div>
                      <div className="text-[10px] text-ink-3">Not shared</div>
                    </div>
                    <BBButton
                      size="sm"
                      variant="ghost"
                      className="gap-1.5"
                      onClick={onShare}
                    >
                      <Icon name="share" size={10} /> Share
                    </BBButton>
                  </div>
                )}
              </div>}

              {/* Details grid */}
              <div className="px-xl py-lg border-b border-line">
                <div className="text-[10px] font-semibold uppercase tracking-wider text-ink-3 mb-2.5">
                  Details
                </div>
                <div className="flex flex-col gap-[7px]">
                  {details.map(([k, v]) => (
                    <div key={k} className="flex text-[11.5px] gap-3">
                      <span className="text-ink-3 w-[84px] shrink-0">{k}</span>
                      <span className="text-ink-2 flex-1 break-words">{v}</span>
                    </div>
                  ))}
                  {file.keyId && (
                    <div className="flex text-[11.5px] gap-3">
                      <span className="text-ink-3 w-[84px] shrink-0">Key ID</span>
                      <span className="text-ink-2 flex-1 font-mono text-[10.5px]">
                        {file.keyId.slice(0, 16)}...
                      </span>
                    </div>
                  )}
                </div>
              </div>

              {/* Crypto section */}
              {file.cipher && (
                <div className="px-xl py-lg border-b border-line">
                  <div className="text-[10px] font-semibold uppercase tracking-wider text-ink-3 mb-2.5">
                    Encryption
                  </div>
                  <div className="flex items-center gap-1.5 flex-wrap px-2.5 py-2 bg-paper-2 border border-line rounded-md font-mono text-[10.5px] text-ink-3">
                    <span className="text-ink-4">upload</span>
                    <Icon name="chevron-right" size={9} className="text-ink-4" />
                    <span>{file.cipher}</span>
                    <Icon name="chevron-right" size={9} className="text-ink-4" />
                    <span className="text-amber-deep font-medium">sealed</span>
                  </div>
                </div>
              )}

              {/* Recent activity */}
              {activity.length > 0 && (
                <div className="px-xl py-lg border-b border-line">
                  <div className="text-[10px] font-semibold uppercase tracking-wider text-ink-3 mb-2.5">
                    Recent activity
                  </div>
                  {activity.map((a, i, arr) => (
                    <div
                      key={i}
                      className="flex gap-2.5 relative"
                      style={{ paddingBottom: i < arr.length - 1 ? 14 : 0 }}
                    >
                      <div className="w-[22px] h-[22px] rounded-full shrink-0 bg-paper-2 border border-line flex items-center justify-center z-[1]">
                        <Icon name={a.icon} size={10} className="text-ink-3" />
                      </div>
                      {i < arr.length - 1 && (
                        <div
                          className="absolute bg-line"
                          style={{ left: 10.5, top: 22, bottom: -2, width: 1 }}
                        />
                      )}
                      <div>
                        <div className="text-[11.5px] text-ink">{a.label}</div>
                        <div className="text-[10px] text-ink-3 mt-px">{a.when}</div>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {/* Encrypted note — synced server-side, decrypted with file key */}
              <EncryptedNoteSection
                key={file.id}
                fileId={file.id}
                nameEncrypted={file.nameEncrypted}
                writeTarget={file.writeTarget}
                getFileKey={getFileKey}
              />
            </>
          )}
        </div>

        {/* Footer actions */}
        <div className="px-xl py-md border-t border-line flex gap-2">
          <BBButton size="sm" variant="ghost" className="gap-1.5" onClick={onMove}>
            <Icon name="folder" size={11} /> Move
          </BBButton>
          <BBButton size="sm" variant="ghost" className="gap-1.5 ml-auto text-red-text" onClick={onTrash}>
            <Icon name="trash" size={11} /> Move to Trash
          </BBButton>
        </div>
      </div>
    </div>
  )
}
