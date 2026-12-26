// The names in a folder somebody else shared with this account, and its own name.
import type { DriveFile, ShareInvite } from './api'
import { getFolderKeys } from './api'
import { decryptManyNames, readNameMetadata, zeroize } from './crypto'
import { markCustodySeen } from './custody-memory'
import { memberFolderCustody, openFolderChild, type FolderWrapFormat } from './folder-share-crypto'
import { cachedName, rememberName, type ReadName } from './name-cache'
import { resolveRecipientFolderKey } from './recipient-folder-key'
import { fewAtOnce } from './share-few'

/** A shared folder's key and the sealed item keys it opens, with their format, as they were read together. */
export interface OpenSharedFolder {
  rootId: string
  format: FolderWrapFormat
  folderKey: Uint8Array
  /** By item id. */
  wraps: Record<string, string>
}

const LANES = 32

/**
 * The names of rows in a shared folder, in their own order; null for a row
 * whose key is not here or does not open it. `epoch` is the name cache's,
 * taken before the first await.
 */
export async function readSharedNames(
  folder: OpenSharedFolder,
  rows: readonly Pick<DriveFile, 'id' | 'name_encrypted' | 'is_folder'>[],
  epoch: number,
): Promise<(ReadName | null)[]> {
  const { rootId, format, folderKey, wraps } = folder
  const names = new Map<string, ReadName>()
  const waiting = rows.filter((row) => {
    if (!wraps[row.id] || !row.name_encrypted) return false
    const known = cachedName(row.id, row.name_encrypted)
    if (known) names.set(row.id, known)
    return !known
  })
  const keys = await fewAtOnce(waiting, LANES, (row) =>
    openFolderChild(format, folderKey, { rootId, itemId: row.id, isFolder: !!row.is_folder }, wraps[row.id])
      .catch((): null => null),
  )
  try {
    const sealed = waiting.flatMap(({ id, name_encrypted }, i) => {
      const fileKey = keys[i]
      return fileKey ? [{ id, fileKey, nameEncrypted: name_encrypted }] : []
    })
    const sealedOf = new Map(sealed.map(({ id, nameEncrypted }) => [id, nameEncrypted]))
    // name_encrypted carries the JSON metadata envelope ({name, mime_type}),
    // unwrapped like the owner's drive does.
    for (const { id, name, mimeType, takenMs } of await decryptManyNames(sealed)) {
      const from = sealedOf.get(id)
      if (name === undefined || from === undefined) continue
      const read = { name, mimeType: mimeType ?? null, takenMs: takenMs ?? null }
      names.set(id, read)
      rememberName(epoch, id, from, read)
    }
  } finally {
    for (const key of keys) if (key) zeroize(key)
  }
  return rows.map((row) => names.get(row.id) ?? null)
}

/**
 * The folder's name is sealed under its own key, which the owner published
 * under the folder key this invite carries. Null when that key is not there or
 * does not open.
 */
export async function readSharedFolderName(
  invite: ShareInvite,
  masterKey: Uint8Array,
): Promise<ReadName | null> {
  if (!invite.sender_public_key || !invite.file_name_encrypted) return null
  // L7b: the folder's format comes from its custody record, never a guess.
  const [keys, { shared }] = await Promise.all([getFolderKeys(invite.id), memberFolderCustody(invite.file_id)])
  const format = shared ? 'l7' : 'legacy_invite'
  const resolved = await resolveRecipientFolderKey(invite, masterKey, keys, format)
  if (resolved.status !== 'ok') return null
  if (shared) markCustodySeen(invite.file_id)
  const { folderKey } = resolved
  let nameKey: Uint8Array | null = null
  try {
    const own = keys.find((key) => key.file_id === invite.file_id)
    if (!own) return null
    nameKey = await openFolderChild(
      format,
      folderKey,
      { rootId: invite.file_id, itemId: invite.file_id, isFolder: true },
      own.encrypted_file_key,
    )
    const { name, mimeType, takenMs } = await readNameMetadata(nameKey, invite.file_name_encrypted)
    return { name, mimeType: mimeType ?? null, takenMs }
  } finally {
    zeroize(folderKey)
    if (nameKey) zeroize(nameKey)
  }
}
