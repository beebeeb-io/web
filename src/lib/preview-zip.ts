// The list of a ZIP file, read from the pieces it stands in. The rest is not downloaded.
import type { DriveFile } from './api'
import { openFileMetadata } from './encrypted-download'
import { MAX_MESSAGE_BYTES, openStreamSession } from './media-stream/session'
import { apiChunkSource } from './media-stream/source'
import type { ContentKey } from './request-row'
import { readZipListing, type ZipListing } from './zip-listing'

/** A file of fewer pieces is fetched whole: its Download then needs no second trip. */
const FROM_PIECES = 5

/** Undefined: read this file whole. Null: it holds no list that can be read. */
export async function listZipInPieces(
  file: DriveFile, fileKey: ContentKey, nameKey: Uint8Array | null, signal: AbortSignal,
  deps = { open: openStreamSession, details: openFileMetadata },
): Promise<ZipListing | null | undefined> {
  const version = file.download_version
  if (!version || file.chunk_count < FROM_PIECES) return undefined
  const { content } = await deps.details(file.id, fileKey, file.name_encrypted, nameKey)
  const session = await deps.open({
    fileId: file.id, fileKey, content, signal,
    row: { chunk_count: file.chunk_count, size_bytes: file.size_bytes, download_version: version },
    source: apiChunkSource(file.id, version.object_version_id),
  })
  try {
    return await readZipListing({
      size: session.totalSize,
      read: async (offset, length) => {
        const out = new Uint8Array(length)
        for (let at = 0; at < length;) {
          signal.throwIfAborted()
          const part = await session.read('zip', offset + at, Math.min(MAX_MESSAGE_BYTES, length - at))
          if (part.length === 0) throw new Error('The file ended early.')
          out.set(part, at)
          at += part.length
        }
        return out
      },
    })
  } finally { await session.close() }
}
