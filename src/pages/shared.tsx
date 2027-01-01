// The /shared route: shares received and sent.
import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { BBButton } from '@beebeeb/shared'
import { BBChip } from '@beebeeb/shared'
import { DriveLayout } from '../components/drive-layout'
import { Icon } from '@beebeeb/shared'
import { FileList } from '../components/file-list'
import { ShareActivity } from '../components/share-activity'
import { ShareApprove } from '../components/share-approve'
import { ShareDialog } from '../components/share-dialog'
import { isFolderPersonShare, SharePermissions } from '../components/share-permissions'
import { SharedContextMenu, type SharedMenuTab } from '../components/shared-context-menu'
import { useToast } from '../components/toast'
import {
  getSentInvites,
  getIncomingInvites,
  getShareStats,
  listMyShares,
  revokeShare,
  cancelInvite,
  claimInvite,
  resendInvite,
  withdrawInvite,
  hideInvite,
  declineInvite,
  type ShareInvite,
  type ShareStats,
  type DriveFile,
  type MyShare,
} from '../lib/api'
import { useKeys } from '../lib/key-context'
import { buildShareLink, canRebuildShareLink } from '../lib/share-link'
import { userFriendlyError } from '../lib/user-friendly-error'
import { runEach } from '../lib/bulk-outcome'
import { bulkToast } from '../lib/bulk-toast'
import { readNameMetadata, decryptManyNames, decryptChunk, fromBase64, x25519SharedSecret, deriveShareKey, deriveX25519Private, zeroize } from '../lib/crypto'
import { encryptedDownload } from '../lib/encrypted-download'
import { encryptedUpload } from '../lib/encrypted-upload'
import { ownedItem } from '../lib/owned-item'
import { readSharedFolderName } from '../lib/shared-folder-name'
import { useCoalescedWsEvent } from '../lib/ws-context'
import { EmptyShared } from '../components/empty-states/empty-shared'
import { LoadingSkeleton, SectionHeader } from './shared/sections'
import { SharedLinkCard } from './shared/share-link-card'
import { SharedInviteRow } from './shared/shared-invite-row'
import { sharedItemOf, sharedItemFile } from './shared/shared-item'
import { useShareNames, type SealedName } from './shared/use-share-names'

// ─── Helpers ───────────────────────────────────────

export { bundleChipLabel } from './shared/format'

interface ReceivedName extends SealedName {
  invite: ShareInvite
}

const receivedName = (invite: ShareInvite): ReceivedName => ({
  rowId: invite.id,
  fileId: invite.file_id,
  sealed: invite.file_name_encrypted ?? '',
  invite,
})

/** The key of a file somebody shared with this account, sealed between the two of them. */
async function openInviteFileKey(invite: ShareInvite, myPrivate: Uint8Array): Promise<Uint8Array> {
  if (!invite.sender_public_key || !invite.encrypted_file_key) {
    throw new Error('Missing encryption data for this share')
  }
  const sharedSecret = await x25519SharedSecret(myPrivate, fromBase64(invite.sender_public_key))
  try {
    const shareKey = await deriveShareKey(sharedSecret, new TextEncoder().encode(invite.file_id))
    try {
      const sealed = fromBase64(invite.encrypted_file_key)
      return await decryptChunk(shareKey, sealed.slice(0, 12), sealed.slice(12))
    } finally {
      zeroize(shareKey)
    }
  } finally {
    zeroize(sharedSecret)
  }
}

function inviteToFile(invite: ShareInvite, subtitle: string): DriveFile {
  return sharedItemFile(sharedItemOf({
    id: invite.id,
    name_encrypted: invite.file_name_encrypted ?? 'Encrypted file',
    mime_type: subtitle,
    size_bytes: invite.size_bytes ?? 0,
    is_folder: invite.is_folder ?? invite.is_folder_share ?? false,
    is_trashed: false,
    parent_id: null,
    chunk_count: invite.chunk_count ?? 1,
    is_starred: false,
    has_thumbnail: false,
    created_at: invite.created_at,
    updated_at: invite.approved_at ?? invite.created_at,
  }))
}

// ─── Tab types ───────────────────────────────────

type TabId = 'with-me' | 'by-me' | 'pending'

// ─── Component ───────────────────────────────────

export function Shared() {
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const { isUnlocked, getMasterKey, getFileKey } = useKeys()
  const { showToast } = useToast()
  const [tab, setTab] = useState<TabId>(() => {
    const p = searchParams.get('tab')
    if (p === 'by-me' || p === 'pending') return p
    return 'with-me'
  })
  /** The lists that were read, or could not be: the others still show their skeleton. */
  const [ready, setReady] = useState({ sent: false, incoming: false, links: false })
  /** Goes up with every read of the lists; the approvals are read along. */
  const [reads, setReads] = useState(0)

  // Share stats
  const [stats, setStats] = useState<ShareStats | null>(null)

  // "With me" state — approved incoming invites
  const [withMeInvites, setWithMeInvites] = useState<ShareInvite[]>([])

  // "By me" state — approved sent invites
  const [sentApproved, setSentApproved] = useState<ShareInvite[]>([])

  // Direct share links (from share-dialog, not invite flow)
  const [myShareLinks, setMyShareLinks] = useState<MyShare[]>([])
  // Which share link has its insights panel expanded
  const [expandedShareId, setExpandedShareId] = useState<string | null>(null)
  const [revokingShareId, setRevokingShareId] = useState<string | null>(null)
  const [revokingAll, setRevokingAll] = useState(false)

  // "Pending" state
  const [sentInvited, setSentInvited] = useState<ShareInvite[]>([])
  const [sentDeclined, setSentDeclined] = useState<ShareInvite[]>([])
  const [incomingInvited, setIncomingInvited] = useState<ShareInvite[]>([])
  const [incomingClaimed, setIncomingClaimed] = useState<ShareInvite[]>([])

  // Context menu
  const [ctxMenu, setCtxMenu] = useState<{
    open: boolean; x: number; y: number; inviteId: string; tab: SharedMenuTab;
    status?: 'invited' | 'claimed'; role?: 'sender' | 'recipient'; canReshare?: boolean; isFolder?: boolean;
  }>({ open: false, x: 0, y: 0, inviteId: '', tab: 'with-me' })

  // Permissions popover
  const [permPopover, setPermPopover] = useState<{
    open: boolean; x: number; y: number; inviteId: string;
    recipientEmail: string; canReshare: boolean; expiresAt: string | null; isFolder: boolean;
  }>({ open: false, x: 0, y: 0, inviteId: '', recipientEmail: '', canReshare: false, expiresAt: null, isFolder: false })

  // Activity modal
  const [activityInviteId, setActivityInviteId] = useState<string | null>(null)

  // Forward share dialog
  const [forwardFileId, setForwardFileId] = useState<string | null>(null)
  const [forwardFileName, setForwardFileName] = useState<string>('')
  const [forwardFileSize, setForwardFileSize] = useState(0)
  const [forwardIsFolder, setForwardIsFolder] = useState(false)

  // Multi-select
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const lastClickedIdRef = useRef<string | null>(null)

  // ─── Fetch all data ────────────────────────────

  // Each list shows as soon as it is here. Read again, a list stays on screen
  // until its new rows are in, and one that could not be read stays as it was.
  const lastRead = useRef(0)
  const fetchAll = useCallback(async () => {
    const mine = ++lastRead.current
    setReads(mine)
    const read = async <T,>(list: Promise<T>, put: (rows: T) => void) => {
      const rows = await list
      if (mine === lastRead.current) put(rows)
    }
    const lists = await Promise.allSettled([
      read(getSentInvites(), (sent) => {
        setSentApproved(sent.filter((i) => i.status === 'approved'))
        setSentInvited(sent.filter((i) => i.status === 'invited'))
        setSentDeclined(sent.filter((i) => i.status === 'declined'))
        setReady((before) => ({ ...before, sent: true }))
      }),
      read(getIncomingInvites(), (incoming) => {
        setWithMeInvites(incoming.filter((i) => i.status === 'approved'))
        setIncomingInvited(incoming.filter((i) => i.status === 'invited'))
        setIncomingClaimed(incoming.filter((i) => i.status === 'claimed'))
        setReady((before) => ({ ...before, incoming: true }))
      }),
      read(listMyShares(), (links) => {
        setMyShareLinks(links.filter((s) => !s.revoked))
        setReady((before) => ({ ...before, links: true }))
      }),
      read(getShareStats(), setStats).catch(() => undefined),
    ])
    if (mine !== lastRead.current) return
    setReady({ sent: true, incoming: true, links: true })
    if (lists.some((list) => list.status === 'rejected')) {
      showToast({ icon: 'x', title: 'Failed to load shared items', danger: true })
    }
  }, [showToast])

  useEffect(() => {
    void fetchAll()
    // A page that is gone takes no more answers.
    return () => { lastRead.current += 1 }
  }, [fetchAll])

  // Real-time: refresh share list when shares are created or revoked
  useCoalescedWsEvent(['share.created', 'share.revoked', 'share_invite.changed', 'share_invite.ended'], 300, () => void fetchAll())

  // ─── Names ─────────────────────────────────────

  const received = useMemo(() => ({
    files: withMeInvites.filter((i) => !i.is_folder_share).map(receivedName),
    folders: withMeInvites.filter((i) => i.is_folder_share).map(receivedName),
  }), [withMeInvites])
  const own = useMemo((): SealedName[] => [
    ...myShareLinks.map((share) => ({ rowId: share.id, fileId: share.file_id, sealed: share.file.name_encrypted })),
    ...sentApproved.map((i) => ({ rowId: i.id, fileId: i.file_id, sealed: i.file_name_encrypted ?? '' })),
  ], [myShareLinks, sentApproved])

  const ownNames = useShareNames(own, isUnlocked, async (rows) => {
    const keys = await Promise.all(rows.map((row) => getFileKey(row.fileId).catch(() => null)))
    const opened = await decryptManyNames(rows.flatMap((row, i) => {
      const fileKey = keys[i]
      return fileKey ? [{ id: row.rowId, fileKey, nameEncrypted: row.sealed }] : []
    }))
    const byRow = new Map(opened.map((read) => [read.id, read]))
    return rows.map(({ rowId }) => {
      const read = byRow.get(rowId)
      return read?.name === undefined || read.error !== undefined
        ? null
        : { name: read.name, mimeType: read.mimeType ?? null, takenMs: read.takenMs ?? null }
    })
  })

  const receivedFileNames = useShareNames(received.files, isUnlocked, async (rows) => {
    const masterKey = getMasterKey()
    const myPrivate = await deriveX25519Private(masterKey).finally(() => zeroize(masterKey))
    try {
      return await Promise.all(rows.map(async ({ invite, sealed }) => {
        try {
          const fileKey = await openInviteFileKey(invite, myPrivate)
          try {
            // Core's display reader (task 1943): the name subkey first, then
            // the legacy raw key, and the NAME out of a {name, mime_type}.
            const { name, mimeType, takenMs } = await readNameMetadata(fileKey, sealed)
            return { name, mimeType: mimeType ?? null, takenMs }
          } finally {
            zeroize(fileKey)
          }
        } catch {
          return null
        }
      }))
    } finally {
      zeroize(myPrivate)
    }
  })

  const receivedFolderNames = useShareNames(received.folders, isUnlocked, async (rows) => {
    const masterKey = getMasterKey()
    try {
      return await Promise.all(rows.map(({ invite }) => readSharedFolderName(invite, masterKey).catch(() => null)))
    } finally {
      zeroize(masterKey)
    }
  })

  const withMeNames = useMemo(
    () => ({ ...receivedFileNames, ...receivedFolderNames }),
    [receivedFileNames, receivedFolderNames],
  )

  // Clear selection on tab change
  useEffect(() => {
    setSelectedIds(new Set())
    lastClickedIdRef.current = null
  }, [tab])

  function displayName(invite: ShareInvite): string {
    return withMeNames[invite.id] ?? (invite.is_folder_share ? 'Shared folder' : 'Shared file')
  }

  // ─── Workspace suggestion (hidden until spec 009 ships) ─────────────
  // The team suggestion banner + /team page are hidden pre-launch.
  // All team-suggestion state below is commented out; restore when
  // encrypted team workspaces (spec 009) are implemented.
  //
  // const TEAM_SUGGESTION_THRESHOLD = 3
  // const TEAM_SUGGESTION_DISMISS_KEY = 'bb_team_suggest_dismissed'
  // const [dismissedRecipients, setDismissedRecipients] = useState<Set<string>>(() => {
  //   try {
  //     const raw = localStorage.getItem(TEAM_SUGGESTION_DISMISS_KEY)
  //     return new Set(raw ? (JSON.parse(raw) as string[]) : [])
  //   } catch { return new Set() }
  // })

  // teamSuggestion + dismissTeamSuggestion hidden until spec 009 (team
  // encryption) ships — the suggestion banner pointed to /team which is a
  // placeholder page that would embarrass us at launch.
  // const teamSuggestion = useMemo(() => {
  //   const counts = new Map<string, number>()
  //   for (const invite of sentApproved) {
  //     const email = invite.recipient_email
  //     if (!email || dismissedRecipients.has(email)) continue
  //     counts.set(email, (counts.get(email) ?? 0) + 1)
  //   }
  //   let topEmail: string | null = null
  //   let topCount = 0
  //   for (const [email, count] of counts) {
  //     if (count > topCount) { topEmail = email; topCount = count }
  //   }
  //   if (!topEmail || topCount < TEAM_SUGGESTION_THRESHOLD) return null
  //   return { recipientEmail: topEmail, shareCount: topCount }
  // }, [sentApproved, dismissedRecipients])
  //
  // const dismissTeamSuggestion = useCallback((email: string) => {
  //   setDismissedRecipients((prev) => {
  //     const next = new Set(prev)
  //     next.add(email)
  //     try { localStorage.setItem(TEAM_SUGGESTION_DISMISS_KEY, JSON.stringify([...next])) } catch {}
  //     return next
  //   })
  // }, [])

  // ─── Actions ──────────────────────────────────

  const handleCancelInvite = useCallback(async (invite: ShareInvite) => {
    try {
      await cancelInvite(invite.id)
      setSentInvited((prev) => prev.filter((i) => i.id !== invite.id))
      showToast({ icon: 'check', title: 'Invite cancelled', description: `Invite to ${invite.recipient_email} was cancelled.` })
    } catch (e) {
      showToast({ icon: 'x', title: 'Failed to cancel', description: userFriendlyError(e), danger: true })
    }
  }, [showToast])

  // ─── Derive file key from a shared invite ─────

  async function deriveSharedFileKey(invite: ShareInvite): Promise<Uint8Array> {
    const masterKey = getMasterKey()
    const myPrivate = await deriveX25519Private(masterKey).finally(() => zeroize(masterKey))
    try {
      return await openInviteFileKey(invite, myPrivate)
    } finally {
      zeroize(myPrivate)
    }
  }

  /** One request per row at a time: pressing again while it runs does nothing. */
  const running = useRef(new Set<string>())
  async function once(id: string, work: () => Promise<void>) {
    if (running.current.has(id)) return
    running.current.add(id)
    try {
      await work()
    } finally {
      running.current.delete(id)
    }
  }

  // ─── Context menu action handler ──────────────

  const handleSharedAction = useCallback(async (action: string, inviteId: string) => {
    switch (action) {
      case 'download': {
        const invite = withMeInvites.find((i) => i.id === inviteId)
        if (!invite) break
        try {
          const fileKey = await deriveSharedFileKey(invite)
          try {
            await encryptedDownload(
              invite.file_id,
              fileKey,
              invite.file_name_encrypted ?? '',
              invite.mime_type ?? 'application/octet-stream',
              invite.chunk_count ?? 1,
              invite.size_bytes ?? 0,
            )
          } finally {
            zeroize(fileKey)
          }
        } catch (e) {
          showToast({ icon: 'x', title: 'Download failed', description: userFriendlyError(e), danger: true })
        }
        break
      }
      case 'save-copy': {
        const invite = withMeInvites.find((i) => i.id === inviteId)
        if (!invite) break
        try {
          showToast({ icon: 'folder', title: 'Saving copy...', description: 'Downloading, re-encrypting, and uploading.' })
          const sharedFileKey = await deriveSharedFileKey(invite)
          // Download + decrypt using the shared key (same as encryptedDownload but keep the blob)
          const { decryptToBlob } = await import('../lib/encrypted-download')
          const { plaintext, filename } = await decryptToBlob(
            invite.file_id,
            sharedFileKey,
            invite.file_name_encrypted ?? '',
            invite.mime_type ?? 'application/octet-stream',
            invite.chunk_count ?? 1,
            invite.size_bytes ?? 0,
          ).finally(() => zeroize(sharedFileKey))
          // Re-encrypt with own key and upload
          const file = new File([plaintext], filename, { type: invite.mime_type ?? 'application/octet-stream' })
          // F9: the create's id is core's; its tag travels with the upload.
          const newItemId = await ownedItem.mint(getMasterKey(), 'owner')
          const newFileId = newItemId.idText
          const newFileKey = await getFileKey(newFileId)
          await encryptedUpload(file, newFileId, newFileKey, getMasterKey(), undefined, () => {}, undefined, undefined, undefined, { newItemId })
          zeroize(newFileKey)
          showToast({ icon: 'check', title: 'Copy saved', description: `${filename} saved to your vault.` })
        } catch (e) {
          showToast({ icon: 'x', title: 'Save failed', description: userFriendlyError(e), danger: true })
        }
        break
      }
      case 'forward': {
        const invite = withMeInvites.find((i) => i.id === inviteId)
        if (invite?.file_id) {
          setForwardFileId(invite.file_id)
          setForwardFileName(displayName(invite))
          setForwardFileSize(invite.size_bytes ?? 0)
          setForwardIsFolder(!!invite.is_folder)
        }
        break
      }
      case 'remove-shared':
        try {
          await hideInvite(inviteId)
          setWithMeInvites((prev) => prev.filter((i) => i.id !== inviteId))
          showToast({ icon: 'check', title: 'Removed', description: 'Removed from your shared list.' })
          void fetchAll()
        } catch (e) {
          showToast({ icon: 'x', title: 'Failed', description: userFriendlyError(e), danger: true })
        }
        break
      case 'share-settings': {
        const invite = sentApproved.find((i) => i.id === inviteId) ?? sentInvited.find((i) => i.id === inviteId)
        if (invite) {
          setPermPopover({
            open: true, x: ctxMenu.x, y: ctxMenu.y, inviteId,
            recipientEmail: invite.recipient_email,
            canReshare: invite.can_reshare ?? false,
            expiresAt: invite.expires_at ?? null,
            isFolder: isFolderPersonShare(invite),
          })
        }
        break
      }
      case 'view-activity':
        setActivityInviteId(inviteId)
        break
      case 'revoke-access': {
        const invite = sentApproved.find((i) => i.id === inviteId)
        if (invite && confirm(`Revoke access? ${invite.recipient_email} will no longer be able to decrypt this file.`)) {
          try {
            await cancelInvite(inviteId)
            setSentApproved((prev) => prev.filter((i) => i.id !== inviteId))
            showToast({ icon: 'check', title: 'Access revoked', description: invite.recipient_email })
          } catch (e) {
            showToast({ icon: 'x', title: 'Failed to revoke', description: userFriendlyError(e), danger: true })
          }
        }
        break
      }
      case 'resend-email':
        try {
          await resendInvite(inviteId)
          showToast({ icon: 'mail', title: 'Email resent', description: 'Invite email was resent.' })
        } catch (e) {
          showToast({ icon: 'x', title: 'Failed to resend', description: userFriendlyError(e), danger: true })
        }
        break
      case 'cancel-invite': {
        const invite = sentInvited.find((i) => i.id === inviteId)
        if (invite) await handleCancelInvite(invite)
        break
      }
      case 'withdraw-claim':
        try {
          await withdrawInvite(inviteId)
          setIncomingClaimed((prev) => prev.filter((i) => i.id !== inviteId))
          showToast({ icon: 'check', title: 'Claim withdrawn', description: 'You withdrew your claim.' })
          void fetchAll()
        } catch (e) {
          showToast({ icon: 'x', title: 'Failed to withdraw', description: userFriendlyError(e), danger: true })
        }
        break
    }
  }, [withMeInvites, withMeNames, sentApproved, sentInvited, ctxMenu.x, ctxMenu.y, showToast, fetchAll, handleCancelInvite])

  /** One request per selected row; what failed stays selected, and the lists are read again. */
  async function runOnSelected(
    run: (id: string) => Promise<unknown>,
    copy: Omit<Parameters<typeof bulkToast<string>>[1], 'icon' | 'all'> & { all: (count: number) => { title: string; description: string } },
  ) {
    const outcome = await runEach(Array.from(selectedIds), run)
    showToast(bulkToast(outcome, { ...copy, icon: 'check', all: copy.all(outcome.done.length) }))
    setSelectedIds(new Set(outcome.failed.map((f) => f.item)))
    fetchAll()
  }

  async function handleBulkRevoke() {
    const count = selectedIds.size
    if (!confirm(`Revoke access for ${count} recipient${count !== 1 ? 's' : ''}?`)) return
    await runOnSelected(cancelInvite, {
      all: (n) => ({ title: 'Access revoked', description: `${n} share${n !== 1 ? 's' : ''} revoked.` }),
      none: 'Bulk revoke failed',
      did: 'revoked',
      nameOf: (id) => sentApproved.find((i) => i.id === id)?.recipient_email,
    })
  }

  async function handleBulkRemove() {
    await runOnSelected(hideInvite, {
      all: (n) => ({ title: 'Removed', description: `${n} item${n !== 1 ? 's' : ''} removed.` }),
      none: 'Bulk remove failed',
      did: 'removed',
      nameOf: (id) => withMeNames[id],
    })
  }

  async function handleBulkCancelInvites() {
    await runOnSelected(cancelInvite, {
      all: (n) => ({ title: 'Invites cancelled', description: `${n} invite${n !== 1 ? 's' : ''} cancelled.` }),
      none: 'Bulk cancel failed',
      did: 'cancelled',
      nameOf: (id) => sentInvited.find((i) => i.id === id)?.recipient_email,
    })
  }

  // ─── Tab content: With me ─────────────────────

  const withMeFiles = useMemo(
    () => withMeInvites.map((i) => inviteToFile(i, i.sender_email ? `Shared by ${i.sender_email}` : 'Shared file')),
    [withMeInvites],
  )

  const renderWithMe = () => {
    return (
      <FileList
        files={withMeFiles}
        loading={!ready.incoming}
        onNavigateFolder={(row) => {
          const folder = withMeInvites.find((i) => i.id === row.id)
          if (folder) navigate(`/shared-folder/${folder.file_id}?invite=${folder.id}`)
        }}
        emptyState={<EmptyShared tab="with-me" onGoToDrive={() => navigate('/')} onShareFile={() => navigate('/')} />}
        sortable={false}
        externalDecryptedNames={withMeNames}
        renderNameChip={(file) => {
          const inv = withMeInvites.find((i) => i.id === file.id) as (ShareInvite & { in_trash?: boolean }) | undefined
          return inv?.in_trash === true ? (
            <span className="inline-flex shrink-0" data-testid="shared-row-owner-trash">
              <BBChip variant="default" className="gap-1 py-0 text-[9.5px] whitespace-nowrap">
                <Icon name="trash" size={9} /> In its owner's Trash
              </BBChip>
            </span>
          ) : null
        }}
        renderActions={(file) => {
          const inv = withMeInvites.find((i) => i.id === file.id)
          return (
            <div className="flex items-center gap-2">
              <BBButton
                size="sm"
                variant="ghost"
                className="md:opacity-0 md:group-hover:opacity-100 transition-opacity"
                onClick={(e) => {
                  e.stopPropagation()
                  const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
                  setCtxMenu({
                    open: true, x: rect.left, y: rect.bottom + 4,
                    inviteId: file.id, tab: 'with-me', canReshare: inv?.can_reshare ?? false,
                    isFolder: inv?.is_folder_share ?? inv?.is_folder ?? false,
                  })
                }}
              >
                <Icon name="more" size={13} />
              </BBButton>
            </div>
          )
        }}
      />
    )
  }

  // ─── Tab content: By me ───────────────────────

  async function handleRevokeShareLink(shareId: string) {
    setRevokingShareId(shareId)
    try {
      await revokeShare(shareId)
      setMyShareLinks((prev) => prev.filter((s) => s.id !== shareId))
      setExpandedShareId(null)
      showToast({ icon: 'check', title: 'Share link revoked' })
    } catch (err) {
      showToast({ icon: 'x', title: 'Failed to revoke', description: userFriendlyError(err), danger: true })
    } finally {
      setRevokingShareId(null)
    }
  }

  async function handleRevokeAllShareLinks() {
    const count = myShareLinks.length
    if (count === 0) return
    const confirmed = confirm(
      `This will immediately revoke all ${count} share link${count !== 1 ? 's' : ''}. Files will no longer be accessible to anyone with a link.`,
    )
    if (!confirmed) return
    setRevokingAll(true)
    const outcome = await runEach(myShareLinks.map((s) => s.id), revokeShare)
    const gone = new Set(outcome.done)
    setMyShareLinks((prev) => prev.filter((s) => !gone.has(s.id)))
    setExpandedShareId(null)
    showToast(bulkToast(outcome, {
      icon: 'check',
      all: { title: `All ${count} share link${count !== 1 ? 's' : ''} revoked` },
      none: 'Failed to revoke',
      did: 'revoked',
      nameOf: (id) => ownNames[id],
    }))
    if (outcome.failed.length > 0) void fetchAll()
    setRevokingAll(false)
  }

  async function copyShareLinkFor(share: MyShare) {
    // Rebuild the working /s/<token>#key=<K_c> link from the owner-wrapped pair.
    // NEVER copy share.url — it carried the wrong key for double-encrypted shares.
    const link = await buildShareLink(share, { isUnlocked, getMasterKey })
    if (!link) {
      showToast({
        icon: 'lock',
        title: 'Key not stored on this device',
        description: 'Use the full link from when you created the share, or revoke and create a new one.',
        danger: true,
      })
      return
    }
    const writeLegacy = () => {
      const ta = document.createElement('textarea')
      ta.value = link
      ta.style.position = 'fixed'
      ta.style.opacity = '0'
      document.body.appendChild(ta)
      ta.select()
      const copied = document.execCommand('copy')
      document.body.removeChild(ta)
      return copied
    }
    const copied = await navigator.clipboard.writeText(link).then(() => true, writeLegacy)
    showToast(copied
      ? { icon: 'check', title: 'Link copied', description: 'Includes the decryption key.' }
      : { icon: 'x', title: 'Could not copy the link', description: 'Try again.', danger: true })
  }

  const byMeFiles = useMemo(
    () => sentApproved.map((i) => inviteToFile(i, i.recipient_email ? `Shared with ${i.recipient_email}` : 'Shared file')),
    [sentApproved],
  )

  const renderByMe = () => {
    return (
      <div className="flex-1 flex flex-col overflow-y-auto min-h-0">
        {/* ── Share links section ─────────────────────────── */}
        {myShareLinks.length > 0 && (
          <div className="border-b border-line">
            <div className="px-5 py-2.5 bg-paper-2 flex items-center gap-2">
              <Icon name="link" size={12} className="text-ink-3" />
              <span className="text-[11px] font-semibold uppercase tracking-wider text-ink-3">
                Share links
              </span>
              <BBChip className="text-[9px]">{myShareLinks.length}</BBChip>
              <div className="ml-auto">
                <BBButton
                  size="sm"
                  variant="ghost"
                  className="text-red-text hover:text-red-text border-red/20 hover:border-red/40 text-[11px] gap-1"
                  onClick={() => void handleRevokeAllShareLinks()}
                  disabled={revokingAll}
                >
                  <Icon name="trash" size={11} />
                  {revokingAll ? 'Revoking…' : 'Revoke all links'}
                </BBButton>
              </div>
            </div>
            <div className="divide-y divide-line">
              {myShareLinks.map((share) => (
                <SharedLinkCard
                  key={share.id}
                  share={share}
                  name={ownNames[share.id] ?? 'Encrypted file'}
                  isExpanded={expandedShareId === share.id}
                  canCopy={canRebuildShareLink(share, isUnlocked)}
                  isRevoking={revokingShareId === share.id}
                  onToggleExpanded={() => setExpandedShareId(expandedShareId === share.id ? null : share.id)}
                  onCopy={() => void copyShareLinkFor(share)}
                  onRevoke={() => void handleRevokeShareLink(share.id)}
                />
              ))}
            </div>
          </div>
        )}

        {/* ── Sent invites (FileList) ─────────────────── */}
        <div className="flex-1">
        <FileList
        files={byMeFiles}
        loading={!(ready.sent && ready.links)}
        emptyState={<EmptyShared tab="by-me" onGoToDrive={() => navigate('/')} />}
        sortable={false}
        externalDecryptedNames={ownNames}
        renderActions={(file) => (
          <BBButton
            size="sm"
            variant="ghost"
            className="md:opacity-0 md:group-hover:opacity-100 transition-opacity"
            onClick={(e) => {
              e.stopPropagation()
              const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
              setCtxMenu({ open: true, x: rect.left, y: rect.bottom + 4, inviteId: file.id, tab: 'by-me' })
            }}
          >
            <Icon name="more" size={13} />
          </BBButton>
        )}
      />
        </div>
      </div>
    )
  }

  // ─── Tab content: Pending ─────────────────────

  const renderPending = () => {
    if (!(ready.sent && ready.incoming)) return <LoadingSkeleton />

    const hasWaiting = sentInvited.length > 0
    const hasDeclined = sentDeclined.length > 0
    const hasIncomingInvited = incomingInvited.length > 0
    const hasWaitingSender = incomingClaimed.length > 0

    if (!hasWaiting && !hasIncomingInvited && !hasWaitingSender && !hasDeclined) {
      // Only show ShareApprove section — it handles its own empty state
      return (
        <div className="flex-1 overflow-y-auto min-h-0">
          <SectionHeader title="Needs your action" count={0} />
          <div className="px-5 py-4">
            <ShareApprove refresh={reads} onUpdate={fetchAll} />
          </div>
          <EmptyShared tab="pending" onGoToDrive={() => navigate('/')} />
        </div>
      )
    }

    return (
      <div className="flex-1 overflow-y-auto min-h-0">
        {/* Section: Needs your action (ShareApprove) */}
        <SectionHeader title="Needs your action" count={0} />
        <div className="px-5 py-4">
          <ShareApprove refresh={reads} onUpdate={fetchAll} />
        </div>

        {/* Section: Shared with you — claim to access */}
        {hasIncomingInvited && (
          <>
            <SectionHeader title="Shared with you" count={incomingInvited.length} />
            <div className="divide-y divide-line">
              {incomingInvited.map((invite) => (
                <SharedInviteRow
                  key={invite.id}
                  variant="claim"
                  invite={invite}
                  onDecline={(row) => void once(row.id, async () => {
                    try {
                      await declineInvite(row.id)
                      window.dispatchEvent(new Event('beebeeb:shares-changed'))
                      setIncomingInvited((prev) => prev.filter((i) => i.id !== row.id))
                      showToast({ icon: 'check', title: 'Declined', description: 'The sender will see that you declined.' })
                      void fetchAll()
                    } catch (e) {
                      showToast({ icon: 'x', title: 'Could not decline', description: userFriendlyError(e), danger: true })
                    }
                  })}
                  onClaim={(row) => void once(row.id, async () => {
                    try {
                      await claimInvite(row.id)
                      window.dispatchEvent(new Event('beebeeb:shares-changed'))
                      setIncomingInvited((prev) => prev.filter((i) => i.id !== row.id))
                      setIncomingClaimed((prev) => [{ ...row, status: 'claimed', claimed_at: new Date().toISOString() }, ...prev])
                      showToast({ icon: 'check', title: 'Claimed', description: 'Waiting for sender to approve access.' })
                      void fetchAll()
                    } catch (e) {
                      showToast({ icon: 'x', title: 'Failed to claim', description: userFriendlyError(e), danger: true })
                    }
                  })}
                />
              ))}
            </div>
          </>
        )}

        {/* Section: Invited — waiting */}
        {hasWaiting && (
          <>
            <SectionHeader title="Invited — waiting" count={sentInvited.length} />
            <div className="divide-y divide-line">
              {sentInvited.map((invite) => (
                <SharedInviteRow
                  key={invite.id}
                  variant="waiting-to-claim"
                  invite={invite}
                  onOpenMenu={(row, e) => {
                    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
                    setCtxMenu({
                      open: true, x: rect.left, y: rect.bottom + 4,
                      inviteId: row.id, tab: 'pending', status: 'invited', role: 'sender',
                    })
                  }}
                />
              ))}
            </div>
          </>
        )}

        {/* Section: Declined by the recipient (server #450) */}
        {hasDeclined && (
          <>
            <SectionHeader title="Declined" count={sentDeclined.length} />
            <div className="divide-y divide-line">
              {sentDeclined.map((invite) => (
                <SharedInviteRow
                  key={invite.id}
                  variant="declined"
                  invite={invite}
                  onDismiss={(row) => void once(row.id, async () => {
                    try {
                      await cancelInvite(row.id)
                      setSentDeclined((prev) => prev.filter((i) => i.id !== row.id))
                      showToast({ icon: 'check', title: 'Dismissed', description: `Removed the declined invite to ${row.recipient_email}.` })
                      void fetchAll()
                    } catch (e) {
                      showToast({ icon: 'x', title: 'Could not dismiss', description: userFriendlyError(e), danger: true })
                    }
                  })}
                />
              ))}
            </div>
          </>
        )}

        {/* Section: Waiting for sender */}
        {hasWaitingSender && (
          <>
            <SectionHeader title="Waiting for sender" count={incomingClaimed.length} />
            <div className="divide-y divide-line">
              {incomingClaimed.map((invite) => (
                <SharedInviteRow
                  key={invite.id}
                  variant="waiting-approval"
                  invite={invite}
                  onOpenMenu={(row, e) => {
                    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
                    setCtxMenu({
                      open: true, x: rect.left, y: rect.bottom + 4,
                      inviteId: row.id, tab: 'pending', status: 'claimed', role: 'recipient',
                    })
                  }}
                />
              ))}
            </div>
          </>
        )}
      </div>
    )
  }

  // ─── Status bar count ─────────────────────────

  const itemCount = tab === 'with-me'
    ? withMeInvites.length
    : tab === 'by-me'
    ? sentApproved.length
    : sentInvited.length + incomingInvited.length + incomingClaimed.length + sentDeclined.length

  return (
    <DriveLayout>
      {/* Header */}
      <div className="px-5 py-3.5 border-b border-line flex items-center gap-2.5">
        <Icon name="share" size={14} className="text-amber-deep" />
        <div>
          <h1 className="text-sm font-semibold text-ink">Shared</h1>
          <p className="text-[11px] text-ink-3">
            Files shared with you and by you
          </p>
        </div>
        {stats && (
          <div className="flex items-center gap-1.5 ml-2">
            <BBChip variant="default" className="text-[10px] gap-1">
              <span className="font-mono">{stats.active_links}</span> active link{stats.active_links !== 1 ? 's' : ''}
            </BBChip>
            <span className="text-ink-4 text-[10px]">&middot;</span>
            <BBChip variant={stats.pending_invites > 0 ? 'amber' : 'default'} className="text-[10px] gap-1">
              <span className="font-mono">{stats.pending_invites}</span> pending invite{stats.pending_invites !== 1 ? 's' : ''}
            </BBChip>
            <span className="text-ink-4 text-[10px]">&middot;</span>
            <BBChip variant="default" className="text-[10px] gap-1">
              <span className="font-mono">{stats.total_downloads}</span> total download{stats.total_downloads !== 1 ? 's' : ''}
            </BBChip>
          </div>
        )}
      </div>

      {/* Tab bar */}
      <div role="tablist" aria-label="Shared files" className="px-5 border-b border-line flex items-center gap-0">
        {([
          { id: 'with-me' as TabId, label: 'With me' },
          { id: 'by-me' as TabId, label: 'By me' },
          { id: 'pending' as TabId, label: 'Pending' },
        ]).map((t) => {
          const isActive = tab === t.id
          const badgeCount = t.id === 'pending'
            ? sentInvited.length + incomingInvited.length + incomingClaimed.length + sentDeclined.length
            : 0

          return (
            <button
              key={t.id}
              role="tab"
              aria-selected={isActive}
              onClick={() => setTab(t.id)}
              className="relative px-4 py-2.5 text-[13px] font-medium cursor-pointer transition-colors"
              style={{ color: isActive ? 'var(--color-ink)' : 'var(--color-ink-3)' }}
            >
              <span className="flex items-center gap-1.5">
                {t.label}
                {badgeCount > 0 && (
                  <span
                    className="inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 rounded-full text-[10px] font-semibold"
                    style={{
                      backgroundColor: 'var(--color-amber)',
                      color: 'var(--color-on-amber)',
                    }}
                  >
                    {badgeCount}
                  </span>
                )}
              </span>
              {/* Active underline */}
              {isActive && (
                <span
                  className="absolute bottom-0 left-4 right-4 h-[2px] rounded-full"
                  style={{ backgroundColor: 'oklch(0.82 0.17 84)' }}
                />
              )}
            </button>
          )
        })}
      </div>

      {/* Smart workspace recommendation — hidden until spec 009 (team encryption) ships.
          The /team page is a placeholder; showing "Create a team" on the Shared page
          would send users to a dead end at launch. Re-enable once workspaces
          + encrypted team keys are fully implemented.
      {teamSuggestion && (
        <div className="px-5 pt-3.5">
          <div className="flex items-start gap-3 rounded-md border border-amber/30 bg-amber-bg px-3.5 py-3">
            <Icon name="users" size={14} className="text-amber-deep shrink-0 mt-0.5" />
            <div className="flex-1 min-w-0">
              <p className="text-[13px] text-ink leading-snug">
                You&apos;ve shared{' '}
                <span className="font-mono text-[12px]">{teamSuggestion.shareCount}</span>{' '}
                files with{' '}
                <span className="font-medium">{teamSuggestion.recipientEmail}</span>.
                A team workspace keeps shared files in one place and skips the per-file invite step.
              </p>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <BBButton size="sm" variant="amber" onClick={() => navigate('/team')}>
                Create a team
              </BBButton>
              <button
                type="button"
                onClick={() => dismissTeamSuggestion(teamSuggestion.recipientEmail)}
                className="p-1 rounded text-ink-3 hover:text-ink hover:bg-paper-2 transition-colors"
                aria-label="Dismiss suggestion"
              >
                <Icon name="x" size={12} />
              </button>
            </div>
          </div>
        </div>
      )}
      */}

      {/* Tab content */}
      {tab === 'with-me' && renderWithMe()}
      {tab === 'by-me' && renderByMe()}
      {tab === 'pending' && renderPending()}

      {/* Status bar */}
      <div className="px-5 py-2 border-t border-line bg-paper-2 flex items-center gap-3.5 text-[11px] text-ink-3 mt-auto">
        <span className="font-mono">{itemCount} item{itemCount !== 1 ? 's' : ''}</span>
        <span>·</span>
        <span className="flex items-center gap-1.5">
          <Icon name="shield" size={12} className="text-amber-deep" />
          End-to-end encrypted
        </span>
      </div>

      {/* Bulk action bar */}
      {selectedIds.size > 0 && (
        <div className="px-5 py-2.5 border-t border-line bg-ink [--color-amber-deep:var(--color-paper)] flex items-center gap-3.5">
          <span className="text-sm font-medium text-paper">{selectedIds.size} selected</span>
          <button onClick={() => setSelectedIds(new Set())} className="text-xs text-paper/60 hover:text-paper transition-colors cursor-pointer">Clear</button>
          <div className="ml-auto flex items-center gap-1.5">
            {tab === 'with-me' && (
              <BBButton size="sm" variant="ghost" className="text-paper/80 hover:text-paper hover:bg-white/10 gap-1.5" onClick={handleBulkRemove}>
                <Icon name="x" size={13} /> Remove all
              </BBButton>
            )}
            {tab === 'by-me' && (
              <BBButton size="sm" variant="ghost" className="text-paper/80 hover:text-paper hover:bg-white/10 gap-1.5" onClick={handleBulkRevoke}>
                <Icon name="trash" size={13} /> Revoke all
              </BBButton>
            )}
            {tab === 'pending' && (
              <BBButton size="sm" variant="ghost" className="text-paper/80 hover:text-paper hover:bg-white/10 gap-1.5" onClick={handleBulkCancelInvites}>
                <Icon name="x" size={13} /> Cancel all
              </BBButton>
            )}
          </div>
        </div>
      )}

      {/* Overlays */}
      <SharedContextMenu
        open={ctxMenu.open}
        x={ctxMenu.x}
        y={ctxMenu.y}
        tab={ctxMenu.tab}
        inviteId={ctxMenu.inviteId}
        status={ctxMenu.status}
        role={ctxMenu.role}
        canReshare={ctxMenu.canReshare}
        isFolder={ctxMenu.isFolder}
        onClose={() => setCtxMenu((prev) => ({ ...prev, open: false }))}
        onAction={handleSharedAction}
      />

      <SharePermissions
        open={permPopover.open}
        x={permPopover.x}
        y={permPopover.y}
        inviteId={permPopover.inviteId}
        recipientEmail={permPopover.recipientEmail}
        canReshare={permPopover.canReshare}
        expiresAt={permPopover.expiresAt}
        isFolder={permPopover.isFolder}
        onClose={() => setPermPopover((prev) => ({ ...prev, open: false }))}
        onUpdated={fetchAll}
      />

      <ShareActivity
        open={activityInviteId !== null}
        inviteId={activityInviteId ?? ''}
        onClose={() => setActivityInviteId(null)}
      />

      {forwardFileId && (
        <ShareDialog
          open={forwardFileId !== null}
          onClose={() => setForwardFileId(null)}
          fileId={forwardFileId}
          fileName={forwardFileName}
          fileSize={forwardFileSize}
          isFolder={forwardIsFolder}
        />
      )}
    </DriveLayout>
  )
}
