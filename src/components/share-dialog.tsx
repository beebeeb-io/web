// The create-share dialog: link options, recipients, and permissions.
import { useState, useRef, useEffect, useCallback } from 'react'
import { useFocusTrap } from '../hooks/use-focus-trap'
import { BBButton } from '@beebeeb/shared'
import { formatBytes } from '../lib/format'
import { BBChip } from '@beebeeb/shared'
import { BBToggle } from '@beebeeb/shared'
import { Icon } from '@beebeeb/shared'
import { FeedbackDialog } from './feedback-dialog'
import {
  createShare,
  createBundleShare,
  ApiError,
  revokeShare,
  listAllFiles,
  type DriveFile,
  type ShareInfo,
  type ShareOptions,
  type CreateBundleShareRequest,
} from '../lib/api'
import {
  toBase64,
  zeroize,
  decryptManyNames,
  wrapKeyForShare,
  toBase64url,
  generateShareToken,
  prepareBundleShareItems,
  wrapBundleToken,
} from '../lib/crypto'
// Task 2238 — a folder "Share link" is a snapshot bundle of the folder's
// subtree (no folder row, no folder download). Items show their plain file
// names: bundles are flat, so
// what chat apps keep intact.
import {
  FOLDER_BUNDLE_MAX_ITEMS,
  collectFolderBundle,
  type FolderBundleScan,
} from '../lib/folder-bundle'
import { useKeys } from '../lib/key-context'
import { userFriendlyError } from '../lib/user-friendly-error'
import { isTypedRefusal } from '../lib/no-card-trial'
import { contentKeyBytes } from '../lib/request-row'
import { resolveBundleSelections, type BundleShareFile } from '../lib/bundle-share'
import { buildFullShareLink } from '../lib/share-full-link'
import { emptyClipboardLater } from '../lib/share-clipboard'
import { FolderSharePanel } from './folder-share/folder-share-panel'
import { InviteForm, InviteSuccess } from './share-invite-form'
import { FolderSnapshotNotes } from './share/folder-snapshot-notes'
import { shareFileKey, FileCannotBeSharedError } from '../lib/share-file-key'
import { folderSkipReason } from '../lib/share-missing-items'
import { EXPIRY_OPTIONS, MAX_OPENS_OPTIONS } from '../lib/share-options'

/** One part of the line under a new link, with the thin line before it. */
const SUMMARY_PART = 'flex items-center gap-1 border-l border-line-2 pl-3'

interface ShareDialogProps {
  open: boolean
  onClose: () => void
  fileId: string
  fileName: string
  fileSize: number
  isFolder?: boolean
  /**
   * The listed row. With it, a single-file link or invite wraps the key that
   * opens THIS row (SF-0002 W8), not the plain derivation. Owner pages pass it.
   */
  file?: DriveFile
  /**
   * Bundle shares (task 0417): the ordered set of files selected for a single
   * "Share with Beebeeb" link. When present with MORE THAN ONE entry, the Link
   * tab mints ONE bundle link covering all of them (an explicit branch in
   * handleGenerate — it does NOT fall through the single-file/folder paths,
   * which would share only one item's key). One file (or absent) → single-file.
   * Each entry must be a real file (folders are not bundle items) and carries
   * its row so the bundle can resolve the key that opens it, never a derived
   * one (2326 review2 P2-2: a request row is refused).
   */
  bundleFiles?: BundleShareFile[]
  /** Fires once a share link of a file is made. */
  onShareCreated?: (info: { fileId: string; shareUrl: string }) => void
  /** An invite was sent, or a link or invite was made on a folder, in this window. */
  onShared?: () => void
}

type ShareMode = 'link' | 'invite'

function Dropdown<T extends { label: string }>({
  options,
  selected,
  onChange,
  icon,
  label,
}: {
  options: T[]
  selected: number
  onChange: (index: number) => void
  icon?: React.ReactNode
  /** What the choice is about, for screen readers. */
  label?: string
}) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const handleClick = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    document.addEventListener('mousedown', handleClick)
    return () => document.removeEventListener('mousedown', handleClick)
  }, [open])

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-label={label ? `${label}: ${options[selected].label}` : undefined}
        aria-haspopup="true"
        aria-expanded={open}
        className="w-full flex items-center gap-2 border border-line rounded-md bg-paper px-3 py-2 text-[13px] text-ink transition-all hover:border-line-2"
      >
        {icon}
        <span className="flex-1 text-left">{options[selected].label}</span>
        <Icon name="chevron-down" size={12} className="text-ink-4" />
      </button>
      {open && (
        <div className="absolute left-0 right-0 top-full mt-1 bg-paper border border-line-2 rounded-lg shadow-2 z-30 overflow-hidden">
          {options.map((opt, i) => (
            <button
              key={opt.label}
              type="button"
              className={`w-full text-left px-3 py-1.5 text-[13px] transition-colors ${
                i === selected
                  ? 'bg-amber-bg text-amber-deep font-medium'
                  : 'text-ink hover:bg-paper-2'
              }`}
              onClick={() => {
                onChange(i)
                setOpen(false)
              }}
            >
              {opt.label}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

// ─── Tab selector ────────────────────────────────────

function TabBar({
  mode,
  onChange,
}: {
  mode: ShareMode
  onChange: (m: ShareMode) => void
}) {
  return (
    <div className="flex gap-0 border-b border-line mb-[18px]">
      <button
        type="button"
        onClick={() => onChange('link')}
        className={`flex items-center gap-1.5 px-3 pb-2 text-[13px] font-medium border-b-2 transition-colors ${
          mode === 'link'
            ? 'border-amber-deep text-amber-deep'
            : 'border-transparent text-ink-3 hover:text-ink-2'
        }`}
      >
        <Icon name="link" size={13} />
        Link
      </button>
      <button
        type="button"
        onClick={() => onChange('invite')}
        className={`flex items-center gap-1.5 px-3 pb-2 text-[13px] font-medium border-b-2 transition-colors ${
          mode === 'invite'
            ? 'border-amber-deep text-amber-deep'
            : 'border-transparent text-ink-3 hover:text-ink-2'
        }`}
      >
        <Icon name="mail" size={13} />
        Invite
      </button>
    </div>
  )
}

// ─── Main dialog ─────────────────────────────────────

function ShareDialogBundleBody({ open, onClose, fileId, fileName, fileSize, isFolder, file, bundleFiles, onShareCreated, onShared }: ShareDialogProps) {
  // getFileKeyForFile (task 2238 review): resolves a row's FileKey whether it is
  // derived from the master key or sealed under a file-request content key.
  const { getFileKey, getFileKeyForFile, getMasterKey, isUnlocked } = useKeys()
  // Bundle (task 0417): a single link over N>1 selected files. One file (or
  // none) falls through to the existing single-file/folder flow unchanged.
  const isBundle = (bundleFiles?.length ?? 0) > 1
  const [mode, setMode] = useState<ShareMode>('link')
  const [expiryIdx, setExpiryIdx] = useState(2)  // default: 7 days (spec 024 §1.8)
  const [maxOpensIdx, setMaxOpensIdx] = useState(4) // default: Unlimited (spec 024 §1.8)
  const [passwordEnabled, setPasswordEnabled] = useState(false)
  const [passphrase, setPassphrase] = useState('')
  const [showPassphrase, setShowPassphrase] = useState(false)
  const [passwordCopied, setPasswordCopied] = useState(false)
  const [loading, setLoading] = useState(false)
  const [shareResult, setShareResult] = useState<ShareInfo | null>(null)
  const [decryptionKey, setDecryptionKey] = useState<string>('')
  // Task 2238 — the folder subtree scan that becomes the bundle's item list.
  const [folderScan, setFolderScan] = useState<FolderBundleScan | null>(null)
  const [folderScanError, setFolderScanError] = useState<string | null>(null)
  const [copied, setCopied] = useState<'full-link' | null>(null)
  // Task 1690 (Guus, 2026-10-02): sharing always yields ONE full link — the
  // URL with the decryption key embedded as a #key= fragment. The old
  // presentation toggle (defaulted to the split view on every open) is gone;
  // there is nothing to re-set here.
  const [error, setError] = useState<string | null>(null)
  const [inviteDone, setInviteDone] = useState<string | null>(null)
  const [feedbackOpen, setFeedbackOpen] = useState(false)
  // Task 0541 (U16): auto-generation was removed. Previously the link was
  // created immediately on modal open, but this raced with the user adjusting
  // expiry/passphrase — every settings change had to revoke and regenerate.
  // The explicit "Generate encrypted link" button is the only entry point now.
  // Task 0538: double-encrypted is the only mode for new shares. No opt-out.

  const focusTrapRef = useFocusTrap<HTMLDivElement>(open)

  // Close on Escape key
  useEffect(() => {
    if (!open) return
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [open, onClose])

  // Reset state when dialog opens, then queue auto-generation of the link
  useEffect(() => {
    if (open) {
      setMode('link')
      setExpiryIdx(2)   // 7 days
      setMaxOpensIdx(4) // unlimited
      setPasswordEnabled(false)
      setPassphrase('')
      setShowPassphrase(false)
      setPasswordCopied(false)
      setShareResult(null)
      setDecryptionKey('')
      setError(null)
      setLoading(false)
      setInviteDone(null)
      setFeedbackOpen(false)
      setFolderScan(null)
      setFolderScanError(null)
      // Task 1690: the share is ONE full link — no split/full mode to reset.
    }
  }, [open])

  // Task 2238 — a folder "Share link" is a SNAPSHOT BUNDLE of the folder's files
  // as they are now, never a `file` share on the folder id (the public page can
  // only download a file; the server refuses a folder with
  // `400 cannot download a folder`). Walk the subtree as soon as the dialog
  // opens so the copy can state the real count, and so the cap is known before
  // anything is minted.
  const folderMode = !!isFolder && !isBundle
  const folderFiles = folderMode ? folderScan?.files ?? [] : []
  /** Minting is refused while the folder is unread, empty or over the cap. */
  const folderBlocked =
    folderMode && (folderScan === null || folderFiles.length === 0 || folderScan.overCap)

  useEffect(() => {
    if (!open || !folderMode) return
    let cancelled = false
    setFolderScan(null)
    setFolderScanError(null)
    void (async () => {
      try {
        const scan = await collectFolderBundle(fileId, {
          listChildren: (folderId) => {
            // The dialog was closed: the rest of the tree is not read.
            if (cancelled) throw new Error('closed')
            return listAllFiles(folderId, { trashed: false })
          },
          // L15/2326: a request row has no wrappable key; it is listed as
          // "can't be shared" and the rest of the folder still shares.
          skipReason: folderSkipReason,
          decryptName: async (node) => {
            // Legacy plaintext names (iOS before 930c61a) are used verbatim.
            if (!node.name_encrypted.startsWith('{')) return node.name_encrypted
            // getFileKeyForFile, not getFileKey: a row added to a shared folder
            // or repaired from the iOS convention does not open under the plain
            // id-derived key.
            const fileKey = contentKeyBytes(await getFileKeyForFile(node))
            try {
              const [row] = await decryptManyNames([
                { id: node.id, fileKey, nameEncrypted: node.name_encrypted },
              ])
              return typeof row?.name === 'string' ? row.name : null
            } finally {
              zeroize(fileKey)
            }
          },
        })
        if (!cancelled) setFolderScan(scan)
      } catch (e) {
        if (!cancelled) setFolderScanError(userFriendlyError(e))
      }
    })()
    return () => { cancelled = true }
    // The scan is keyed on the dialog opening for this folder; getFileKey is a
    // stable key-context accessor whose identity is not worth re-scanning for.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, folderMode, fileId])

  const handleGenerate = useCallback(async () => {
    setLoading(true)
    setError(null)

    if (!isUnlocked) {
      setError('Vault is locked. Sign in again to share files.')
      setLoading(false)
      return
    }

    // The switch is on, so a link never goes out without the password.
    const trimmedPassphrase = passwordEnabled ? passphrase.trim().normalize('NFC') : ''
    if (passwordEnabled && trimmedPassphrase.length < 4) {
      setError('Passphrase must be at least 4 characters.')
      setLoading(false)
      return
    }

    const options: ShareOptions = {
      expires_in_hours: EXPIRY_OPTIONS[expiryIdx].hours,
      max_opens: MAX_OPENS_OPTIONS[maxOpensIdx].value,
      ...(trimmedPassphrase ? { passphrase: trimmedPassphrase } : {}),
    }

    try {
      const masterKey = getMasterKey()

      // ── Bundle branch (task 0417 / folder snapshot, task 2238) ───────────
      // N>1 selected files ("Share with Beebeeb"), or a FOLDER whose whole
      // subtree becomes the snapshot, → ONE link over the ordered set. EXPLICIT
      // branch: must NOT fall through the single-file path below (that would
      // share the first item's key, or the folder row itself).
      if ((isBundle && bundleFiles) || folderMode) {
        // A folder's items resolve their keys through the key context, which
        // understands BOTH the classic `deriveFileKey(master, id)` shape and the
        // request-upload envelope (random content key) — wrapping a derived key
        // for a request upload would publish an undecryptable item.
        const folderSelections = folderMode
          ? await Promise.all(
              folderFiles.map(async (f, i) => ({
                fileId: f.fileId,
                position: i,
                fileKey: contentKeyBytes(await getFileKeyForFile(f.file)),
              })),
            )
          : null
        // 2326 review2 P2-2: a flat multi-select bundle resolves each item's
        // key through the key context and REFUSES the whole bundle when any
        // selection is a request row (L15 "can't be shared"). An id-only
        // selection would fall back to `deriveFileKey` and publish an item
        // nobody can open.
        const bundleSelections = folderSelections
          ? null
          : await resolveBundleSelections(bundleFiles!, getFileKeyForFile)
        const selections = folderSelections ?? bundleSelections!
        if (selections.length === 0) {
          setError('Nothing to share yet')
          setLoading(false)
          return
        }
        if (selections.length > FOLDER_BUNDLE_MAX_ITEMS) {
          setError(`A link covers up to ${FOLDER_BUNDLE_MAX_ITEMS} files. Share fewer files.`)
          setLoading(false)
          return
        }
        let items: CreateBundleShareRequest['items']
        let keyForUrl: string
        let ownerWrappedKey: string
        try {
          ;({ items, keyForUrl, ownerWrappedKey } = await prepareBundleShareItems(masterKey, selections))
        } finally {
          // Supplied keys are ours to clear (the helper never zeroizes them).
          for (const sel of selections) sel.fileKey.fill(0)
        }

        const buildRequest = async (): Promise<CreateBundleShareRequest> => {
          const token = await generateShareToken()
          return {
            share_type: 'bundle',
            items,
            expires_in_hours: options.expires_in_hours ?? undefined,
            max_opens: options.max_opens,
            ...(trimmedPassphrase ? { passphrase: trimmedPassphrase } : {}),
            token,
            owner_wrapped_key: ownerWrappedKey,
            owner_wrapped_token: await wrapBundleToken(masterKey, token),
          }
        }

        let bundleResult
        try {
          bundleResult = await createBundleShare(await buildRequest())
        } catch (e) {
          // 409 = token collision (≈ never at 20 random bytes) → regenerate once.
          if (e instanceof ApiError && e.status === 409 && !isTypedRefusal(e)) {
            bundleResult = await createBundleShare(await buildRequest())
          } else {
            throw e
          }
        }

        setShareResult(bundleResult)
        setDecryptionKey(keyForUrl)

        if (onShareCreated) {
          const url = buildFullShareLink(window.location.origin, bundleResult.token, keyForUrl)
          onShareCreated({ fileId: selections[0].fileId, shareUrl: url })
        }
        setLoading(false)
        return
      }

      // SF-0002 W8: wrap the key that opens this row (a repaired row's is not
      // the plain derivation, so a link built on that would be dead).
      const fileKey = await shareFileKey(fileId, { file, getFileKey, getFileKeyForFile })

      // ── Double-encrypted mode (the only mode, task 0538) ─────────────────
      // 1. Generate K_c client-side (never leaves the browser).
      const clientKey = crypto.getRandomValues(new Uint8Array(32))

      // 2. Wrap the real file key under K_c — server stores an opaque blob.
      const wrappedFileKey = await wrapKeyForShare(clientKey, fileKey)
      zeroize(fileKey)
      options.wrapped_file_key = toBase64(wrappedFileKey)

      // 3. 0709 A+: wrap K_c under the OWNER's master key so the owner can
      //    re-copy a working link later (server stores it opaque, returns it
      //    only to owner listings).
      options.owner_wrapped_key = toBase64(await wrapKeyForShare(masterKey, clientKey))

      // 4. The URL fragment carries K_c (base64url — no + or / in URLs).
      const keyForUrl = toBase64url(clientKey)
      zeroize(clientKey)

      // 5. A1: mint the raw token via the canonical core impl (single source,
      //    shared with native/UniFFI via beebeeb-core) — 20 bytes → 27-char
      //    url-safe-no-pad base64, matching the server's A1 validator exactly.
      //    token + both blobs are sent ALL-OR-NOTHING; the token is re-derivable
      //    on re-copy via owner_wrapped_token (the raw token is hashed at rest).
      const attachFreshToken = async () => {
        const token = await generateShareToken()
        options.token = token
        options.owner_wrapped_token = toBase64(
          await wrapKeyForShare(masterKey, new TextEncoder().encode(token)),
        )
      }
      await attachFreshToken()

      let result
      try {
        result = await createShare(fileId, options)
      } catch (e) {
        // 409 = token collision (≈ never at 20 random bytes) → regenerate once.
        if (e instanceof ApiError && e.status === 409 && !isTypedRefusal(e)) {
          await attachFreshToken()
          result = await createShare(fileId, options)
        } else {
          throw e
        }
      }

      setShareResult(result)
      setDecryptionKey(keyForUrl)

      if (onShareCreated) {
        const url = buildFullShareLink(window.location.origin, result.token, keyForUrl)
        onShareCreated({ fileId, shareUrl: url })
      }
    } catch (e) {
      setError(e instanceof FileCannotBeSharedError ? e.message : userFriendlyError(e))
    } finally {
      setLoading(false)
    }
  }, [fileId, expiryIdx, maxOpensIdx, passphrase, passwordEnabled, isUnlocked, isBundle, bundleFiles, folderMode, folderFiles, file, getFileKey, getFileKeyForFile, getMasterKey, onShareCreated])

  const generatePassphrase = useCallback(() => {
    // 8 random alphanumeric characters — easy to type, hard to guess
    const chars = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789'
    const arr = crypto.getRandomValues(new Uint8Array(8))
    const pw = Array.from(arr).map(b => chars[b % chars.length]).join('')
    setPassphrase(pw)
    setShowPassphrase(true)
    setError(null)
  }, [])

  const copyPasswordToClipboard = useCallback(async (pw: string) => {
    try {
      await navigator.clipboard.writeText(pw)
    } catch {
      const ta = document.createElement('textarea')
      ta.value = pw
      ta.style.position = 'fixed'
      ta.style.opacity = '0'
      document.body.appendChild(ta)
      ta.select()
      document.execCommand('copy')
      document.body.removeChild(ta)
    }
    // Auto-clear clipboard after 60s to limit exposure of the share password
    emptyClipboardLater()
    setPasswordCopied(true)
    setTimeout(() => setPasswordCopied(false), 2000)
  }, [])

  const copyToClipboard = useCallback(async (text: string, type: 'full-link') => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(type)
      setTimeout(() => setCopied(null), 2000)
    } catch {
      // Fallback: select text from a temporary textarea
      const ta = document.createElement('textarea')
      ta.value = text
      ta.style.position = 'fixed'
      ta.style.opacity = '0'
      document.body.appendChild(ta)
      ta.select()
      document.execCommand('copy')
      document.body.removeChild(ta)
      setCopied(type)
      setTimeout(() => setCopied(null), 2000)
    }
    // Auto-clear clipboard after 60s: the full link carries the #key= fragment.
    emptyClipboardLater()
  }, [])

  if (!open) return null

  // Task 1690: the ONE share string we show and copy — share URL + the
  // decryption key as a URL fragment. Fragments are never sent to the
  // server, preserving zero-knowledge (1531: the fragment is never stripped).
  const fullShareUrl = shareResult && decryptionKey
    ? buildFullShareLink(window.location.origin, shareResult.token, decryptionKey)
    : ''

  return (
    <>
      <div
        className="fixed inset-0 z-50 flex items-center justify-center"
        onClick={onClose}
      >
        {/* Backdrop */}
        <div className="absolute inset-0 bg-ink/20" />

        {/* Dialog */}
        <div
          ref={focusTrapRef}
          role="dialog"
          aria-modal="true"
          aria-label="Send securely"
          onClick={(e) => e.stopPropagation()}
          className="relative w-full max-w-[500px] mx-4 max-h-[90vh] bg-paper border border-line-2 rounded-xl shadow-3 overflow-x-hidden overflow-y-auto"
        >
          {/* Header */}
          <div className="px-xl py-lg border-b border-line flex items-center gap-2.5">
            <Icon name="share" size={14} className="text-ink" />
            <span className="text-sm font-semibold text-ink">Send securely</span>
            <BBChip className="max-w-[220px] truncate shrink">
              {folderMode
                ? `${folderFiles.length} ${folderFiles.length === 1 ? 'file' : 'files'}`
                : isBundle && bundleFiles
                ? `${bundleFiles.length} files · ${formatBytes(bundleFiles.reduce((sum, f) => sum + f.size, 0))}`
                : `${fileName} · ${formatBytes(fileSize)}`}
            </BBChip>
            <button
              onClick={onClose}
              aria-label="Close"
              className="ml-auto text-ink-3 hover:text-ink transition-colors"
            >
              <Icon name="x" size={14} />
            </button>
          </div>

          {/* Body */}
          <div className="p-[22px]">
            {/* Link share result view */}
            {mode === 'link' && shareResult ? (
              <>
                {/* Settings summary + edit affordance */}
                <div className="flex items-start gap-3 mb-3 text-[11.5px] text-ink-3 flex-wrap">
                  {/* The line before each part is its left edge; on the first of a row it falls outside and is not drawn. */}
                  <div className="flex-1 min-w-0 overflow-hidden">
                    <div className="-ml-[13px] flex items-center gap-x-3 gap-y-1 flex-wrap">
                      <span className={SUMMARY_PART}>
                        <Icon name="clock" size={11} />
                        {EXPIRY_OPTIONS[expiryIdx].hours
                          ? `Expires in ${EXPIRY_OPTIONS[expiryIdx].label.toLowerCase()}`
                          : 'No expiry'}
                      </span>
                      <span className={SUMMARY_PART}>
                        {MAX_OPENS_OPTIONS[maxOpensIdx].value
                          ? `${MAX_OPENS_OPTIONS[maxOpensIdx].value} opens max`
                          : 'Unlimited opens'}
                      </span>
                      {shareResult.has_passphrase && (
                        <span className={SUMMARY_PART}>
                          <Icon name="lock" size={11} />
                          Passphrase required
                        </span>
                      )}
                      {shareResult.double_encrypted && (
                        <span className={`${SUMMARY_PART} text-amber-deep font-medium`}>
                          <Icon name="shield" size={11} />
                          Double encrypted
                        </span>
                      )}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={async () => {
                      setError(null)
                      try {
                        await revokeShare(shareResult.id)
                      } catch (e) {
                        // Gone already is fine. Otherwise the link still opens the file, so it stays on screen.
                        if (!(e instanceof ApiError && e.status === 404)) {
                          setError('This link could not be ended, so it still works. Try again.')
                          return
                        }
                      }
                      setShareResult(null)
                      setDecryptionKey('')
                      setCopied(null)
                      setError(null)
                    }}
                    className="shrink-0 flex items-center gap-1 text-ink-2 hover:text-ink underline-offset-2 hover:underline transition-colors"
                  >
                    <Icon name="settings" size={11} />
                    Edit settings
                  </button>
                </div>

                {error && (
                  <div role="alert" className="mb-4 px-3 py-2 bg-red/10 border border-red/20 rounded-md text-xs text-red-text">
                    {error}
                  </div>
                )}

                {/* Task 1690: the share is ONE full link — the URL with the
                    decryption key embedded as a #key= fragment. The old
                    presentation toggle and its split view (bare URL + separate
                    key box) were removed so every produced/copyable share
                    string is the whole link. */}
                <label htmlFor="share-link-url" className="block text-xs font-medium text-ink-2 mb-1.5">Share link</label>
                <div className="flex items-center gap-2 border border-line rounded-md bg-paper px-3 py-2 mb-3 transition-all focus-within:ring-2 focus-within:ring-amber/30 focus-within:border-amber-deep">
                  <Icon name="link" size={13} className="text-ink-3 shrink-0" />
                  <input
                    id="share-link-url"
                    value={fullShareUrl}
                    readOnly
                    onFocus={(e) => e.target.select()}
                    className="flex-1 bg-transparent font-mono text-xs text-ink outline-none truncate select-all"
                  />
                </div>
                <BBButton
                  variant="amber"
                  size="lg"
                  className="w-full justify-center gap-2"
                  onClick={() => copyToClipboard(fullShareUrl, 'full-link')}
                >
                  <Icon name={copied === 'full-link' ? 'check' : 'copy'} size={14} />
                  {copied === 'full-link' ? 'Copied' : 'Copy link'}
                </BBButton>
                {/* Copy password CTA — only when a password was set */}
                {shareResult.has_passphrase && passphrase && (
                  <BBButton
                    size="lg"
                    className="w-full justify-center gap-2 mt-2"
                    // As the link was made with it: without the spaces around it.
                    onClick={() => copyPasswordToClipboard(passphrase.trim())}
                  >
                    <Icon name={passwordCopied ? 'check' : 'key'} size={14} />
                    {passwordCopied ? 'Password copied' : 'Copy password'}
                  </BBButton>
                )}
                {/* Expiry badge — prominent amber below the CTA */}
                {EXPIRY_OPTIONS[expiryIdx].hours && (
                  <div className="flex items-center justify-center gap-1.5 mt-2.5 px-3 py-1.5 bg-amber-bg border border-amber/30 rounded-md text-[11.5px] font-medium text-amber-deep">
                    <Icon name="clock" size={11} />
                    Expires in {EXPIRY_OPTIONS[expiryIdx].label.toLowerCase()}
                  </div>
                )}
                <div className="flex items-center gap-1.5 mt-3 text-[11.5px] text-ink-3">
                  <Icon name="shield" size={11} className="text-amber-deep" />
                  Key is embedded in the link. One click to share.
                </div>
              </>
            ) : mode === 'invite' && inviteDone ? (
              /* Invite success view */
              <InviteSuccess
                email={inviteDone}
                onDone={onClose}
              />
            ) : (
              <>
                {/* Tab bar — only show before a result. Bundles are anonymous
                    public links only (task 0417 non-goal: no per-recipient
                    bundle invite), so the Invite tab is hidden for bundles. */}
                {!isBundle && <TabBar mode={mode} onChange={setMode} />}

                {mode === 'link' ? (
                  <>
                    {/* Expiry + Max opens dropdowns */}
                    <div className="grid grid-cols-2 gap-3 mb-[14px]">
                      <div>
                        <div className="block text-xs font-medium text-ink-2 mb-1.5">Expires</div>
                        <Dropdown
                          label="Expires"
                          options={EXPIRY_OPTIONS}
                          selected={expiryIdx}
                          onChange={setExpiryIdx}
                          icon={<Icon name="clock" size={13} className="text-ink-3" />}
                        />
                      </div>
                      <div>
                        <div className="block text-xs font-medium text-ink-2 mb-1.5">Max opens</div>
                        <Dropdown
                          label="Max opens"
                          options={MAX_OPENS_OPTIONS}
                          selected={maxOpensIdx}
                          onChange={setMaxOpensIdx}
                        />
                      </div>
                    </div>

                    {/* Password protection toggle */}
                    <div className="mb-[18px]">
                      <label className="flex items-center gap-3 cursor-pointer mb-2">
                        <BBToggle
                          on={passwordEnabled}
                          aria-label="Require password"
                          onChange={(on) => {
                            setPasswordEnabled(on)
                            if (!on) { setPassphrase(''); setError(null) }
                          }}
                        />
                        <span className="text-[13px] font-medium text-ink">Require password</span>
                      </label>
                      {passwordEnabled && (
                        <>
                          <div className="flex items-center gap-2 border border-line rounded-md bg-paper px-3 py-2 transition-all focus-within:ring-2 focus-within:ring-amber/30 focus-within:border-amber-deep mb-1.5">
                            <Icon name="lock" size={13} className="text-ink-3 shrink-0" />
                            <input
                              id="share-passphrase"
                              type={showPassphrase ? 'text' : 'password'}
                              value={passphrase}
                              onChange={(e) => { setPassphrase(e.currentTarget.value); setError(null) }}
                              placeholder="Enter a password for recipients"
                              autoComplete="new-password"
                              className="flex-1 bg-transparent text-[13px] text-ink outline-none placeholder:text-ink-4"
                            />
                            {passphrase && (
                              <button
                                type="button"
                                onClick={() => setShowPassphrase((v) => !v)}
                                className="text-ink-3 hover:text-ink-2 transition-colors shrink-0"
                                aria-label={showPassphrase ? 'Hide password' : 'Show password'}
                              >
                                <Icon name={showPassphrase ? 'eye-off' : 'eye'} size={13} />
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={generatePassphrase}
                              className="text-[11px] text-amber-deep font-medium hover:text-amber transition-colors shrink-0 border-l border-line pl-2 ml-1"
                            >
                              Generate
                            </button>
                          </div>
                          <p className="text-[11px] text-ink-3">
                            Recipients must enter this before the file decrypts. Share it separately.
                          </p>
                        </>
                      )}
                    </div>

                    {/* Task 1545, finding 3: this surface used to show a
                        free-tier nudge claiming passphrase/custom expiry
                        "won't work" on Free — false, the server applies both
                        unconditionally for every plan (only a flat 50-share
                        count cap is plan-gated, see shares.rs create_share).
                        Removed rather than left lying to users about a
                        security setting they just configured. See task 1545
                        notes for the product question (should this actually
                        become a real Basic-tier gate?) queued for Guus. */}

                    {/* End-to-end encrypted lead-in. Double-encrypted is the
                        only mode for new shares (task 0538) — no opt-out. */}
                    <div className="mb-[18px]">
                      <div className="px-3 py-2.5 bg-amber-bg border border-amber/30 rounded-md">
                        <div className="flex items-center gap-1.5 mb-1">
                          <Icon name="shield" size={12} className="text-amber-deep" />
                          <span className="text-[12px] font-semibold text-amber-deep">
                            End-to-end encrypted — Beebeeb cannot decrypt this share.
                          </span>
                        </div>
                        {/* Task 1690: the share is one whole — the key travels
                            inside the link. */}
                        <p className="text-[11px] text-ink-2 leading-relaxed">
                          The decryption key is embedded in the link (as a #key= fragment) and never reaches our servers.
                        </p>
                      </div>
                    </div>

                    {error && (
                      <div className="mb-4 px-3 py-2 bg-red/10 border border-red/20 rounded-md text-xs text-red-text">
                        {error}
                      </div>
                    )}

                    {/* Task 2238 — a folder link is a snapshot of the files
                        below it: flat, immutable, capped (bundle spec 0417). */}
                    {folderMode && (
                      <FolderSnapshotNotes scan={folderScan} error={folderScanError} />
                    )}
                    <BBButton
                      variant="amber"
                      size="lg"
                      className="w-full justify-center gap-2"
                      onClick={handleGenerate}
                      disabled={loading || folderBlocked}
                    >
                      <Icon name="lock" size={13} />
                      {loading ? 'Generating...' : 'Generate encrypted link'}
                    </BBButton>
                  </>
                ) : (
                  /* Invite form */
                  <InviteForm
                    fileId={fileId}
                    file={file}
                    isFolder={isFolder}
                    onSuccess={(email) => { setInviteDone(email); onShared?.() }}
                    onRateLimitFeedback={() => setFeedbackOpen(true)}
                  />
                )}
              </>
            )}
          </div>
        </div>
      </div>

      <FeedbackDialog
        open={feedbackOpen}
        onClose={() => setFeedbackOpen(false)}
        defaultCategory="Sharing limits"
      />
    </>
  )
}

/**
 * Task 2237b — a shared FOLDER gets its own panel (members + live links).
 *
 * The wrapper is deliberately thin: a folder goes to the panel, which asks the
 * `shared_folders_v1` flag and falls back to the 2238 snapshot-bundle body
 * below when it is off.
 */
export function ShareDialog(props: ShareDialogProps) {
  const folderMode = !!props.isFolder && (props.bundleFiles?.length ?? 0) <= 1
  if (props.open && folderMode) {
    return (
      <FolderSharePanel
        open
        folderId={props.fileId}
        folderName={props.fileName}
        onClose={props.onClose}
        onShared={props.onShared}
        bundleFallback={() => <ShareDialogBundleBody {...props} />}
      />
    )
  }
  return <ShareDialogBundleBody {...props} />
}
