// The shared-folder route: member access, files, and uploads.
import { useState, useEffect, useCallback, useMemo, useRef, type ComponentProps } from 'react'
import { Link, useParams, useSearchParams } from 'react-router-dom'
import { BBButton } from '@beebeeb/shared'
import { Breadcrumb, type BreadcrumbItem } from '../components/breadcrumb'
import { DriveLayout } from '../components/drive-layout'
import { Icon } from '@beebeeb/shared'
import { SharedFolderBanner } from '../components/shared-folder-banner'
import { MemberActions } from '../components/folder-share/member-actions'
import { RenameDialog } from '../components/rename-dialog'
import { SharedRowSkeleton } from '@beebeeb/shared'
import { SharedFolderColumnHeader, SharedRows, type SharedFolderRow } from '../components/shared-folder-rows'
import { FilePreviewLater } from '../components/file-preview-later'
import { besidePreview } from '../components/preview/preview-pictures'
import { useToast } from '../components/toast'
import { UploadZone } from '../components/upload-zone'
import {
  ApiError,
  listSharedFolderFiles,
  getFolderKeys,
  getFolderMembers,
  getIncomingInvites,
  getMyProfile,
  getSharedFolder,
  type DriveFile,
  type ShareInvite,
} from '../lib/api'
import { parseFolderAccessLevel, type FolderAccessLevel } from '../lib/folder-link-types'
import type { MemberContext, PickedFile } from '../lib/member-write'
import { memberPermissions, memberRename, writeErrorAction } from '../lib/member-write'
import { memberUploadsOnScreen, runMemberUpload, uploadProblem, useMemberUploads, type UploadRow } from '../lib/member-uploads'
import { useKeys } from '../lib/key-context'
import { useAuth } from '../lib/auth-context'
import { decryptFileMetadata, zeroize } from '../lib/crypto'
import { memberFolderCustody, openFolderChild, type FolderWrapFormat } from '../lib/folder-share-crypto'
import { markCustodySeen } from '../lib/custody-memory'
import { FILE_LIST_HARD_CAP } from '../lib/api-files'
import { nameCacheEpoch } from '../lib/name-cache'
import { withNetworkRetry } from '../lib/net-retry'
import { readSharedNames, type OpenSharedFolder } from '../lib/shared-folder-name'
import { sharedFoldersEnabled } from '../lib/use-feature-flag'
import { useCoalescedWsEvent } from '../lib/ws-context'
import { sharedItemKey } from '../lib/shared-item-key'
import { sharedFolderTrail } from '../lib/shared-folder-trail'
import { resolveRecipientFolderKey } from '../lib/recipient-folder-key'
import { encryptedDownload } from '../lib/encrypted-download'
import { userFriendlyError } from '../lib/user-friendly-error'

/**
 * The level a member page may offer. Custody is authoritative when the folder
 * has one; a legacy invite predates it, so its `permission` is the next best
 * evidence and the server still makes the final call on every write.
 *
 * With shared folders off for this account the page is read only, whatever the
 * custody record or the invite grants (rv-web198d P2-1): the member can look
 * and download, not add.
 */
export function memberAccessLevel(
  shared: { access_level: string } | null,
  invite: { permission?: string } | null,
  sharedFoldersOn: boolean,
): FolderAccessLevel {
  if (!sharedFoldersOn) return 'view'
  if (shared) return parseFolderAccessLevel(shared.access_level)
  return parseFolderAccessLevel(invite?.permission)
}

export type { SharedFolderRow } from '../components/shared-folder-rows'

/** Rows that get their names together, and then stand on the screen. */
const GROUP = 100

type SharedFolderInfo = Awaited<ReturnType<typeof getSharedFolder>>

const formatOf = (custody: unknown): FolderWrapFormat => (custody ? 'l7' : 'legacy_invite')

/** What the folder key was opened from; a new text here means that the owner sealed it again. */
const sealedFrom = (invite: ShareInvite) =>
  [invite.id, invite.sender_public_key, invite.encrypted_folder_key, invite.encrypted_file_key].join('|')

const wrapsOf = (keys: { file_id: string; encrypted_file_key: string }[]): Record<string, string> =>
  Object.fromEntries(keys.map((key) => [key.file_id, key.encrypted_file_key]))

const isUploading = (rows: UploadRow[]) => rows.some((row) => !row.notSent && !row.unsure)

/** A new file that is still being uploaded, or whose upload stopped: there is nothing to open yet. */
const isArriving = (file: DriveFile & { is_uploading?: boolean }) => !!file.is_uploading && !file.download_version

function uploadRowStatus(row: UploadRow): string {
  if (row.unsure) return 'Not confirmed'
  return row.notSent ? 'Not sent' : `${row.percent}%`
}

/** What a member may do here, in their own words; nothing before the level is known. */
function levelLine(level: FolderAccessLevel, displayName: string | null, loading: boolean): string | null {
  if (level === 'view') return loading ? null : 'You can only view this folder.'
  if (!displayName) {
    if (loading) return null
    return level === 'edit' ? 'You can edit this folder.' : 'You can add files to this folder.'
  }
  return level === 'edit' ? `You're editing as ${displayName}` : `You're adding files as ${displayName}`
}

export interface SharedFolderScreenProps {
  role: 'owner' | 'member'
  level: FolderAccessLevel
  displayName: string | null
  ownerEmail: string
  memberCount: number
  keyMissing: boolean
  loading: boolean
  /** The list could not be read: that is not an empty folder. */
  loadFailed?: boolean
  /** Access to this folder has ended: it has its own page. */
  ended?: boolean
  /** The owner's Trash holds this folder: its line is shown and Upload is hidden. */
  inTrash?: boolean
  /** More rows are on their way, so there is no count yet. */
  partial?: boolean
  onReload?: () => void
  rows: SharedFolderRow[]
  selectedId: string | null
  progress: UploadRow[]
  breadcrumbs: { id: string; name: string }[]
  rootName: string
  errorMessage: string | null
  /** `unreadable`: the paths in a dropped folder that the browser could not read. */
  onUpload: (files: PickedFile[], unreadable?: string[]) => void
  /** Sends what is left of the last upload. */
  onRetryUpload?: () => void
  onRename: () => void
  onSelect: (id: string) => void
  onNavigate: (row: SharedFolderRow) => void
  onBreadcrumb: (index: number) => void
  onDownload: (row: SharedFolderRow) => void
  /** A file row was tapped: show it in the preview. */
  onOpen?: (row: SharedFolderRow) => void
  /** Key for a file in this folder, for its small picture. */
  keyOf?: (file: DriveFile) => Promise<Uint8Array>
}

/** The list, with a drop zone around it for a member who may add files. */
function DropArea({ on, children, ...zone }: { on: boolean } & ComponentProps<typeof UploadZone>) {
  return on ? <UploadZone {...zone}>{children}</UploadZone> : children
}

/**
 * The presentational half of the page: everything that differs by level lives
 * here, so the markup can be asserted without a DOM.
 */
export function SharedFolderScreen({
  role,
  level,
  displayName,
  ownerEmail,
  memberCount,
  keyMissing,
  loading,
  loadFailed = false,
  ended = false,
  inTrash = false,
  partial = false,
  onReload,
  rows,
  selectedId,
  progress,
  breadcrumbs,
  rootName,
  errorMessage,
  onUpload,
  onRetryUpload,
  onRename,
  onSelect,
  onNavigate,
  onBreadcrumb,
  onDownload,
  onOpen,
  keyOf,
}: SharedFolderScreenProps) {
  const isOwner = role === 'owner'
  const editable = level === 'edit'
  const canUpload = memberPermissions(level).canUpload && !inTrash
  const uploading = isUploading(progress)
  const ownLine = isOwner || keyMissing || loadFailed || inTrash ? null : levelLine(level, displayName, loading)
  const scrollRef = useRef<HTMLDivElement>(null)
  // The path inside a picked folder; a file on its own has only its name.
  const pick = (files: File[]) =>
    onUpload(files.map((file) => ({ file, relativePath: file.webkitRelativePath || file.name })))

  // Nothing of the folder is left: no owner, name, buttons or bar.
  if (ended) {
    return (
      <DriveLayout>
        <div
          className="flex flex-col items-center justify-center h-full text-center py-20 px-6"
          role="alert"
          data-testid="shared-folder-ended"
        >
          <div className="w-14 h-14 mb-4 rounded-2xl flex items-center justify-center bg-paper-2 border border-line">
            <Icon name="folder" size={24} className="text-ink-2" />
          </div>
          <div className="text-[15px] font-semibold text-ink mb-1">You no longer have access to this folder</div>
          <div className="text-[13px] text-ink-3 mb-3">The owner stopped sharing it, or the end date has passed.</div>
          <Link
            to="/shared"
            className="inline-flex items-center justify-center h-8 px-3 rounded-lg border border-line bg-paper text-[13px] font-medium text-ink hover:bg-paper-2 transition-colors"
          >
            Back to Shared
          </Link>
        </div>
      </DriveLayout>
    )
  }

  return (
    <DriveLayout>
      <SharedFolderBanner ownerEmail={ownerEmail} memberCount={memberCount} isOwner={isOwner} />

      {ownLine && (
        <div
          className="px-5 py-1.5 border-b border-line flex items-center gap-2 text-[12px] text-ink-2"
          data-testid="shared-folder-editing-as"
        >
          <Icon name="users" size={12} className="text-ink-3" />
          {ownLine}
        </div>
      )}
      {inTrash && !loading && !loadFailed && !keyMissing && (
        <div
          className="px-5 py-1.5 border-b border-line flex items-center gap-2 text-[12px] text-ink-2"
          data-testid="shared-folder-owner-trash"
        >
          <Icon name="trash" size={12} className="text-ink-3" />
          In its owner's Trash. It comes back when the owner restores it.
        </div>
      )}

      <div className="px-5 py-2.5 border-b border-line flex items-center gap-2">
        <Breadcrumb
          items={[
            { id: null, name: rootName },
            ...breadcrumbs,
          ] satisfies BreadcrumbItem[]}
          onNavigate={(index) => onBreadcrumb(index - 1)}
        />
        <div className="ml-auto">
          <MemberActions
            level={inTrash ? 'view' : level}
            onUpload={pick}
            onRename={onRename}
            hasSelection={selectedId !== null}
            uploading={uploading}
          />
        </div>
      </div>

      {errorMessage && (
        <div className="px-5 py-2 text-[12px] text-red-text border-b border-line" role="alert">
          {errorMessage}
        </div>
      )}

      {progress.length > 0 && (
        <div data-testid="member-upload-progress" className="px-5 py-2 border-b border-line flex flex-col gap-1.5">
          {progress.map((row, i) => (
            <div key={i} className="flex items-center gap-3 text-[12px] text-ink-2">
              <Icon name="upload" size={12} className="text-ink-3" />
              <span className="truncate flex-1">{row.name}</span>
              <span className="font-mono text-[11px] text-ink-3">{uploadRowStatus(row)}</span>
            </div>
          ))}
          {!uploading && canUpload && onRetryUpload && (
            <div>
              <BBButton size="sm" variant="ghost" onClick={onRetryUpload} data-testid="member-upload-retry">
                Try again
              </BBButton>
            </div>
          )}
        </div>
      )}

      <DropArea on={canUpload && !keyMissing} onFiles={pick} onFolderFiles={onUpload}>
        {loading ? (
          <div>{Array.from({ length: 6 }, (_, i) => <SharedRowSkeleton key={i} />)}</div>
        ) : keyMissing ? (
          <div
            className="flex flex-col items-center justify-center h-full text-center py-20 px-6"
            data-testid="shared-folder-key-missing"
          >
            <div className="w-14 h-14 mb-4 rounded-2xl flex items-center justify-center bg-paper-2 border border-line">
              <Icon name="lock" size={24} className="text-ink-2" />
            </div>
            <div className="text-[15px] font-semibold text-ink mb-1">This folder can't be opened</div>
            <div className="text-[13px] text-ink-3 max-w-[380px]">
              The key for this folder was not stored correctly when it was shared, so we can't decrypt
              it. {ownerEmail ? <span className="font-mono">{ownerEmail}</span> : 'The owner'} needs to
              share it with you again.
            </div>
          </div>
        ) : loadFailed ? (
          <div className="flex flex-col items-center justify-center h-full text-center py-20 px-6" role="alert">
            <div className="text-[15px] font-semibold text-ink mb-1">This folder could not be loaded</div>
            <div className="text-[13px] text-ink-3 mb-3">Check your connection and try again.</div>
            <BBButton size="sm" onClick={onReload}>Try again</BBButton>
          </div>
        ) : inTrash ? null : rows.length === 0 ? (
          <div className="flex flex-col items-center justify-center h-full text-center py-20">
            <div
              className="w-14 h-14 mb-4 rounded-2xl flex items-center justify-center"
              style={{ background: 'var(--color-amber-bg)', border: '1.5px dashed var(--color-line-2)' }}
            >
              <Icon name="folder" size={24} className="text-amber-deep" />
            </div>
            <div className="text-[15px] font-semibold text-ink mb-1">Empty folder</div>
            <div className="text-[13px] text-ink-3">
              {canUpload ? 'Drop files here, or use Upload.' : 'No files in this folder yet'}
            </div>
          </div>
        ) : (
          <>
            {/* Column header */}
            <SharedFolderColumnHeader />

            <div ref={scrollRef} className="flex-1 overflow-y-auto min-h-0">
              <SharedRows
                rows={rows}
                selectedId={selectedId}
                level={level}
                keyOf={keyOf}
                scrollRef={scrollRef}
                onSelect={onSelect}
                onNavigate={onNavigate}
                onOpen={onOpen ?? (() => {})}
                onDownload={onDownload}
              />
            </div>
            {editable && selectedId && (
              <div className="px-5 py-1.5 border-t border-line text-[11px] text-ink-3">
                Selected: {rows.find((r) => r.file.id === selectedId)?.name ?? 'item'}
              </div>
            )}
          </>
        )}
      </DropArea>

      {/* Status bar */}
      <div className="px-5 py-2 border-t border-line bg-paper-2 flex items-center gap-3.5 text-[11px] text-ink-3 mt-auto">
        {!loading && !loadFailed && !partial && !inTrash && (
          <>
            <span className="font-mono">{rows.length} item{rows.length !== 1 ? 's' : ''}</span>
            <span>·</span>
          </>
        )}
        <span className="flex items-center gap-1.5">
          <Icon name="shield" size={12} className="text-amber-deep" />
          End-to-end encrypted
        </span>
      </div>
    </DriveLayout>
  )
}

/**
 * One page per folder and invite (`folder` in the address opens a subfolder of
 * it, as a pin does): going from one shared folder to another keeps
 * the same route, so the key starts the page afresh. The folder key, the open
 * subfolder and the listed files of one folder never reach the next.
 */
export function SharedFolder() {
  const { folderId } = useParams<{ folderId: string }>()
  const [searchParams] = useSearchParams()
  const inviteId = searchParams.get('invite')
  const startFolder = searchParams.get('folder')
  return <SharedFolderPage key={`${folderId}:${inviteId}:${startFolder}`} folderId={folderId} inviteId={inviteId} startFolder={startFolder} />
}

function SharedFolderPage({ folderId, inviteId, startFolder }: { folderId: string | undefined; inviteId: string | null; startFolder: string | null }) {
  const { isUnlocked, getMasterKey } = useKeys()
  const { user } = useAuth()
  const { showToast } = useToast()

  const [loading, setLoading] = useState(true)
  const [loadFailed, setLoadFailed] = useState(false)
  const [ended, setEnded] = useState(false)
  const [previewId, setPreviewId] = useState<string | null>(null)
  const [rows, setRows] = useState<SharedFolderRow[]>([])
  const [partial, setPartial] = useState(false)
  const [rootName, setRootName] = useState('Shared folder')
  const [opened, setOpened] = useState<OpenSharedFolder | null>(null)
  // True when no stored key blob opens this folder for us (legacy invites
  // approved with the wrong key): say so instead of listing 'Encrypted file'.
  const [keyMissing, setKeyMissing] = useState(false)
  const [invite, setInvite] = useState<ShareInvite | null>(null)
  const [memberCount, setMemberCount] = useState(0)
  const [ownerEmail, setOwnerEmail] = useState('')
  const [role, setRole] = useState<'owner' | 'member'>('member')
  const [level, setLevel] = useState<FolderAccessLevel>('view')
  const [displayName, setDisplayName] = useState<string | null>(null)
  const [trashState, setTrashState] = useState(false)
  const [breadcrumbs, setBreadcrumbs] = useState<{ id: string; name: string }[]>(startFolder ? [{ id: startFolder, name: 'Folder' }] : [])
  const [currentParent, setCurrentParent] = useState<string | undefined>(startFolder ?? undefined)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  /** The folder on screen now, for what ends later. */
  const openParent = useRef(currentParent)
  /** Goes up with every read of a list; only the last one asked for is shown. */
  const lastLoad = useRef(0)
  /** The folder whose rows are on the screen. */
  const shown = useRef<string | null>(null)
  /** `opened`, with what its key was opened from. */
  const held = useRef<{ from: string; folder: OpenSharedFolder } | null>(null)
  const place = `${user?.user_id}:${inviteId}`
  const uploads = useMemberUploads(place)
  const [actionError, setActionError] = useState<string | null>(null)
  const [renameTarget, setRenameTarget] = useState<DriveFile | null>(null)

  const fetchInvite = useCallback(async () => {
    if (!inviteId) return null
    const list = await getIncomingInvites()
    // Newest first: after a second invite the newest approved one carries the access, also when the address names the older.
    return list.find((i) => i.file_id === folderId && i.is_folder_share && i.status === 'approved')
      ?? list.find((i) => i.id === inviteId)
      ?? null
  }, [folderId, inviteId])

  // The signed-in member's own name for the editing strip. Without a name of
  // their own the strip says what they can do here instead.
  useEffect(() => {
    let live = true
    getMyProfile()
      .then((p) => {
        if (!live) return
        setDisplayName(p.display_name ?? p.username ?? null)
      })
      .catch(() => {
        if (!live) return
        setDisplayName(null)
      })
    return () => {
      live = false
    }
  }, [user?.email])

  const loadFiles = useCallback(async (parentId?: string) => {
    if (!folderId || !inviteId) return
    const load = ++lastLoad.current
    const passed = () => load !== lastLoad.current
    const here = parentId ?? folderId
    // The folder on the screen keeps its rows until the new ones are all here.
    const again = shown.current === here
    if (!again) {
      shown.current = null
      setRows([])
      setLoading(true)
    }
    setLoadFailed(false)
    const epoch = nameCacheEpoch()
    // With the rows still there, a line that dropped may come back first.
    const ask = <T,>(read: () => Promise<T>): Promise<T> => (again ? withNetworkRetry(read) : read())
    void getFolderMembers(folderId).then(({ members }) => {
      if (passed()) return
      setMemberCount(new Set(members.map((m) => m.user_id)).size)
      const owner = members.find((m) => m.is_owner)
      if (owner) setOwnerEmail(owner.email)
    }, () => {})
    try {
      const kept = held.current
      const keysOf = invite?.id ?? inviteId
      // One ask with the parameter for this read.
      const askInTrashOnce = async (): Promise<SharedFolderInfo | null> => {
        try {
          return await getSharedFolder(folderId, { inTrash: true })
        } catch {
          return null
        }
      }
      // The record goes along with the invite.
      const record = ask(() => getSharedFolder(folderId))
      record.catch(() => {})
      // Open earlier in this visit: its list goes along too. When the folder turns out to lie in its owner's Trash
      // that answer is not used. At a first opening the list waits until the record says it is not in the Trash.
      const listedEarly = kept ? ask(() => listSharedFolderFiles(folderId, parentId)) : null
      listedEarly?.catch(() => {})
      // The invite says first whether the folder lies in its owner's Trash.
      const fresh = await ask(fetchInvite)
      if (passed()) return
      const inv = fresh ?? invite
      const id = inv?.id ?? inviteId
      const inviteInTrash = (fresh as (ShareInvite & { in_trash?: boolean }) | null)?.in_trash === true

      // Its key and its name come from the answer; its files are not read or shown.
      const showInTrash = async (info: SharedFolderInfo | null) => {
        if (passed()) return
        shown.current = null
        held.current = null
        setRows([])
        setPartial(false)
        setEnded(false)
        setLoadFailed(false)
        setKeyMissing(false)
        setTrashState(true)
        if (inv) setInvite(inv)
        const flagOn = await sharedFoldersEnabled()
        if (passed()) return
        if (info && info.in_trash !== false) {
          setRole(info.role)
          setLevel(memberAccessLevel(info, inv, flagOn))
        } else if (inv) {
          setLevel(memberAccessLevel(null, inv, flagOn))
        }
        let folder: OpenSharedFolder | null = null
        if (info && info.in_trash !== false && inv) {
          const keys = await getFolderKeys(id)
          if (passed()) return
          const masterKey = getMasterKey()
          try {
            const resolved = await resolveRecipientFolderKey(inv, masterKey, keys, 'l7')
            if (resolved.status === 'ok') {
              // L7d: recorded before the key is used.
              markCustodySeen(folderId)
              folder = { rootId: folderId, format: 'l7', folderKey: resolved.folderKey, wraps: wrapsOf(keys) }
            }
          } finally {
            zeroize(masterKey)
          }
        }
        if (passed()) return
        setOpened(folder)
        if (folder && inv?.file_name_encrypted) {
          void readSharedNames(folder, [{ id: folderId, name_encrypted: inv.file_name_encrypted, is_folder: true }], epoch)
            .then(([own]) => {
              if (own && !passed()) setRootName(own.name)
            }, () => {})
        }
        setLoading(false)
      }

      // The invite says it lies in its owner's Trash: ask once with the parameter.
      // An older server answers 404, so the line is shown without the name.
      if (inviteInTrash) {
        await showInTrash(await askInTrashOnce())
        return
      }

      // The item keys of the whole share come in one answer. Once here they
      // are used for every folder in it, and asked again for an item without one.
      const early = kept ? null : ask(() => getFolderKeys(keysOf))
      early?.catch(() => {})
      let shared: SharedFolderInfo | null = null
      let flagOn = false
      let firstFailed: unknown = null
      try {
        const firstRead = await record
        if (passed()) return
        // An answer that says so itself: no list and no Upload.
        if (firstRead.in_trash) {
          await showInTrash(firstRead)
          return
        }
        shared = firstRead
      } catch (err) {
        firstFailed = err
      }
      if (passed()) return
      if (shared) {
        flagOn = await sharedFoldersEnabled()
        if (passed()) return
      } else {
        const gone = firstFailed instanceof ApiError && (firstFailed.status === 404 || firstFailed.status === 405 || firstFailed.status === 501)
        // The first read gives 404: ask once with the parameter.
        if (firstFailed instanceof ApiError && firstFailed.status === 404) {
          const trashed = await askInTrashOnce()
          if (passed()) return
          if (trashed?.in_trash) {
            await showInTrash(trashed)
            return
          }
        }
        if (!gone) throw firstFailed
        // Legacy invite: the format is never guessed (L7b), and legacy only when
        // neither this folder nor any ancestor was seen with custody (L7c/L7d).
        const custody = await ask(() => memberFolderCustody(folderId, here)).catch(async (err) => {
          // When the list is refused, that answer goes first: it says that access ended.
          await ask(() => (listedEarly ?? listSharedFolderFiles(folderId, parentId)))
          throw err
        })
        if (passed()) return
        shared = custody.shared
        flagOn = custody.flagOn
      }
      // Not in the Trash: its files may be read now.
      const first = await (listedEarly ?? ask(() => listSharedFolderFiles(folderId, parentId)))
      if (passed()) return
      // Only an answer that opens the folder takes the message that access ended away.
      setEnded(false)
      setTrashState(false)

      let folder = kept && inv && kept.from === sealedFrom(inv) && kept.folder.format === formatOf(shared) ? kept.folder : null
      let current = !folder
      if (!folder) {
        const open = async (keys: Awaited<ReturnType<typeof getFolderKeys>>): Promise<OpenSharedFolder | null> => {
          if (!inv) return null
          const masterKey = getMasterKey()
          try {
            const resolved = await resolveRecipientFolderKey(inv, masterKey, keys, formatOf(shared))
            if (resolved.status !== 'ok') return null
            return { rootId: folderId, format: formatOf(shared), folderKey: resolved.folderKey, wraps: wrapsOf(keys) }
          } finally {
            zeroize(masterKey)
          }
        }
        folder = await open(early && id === keysOf ? await early : await getFolderKeys(id))
        if (!folder && inv) {
          // The owner's app can convert the folder between the two reads above: read both once more, the record first.
          ;({ shared, flagOn } = await memberFolderCustody(folderId, here))
          folder = await open(await getFolderKeys(id))
        }
        if (passed()) return
        // L7d: recorded before the key is used.
        if (folder && shared) markCustodySeen(folderId)
        setKeyMissing(!!inv && !folder)
      }
      const keep = (next: OpenSharedFolder | null) => {
        held.current = next && inv ? { from: sealedFrom(inv), folder: next } : null
        setOpened(next)
      }
      keep(folder)

      if (inv) setInvite(inv)
      if (shared) setRole(shared.role)
      // A legacy folder invite predates the custody row, so the custody route
      // 404s; the invite itself carries the grant the server enforces (and
      // with the flag off, the page stays read only).
      setLevel(memberAccessLevel(shared, inv, flagOn))

      // The shared folder's own name comes with the invite, for the path and the messages.
      if (folder && inv?.file_name_encrypted) {
        void readSharedNames(folder, [{ id: folderId, name_encrypted: inv.file_name_encrypted, is_folder: true }], epoch)
          .then(([own]) => {
            if (own && !passed()) setRootName(own.name)
          }, () => {})
      }

      const list: SharedFolderRow[] = []
      const show = (whole: boolean) => {
        shown.current = here
        setRows([...list])
        setPartial(!whole)
        setLoading(false)
      }
      let page = first
      let seen = 0
      for (;;) {
        const cursor = page.next_cursor
        seen += page.files.length
        // The next page comes in while the names of this one are opened.
        const next = cursor && seen < FILE_LIST_HARD_CAP
          ? withNetworkRetry(() => listSharedFolderFiles(folderId, parentId, cursor))
          : null
        next?.catch(() => {})
        const files = page.files.filter((file) => !isArriving(file))
        for (let at = 0; at < files.length; at += GROUP) {
          const group = files.slice(at, at + GROUP)
          let names = folder ? await readSharedNames(folder, group, epoch) : []
          if (folder && !current && group.some((_, i) => !names[i])) {
            // An item that came in, or got its key, after the keys were read.
            current = true
            folder = { ...folder, wraps: wrapsOf(await getFolderKeys(id)) }
            names = await readSharedNames(folder, group, epoch)
            if (!passed()) keep(folder)
          }
          if (passed()) return
          group.forEach((file, i) => {
            const named = names[i]
            list.push(named
              ? { file, name: named.name, mime: named.mimeType ?? null }
              : { file, name: "Can't be opened yet", mime: null, locked: true })
          })
          if (!again) show(false)
        }
        if (!next) break
        page = await next
        if (passed()) return
      }
      show(true)
      setSelectedId((selected) => (list.some((row) => row.file.id === selected) ? selected : null))
    } catch (err) {
      if (passed()) return
      shown.current = null
      setRows([])
      const refused = err instanceof ApiError && (err.status === 403 || err.status === 404)
      if (refused && here !== folderId) {
        // This subfolder is not in the shared folder any more: back to the folder itself, which says whether it still opens.
        setBreadcrumbs([])
        setCurrentParent(undefined)
        setLoading(true)
        return
      }
      if (refused) {
        // Access ended: the keys are let go and the page says so on its own.
        held.current = null
        setOpened(null)
        setEnded(true)
        setLoadFailed(false)
      } else {
        setLoadFailed(true)
      }
      setLoading(false)
    }
  }, [folderId, inviteId, invite, fetchInvite, getMasterKey])

  // Nothing goes on reading for a page that was left.
  useEffect(() => () => { lastLoad.current += 1 }, [])

  useEffect(() => {
    openParent.current = currentParent
    if (isUnlocked && folderId && inviteId) {
      loadFiles(currentParent)
    }
  }, [isUnlocked, folderId, inviteId, currentParent])

  // The owner's changes show here without a reload; the event names follow the server.
  useCoalescedWsEvent(['share_invite.changed', 'share_invite.ended', 'share.revoked'], 300, () => {
    void loadFiles(openParent.current)
  })

  // Back on a tab that was away for a while: the folder is read again.
  useEffect(() => {
    if (typeof document === 'undefined') return
    let hiddenAt: number | null = null
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        hiddenAt = Date.now()
        return
      }
      const away = hiddenAt === null ? 0 : Date.now() - hiddenAt
      hiddenAt = null
      if (away > 60_000) void loadFiles(openParent.current)
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => document.removeEventListener('visibilitychange', onVisibility)
  }, [loadFiles])

  // The line is back: a folder that could not be read is read again.
  useEffect(() => {
    if (!loadFailed) return
    const read = () => void loadFiles(openParent.current)
    window.addEventListener('online', read)
    return () => window.removeEventListener('online', read)
  }, [loadFailed, loadFiles])

  // Opened in a subfolder: its path and names, once this folder's key is here.
  useEffect(() => {
    if (!startFolder || !folderId || !opened) return
    let live = true
    sharedFolderTrail({
      rootId: folderId,
      folderId: startFolder,
      nameOf: async (folder) => {
        const key = await openFolderChild(
          opened.format,
          opened.folderKey,
          { rootId: folderId, itemId: folder.id, isFolder: true },
          opened.wraps[folder.id],
        )
        try {
          return (await decryptFileMetadata(key, folder.name_encrypted)).name
        } finally {
          zeroize(key)
        }
      },
    }).then((trail) => {
      if (live) setBreadcrumbs((prev) => (prev[0]?.id === startFolder ? [...trail, ...prev.slice(1)] : prev))
    }).catch(() => {})
    return () => {
      live = false
    }
  }, [startFolder, folderId, opened?.folderKey])

  // An upload that ended, also one that was started before the person left and came back.
  const seenEnded = useRef(uploads.ended)
  useEffect(() => {
    if (uploads.ended === seenEnded.current) return
    seenEnded.current = uploads.ended
    if (isUnlocked) loadFiles(openParent.current)
  }, [uploads.ended])

  const memberContext = useMemo<MemberContext | null>(() => {
    if (!folderId || !inviteId || !opened) return null
    return {
      folderId,
      inviteId: invite?.id ?? inviteId,
      folderKey: opened.folderKey,
      format: opened.format,
      level,
      displayName: displayName ?? 'You',
      masterKey: getMasterKey(),
      fileKeys: opened.wraps,
    }
  }, [folderId, inviteId, invite, opened, level, displayName, getMasterKey])

  /**
   * A refused write re-reads the level instead of retrying: the affordance the
   * member no longer has disappears from the same screen.
   */
  const recoverFromWrite = useCallback(async (err: unknown) => {
    if (writeErrorAction(err) === 'refetch' && folderId) {
      setSelectedId(null)
      const flagOn = await sharedFoldersEnabled()
      try {
        const fresh = await getSharedFolder(folderId)
        setRole(fresh.role)
        setLevel(memberAccessLevel(fresh, invite, flagOn))
      } catch {
        setLevel(memberAccessLevel(null, invite, flagOn))
      }
      setActionError("You don't have permission to change this folder.")
      return
    }
    setActionError(userFriendlyError(err))
  }, [folderId, invite])

  const folderName = breadcrumbs[breadcrumbs.length - 1]?.name ?? rootName

  /** Without `picked`: what is left of the last upload. */
  const handleUpload = useCallback(async (picked?: PickedFile[], unreadable: string[] = []) => {
    if (!memberContext) return
    setActionError(null)
    if (picked && picked.length === 0 && unreadable.length === 0) {
      setActionError('There are no files in the folder you dropped, so nothing was uploaded.')
      return
    }
    try {
      const result = await runMemberUpload(
        place,
        memberContext,
        picked && { parentId: currentParent ?? null, files: picked, unreadable },
      )
      if (!result) {
        setActionError('Your files are still being uploaded. Add these when that is done.')
        return
      }
      const to = picked ? folderName : rootName
      if (result.added > 0) {
        showToast({
          icon: 'check',
          title: 'Uploaded',
          description: `${result.added} file${result.added !== 1 ? 's' : ''} added to "${to}".`,
        })
      }
      // The page of this folder shows the rest itself, now or when it is opened again.
      const problem = uploadProblem(result, unreadable)
      if (problem && !memberUploadsOnScreen(place)) {
        showToast({
          icon: 'x',
          title: `Not everything was added to "${rootName}"`,
          description: `${problem} Open that folder to try again.`,
          danger: true,
          names: true,
        })
      }
    } catch (err) {
      await recoverFromWrite(err)
    }
  }, [memberContext, currentParent, place, folderName, rootName, recoverFromWrite, showToast])

  const handleRenameConfirm = useCallback(async (newName: string) => {
    if (!memberContext || !renameTarget) return
    setActionError(null)
    try {
      const { id, name_encrypted } = await memberRename(memberContext, renameTarget, newName)
      setRows((prev) => prev.map((row) => (
        row.file.id === id ? { ...row, name: newName, file: { ...row.file, name_encrypted } } : row
      )))
      showToast({ icon: 'check', title: 'Renamed', description: `"${newName}"` })
      void loadFiles(openParent.current)
    } catch (err) {
      await recoverFromWrite(err)
    }
  }, [memberContext, renameTarget, loadFiles, recoverFromWrite, showToast])

  const navigateToSubfolder = useCallback(({ file, name }: SharedFolderRow) => {
    if (!file.is_folder) return
    setBreadcrumbs(prev => [...prev, { id: file.id, name }])
    setSelectedId(null)
    setPreviewId(null)
    setCurrentParent(file.id)
  }, [])

  function navigateToBreadcrumb(index: number) {
    setSelectedId(null)
    setPreviewId(null)
    if (index < 0) {
      setBreadcrumbs([])
      setCurrentParent(undefined)
    } else {
      const crumb = breadcrumbs[index]
      setBreadcrumbs(prev => prev.slice(0, index + 1))
      setCurrentParent(crumb.id)
    }
  }

  const handleDownload = useCallback(async (row: SharedFolderRow) => {
    if (!opened || row.locked) return
    let fileKey: Uint8Array | null = null
    try {
      fileKey = await sharedItemKey(opened, { id: row.file.id, is_folder: false })
      await encryptedDownload(
        row.file.id,
        fileKey,
        row.file.name_encrypted ?? '',
        row.mime ?? row.file.mime_type ?? 'application/octet-stream',
        row.file.chunk_count ?? 1,
        row.file.size_bytes ?? 0,
      )
    } catch (e) {
      showToast({ icon: 'x', title: 'Download failed', description: userFriendlyError(e), danger: true })
    } finally {
      if (fileKey) zeroize(fileKey)
    }
  }, [opened, showToast])

  const keyOf = useCallback(
    (file: DriveFile) => sharedItemKey(held.current!.folder, { id: file.id, is_folder: false }),
    [],
  )

  const previewRow = previewId ? rows.find((row) => row.file.id === previewId) ?? null : null
  const previewFile = previewRow && !previewRow.locked ? previewRow.file : null
  const previewable = useMemo(
    () => rows.filter((row) => !row.file.is_folder && !row.locked).map((row) => row.file),
    [rows],
  )
  const openPreview = useCallback((file: DriveFile) => setPreviewId(file.id), [])
  const inviteInTrash = (invite as (ShareInvite & { in_trash?: boolean }) | null)?.in_trash === true
  const inTrash = inviteInTrash || trashState

  // No event tells of a restore: while the line about the Trash stands here, the invite is asked now and then.
  useEffect(() => {
    if (!inTrash || ended || loading || loadFailed || !isUnlocked) return
    const timer = setInterval(() => {
      if (document.visibilityState !== 'visible') return
      void fetchInvite().then((now) => {
        if ((now as (ShareInvite & { in_trash?: boolean }) | null)?.in_trash !== true) void loadFiles(openParent.current)
      }, () => {})
    }, 20_000)
    return () => clearInterval(timer)
  }, [inTrash, ended, loading, loadFailed, isUnlocked, fetchInvite, loadFiles])

  const existingNames = useMemo(
    () => new Set(
      renameTarget
        ? rows.filter((r) => r.file.id !== renameTarget.id).map((r) => r.name.toLowerCase())
        : [],
    ),
    [rows, renameTarget],
  )

  if (!folderId || !inviteId) {
    return (
      <DriveLayout>
        <div className="flex items-center justify-center h-full text-ink-3 text-sm">
          Invalid shared folder link
        </div>
      </DriveLayout>
    )
  }

  const renameRow = renameTarget
    ? rows.find((r) => r.file.id === renameTarget.id) ?? null
    : null

  return (
    <>
      <SharedFolderScreen
        role={role}
        level={level}
        displayName={displayName}
        ownerEmail={ownerEmail}
        memberCount={memberCount}
        keyMissing={keyMissing}
        loading={loading}
        loadFailed={loadFailed}
        ended={ended}
        inTrash={inTrash}
        partial={partial}
        onReload={() => loadFiles(openParent.current)}
        rows={rows}
        selectedId={selectedId}
        progress={uploads.rows}
        breadcrumbs={breadcrumbs}
        rootName={rootName}
        errorMessage={actionError ?? uploads.problem}
        onUpload={handleUpload}
        onRetryUpload={() => handleUpload()}
        onRename={() => {
          const target = rows.find((r) => r.file.id === selectedId)
          if (target) setRenameTarget(target.file)
        }}
        onSelect={setSelectedId}
        onNavigate={navigateToSubfolder}
        onBreadcrumb={navigateToBreadcrumb}
        onDownload={handleDownload}
        onOpen={(row) => setPreviewId(row.file.id)}
        keyOf={keyOf}
      />

      {previewRow && previewFile && opened && (
        <FilePreviewLater
          file={previewFile}
          decryptedName={previewRow.name}
          memberKey={keyOf}
          onClose={() => setPreviewId(null)}
          {...besidePreview(previewable, previewFile, openPreview)}
        />
      )}

      <RenameDialog
        open={renameTarget !== null}
        onClose={() => setRenameTarget(null)}
        currentName={renameRow?.name ?? ''}
        onRename={handleRenameConfirm}
        existingNames={existingNames}
      />
    </>
  )
}
