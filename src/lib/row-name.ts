/**
 * The readable name of a row the owner sees in a list, the search or a picker:
 * also one a guest or member added, whose key is not derived from its id.
 */
import type { DriveFile, SyncNode } from './api'
import { decryptFileMetadata } from './crypto'
import { isRequestContentSource, type ContentKey } from './request-row'
import { isSealedName } from './sealed-name'

/** Null when it cannot be read now. Rejects when the row's key cannot be had. */
export async function readRowName<Row extends DriveFile | SyncNode>(
  row: Row,
  keyFor: (row: Row) => Promise<ContentKey>,
): Promise<string | null> {
  // A plain name from before names were sealed needs no key, and has none to prove.
  if (!isSealedName(row.name_encrypted)) return row.name_encrypted
  const key = await keyFor(row)
  const name = isRequestContentSource(key)
    ? key.name
    : (await decryptFileMetadata(key, row.name_encrypted)).name
  return name && name !== 'Encrypted file' ? name : null
}
