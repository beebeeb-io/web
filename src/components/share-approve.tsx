// The pending-share approval prompt for a recipient.
import { useState, useEffect, useCallback, useRef } from 'react'
import { BBButton } from '@beebeeb/shared'
import { Icon } from '@beebeeb/shared'
import { useToast } from './toast'
import {
  getPendingApprovals,
  approveInvite,
  denyInvite,
  type ShareInvite,
} from '../lib/api'
import { useKeys } from '../lib/key-context'
import { fromBase64, toBase64 } from '../lib/crypto'
import { buildApprovalKeyBlob } from '../lib/approve-invite-crypto'
import { userFriendlyError } from '../lib/user-friendly-error'

interface ShareApproveProps {
  onUpdate?: () => void
  /** A new value reads the requests again. */
  refresh?: number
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
  if (days < 7) return `${days}d ago`
  const weeks = Math.floor(days / 7)
  return `${weeks}w ago`
}

export function ShareApprove({ onUpdate, refresh }: ShareApproveProps) {
  const { getFileKey, getMasterKey, isUnlocked } = useKeys()
  const { showToast } = useToast()

  const [invites, setInvites] = useState<ShareInvite[]>([])
  const [loading, setLoading] = useState(true)
  /** The requests that are being answered; each stays busy until its own answer. */
  const [answering, setAnswering] = useState<ReadonlySet<string>>(new Set())
  const setBusy = (id: string, busy: boolean) =>
    setAnswering((current) => {
      const next = new Set(current)
      if (busy) next.add(id)
      else next.delete(id)
      return next
    })

  const lastRead = useRef(0)
  const fetchInvites = useCallback(async () => {
    const mine = ++lastRead.current
    try {
      const pending = await getPendingApprovals()
      if (mine === lastRead.current) setInvites(pending)
    } catch (err) {
      console.error('[ShareApprove] Failed to load pending approvals:', err)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void fetchInvites()
  }, [fetchInvites, refresh])

  const handleApprove = useCallback(
    async (invite: ShareInvite) => {
      if (!isUnlocked) {
        showToast({
          icon: 'lock',
          title: 'Vault is locked',
          description: 'Unlock your vault to approve share requests.',
          danger: true,
        })
        return
      }

      if (!invite.recipient_public_key) {
        showToast({
          icon: 'x',
          title: 'Cannot approve',
          description: 'Recipient has not set up encryption yet.',
          danger: true,
        })
        return
      }

      setBusy(invite.id, true)

      try {
        const masterKey = getMasterKey()
        const recipientPubKey = fromBase64(invite.recipient_public_key)

        // Branches on invite.is_folder_share (task 1545, finding 1): a
        // folder-share invite must be approved with the RANDOM folder key
        // that every child file's key is wrapped under, not a deterministic
        // per-file key. See approve-invite-crypto.ts for the full history.
        const combined = await buildApprovalKeyBlob(
          invite,
          masterKey,
          recipientPubKey,
          getFileKey,
        )

        await approveInvite(invite.id, toBase64(combined))

        // Remove from local state
        setInvites((prev) => prev.filter((i) => i.id !== invite.id))

        showToast({
          icon: 'check',
          title: 'Share approved',
          description: `${invite.recipient_email} can now access the file.`,
        })

        onUpdate?.()
      } catch (e) {
        showToast({
          icon: 'x',
          title: 'Failed to approve',
          description: userFriendlyError(e),
          danger: true,
        })
      } finally {
        setBusy(invite.id, false)
      }
    },
    [isUnlocked, getMasterKey, getFileKey, showToast, onUpdate],
  )

  const handleDeny = useCallback(
    async (invite: ShareInvite) => {
      setBusy(invite.id, true)

      try {
        await denyInvite(invite.id)

        // Remove from local state
        setInvites((prev) => prev.filter((i) => i.id !== invite.id))

        showToast({
          icon: 'x',
          title: 'Share denied',
          description: `Request from ${invite.recipient_email} was denied.`,
        })

        onUpdate?.()
      } catch (e) {
        showToast({
          icon: 'x',
          title: 'Failed to deny',
          description: userFriendlyError(e),
          danger: true,
        })
      } finally {
        setBusy(invite.id, false)
      }
    },
    [showToast, onUpdate],
  )

  // Render nothing while loading or if empty
  if (loading || invites.length === 0) return null

  return (
    <div className="flex flex-col gap-2">
      {invites.map((invite) => {
        const isProcessing = answering.has(invite.id)

        return (
          <div
            key={invite.id}
            className="flex items-center gap-3 border border-line rounded-lg bg-paper px-4 py-3 transition-colors"
            style={{ borderLeftWidth: 3, borderLeftColor: 'oklch(0.82 0.17 84)' }}
          >
            {/* Icon */}
            <div className="shrink-0 w-[30px] h-[30px] rounded-[8px] bg-amber-bg flex items-center justify-center">
              <Icon name="mail" size={13} className="text-amber-deep" />
            </div>

            {/* Content */}
            <div className="flex-1 min-w-0">
              <div className="text-[13px] font-medium text-ink leading-snug truncate">
                <span className="font-mono text-xs">{invite.recipient_email}</span>
                {' '}wants access
              </div>
              <div className="text-[11.5px] text-ink-3 mt-0.5 leading-snug">
                Encrypted file
                {invite.claimed_at && (
                  <span className="ml-1.5 text-ink-4">
                    — claimed {timeAgo(invite.claimed_at)}
                  </span>
                )}
              </div>
            </div>

            {/* Actions */}
            <div className="shrink-0 flex items-center gap-1.5">
              <BBButton
                variant="amber"
                size="sm"
                disabled={isProcessing}
                onClick={() => handleApprove(invite)}
                className="gap-1"
              >
                <Icon name="check" size={11} />
                {isProcessing ? 'Encrypting...' : 'Approve'}
              </BBButton>
              <BBButton
                variant="ghost"
                size="sm"
                disabled={isProcessing}
                onClick={() => handleDeny(invite)}
                className="text-ink-3 hover:text-red-text"
              >
                Deny
              </BBButton>
            </div>
          </div>
        )
      })}
    </div>
  )
}
