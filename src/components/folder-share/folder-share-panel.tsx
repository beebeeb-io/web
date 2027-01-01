/**
 * Task 2237b — the owner's folder Share panel.
 *
 * One list per folder: the people who can open it, then the live links. When
 * the `shared_folders_v1` flag is off the untouched 2238 snapshot-bundle
 * dialog renders instead, through `bundleFallback`. Until the flag answers
 * only the dimmed page shows: neither window starts reading the folder.
 *
 * Copying an existing link needs its `#key=` fragment, and that secret is
 * never stored server-side. Links minted in this browser session keep their
 * URL here; an older link can only be copied from wherever it was first
 * shared, so its Copy button stays disabled rather than handing out a link
 * that cannot be opened.
 */
import { useCallback, useEffect, useRef, useState, type ReactElement, type ReactNode } from 'react'
import { Icon } from '@beebeeb/shared'
import {
  cancelInvite,
  getFolderMembers,
  getSentInvites,
  getSharedFolder,
  listFolderLinks,
  revokeFolderLink,
  updateFolderLink,
  patchInvite,
} from '../../lib/api'
import { forgetFolderMembersMiss } from '../../lib/api-folder-access'
import type { SharedFolderInfo } from '../../lib/api-folder-links'
import { activeFolderInvites } from '../../lib/folder-share-crypto'
import { withOwnerFolderKey } from '../../lib/folder-share-key-scope'
import { FOLDER_NEEDS_UPGRADE } from '../../lib/folder-upgrade'
import { decryptLinkLabel } from '../../lib/link-label'
import { rebuildFolderLinkUrl } from '../../lib/shared-folder-link-crypto'
import { SHARED_FOLDERS_FLAG } from '../../lib/flags'
import type { FolderLink } from '../../lib/folder-link-types'
import { useKeys } from '../../lib/key-context'
import { makeSharedFolderReady } from '../../lib/shared-folder-ready'
import { useFeatureFlag } from '../../lib/use-feature-flag'
import { userFriendlyError } from '../../lib/user-friendly-error'
import type { ShareInvite } from '@beebeeb/shared'
import { useFocusTrap } from '../../hooks/use-focus-trap'
import { FeedbackDialog } from '../feedback-dialog'
import { InviteForm, InviteSuccess } from '../share-invite-form'
import {
  memberLevel,
  ShareLevelMenu,
  type ShareMemberLevel,
} from '../share-permissions'
import { createDisabledReason, CreateLinkForm } from './create-link-form'
import { FolderActivityTab } from './folder-activity-tab'
import { FolderLinkRow } from './folder-link-row'
import { ShareMissingItemsAction } from './share-missing-items-action'
import {
  collectShareCandidates,
  disposeShareCandidates,
  publishShareCandidates,
  type ShareCandidate,
  type ShareCandidatesResult,
} from '../../lib/share-missing-items'

export interface FolderSharePanelProps {
  open: boolean
  folderId: string
  folderName: string
  onClose: () => void
  /** A link or an invite was made in this panel. */
  onShared?: () => void
  /** The untouched 2238 dialog body, rendered verbatim when the flag is off. */
  bundleFallback: () => ReactElement
}

export interface ShareMemberRow {
  user_id: string
  email: string
  isOwner: boolean
  /** The sent invite's id when this person has an active folder invite. */
  inviteId?: string | null
  /** What the person may do now, in the menu's words. */
  level?: ShareMemberLevel
}

export interface FolderSharePanelBodyProps {
  folderName: string
  members: ShareMemberRow[]
  links: FolderLink[]
  /** Decrypted labels keyed by link id. */
  labels: Record<string, string | null>
  /** Full link URLs we still hold (minted in this session). */
  urls: Record<string, string>
  copiedId: string | null
  confirmingRevokeId: string | null
  /** Invite a person, between the member list and the links. */
  inviteSlot?: ReactNode
  createSlot?: ReactNode
  /** L15: "Share N items with this folder", for the owner. */
  shareSlot?: ReactNode
  loading?: boolean
  error?: string | null
  now?: number
  /** F7: the person whose level menu is open, and the rows being saved. */
  openMenuId?: string | null
  savingMemberId?: string | null
  memberError?: { id: string; text: string } | null
  onToggleMenu?: (row: ShareMemberRow) => void
  onChooseLevel?: (row: ShareMemberRow, next: ShareMemberLevel) => void
  onStopSharing?: (row: ShareMemberRow) => void
  onTogglePause: (link: FolderLink) => void
  onCopy: (link: FolderLink, url: string) => void
  onRevoke: (link: FolderLink) => void
}

/** Owner first, labelled "You (owner)", then members by email. */
export function memberRows(
  members: { user_id: string; email: string; is_owner?: boolean; access_level?: string; role?: string }[],
  ownerId?: string,
  invites: ShareInvite[] = [],
): ShareMemberRow[] {
  // A person can be in the list more than once: one row each.
  const once = members.filter((m, n) => members.findIndex((o) => o.user_id === m.user_id) === n)
  const rows = once.map((m) => {
    const isOwner = m.is_owner === true || m.user_id === ownerId
    // A person matches a sent invite by email; the invite carries the id that
    // PATCH and DELETE need, and the member list carries the level the server
    // enforces when it is there.
    const invite = isOwner
      ? undefined
      : invites.find(
          (i) =>
            i.is_folder_share === true &&
            i.recipient_email.trim().toLowerCase() === m.email.trim().toLowerCase(),
        )
    // Invited twice is in the member list twice, and the widest invite is the one that counts.
    const levels = members
      .filter((o) => o.user_id === m.user_id && o.access_level)
      .map((o) => memberLevel(o.access_level))
    const level: ShareMemberLevel = levels.includes('write')
      ? 'write'
      : levels.includes('add')
        ? 'add'
        : memberLevel(m.access_level ?? invite?.permission)
    return {
      user_id: m.user_id,
      email: m.email,
      isOwner,
      inviteId: invite?.id ?? null,
      level,
    }
  })
  return rows.sort((a, b) => {
    if (a.isOwner !== b.isOwner) return a.isOwner ? -1 : 1
    return a.email.localeCompare(b.email)
  })
}

export function memberLabel(row: ShareMemberRow): string {
  if (row.isOwner) return row.email ? `${row.email} (you)` : 'You (owner)'
  return row.email
}

/**
 * The member list answers 404 until the folder has its first approved invite,
 * so "no invites yet" must read as an empty list, not as a panel failure —
 * otherwise the owner never sees the create form for the FIRST link (caught by
 * the Task 17 browser run). Every other error still surfaces.
 */
export function missingMembersFallback(
  err: unknown,
): { members: ShareMemberRow[]; owner_id: string } | null {
  const status = (err as { status?: unknown } | null | undefined)?.status
  return status === 404 ? { members: [], owner_id: '' } : null
}

/**
 * The folder's member rows; a folder without members yet reads as an empty list.
 * Always asked of the server: a remembered "no members" is from before an invite.
 */
async function readMemberRows(folderId: string): Promise<ShareMemberRow[]> {
  forgetFolderMembersMiss(folderId)
  const [response, invites] = await Promise.all([
    getFolderMembers(folderId).catch((err) => {
      const empty = missingMembersFallback(err)
      if (empty) return empty
      throw err
    }),
    getSentInvites().catch(() => [] as ShareInvite[]),
  ])
  return memberRows(response.members, response.owner_id, activeFolderInvites(invites, folderId))
}

/** Every active invite of this folder for one person: inviting again makes a second one, and each gives access by itself. */
async function personInvites(folderId: string, email: string): Promise<ShareInvite[]> {
  const who = email.trim().toLowerCase()
  return activeFolderInvites(await getSentInvites(), folderId).filter(
    (i) => i.recipient_email.trim().toLowerCase() === who,
  )
}

/**
 * The folder's record for the owner. `none`: the folder has no record yet;
 * null: it could not be read.
 */
async function readCustody(folderId: string): Promise<SharedFolderInfo | 'none' | null> {
  try {
    return await getSharedFolder(folderId)
  } catch (err) {
    return (err as { status?: unknown } | null | undefined)?.status === 404 ? 'none' : null
  }
}

/**
 * A folder that is shared by invitation and has no record yet gets one, and the
 * record is read again. Without an active invite nothing is made: null.
 */
async function custodyFromInvite(folderId: string, masterKey: Uint8Array): Promise<SharedFolderInfo | null> {
  if (activeFolderInvites(await getSentInvites(), folderId).length === 0) return null
  if ((await makeSharedFolderReady(folderId, folderId, masterKey)) === 'cannot_convert') {
    throw new Error(FOLDER_NEEDS_UPGRADE)
  }
  return getSharedFolder(folderId)
}

export function FolderSharePanelBody({
  folderName,
  members,
  links,
  labels,
  urls,
  copiedId,
  confirmingRevokeId,
  inviteSlot,
  createSlot,
  shareSlot,
  loading,
  error,
  now,
  openMenuId,
  savingMemberId,
  memberError,
  onToggleMenu,
  onChooseLevel,
  onStopSharing,
  onTogglePause,
  onCopy,
  onRevoke,
}: FolderSharePanelBodyProps) {
  return (
    <div data-testid="folder-share-panel" className="flex flex-col">
      <div className="flex items-center gap-2 px-1 pb-3">
        <Icon name="users" size={14} className="text-ink" />
        <span className="min-w-0 flex-1 truncate text-sm font-semibold text-ink">{folderName}</span>
      </div>

      {error && (
        <p role="alert" className={`mt-2 text-xs ${error === FOLDER_NEEDS_UPGRADE ? 'text-ink-2' : 'text-red-text'}`}>
          {error}
        </p>
      )}

      <ul className="mt-1">
        {members.map((row) => (
          <li
            key={row.user_id}
            data-testid="folder-member-row"
            className="flex min-h-[48px] flex-wrap content-center items-center gap-x-2 border-t border-line px-1 md:min-h-[41px]"
          >
            <span className="min-w-0 flex-1 truncate text-sm text-ink">{memberLabel(row)}</span>
            {row.isOwner ? (
              <span className="font-mono text-xs text-ink-3">Owner</span>
            ) : row.inviteId ? (
              <ShareLevelMenu
                level={row.level ?? 'read'}
                open={openMenuId === row.user_id}
                saving={savingMemberId === row.user_id}
                onToggle={() => onToggleMenu?.(row)}
                onChoose={(next) => onChooseLevel?.(row, next)}
                onStop={() => onStopSharing?.(row)}
              />
            ) : (
              <span className="font-mono text-xs text-ink-3">Member</span>
            )}
            {memberError?.id === row.user_id && (
              <span role="alert" className="basis-full pb-2 text-[11px] leading-4 text-red-text">
                {memberError.text}
              </span>
            )}
          </li>
        ))}
      </ul>

      {inviteSlot}

      <div className="mt-4 flex items-center gap-2 px-1">
        <span className="text-sm font-semibold text-ink">Links</span>
        <span className="font-mono text-xs text-ink-3">{links.length}</span>
      </div>

      {loading ? (
        <p className="px-1 py-3 text-xs text-ink-3">Loading links…</p>
      ) : links.length === 0 ? (
        <p className="px-1 py-3 text-xs text-ink-3">No links yet.</p>
      ) : (
        <ul>
          {links.map((link) => {
            const url = urls[link.id] ?? ''
            return (
              <FolderLinkRow
                key={link.id}
                link={link}
                label={labels[link.id] ?? null}
                url={url}
                copiedId={copiedId}
                confirmingRevoke={confirmingRevokeId === link.id}
                now={now}
                onTogglePause={onTogglePause}
                onCopy={onCopy}
                onRevoke={onRevoke}
              />
            )
          })}
        </ul>
      )}

      {shareSlot}

      {createSlot}
    </div>
  )
}

const clipboardPort = {
  writeText: async (text: string) => {
    await navigator.clipboard.writeText(text)
  },
}

function errorText(err: unknown): string {
  const message = (err as { message?: unknown } | null | undefined)?.message
  return message === FOLDER_NEEDS_UPGRADE ? message : userFriendlyError(err)
}

/** The live panel: flag on, data loaded. */
function FolderSharePanelLive({ open, folderId, folderName, onClose, onShared }: FolderSharePanelProps) {
  const [members, setMembers] = useState<ShareMemberRow[]>([])
  const [links, setLinks] = useState<FolderLink[]>([])
  const [labels, setLabels] = useState<Record<string, string | null>>({})
  const [urls, setUrls] = useState<Record<string, string>>({})
  const { getMasterKey } = useKeys()
  const [masterKey, setMasterKey] = useState<Uint8Array | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [confirmingRevokeId, setConfirmingRevokeId] = useState<string | null>(null)
  const [tab, setTab] = useState<'people' | 'activity'>('people')
  // L15: the owner's "Share N items with this folder" list, from the resolver.
  const [folderKeyReady, setFolderKeyReady] = useState(false)
  const [isOwner, setIsOwner] = useState(false)
  const [share, setShare] = useState<ShareCandidatesResult | null>(null)
  const [shareLoading, setShareLoading] = useState(false)
  const [sharing, setSharing] = useState(false)
  const [shareMessage, setShareMessage] = useState<string | null>(null)
  const [invitedEmail, setInvitedEmail] = useState<string | null>(null)
  const [feedbackOpen, setFeedbackOpen] = useState(false)
  const [openMenuId, setOpenMenuId] = useState<string | null>(null)
  const [savingMemberId, setSavingMemberId] = useState<string | null>(null)
  const [memberError, setMemberError] = useState<{ id: string; text: string } | null>(null)
  const dialogRef = useFocusTrap<HTMLDivElement>(!feedbackOpen, onClose)

  /** Ends with the panel: what still runs then stops, and drops the keys it holds. */
  const session = useRef<AbortController | null>(null)
  /** What can still be shared, with its keys; they are dropped when the panel goes. */
  const held = useRef<ShareCandidate[]>([])
  /** A publish is using those keys: it drops them itself when it is done. */
  const publishing = useRef(false)

  const dropHeldKeys = useCallback(() => {
    disposeShareCandidates(held.current)
    held.current = []
  }, [])

  const showCandidates = useCallback((result: ShareCandidatesResult | null, signal: AbortSignal) => {
    if (!result) return
    if (signal.aborted) {
      disposeShareCandidates(result.candidates)
      return
    }
    held.current = result.candidates
    setShare(result)
  }, [])

  useEffect(() => {
    if (!open) return
    const ending = new AbortController()
    const { signal } = ending
    session.current = ending
    setLoading(true)
    setError(null)
    setOpenMenuId(null)
    setMemberError(null)
    void (async () => {
      try {
        const [memberList, linkRows, record] = await Promise.all([
          readMemberRows(folderId),
          listFolderLinks(folderId),
          readCustody(folderId),
        ])
        if (signal.aborted) return
        setMembers(memberList)
        setLinks(linkRows)

        const key = getMasterKey()
        setMasterKey(key)

        // L2: every link the owner made, on any device, can be copied again:
        // its URL is rebuilt from the owner's wrapped token and K_c.
        // L16: labels open under the OWNER's master key, bound to the share
        // id, so they need no folder key.
        const origin = typeof window !== 'undefined' ? window.location.origin : ''
        const [rebuilt, names] = await Promise.all([
          Promise.all(linkRows.map(async (link) => [link.id, await rebuildFolderLinkUrl(link, key, origin)] as const)),
          Promise.all(
            linkRows.map(async (link) => [link.id, await decryptLinkLabel(key, link.id, link.label_encrypted)] as const),
          ),
        ])
        if (signal.aborted) return
        setUrls((current) => {
          const next = { ...current }
          for (const [id, url] of rebuilt) if (url && !next[id]) next[id] = url
          return next
        })
        setLabels((current) => ({ ...Object.fromEntries(names), ...current }))
        // The links are complete; what is not shared yet is looked up below them.
        setLoading(false)

        const custody = record === 'none' ? await custodyFromInvite(folderId, key) : record

        // L15: only the owner publishes; the list is the client's proof of
        // what has no L14-passing wrap, shown by name before confirming.
        // P3 (review F10): the custody key is opened for this one read and
        // zeroized when it returns; a confirm opens its own the same way.
        if (custody?.role === 'owner' && !signal.aborted) {
          setIsOwner(true)
          setFolderKeyReady(true)
          setShareLoading(true)
          try {
            const result = await withOwnerFolderKey({ folderId, masterKey: key, custody }, (folderKey) =>
              collectShareCandidates({ rootId: folderId, masterKey: key, folderKey, signal }),
            )
            showCandidates(result, signal)
          } catch (e) {
            if (!signal.aborted) setError(errorText(e))
          } finally {
            if (!signal.aborted) setShareLoading(false)
          }
        }
      } catch (e) {
        if (!signal.aborted) setError(errorText(e))
      } finally {
        if (!signal.aborted) setLoading(false)
      }
    })()
    return () => {
      ending.abort()
      if (!publishing.current) dropHeldKeys()
    }
    // getMasterKey is a stable key-context accessor; the panel loads on open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, folderId])

  const togglePause = useCallback(async (link: FolderLink) => {
    try {
      const updated = await updateFolderLink(link.id, { paused: !link.paused })
      setLinks((rows) => rows.map((row) => (row.id === link.id ? { ...row, ...updated } : row)))
    } catch (e) {
      setError(errorText(e))
    }
  }, [])

  const copy = useCallback(
    async (link: FolderLink, url: string) => {
      if (!url) return
      try {
        await clipboardPort.writeText(url)
        setCopiedId(link.id)
        setTimeout(() => setCopiedId((id) => (id === link.id ? null : id)), 2000)
      } catch (e) {
        setError(errorText(e))
      }
    },
    [],
  )

  const revoke = useCallback(
    async (link: FolderLink) => {
      if (confirmingRevokeId !== link.id) {
        setConfirmingRevokeId(link.id)
        return
      }
      setConfirmingRevokeId(null)
      try {
        await revokeFolderLink(link.id)
        setLinks((rows) => rows.filter((row) => row.id !== link.id))
      } catch (e) {
        setError(errorText(e))
      }
    },
    [confirmingRevokeId],
  )

  // L15: publish exactly the tuples the owner confirmed, then re-read the list.
  const confirmShare = useCallback(
    async (confirmed: ShareCandidate[]) => {
      const signal = session.current?.signal
      if (!folderKeyReady || !signal || publishing.current) return
      const key = masterKey ?? new Uint8Array()
      setSharing(true)
      setShareMessage(null)
      setShareLoading(true)
      publishing.current = true
      try {
        const result = await withOwnerFolderKey({ folderId, masterKey: key }, async (folderKey) => {
          const { written } = await publishShareCandidates({ rootId: folderId, folderKey, confirmed })
          setShareMessage(
            written > 0 ? `Shared ${written} item${written === 1 ? '' : 's'}. Everyone with access can open them now.` : null,
          )
          dropHeldKeys()
          publishing.current = false
          setShare(null)
          return collectShareCandidates({ rootId: folderId, masterKey: key, folderKey, signal })
        })
        showCandidates(result, signal)
      } catch (e) {
        setError(errorText(e))
      } finally {
        publishing.current = false
        // The panel closed while this ran: its keys go now.
        if (signal.aborted) dropHeldKeys()
        setShareLoading(false)
        setSharing(false)
      }
    },
    [folderId, folderKeyReady, masterKey, dropHeldKeys, showCandidates],
  )

  const shareSlot =
    isOwner && folderKeyReady ? (
      <div className="px-1">
        <ShareMissingItemsAction
          result={share}
          loading={shareLoading}
          publishing={sharing}
          rootLabel={folderName}
          onConfirm={(confirmed) => void confirmShare(confirmed)}
        />
        {shareMessage && (
          <p role="status" className="mt-2 text-[11px] text-ink-3">
            {shareMessage}
          </p>
        )}
      </div>
    ) : null

  const toggleMemberMenu = useCallback((row: ShareMemberRow) => {
    setOpenMenuId((id) => (id === row.user_id ? null : row.user_id))
  }, [])

  // F7: the level stands only after the server took it; a refusal keeps the old
  // one and gives its reason.
  const chooseLevel = useCallback(async (row: ShareMemberRow, next: ShareMemberLevel) => {
    setOpenMenuId(null)
    if (!row.inviteId) return
    setMemberError(null)
    setSavingMemberId(row.user_id)
    try {
      const own = await personInvites(folderId, row.email)
      for (const invite of own) {
        if (invite.permission === undefined || memberLevel(invite.permission) !== next) {
          await patchInvite(invite.id, { permission: next })
        }
      }
      if (own.length === 0) setMembers(await readMemberRows(folderId))
      else setMembers((rows) => rows.map((r) => (r.user_id === row.user_id ? { ...r, level: next } : r)))
    } catch (e) {
      setMemberError({ id: row.user_id, text: userFriendlyError(e) })
      void readMemberRows(folderId).then(setMembers, () => {})
    } finally {
      setSavingMemberId(null)
    }
  }, [folderId])

  // F7: "Stop sharing" is the way that exists: confirm, then revoke every invite of this person.
  const stopSharing = useCallback(async (row: ShareMemberRow) => {
    setOpenMenuId(null)
    if (!row.inviteId) return
    if (!confirm(`Stop sharing with ${row.email}?`)) return
    setMemberError(null)
    setSavingMemberId(row.user_id)
    try {
      const own = await personInvites(folderId, row.email)
      for (const invite of own) {
        try {
          await cancelInvite(invite.id)
        } catch (e) {
          // Gone already: what was asked for.
          if ((e as { status?: unknown } | null)?.status !== 404) throw e
        }
      }
      if (own.length === 0) setMembers(await readMemberRows(folderId))
      else setMembers((rows) => rows.filter((r) => r.user_id !== row.user_id))
    } catch (e) {
      setMemberError({ id: row.user_id, text: userFriendlyError(e) })
      void readMemberRows(folderId).then(setMembers, () => {})
    } finally {
      setSavingMemberId(null)
    }
  }, [folderId])

  // Done after an invite: the form again, and the members as they are now.
  const finishInvite = useCallback(async () => {
    setInvitedEmail(null)
    try {
      setMembers(await readMemberRows(folderId))
    } catch (e) {
      setError(errorText(e))
    }
  }, [folderId])

  const inviteSlot = (
    <div className="mt-4 px-1">
      {invitedEmail ? (
        <InviteSuccess email={invitedEmail} onDone={() => void finishInvite()} />
      ) : (
        <InviteForm
          fileId={folderId}
          isFolder
          chooseAccess
          autoFocus={false}
          onSuccess={(email) => { setInvitedEmail(email); onShared?.() }}
          onRateLimitFeedback={() => setFeedbackOpen(true)}
        />
      )}
    </div>
  )

  const createSlot = masterKey ? (
    <div className="mt-4">
      <CreateLinkForm
        folderId={folderId}
        masterKey={masterKey}
        linkCount={links.length}
        onCreated={(created, chosen) => {
          onShared?.()
          setUrls((m) => ({ ...m, [created.id]: created.url }))
          setLabels((m) => ({ ...m, [created.id]: chosen.label }))
          setLinks((rows) => [
            {
              id: created.id,
              folder_id: folderId,
              access_level: created.level,
              // Sealed by the create call; the label itself is set above.
              label_encrypted: null,
              expires_at: chosen.expiresAt,
              max_opens: null,
              open_count: 0,
              download_count: 0,
              paused: false,
              cap_bytes: chosen.capBytes,
              cap_used_bytes: 0,
              passphrase_protected: created.passphraseProtected,
              created_at: new Date().toISOString(),
              revoked_at: null,
              wrapped_folder_key: null,
              owner_wrapped_key: null,
              owner_wrapped_token: null,
            },
            ...rows,
          ])
        }}
      />
      {createDisabledReason(links.length) === null && (
        <p className="mt-2 px-1 text-[11px] text-ink-3">
          Links stay live until you revoke them or they expire.
        </p>
      )}
    </div>
  ) : null

  return (
    <>
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-label="Share folder" className="flex flex-col">
        <div className="mb-2 flex items-center justify-between">
          <span className="text-sm font-semibold text-ink">Share “{folderName}”</span>
          <button type="button" onClick={onClose} aria-label="Close" className="text-ink-3">
            <Icon name="x" size={14} />
          </button>
        </div>
        <div role="tablist" aria-label="Share panel sections" className="mb-3 flex gap-1 rounded-md bg-paper-2 p-1 text-xs leading-4">
          {(['people', 'activity'] as const).map((key) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={tab === key}
              onClick={() => setTab(key)}
              className={`flex-1 rounded px-2 py-1 text-center ${tab === key ? 'bg-paper text-ink shadow-sm' : 'text-ink-3'}`}
            >
              {key === 'people' ? 'People & links' : 'Activity'}
            </button>
          ))}
        </div>
        {tab === 'activity' ? (
          <FolderActivityTab folderId={folderId} />
        ) : (
        <FolderSharePanelBody
          folderName={folderName}
          members={members}
          links={links}
          labels={labels}
          urls={urls}
          copiedId={copiedId}
          confirmingRevokeId={confirmingRevokeId}
          inviteSlot={inviteSlot}
          createSlot={createSlot}
          shareSlot={shareSlot}
          loading={loading}
          error={error}
          openMenuId={openMenuId}
          savingMemberId={savingMemberId}
          memberError={memberError}
          onToggleMenu={toggleMemberMenu}
          onChooseLevel={(row, next) => void chooseLevel(row, next)}
          onStopSharing={(row) => void stopSharing(row)}
          onTogglePause={togglePause}
          onCopy={copy}
          onRevoke={(link) => void revoke(link)}
        />
        )}
      </div>
      {/* Beside the panel, not in it: a dialog of its own. */}
      <FeedbackDialog
        open={feedbackOpen}
        onClose={() => setFeedbackOpen(false)}
        defaultCategory="Sharing limits"
      />
    </>
  )
}

export function FolderSharePanel(props: FolderSharePanelProps) {
  const flag = useFeatureFlag(SHARED_FOLDERS_FLAG)
  if (!props.open) return null
  if (!flag.enabled && !flag.loading) return props.bundleFallback()
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center" onClick={props.onClose}>
      <div className="absolute inset-0 bg-ink/20" />
      {flag.enabled && (
        // The panel names itself as the dialog; this box is only its frame.
        <div
          onClick={(e) => e.stopPropagation()}
          className="relative w-full max-w-[500px] max-h-[90vh] overflow-y-auto bg-paper border border-line-2 rounded-xl shadow-3 p-5"
        >
          <FolderSharePanelLive {...props} />
        </div>
      )}
    </div>
  )
}
