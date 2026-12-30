/**
 * rv-web198c P2-4: an owner renaming a row a guest or member added.
 *
 * Such a row's name is sealed under ITS OWN key (random for a guest file),
 * reached through the shared folder (or the owner's adoption copy), not under
 * the key derived from the owner's master key. Sealing the new name under the
 * derived key destroyed it for the owner, every member and every guest.
 *
 * The key returned here is the row's real key, and it is proven by opening the
 * row's CURRENT name before anything is sealed. A key that does not open it
 * (the shared path fell through) refuses the rename: a name is never destroyed.
 */
import { ApiError, getFile, updateFile, type DriveFile } from './api'
import { sha256Hex } from './sha256-hex'
import {
  releaseWriteTarget,
  resolveWriteTarget,
  sealRenameName,
  sealRenameNameWithKey,
  VersionUnreadableError,
} from './crypto'
import { contentKeyBytes, isRequestUpload, RENAME_KEY_UNAVAILABLE, type ContentKey } from './request-row'
export { RENAME_KEY_UNAVAILABLE } from './request-row'

/** Shown when the row changed twice while a rename was being sealed. */
export const NAME_CHANGED_ELSEWHERE = 'This item was changed somewhere else just now. Try again.'
import { needsOwnership } from './owner-adoption'
import { assertOwnerRepairWritable } from './owner-repair'
import { assertCurrentVersionWritable, isForeignId } from './owner-write-guard'

/** The calls a rename makes; tests pass the worker's ops in process. */
export interface RenameDeps {
  getFile: typeof getFile
  resolveWriteTarget: typeof resolveWriteTarget
  sealRenameName: typeof sealRenameName
  sealRenameNameWithKey: typeof sealRenameNameWithKey
  releaseWriteTarget: typeof releaseWriteTarget
  updateFile: typeof updateFile
  assertWritable: typeof assertCurrentVersionWritable
}

const defaultDeps: RenameDeps = {
  getFile,
  resolveWriteTarget,
  sealRenameName,
  sealRenameNameWithKey,
  releaseWriteTarget,
  updateFile,
  assertWritable: assertCurrentVersionWritable,
}

export interface RenameKeyArgs {
  fileId: string
  /** The listed row, when the page has it. */
  file: DriveFile | undefined
  /** null where the page does not know it: any row a guest or member could have added is then verified. */
  viewerId: string | null
  getFileKey: (fileId: string) => Promise<Uint8Array>
  getFileKeyForFile: (file: DriveFile) => Promise<ContentKey>
  /** Opens a stored name with a key; throws when it does not open. */
  readName: (fileKey: Uint8Array, nameEncrypted: string) => Promise<{ mimeType: string | null } | void>
  /**
   * §15: seal a request row's new name through core (`sealRequestRename`), the
   * only path that exists — it derives the string-convention key from the id
   * and keeps the recorded pin, so a name is never sealed under C. Refuses an
   * upper-repair (read-only) row.
   */
  sealRequestRename?: (file: DriveFile, newName: string) => Promise<string>
}

/** A row sealed under its own key. The id decides first: after the owner saves a member's file, its uploader is the owner. */
async function hasOwnKey(file: DriveFile, viewerId: string | null): Promise<boolean> {
  return (await isForeignId(file.id)) || needsOwnership(file, viewerId)
}

export async function renameKeyFor(args: RenameKeyArgs): Promise<Uint8Array> {
  return args.file ? (await openRow(args, args.file)).key : args.getFileKey(args.fileId)
}

/** The row's key and, for a row sealed under its own key, the file type its current name carries. */
async function openRow(args: RenameKeyArgs, file: DriveFile): Promise<{ key: Uint8Array; mime?: string }> {
  // SF-0002 review: an OWNER row is renamed under the key that authenticated
  // its name (the resolved key), not the plain string derivation. A binary-
  // convention row therefore stays on its binary key and no mixed-key row is
  // created. Foreign rows keep the proven-name check below.
  const key = contentKeyBytes(await args.getFileKeyForFile(file))
  if (!(await hasOwnKey(file, args.viewerId))) return { key }
  try {
    const current = await args.readName(key, file.name_encrypted)
    return { key, mime: current?.mimeType ?? undefined }
  } catch {
    key.fill(0)
    throw new Error(RENAME_KEY_UNAVAILABLE)
  }
}

/**
 * SF-0002 round 2 (W4): the ONE rename every surface uses (the Drive, Recent
 * and Starred dialogs and the inline rename in the file list). The write-time
 * read-only check runs before any key is resolved or name sealed, so a row
 * whose current version is upper_repair-sealed is refused even when it was
 * never opened, and nothing is PATCHed.
 *
 * Round 3 (X1): the read-only mark is checked on the id first, whatever the
 * page has. The row is then read from the server, also when the page lists it:
 * a page can hold an older record. The write check and the resolved key both
 * use that row, so nothing falls back to the plain derivation.
 *
 * The answer is the row as the server keeps it now, with its new sealed name.
 */
type RenameArgs = RenameKeyArgs & {
  newName: string
  masterKey: Uint8Array | undefined
  /** The account the resident key belongs to (`useKeys().getResidentUserId()`). */
  residentUserId: string | null
  deps?: Partial<RenameDeps>
}

export async function renameOwnerRow(args: RenameArgs): Promise<DriveFile> {
  const deps: RenameDeps = { ...defaultDeps, ...args.deps }
  for (let attempt = 0; ; attempt++) {
    try {
      return await renameOnce(args, deps)
    } catch (err) {
      // The row changed on the server after it was read: read it again and redo
      // the whole thing once. Twice means someone else keeps changing it.
      if (err instanceof ApiError && err.code === 'name_changed') {
        if (attempt === 0) continue
        throw new Error(NAME_CHANGED_ELSEWHERE)
      }
      throw err
    }
  }
}

async function renameOnce(args: RenameArgs, deps: RenameDeps): Promise<DriveFile> {
  assertOwnerRepairWritable(args.fileId)
  // The new name is sealed from the record as it is now; the listed row is only for a server that gives no answer.
  const listed = args.file?.id === args.fileId ? args.file : undefined
  const file = await deps.getFile(args.fileId).catch((e: unknown) => {
    if (listed) return listed
    throw e
  })
  await deps.assertWritable(file, args.masterKey, { viewerId: args.residentUserId })
  // §15: a request row has no key of ours to seal with. Its rename goes only
  // through core's string-convention seal (never C); an upper-repair row has no
  // rename target and is refused by the resolver.
  if (isRequestUpload(file)) {
    if (!args.sealRequestRename) throw new Error(RENAME_KEY_UNAVAILABLE)
    const sealed = await args.sealRequestRename(file, args.newName)
    return await deps.updateFile(args.fileId, { name_encrypted: sealed, was: await sha256Hex(file.name_encrypted ?? '') })
  }
  // A foreign row: the proven-key check, then core opens the current name with that key and carries its commitment.
  if (await hasOwnKey(file, args.viewerId)) {
    const { key: fileKey, mime } = await openRow(args, file)
    try {
      const sealed = await deps.sealRenameNameWithKey(fileKey, file.name_encrypted, args.newName, mime)
      return await deps.updateFile(args.fileId, { name_encrypted: sealed, was: await sha256Hex(file.name_encrypted ?? '') })
    } finally {
      fileKey.fill(0)
    }
  }
  // An owner row: core resolves the row's write target and holds it; the seal keeps a protected name's
  // version id and counter (a legacy name stays a plain seal). An unreadable name throws and sends nothing.
  if (!args.masterKey) throw new VersionUnreadableError('Unlock the vault before renaming this file.')
  let target
  try {
    target = await deps.resolveWriteTarget({
      masterKey: args.masterKey,
      itemId: file.id,
      kind: file.is_folder ? 2 : 1,
      nameEncrypted: file.name_encrypted,
    })
  } catch (err) {
    // Core could not open the current name under any key it may use: nothing is sealed or sent.
    if (err instanceof Error && err.name === 'VersionUnreadableError') throw err
    throw new VersionUnreadableError()
  }
  try {
    const sealed = await deps.sealRenameName(file.id, file.name_encrypted, args.newName, target.mime ?? undefined)
    return await deps.updateFile(args.fileId, { name_encrypted: sealed, was: await sha256Hex(file.name_encrypted ?? '') })
  } finally {
    await deps.releaseWriteTarget(target.handle)
  }
}
