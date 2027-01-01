/**
 * Task 2237b — member writes inside a shared folder.
 *
 * The server enforces the level (files.rs turn-away for read-only members); this
 * module makes the client send exactly what the level allows and seal it the way
 * the folder expects:
 *
 *  - a member upload records every file key wrapped under the member's folder
 *    key (`SharedFolderUploadContext`), so the owner and every other member can
 *    open the file;
 *  - a rename re-seals the name with the item's EXISTING file key, never with
 *    the folder key (the folder key only wraps the file key);
 *  - no write carries `actor_name_encrypted`: a signed-in member is identified
 *    by `uploaded_by`, unlike an anonymous link guest.
 */
import { getAuthStamp } from '@beebeeb/shared'
import type { DriveFile } from './api'
import { mintUploadIdentity } from './upload-identity'
import { ApiError, getFile, updateFile } from './api'
import { deriveFileKey, encryptFileMetadata, readNameMetadata, sealRenameNameWithKey, VersionUnreadableError } from './crypto'
import {
  addSharedFolderKey,
  encryptedUpload,
  sealSharedFolderKey,
  sendInFolderFormat,
  uploadThumbnails,
  type SharedFolderUploadContext,
  type UploadProgress,
} from './encrypted-upload'
import { createImportFolderTree } from './import-folders'
import { withNetworkRetry } from './net-retry'
import { ownedItem } from './owned-item'
import { createOwnerFolder } from './owner-upload-key'
import { newFileThatLanded, type SentUpload } from './sent-upload'
import { removeUploadState } from './upload-resume'
import { canAdd, canEdit, type FolderAccessLevel } from './folder-link-types'
import { openFolderChild, wireWrapFormat, type FolderWrapFormat } from './folder-share-crypto'
import { userFriendlyError } from './user-friendly-error'

export interface MemberContext {
  folderId: string
  inviteId: string
  /** The member's copy of the shared folder key. */
  folderKey: Uint8Array
  /** L7b: the folder's wrap format, from its custody record. */
  format: FolderWrapFormat
  level: FolderAccessLevel
  /** The signed-in member's own display name, for the editing strip. */
  displayName: string
  /** Needed for a file key that is not in `fileKeys` (the member's own rows). */
  masterKey?: Uint8Array
  /** `file_id -> encrypted_file_key` from `getFolderKeys(inviteId)`. */
  fileKeys?: Record<string, string>
}

export interface MemberPermissions {
  canUpload: boolean
  canCreateFolder: boolean
  canRename: boolean
}

/**
 * `add` may put new items into the tree (including a new folder, which is just
 * an upload of a folder); only `edit` may touch what is already there. Nobody
 * but the owner can move or delete here yet.
 */
export function memberPermissions(level: FolderAccessLevel): MemberPermissions {
  return {
    canUpload: canAdd(level),
    canCreateFolder: canAdd(level),
    canRename: canEdit(level),
  }
}

/**
 * A refused write is not retried: the level the page believes may be stale, so
 * a 403 re-reads `getSharedFolder` and the UI drops what the member may no
 * longer do. Anything else is just reported, also when the server takes no
 * change from here at all, whatever the level.
 */
export function writeErrorAction(err: unknown): 'refetch' | 'report' {
  return err instanceof ApiError && err.status === 403 && !isSharedWriteRefusal(err) ? 'refetch' : 'report'
}

export function isSharedWriteRefusal(err: unknown): boolean {
  return err instanceof ApiError && err.code === 'shared_write_unsupported'
}

/** The item's own key: the wrapped child key, opened for exactly this row. */
async function itemFileKey(ctx: MemberContext, item: DriveFile): Promise<Uint8Array> {
  const wrapped = ctx.fileKeys?.[item.id]
  if (wrapped) {
    return openFolderChild(ctx.format, ctx.folderKey, { rootId: ctx.folderId, itemId: item.id, isFolder: !!item.is_folder }, wrapped)
  }
  throw new Error("This file's key isn't available, so it can't be changed here.")
}

/** A file in the picked or dropped folder ("Trip/2026/a.jpg"), or one on its own (just its name). */
export interface PickedFile {
  file: File
  relativePath: string
}

/** What the files of one upload share. */
interface MemberUploadBatch {
  /** Only while it runs, so that a kept task holds no key. */
  ctx?: MemberContext & { masterKey: Uint8Array }
  /** The folder that was open at the start; everything goes in there. */
  parentId: string
  /** The folders this upload makes in it. */
  folders: ReturnType<typeof createImportFolderTree>
}

/** One file of a member's upload; kept until it has arrived, so that a retry goes on from here. */
export interface MemberUploadTask extends PickedFile {
  batch: MemberUploadBatch
  /** The last attempt that sent every chunk; a retry looks first whether it arrived. */
  sent?: SentUpload
  /** The server could not be asked whether it arrived. */
  unsure?: boolean
}

function sharedFolderContext(ctx: MemberContext): SharedFolderUploadContext {
  return { folderKey: ctx.folderKey, format: ctx.format, sharedFolderId: ctx.folderId, inviteId: ctx.inviteId }
}

/**
 * The tasks of one upload into `parentId`, the shared folder or a folder in it.
 * A folder that is made gets a foreign id and a name key like a member's file
 * does, and that key goes to the owner and the other members under the shared
 * folder's key, in the same call when the server takes it.
 */
export function memberUploadTasks(parentId: string, picked: PickedFile[]): MemberUploadTask[] {
  const running = () => {
    if (!batch.ctx) throw new Error('The vault must be unlocked to upload.')
    return batch.ctx
  }
  const batch: MemberUploadBatch = {
    parentId,
    folders: createImportFolderTree(() => running().masterKey, {
      rootParentId: parentId,
      mintId: () => ownedItem.mint(running().masterKey, 'foreign'),
      sealName: encryptFileMetadata,
      createFolder: async ({ nameKey, ...folder }) => {
        if (!nameKey) throw new Error('a folder in a shared folder needs its name key')
        const ctx = running()
        const shared = sharedFolderContext(ctx)
        try {
          const created = await sendInFolderFormat(shared, async (current) => {
            const format = wireWrapFormat(current.format)
            return createOwnerFolder({
              ...folder,
              sharedWrite: true,
              folderKey: {
                shared_folder_id: current.sharedFolderId,
                encrypted_file_key: await sealSharedFolderKey(current, folder.folderId, true, nameKey),
                ...(format ? { format } : {}),
              },
            })
          })
          if (created.key_stored !== true) await addSharedFolderKey(shared, created.id, true, nameKey)
          return created
        } finally {
          // Converted meanwhile: the next folder or file starts in the new format.
          if (shared.format === 'l7') ctx.format = 'l7'
        }
      },
    }),
  }
  return picked.map((pick) => ({ ...pick, batch }))
}

/** Sends one file, unless an earlier attempt turns out to have arrived. */
async function sendMemberFile(
  ctx: MemberContext & { masterKey: Uint8Array },
  task: MemberUploadTask,
  onProgress: (p: UploadProgress) => void,
): Promise<void> {
  const { masterKey } = ctx
  const parentId = await task.batch.folders.ensure(task.relativePath.split('/').slice(0, -1).join('/'))
  if (task.sent && (await landed(masterKey, task))) return
  task.sent = undefined
  task.unsure = undefined
  // L13 (SF-0001, T5.1): the member's create is an F id minted by core;
  // the file key stays derived from the MEMBER's own master under it, and
  // core re-checks the id/tag before a chunk is sealed. encryptedUpload
  // aborts on any other id the init answers.
  const identity = await mintUploadIdentity(masterKey, 'foreign')
  const shared = sharedFolderContext(ctx)
  try {
    await encryptedUpload(
      task.file,
      identity.idText,
      identity.fileKey,
      masterKey,
      parentId,
      (p) => {
        // Only an upload whose every chunk is in can have been completed.
        if (p.totalChunks && p.uploadedChunks === p.totalChunks) task.sent = { fileId: identity.idText, isNew: true }
        onProgress(p)
      },
      undefined,
      shared,
      undefined,
      { newItemId: { idText: identity.idText, tag: identity.tag } },
    )
  } catch (err) {
    const arrived = await landed(masterKey, task).catch(() => {
      task.unsure = true
      return false
    })
    if (!arrived) {
      // Its own "Try again" starts it over: Drive must not offer it as a paused upload as well.
      await removeUploadState(identity.idText).catch(() => {})
      throw err
    }
  } finally {
    // Converted meanwhile: the next file starts in the new format.
    if (shared.format === 'l7') ctx.format = 'l7'
  }
}

/** True when the attempt did arrive and only its answer was lost. Throws when the server can't be asked. */
async function landed(masterKey: Uint8Array, task: MemberUploadTask): Promise<boolean> {
  const { sent } = task
  if (!sent) return false
  const row = await withNetworkRetry(() => newFileThatLanded(sent))
  if (!row) return false
  await uploadThumbnails(row.id, task.file, await deriveFileKey(masterKey, row.id), 1)
  return true
}

export interface MemberUploadResult {
  added: number
  /** The files that did not make it, in order; a retry takes them as they are. */
  failed: MemberUploadTask[]
  refusal?: unknown
  /** Why the first file was refused, in plain words. */
  reason?: string
}

/** Refusals about the account that holds the storage: here that is the folder's owner, not the person who uploads. */
const OWNER_ACCOUNT_CODES = new Set(['plan_required', 'account_lapsed', 'trial_ended', 'trial_cancelled_read_only', 'object_budget_exceeded'])
function uploadRefusal(err: unknown): string {
  if (err instanceof ApiError && OWNER_ACCOUNT_CODES.has(err.code ?? '')) return err.code === 'object_budget_exceeded'
    ? 'The owner of this folder has no room left. Ask them to free up space.'
    : "This folder can't take new files right now. Ask its owner."
  return userFriendlyError(err)
}

export async function memberUploadFiles(
  ctx: MemberContext,
  tasks: MemberUploadTask[],
  onProgress: (task: MemberUploadTask, p: UploadProgress) => void,
): Promise<MemberUploadResult> {
  if (!memberPermissions(ctx.level).canUpload) {
    throw new Error("This link can't add files.")
  }
  const { masterKey } = ctx
  if (!masterKey) throw new Error('The vault must be unlocked to upload.')
  const running = { ...ctx, masterKey }

  let added = 0
  const failed: MemberUploadTask[] = []
  let refusal: unknown
  let firstError: unknown
  const batches = new Set(tasks.map((task) => task.batch))
  for (const batch of batches) {
    batch.ctx = running
    batch.folders.retryStopped()
  }
  const account = getAuthStamp().userId
  for (const [at, task] of tasks.entries()) {
    // Somebody else signed in meanwhile: the rest is not sent.
    if (getAuthStamp().userId !== account) {
      failed.push(...tasks.slice(at))
      break
    }
    try {
      await sendMemberFile(running, task, (p) => onProgress(task, p))
      added += 1
    } catch (err) {
      if (firstError === undefined) firstError = err
      // Every other file would get the same answer: stop, nothing is sent twice.
      if (isSharedWriteRefusal(err)) {
        failed.push(...tasks.slice(at))
        refusal = err
        break
      }
      failed.push(task)
    }
  }
  for (const batch of batches) batch.ctx = undefined
  const reason = failed.length > 0 && firstError !== undefined ? uploadRefusal(firstError) : undefined
  return refusal
    ? { added, failed, refusal, ...(reason !== undefined ? { reason } : {}) }
    : { added, failed, ...(reason !== undefined ? { reason } : {}) }
}

/** Seams for the unit test (bun's mock.module is process-global). */
export interface MemberRenameDeps {
  openKey: (ctx: MemberContext, item: DriveFile) => Promise<Uint8Array>
  readName: typeof readNameMetadata
  seal: typeof sealRenameNameWithKey
  update: typeof updateFile
  getFile: typeof getFile
}

/**
 * Core opens the current name and carries its version commitment into the new
 * one (a legacy name stays plain). The file type comes from the current name too:
 * no listing sends it. A name that cannot be read throws
 * VersionUnreadableError before anything is sent; `writeErrorAction` maps it to 'report'.
 */
export async function memberRename(
  ctx: MemberContext,
  item: DriveFile,
  newName: string,
  deps: MemberRenameDeps = { openKey: itemFileKey, readName: readNameMetadata, seal: sealRenameNameWithKey, update: updateFile, getFile },
): Promise<DriveFile> {
  if (!memberPermissions(ctx.level).canRename) {
    throw new Error("This link can't rename files.")
  }
  const fileKey = await deps.openKey(ctx, item)
  // The page can hold an older record than the server has by now.
  const row = await deps.getFile(item.id).catch(() => item)
  const current = await deps.readName(fileKey, row.name_encrypted).catch(() => {
    throw new VersionUnreadableError()
  })
  const sealed = await deps.seal(fileKey, row.name_encrypted, newName, current.mimeType ?? undefined)
  // Sealed with the item's own key, which the owner has: the call may say so.
  return deps.update(item.id, { name_encrypted: sealed }, undefined, true)
}
