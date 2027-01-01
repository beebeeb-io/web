// The invite form for one person (a file or a folder), its success state and
// its rate-limit messages. Used by the share dialog and the folder share panel.
import { useState, useRef, useEffect, useCallback } from 'react'
import { ApiError, BBButton, Icon } from '@beebeeb/shared'
import {
  createInvite,
  resolveSharingContact,
  approveInvite,
  type DriveFile,
} from '../lib/api'
import type { InvitePermission } from '../lib/api-shares'
import { toBase64, fromBase64, zeroize, encryptFileKeyForSharing } from '../lib/crypto'
import { buildFolderInvite, encryptFolderKeyForRecipient } from '../lib/folder-share-crypto'
import { ensureOwnerFolderKey } from '../lib/folder-link-create'
import { useKeys } from '../lib/key-context'
import { userFriendlyError } from '../lib/user-friendly-error'
import { sharedFoldersEnabledForWrite } from '../lib/use-feature-flag'
import { FOLDER_NEEDS_UPGRADE } from '../lib/folder-upgrade'
import { assertShareableRow, shareFileKey, FileCannotBeSharedError } from '../lib/share-file-key'

// ─── Rate limit error parsing ────────────────────────

export interface RateLimitInfo {
  limit_type: 'hourly' | 'daily' | 'per_file'
  retry_after_seconds?: number
}

/** Null for every other 429, which reads as a plain "try again in a moment". */
export function parseRateLimitError(error: unknown): RateLimitInfo | null {
  if (!(error instanceof ApiError) || error.status !== 429) return null
  const { limit_type: type, retry_after: seconds } = error.details ?? {}
  if (type !== 'hourly' && type !== 'daily' && type !== 'per_file') return null
  return { limit_type: type, retry_after_seconds: typeof seconds === 'number' ? seconds : undefined }
}

// ─── Invite section (blind sharing) ──────────────────

export function InviteForm({
  fileId,
  file,
  isFolder,
  chooseAccess = false,
  autoFocus = true,
  onSuccess,
  onRateLimitFeedback,
}: {
  fileId: string
  file?: DriveFile
  isFolder?: boolean
  /** Folder invites: show the Access choice and send it with the invite. */
  chooseAccess?: boolean
  /** Take the focus when the form appears. Off where the form is one part of a larger panel. */
  autoFocus?: boolean
  onSuccess: (email: string) => void
  onRateLimitFeedback: () => void
}) {
  const { getMasterKey, getFileKey, getFileKeyForFile } = useKeys()
  const [email, setEmail] = useState('')
  const [permission, setPermission] = useState<InvitePermission>('read')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [rateLimitInfo, setRateLimitInfo] = useState<RateLimitInfo | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (autoFocus) inputRef.current?.focus()
  }, [autoFocus])

  const [progress, setProgress] = useState<string | null>(null)

  function isEmail(value: string): boolean {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)
  }

  const handleInvite = useCallback(async () => {
    const raw = email.trim()
    if (!raw) {
      setError('Enter a valid email address.')
      return
    }

    setLoading(true)
    setError(null)
    setRateLimitInfo(null)
    setProgress(null)

    try {
      let recipientEmail = raw.toLowerCase()
      let resolvedLabel: string | null = null

      if (!isEmail(raw)) {
        const contact = await resolveSharingContact(raw)
        if (!contact) {
          setError('Use an email address to invite someone new.')
          setLoading(false)
          return
        }
        recipientEmail = contact.email.toLowerCase()
        resolvedLabel = contact.username ? `@${contact.username} · ${contact.email}` : contact.email
      }

      if (isFolder) {
        // Folder sharing flow. Key rule (task 2133): reuse the folder's key
        // (newest openable key among status-active invites); mint only when the
        // folder has no active invite. The invite also carries the key's id so
        // the server can refuse a different key for an already-keyed folder.
        const masterKey = getMasterKey()
        setProgress('Checking folder key...')
        // L7b: with shared folders on, a folder invite registers the folder's
        // custody record first, so the invite and every later share are L7.
        // The flag is read here, at send time (rv-web198c P3: never a legacy
        // invite from a click made while it loads), and that read is bounded
        // (rv-web198d P3), so the invite never waits on it for good. A failed
        // read aborts the invite; it is never taken as "off" (rv-web198e P3).
        if (await sharedFoldersEnabledForWrite()) {
          const registered = await ensureOwnerFolderKey(fileId, masterKey)
          registered.fill(0)
        }
        const { folderKey, payload } = await buildFolderInvite(masterKey, fileId, (_s, done, total) => {
          // A hundred steps, also for a folder with thousands of items.
          if (done === total || done % Math.ceil(total / 100) === 0) setProgress(`Encrypting keys: ${done}/${total}`)
        })
        try {
          setProgress('Creating invite...')
          // The recipient-encrypted folder key is set later by the approve endpoint
          // (which writes to the encrypted_file_key column for both file and folder shares).
          // We can only encrypt for the recipient once their public key is known — either
          // immediately on auto-claim below, or when the sender approves after the
          // recipient signs up and claims.
          const result = await createInvite(
            fileId,
            recipientEmail,
            payload,
            chooseAccess ? permission : undefined,
          )

          // Auto-approve when the recipient already has an account and the server
          // auto-claimed: encrypt the folder key for their pubkey and call approve.
          if (result.recipient_public_key && result.status === 'claimed') {
            try {
              const recipientPubKey = fromBase64(result.recipient_public_key)
              const encFolderKey = await encryptFolderKeyForRecipient(
                masterKey, recipientPubKey, fileId, folderKey,
              )
              await approveInvite(result.invite_id, toBase64(encFolderKey))
            } catch {
              // Approval failed — invite stays claimed, sender can retry approval later.
            }
          }
        } finally {
          zeroize(folderKey)
        }
      } else {
        // Single file sharing flow. 2326 review2 P3-3: a request row has no key
        // a recipient could ever open, so refuse with the L15 copy BEFORE an
        // invite exists (the key lookup below only runs for a claimed invite,
        // and its refusal used to be swallowed by the approval catch).
        assertShareableRow(file)
        const result = await createInvite(fileId, recipientEmail)

        if (result.recipient_public_key && result.status === 'claimed') {
          try {
            const masterKey = getMasterKey()
            // SF-0002 W8: the key that opens this row (a repaired row's is not
            // the plain derivation), so the recipient's copy opens it.
            const fileKey = await shareFileKey(fileId, { file, getFileKey, getFileKeyForFile })
            const recipientPubKey = fromBase64(result.recipient_public_key)

            const { encryptedFileKey, nonce } = await encryptFileKeyForSharing(
              masterKey,
              recipientPubKey,
              fileId,
              fileKey,
            )
            zeroize(fileKey)

            const combined = new Uint8Array(nonce.length + encryptedFileKey.length)
            combined.set(nonce, 0)
            combined.set(encryptedFileKey, nonce.length)

            await approveInvite(result.invite_id, toBase64(combined))
          } catch {
            // Approval failed — invite is still claimed, sender can approve later
          }
        }
      }

      onSuccess(resolvedLabel ?? recipientEmail)
    } catch (e) {
      const rateLimit = parseRateLimitError(e)
      if (rateLimit) {
        setRateLimitInfo(rateLimit)
      } else {
        setError(e instanceof FileCannotBeSharedError ? e.message : userFriendlyError(e))
      }
    } finally {
      setLoading(false)
      setProgress(null)
    }
  }, [email, permission, chooseAccess, fileId, file, isFolder, onSuccess, getMasterKey, getFileKey, getFileKeyForFile])

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'Enter' && !loading) {
        e.preventDefault()
        handleInvite()
      }
    },
    [handleInvite, loading],
  )

  const rateLimitMessage = rateLimitInfo ? (() => {
    switch (rateLimitInfo.limit_type) {
      case 'hourly': {
        const minutes = rateLimitInfo.retry_after_seconds
          ? Math.ceil(rateLimitInfo.retry_after_seconds / 60)
          : undefined
        return {
          text: `50 invites this hour — that's the limit. We do this to prevent spam.${minutes ? ` It resets in ${minutes}m.` : ''} If this is blocking real work, `,
          hasLink: true,
        }
      }
      case 'daily':
        return {
          text: '200 invites today — limit reached. We do this to prevent spam.',
          hasLink: false,
        }
      case 'per_file':
        return {
          text: "This file is shared with 20 people — that's the maximum.",
          hasLink: false,
        }
    }
  })() : null

  return (
    <div>
      {/* Email input */}
      <label htmlFor="share-recipient" className="block text-xs font-medium text-ink-2 mb-1.5">
        Recipient email or handle
      </label>
      <div className="flex items-center gap-2 border border-line rounded-md bg-paper px-3 py-2 mb-4 focus-within:ring-2 focus-within:ring-amber/30 focus-within:border-amber-deep transition-all">
        <Icon name="mail" size={13} className="text-ink-3 shrink-0" />
        <input
          id="share-recipient"
          ref={inputRef}
          type="text"
          value={email}
          onChange={(e) => {
            setEmail(e.target.value)
            setError(null)
            setRateLimitInfo(null)
          }}
          onKeyDown={handleKeyDown}
          placeholder="colleague@example.com or @username"
          className="flex-1 bg-transparent text-[13px] text-ink outline-none placeholder:text-ink-4"
        />
      </div>

      {chooseAccess && (
        <label htmlFor="share-access" className="mb-4 flex flex-col gap-1 text-xs text-ink-2">
          <span>Access</span>
          <select
            id="share-access"
            value={permission}
            onChange={(e) => setPermission(e.target.value as InvitePermission)}
            className="rounded-lg border border-line bg-paper px-2 py-1.5 text-sm text-ink"
          >
            <option value="read">Can view</option>
            <option value="add">Can add files</option>
            <option value="write">Can edit</option>
          </select>
        </label>
      )}

      {progress && (
        <div className="mb-4 px-3 py-2 bg-amber-bg border border-amber/20 rounded-md text-xs text-ink-2 font-mono">
          {progress}
        </div>
      )}

      {error && (
        // Contract 2237 §2: "needs the upgrade" is a fact about the folder, not
        // a failed action, so it reads as a notice rather than an error.
        <div
          className={
            error === FOLDER_NEEDS_UPGRADE
              ? 'mb-4 px-3 py-2 bg-paper-2 border border-line rounded-md text-xs text-ink-2'
              : 'mb-4 px-3 py-2 bg-red/10 border border-red/20 rounded-md text-xs text-red-text'
          }
        >
          {error}
        </div>
      )}

      {rateLimitMessage && (
        <div className="mb-4 px-3 py-2 bg-amber-bg border border-amber/20 rounded-md text-xs text-ink-2">
          {rateLimitMessage.text}
          {rateLimitMessage.hasLink && (
            <button
              type="button"
              onClick={onRateLimitFeedback}
              className="text-amber-deep underline underline-offset-2 hover:text-amber transition-colors"
            >
              let us know
            </button>
          )}
          {rateLimitMessage.hasLink && '.'}
        </div>
      )}

      <BBButton
        variant="amber"
        size="lg"
        className="w-full justify-center gap-2"
        onClick={handleInvite}
        disabled={loading}
      >
        <Icon name="mail" size={13} />
        {loading ? 'Sending...' : 'Send invite'}
      </BBButton>

      <div className="flex items-center gap-1.5 mt-3 text-[11.5px] text-ink-3">
        <Icon name="shield" size={11} className="text-amber-deep" />
        They'll get an email with instructions. Key exchange happens when they accept.
      </div>
    </div>
  )
}

// ─── Success state for invite ────────────────────────

export function InviteSuccess({
  email,
  onDone,
}: {
  email: string
  onDone: () => void
}) {
  return (
    <div className="text-center py-2">
      <div className="w-10 h-10 mx-auto mb-3 rounded-full bg-green/10 flex items-center justify-center">
        <Icon name="check" size={18} className="text-green-text" />
      </div>
      <p className="text-sm font-medium text-ink mb-1">Invite sent</p>
      <p className="text-xs text-ink-3 mb-1">
        <span className="font-mono text-ink-2">{email}</span> will receive an email with instructions.
      </p>
      <p className="text-xs text-ink-3 mb-4">
        You'll be notified when they accept.
      </p>
      <div className="flex items-center gap-1.5 justify-center text-[11.5px] text-ink-3 mb-4">
        <Icon name="shield" size={11} className="text-amber-deep" />
        End-to-end encrypted. Key exchange happens on accept.
      </div>
      <BBButton size="md" onClick={onDone} className="mx-auto">
        Done
      </BBButton>
    </div>
  )
}
