/**
 * A restored photo brings its own new small pictures.
 *
 * The thumbnails the server holds belong to the version before the restore, so
 * after a restore the Preview would show the old picture next to the restored
 * file. This reads the file's current version (the one just restored), builds
 * the same `File` an upload would take, and hands it to the ordinary
 * thumbnail upload under the file's own key.
 *
 * Best effort: nothing is shown and nothing throws; the list simply keeps the
 * old picture until the file is read again.
 */
import { getFile } from './api'
import { decryptToBlob } from './encrypted-download'
import { uploadThumbnails } from './encrypted-upload'
import { isImageType } from './thumbnail'
import type { ContentKey } from './request-row'

/** Pictures over this size keep their old small picture instead of being opened here. */
export const RESTORED_PICTURE_MAX_BYTES = 64 * 1024 * 1024

export async function remakePictures(args: {
  fileId: string
  name: string
  mimeType: string | null
  fileKey: ContentKey
  masterKey?: Uint8Array
}): Promise<void> {
  try {
    const { fileId, name, mimeType, fileKey, masterKey } = args
    if (!mimeType || !isImageType(mimeType)) return
    // A request row's content has no raw key bytes; its pictures are never remade here.
    if (!(fileKey instanceof Uint8Array)) return
    const file = await getFile(fileId)
    if (file.size_bytes > RESTORED_PICTURE_MAX_BYTES) return
    const { plaintext } = await decryptToBlob(
      fileId,
      fileKey,
      file.name_encrypted,
      mimeType,
      file.chunk_count,
      file.size_bytes,
      { masterKey },
    )
    const picture = new File([plaintext], name, { type: mimeType })
    await uploadThumbnails(fileId, picture, fileKey, file.version_number)
  } catch {
    // Best effort: the old small picture stays until the list is read again.
  }
}
