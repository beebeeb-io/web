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
import type { DriveFile } from './api'
import { mintUploadIdentity } from './upload-identity'
import { ApiError, updateFile } from './api'
import { sealRenameNameWithKey } from './crypto'
import { encryptedUpload, type SharedFolderUploadContext, type UploadProgress } from './encrypted-upload'
import { canAdd, canEdit, type FolderAccessLevel } from './folder-link-types'
import { openFolderChild, type FolderWrapFormat } from './folder-share-crypto'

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

export async function memberUploadFiles(
  ctx: MemberContext,
  parentId: string | null,
  files: File[],
  onProgress: (name: string, p: UploadProgress) => void,
): Promise<{ added: number; failed: string[]; refusal?: unknown }> {
  if (!memberPermissions(ctx.level).canUpload) {
    throw new Error("This link can't add files.")
  }
  if (!ctx.masterKey) throw new Error('The vault must be unlocked to upload.')

  const sharedFolderContext: SharedFolderUploadContext = {
    folderKey: ctx.folderKey,
    format: ctx.format,
    sharedFolderId: ctx.folderId,
    inviteId: ctx.inviteId,
  }

  let added = 0
  /** Names of the files that did not make it. */
  const failed: string[] = []
  for (const [at, file] of files.entries()) {
    try {
      // L13 (SF-0001, T5.1): the member's create is an F id minted by core;
      // the file key stays derived from the MEMBER's own master under it, and
      // core re-checks the id/tag before a chunk is sealed. encryptedUpload
      // aborts on any other id the init answers.
      const identity = await mintUploadIdentity(ctx.masterKey, 'foreign')
      await encryptedUpload(
        file,
        identity.idText,
        identity.fileKey,
        ctx.masterKey,
        // The shared folder's own id is the root parent: a member uploading at
        // the top level must land inside the folder, never in their own drive.
        parentId ?? ctx.folderId,
        (p) => onProgress(file.name, p),
        undefined,
        sharedFolderContext,
        undefined,
        { newItemId: { idText: identity.idText, tag: identity.tag } },
      )
      added += 1
    } catch (err) {
      // Every other file would get the same answer: stop, nothing is sent twice.
      if (isSharedWriteRefusal(err)) {
        return { added, failed: [...failed, ...files.slice(at).map((f) => f.name)], refusal: err }
      }
      failed.push(file.name)
    }
  }
  return { added, failed }
}

/** Seams for the unit test (bun's mock.module is process-global). */
export interface MemberRenameDeps {
  openKey: (ctx: MemberContext, item: DriveFile) => Promise<Uint8Array>
  seal: typeof sealRenameNameWithKey
  update: typeof updateFile
}

/**
 * Core opens the current name and carries its version commitment into the new
 * one (a legacy name stays plain). A name that cannot be read throws
 * VersionUnreadableError before anything is sent; `writeErrorAction` maps it to 'report'.
 */
export async function memberRename(
  ctx: MemberContext,
  item: DriveFile,
  newName: string,
  deps: MemberRenameDeps = { openKey: itemFileKey, seal: sealRenameNameWithKey, update: updateFile },
): Promise<DriveFile> {
  if (!memberPermissions(ctx.level).canRename) {
    throw new Error("This link can't rename files.")
  }
  const fileKey = await deps.openKey(ctx, item)
  const sealed = await deps.seal(fileKey, item.name_encrypted, newName, item.mime_type ?? undefined)
  // Sealed with the item's own key, which the owner has: the call may say so.
  return deps.update(item.id, { name_encrypted: sealed }, undefined, true)
}
