/**
 * L13 (contract 2275, SF-0001) — the folder tree an import recreates, and the
 * per-file step of the import worker (settings/import.tsx).
 *
 * Every folder is created under an id THIS run mints, in core (L13's
 * NewItemId; a canonical v4 with its tag). It is never derived
 * from the provider path: a hash of the path is the same for every account and
 * every run (and is not a v4), so it is not an id this client chose for this
 * folder. A run-local `path -> minted id` map makes every file of one folder
 * land in the same folder.
 *
 * A failed create (the server answered with another id, or refused) stops that
 * folder and everything under it for the rest of the run: each file under it
 * fails with that error, before it is downloaded, and nothing is uploaded
 * under a parent this run did not create. There is no fallback to a guessed
 * parent id.
 *
 * An import never reuses an existing folder, not even one of the same name
 * (SF-0001 round 4, reverting round 3's reuse): a same-named folder may be
 * shared through invites or a public link, and imported files would land
 * where its recipients can see them. Every import folder is a new, private
 * one. (A re-import therefore makes a second same-named folder; accepted.)
 *
 * A TRANSIENT failure (no connection, 5xx, 429) is not kept for the run
 * (SF-0001 round 3): that file fails with it, and the next file under the
 * folder tries the create again, under the SAME id this run minted for it
 * (no other client holds it). createOwnerFolder itself already retries a
 * dropped connection under that id.
 */
import { getAuthStamp } from '@beebeeb/shared'
import { createOwnerFolder, type UnpublishedNotice } from './owner-upload-key'
import { ownedItem, type NewItemIdHandle } from './owned-item'
import { deriveFileKey, encryptFilename, serializeEncryptedBlob, zeroize } from './crypto'
import { encryptedUpload } from './encrypted-upload'
import { errorRetryable } from './user-friendly-error'
import type { DropAnchor } from './publish-anchor'

export interface ImportFolderTree {
  /**
   * The id of the folder at `folderPath`, created (with its parents) on first
   * use in this run; `undefined` for the root. Rejects with the create's error
   * for a folder whose create failed, and for every folder under it.
   */
  ensure(folderPath: string): Promise<string | undefined>
}

export interface ImportFolderTreeOptions {
  /** Mints each folder's id; core's NewItemId by default (L13). */
  mintId?: () => NewItemIdHandle | Promise<NewItemIdHandle>
  /**
   * Called ONCE for a folder whose create failed (not again for the folders
   * and files under it), so the import can say which folder stopped and why.
   */
  onFolderFailed?: (folderPath: string, error: unknown) => void
  /** The folder the tree is made in; the drive's root when left out. */
  rootParentId?: string
  /** Where the user was when they dropped this tree; an import has none and publishes nothing. */
  anchor?: DropAnchor
  /** Told when the people in a shared folder can't open a folder made here yet. */
  say?: (notice: UnpublishedNotice) => void
  /** Makes one folder; the owner's own create by default. */
  createFolder?: typeof createOwnerFolder
  /** Seals a folder's name; the plain file-name form by default. */
  sealName?: typeof encryptFilename
  /** Called once for each folder that was created. */
  onFolderCreated?: (folder: { id: string; path: string; name: string; parentId?: string }) => void
}

/** One tree per import run: a new run mints new ids for the same paths. */
export function createImportFolderTree(
  /** A function is asked again for every folder, so nothing holds the key between runs. */
  masterKey: Uint8Array | (() => Uint8Array),
  options: ImportFolderTreeOptions = {},
): ImportFolderTree & { retryStopped(): void } {
  const master = typeof masterKey === 'function' ? masterKey : () => masterKey
  const mintId = options.mintId ?? (() => ownedItem.mint(master(), 'owner'))
  const makeFolder = options.createFolder ?? createOwnerFolder
  const sealName = options.sealName ?? encryptFilename
  // Keyed by the normalised path ('/A/B'). The promise is kept unless it
  // rejects with a transient error: any other rejection keeps the subtree
  // stopped for the whole run.
  const byPath = new Map<string, Promise<string>>()
  const stopped = new Set<string>()
  // Each folder's id, minted ONCE per run, and the name sealed ONCE for it: a
  // retry sends the very same request, so a create an earlier call committed
  // is recognised byte for byte (createOwnerFolder's landed check). The minted
  // handle keeps its tag, so the retried create proves the id (F9).
  const mintedFor = new Map<string, { folderId: string; nameEncrypted: string; newItemId: NewItemIdHandle }>()

  async function create(key: string, parts: string[]): Promise<string> {
    // A parent that failed rejects here with its own error; it was reported
    // when IT failed, so this folder reports nothing of its own.
    const parentId = parts.length > 1 ? await ensure(parts.slice(0, -1).join('/')) : options.rootParentId
    const name = parts[parts.length - 1]
    try {
      const minted = mintedFor.get(key)
      const newItemId = minted?.newItemId ?? (await mintId())
      const folderId = newItemId.idText
      const nameKey = await deriveFileKey(master(), folderId)
      try {
        let nameEncrypted = minted?.nameEncrypted
        if (nameEncrypted === undefined) {
          const sealed = await sealName(nameKey, name)
          nameEncrypted = await serializeEncryptedBlob(sealed.nonce, sealed.ciphertext)
          mintedFor.set(key, { folderId, nameEncrypted, newItemId })
        }
        // Inside a shared folder its name-key wrap is published too.
        // It aborts unless the answer names `folderId` (L13 echo check).
        const folder = await makeFolder({
          nameEncrypted,
          parentId,
          folderId,
          nameKey,
          masterKey: master(),
          newItemId,
          anchor: options.anchor,
          say: options.say,
        })
        options.onFolderCreated?.({ id: folder.id, path: key, name, parentId })
        return folder.id
      } finally {
        zeroize(nameKey)
      }
    } catch (error) {
      // Transient: not a stopped folder (ensure() lets the next file retry).
      if (!errorRetryable(error)) options.onFolderFailed?.(key, error)
      throw error
    }
  }

  function ensure(folderPath: string): Promise<string | undefined> {
    const parts = folderPath.split('/').filter(Boolean)
    if (parts.length === 0) return Promise.resolve(options.rootParentId)
    const key = '/' + parts.join('/')
    let pending = byPath.get(key)
    if (!pending) {
      const attempt = create(key, parts)
      pending = attempt
      byPath.set(key, attempt)
      // Every caller still sees the rejection. A transient one is forgotten,
      // so the next file under this folder tries again (same minted id); any
      // other rejection stays, and keeps the subtree stopped for the run.
      attempt.catch((error: unknown) => {
        if (byPath.get(key) !== attempt) return
        if (errorRetryable(error)) byPath.delete(key)
        else stopped.add(key)
      })
    }
    return pending
  }

  /** Lets stopped folders be tried again; the folders that exist are kept. */
  function retryStopped(): void {
    for (const key of stopped) byPath.delete(key)
    stopped.clear()
  }

  return { ensure, retryStopped }
}

/**
 * Import one provider file into its folder: the folder first (a stopped
 * subtree fails here, before the download), then download, seal and upload
 * under an id minted for this file.
 */
export async function importFileInto(args: {
  folders: ImportFolderTree
  parentPath: string
  name: string
  masterKey: Uint8Array
  download: (signal: AbortSignal) => Promise<Blob>
  signal: AbortSignal
  onStatus: (status: 'downloading' | 'encrypting' | 'uploading') => void
  onBytes: (bytes: number) => void
}): Promise<void> {
  const account = getAuthStamp().userId
  const parentId = await args.folders.ensure(args.parentPath)
  args.onStatus('downloading')
  const blob = await args.download(args.signal)
  args.onBytes(blob.size)

  args.onStatus('encrypting')
  // L13: a create's id is core's, never a JS v4. F9: keep the tag and hand it
  // to the upload, so a create it retries re-proves the same id.
  const newItemId = await ownedItem.mint(args.masterKey, 'owner')
  const fileId = newItemId.idText
  const fileKey = await deriveFileKey(args.masterKey, fileId)
  try {
    // The download can take minutes: an import goes on only for the account it was started for.
    if (getAuthStamp().userId !== account) throw new DOMException('Import account changed', 'AbortError')
    args.onStatus('uploading')
    const file = new File([blob], args.name, { type: blob.type || 'application/octet-stream' })
    await encryptedUpload(file, fileId, fileKey, args.masterKey, parentId, (p) => {
      if (p.stage === 'Uploading' && p.bytesUploaded) args.onBytes(p.bytesUploaded)
    }, undefined, undefined, args.signal, { newItemId })
  } finally {
    zeroize(fileKey)
  }
}
