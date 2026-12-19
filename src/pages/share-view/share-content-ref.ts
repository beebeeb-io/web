import { PIN_V2, type PinnedMetadata } from '../../lib/crypto'

export const V2_NEEDS_FILE_ID_COPY =
  'This file uses a newer encryption format that this server cannot serve through a link yet. Please try again later.'

/**
 * The content reference a single-file share decrypts with. v2 frames bind the
 * file id, so a v2-pinned file without `file_id` cannot be opened: null. v1
 * frames ignore the id, so an older server's response still works for them.
 */
export function shareContentRef(
  fileId: string | undefined,
  metadata: PinnedMetadata,
): { fileId: string; metadata: PinnedMetadata } | null {
  if (fileId) return { fileId, metadata }
  if (metadata.pin === PIN_V2) return null
  return { fileId: '', metadata }
}
