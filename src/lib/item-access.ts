// Who can open one of the owner's files or folders: people, links, and shared folders above it.
import type { IconName, MyShare, ShareInvite } from '@beebeeb/shared'
import { getFile, getSentInvites, getSharesForFile, listFolderLinks } from './api'
import type { FolderLink } from './folder-link-types'
import { sharedFoldersEnabledForWrite } from './use-feature-flag'

export interface FileAccessEntry {
  name: string
  role: string
  /** Shown instead of the name's initials (a link is not a person). */
  icon?: IconName
}

/** The item itself, with what the server says about it. */
export interface AccessItem {
  id: string
  /** Live public links on the item, bundles included. The server sends it to the owner only. */
  shareCount: number
  /** The links made on the item itself. A bundle under another file is only in `shareCount`. */
  shares: readonly Pick<MyShare, 'id' | 'has_passphrase' | 'max_opens' | 'open_count'>[]
  isTrashed: boolean
}

const MAX_DEPTH = 64

function isLive(expiresAt: string | null | undefined, now: number): boolean {
  if (!expiresAt) return true
  const at = Date.parse(expiresAt)
  return !Number.isFinite(at) || at > now
}

/** The server refuses everyone once a link's opens are used up. */
function hasOpensLeft(link: { max_opens: number | null; open_count: number }): boolean {
  return link.max_opens === null || link.open_count < link.max_opens
}

/** 0 = not in yet, then view < add < edit. */
function inviteRank(invite: ShareInvite): number {
  if (invite.status !== 'approved') return 0
  if (invite.permission === 'write' || invite.permission === 'admin') return 3
  return invite.permission === 'add' ? 2 : 1
}

function inviteRole(invite: ShareInvite, itemId: string): string {
  if (invite.status === 'invited') return 'Invited, no access yet'
  if (invite.status === 'claimed') return 'Waiting for your approval'
  const level = ['Can view', 'Can add', 'Can edit'][inviteRank(invite) - 1]
  return invite.file_id === itemId ? level : `${level} through a shared folder`
}

/** Everyone but the owner who can open the item. Empty means only the owner can. */
export function accessEntries(
  item: AccessItem,
  ancestorIds: readonly string[],
  invites: readonly ShareInvite[],
  folderLinks: readonly FolderLink[],
  now: number = Date.now(),
): FileAccessEntry[] {
  const above = new Set(ancestorIds)
  const people = new Map<string, ShareInvite>()
  for (const invite of invites) {
    if (!['invited', 'claimed', 'approved'].includes(invite.status)) continue
    if (!isLive(invite.expires_at, now)) continue
    if (invite.file_id !== item.id && !(invite.is_folder_share && above.has(invite.file_id))) continue
    const known = people.get(invite.recipient_email)
    if (!known || inviteRank(invite) > inviteRank(known)) people.set(invite.recipient_email, invite)
  }
  const entries: FileAccessEntry[] = [...people.values()].map((invite) => ({
    name: invite.recipient_email,
    role: inviteRole(invite, item.id),
  }))

  const folderLinkIds = new Set(folderLinks.map((l) => l.id))
  const links = [
    // A folder's own links are in both lists; the folder list also knows about pausing.
    ...item.shares
      .filter((s) => !folderLinkIds.has(s.id) && hasOpensLeft(s))
      .map((s) => ({ own: true, password: s.has_passphrase })),
    ...folderLinks
      .filter((l) => l.folder_id === item.id || above.has(l.folder_id))
      .filter((l) => !l.revoked_at && !l.paused && isLive(l.expires_at, now) && hasOpensLeft(l))
      .map((l) => ({ own: l.folder_id === item.id, password: l.passphrase_protected })),
  ]
  const open = links.filter((l) => !l.password)
  // Links we only know the number of: they may need a password or have no opens left.
  const inBundle = item.shareCount > item.shares.length
  if (links.length > 0 || inBundle) {
    const unknown = open.length === 0 && inBundle
    const ownLink = (open.length > 0 ? open : links).some((l) => l.own)
    entries.push({
      name: open.length > 0 ? 'Anyone with the link' : unknown ? 'Shared link' : 'Link with a password',
      // The server serves no link to an item in Trash.
      role: item.isTrashed
        ? 'Off while it is in Trash'
        : unknown ? 'Link to several files' : ownLink ? 'Shared link' : 'Link to a shared folder',
      icon: 'link',
    })
  }
  return entries
}

/**
 * The entries for one item, or null when we cannot know: a request failed, the
 * item is not the reader's own, or its place in the tree could not be followed
 * to the top. The caller then says nothing; it never reads null as "only you".
 */
export async function loadItemAccess(fileId: string): Promise<FileAccessEntry[] | null> {
  try {
    const [place, invites, folderLinks] = await Promise.all([
      (async () => {
        const item = await getFile(fileId)
        const ancestors: string[] = []
        let parent = item.parent_id
        while (parent) {
          if (ancestors.length >= MAX_DEPTH) throw new Error('folder path too deep')
          ancestors.push(parent)
          parent = (await getFile(parent)).parent_id
        }
        return { item, ancestors }
      })(),
      getSentInvites(),
      // Strict read: a failed flag read must not look like "no folder links".
      sharedFoldersEnabledForWrite().then((on) => (on ? listFolderLinks() : [])),
    ])
    const { item, ancestors } = place
    if (typeof item.share_count !== 'number') return null
    const shares = item.share_count > 0 ? await getSharesForFile(item.id) : []
    return accessEntries(
      { id: item.id, shareCount: item.share_count, shares, isTrashed: item.is_trashed },
      ancestors,
      invites,
      folderLinks,
    )
  } catch {
    return null
  }
}
