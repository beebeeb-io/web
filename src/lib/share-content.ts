/**
 * The file behind a share link, opened while it arrives: each piece is
 * decrypted as soon as it is in and kept as a Blob, outside this page's own
 * memory, so a large file needs no more than a few of its pieces at a time.
 */
import { CHUNK_SIZE } from './crypto'
import {
  decryptEncryptedBytes,
  inferChunkCountFromEncryptedSize,
  parseHeaderInt,
  pipeDecryptedChunks,
  plaintextSizeFor,
  type FileContentRef,
} from './encrypted-download'
import type { ShareDownload } from './api-shares'

export async function readShareContent(args: {
  download: ShareDownload
  fileKey: Uint8Array
  content: FileContentRef
  mimeType: string
  /** From the share's own metadata, for an answer without these headers. */
  size: number | null | undefined
  chunkCount: number | null | undefined
}): Promise<Blob> {
  const { download, fileKey, content, mimeType } = args
  const { res } = download
  // The server's own headers come first: the share metadata can be stale.
  const size = download.originalSize ?? args.size
  if (size == null) throw new Error('Missing file size metadata')
  const chunkCount = download.chunkCount ?? args.chunkCount ?? null
  const chunkSize = download.chunkSize ?? CHUNK_SIZE
  const encryptedSize = parseHeaderInt(res.headers.get('Content-Length'))

  if (!res.body || chunkCount === null || encryptedSize === null) {
    // The pieces can only be told apart once the whole file is here.
    const encrypted = new Uint8Array(await res.arrayBuffer())
    const plaintext = await decryptEncryptedBytes(
      fileKey, content, encrypted, chunkCount ?? inferChunkCountFromEncryptedSize(encrypted.length, size), size, chunkSize,
    )
    const blob = new Blob([plaintext as BlobPart], { type: mimeType })
    plaintext.fill(0)
    return blob
  }

  const parts: Blob[] = []
  await pipeDecryptedChunks(
    res.body,
    fileKey,
    content,
    chunkCount,
    plaintextSizeFor(size, encryptedSize, chunkCount),
    chunkSize,
    undefined,
    async (chunk) => {
      parts.push(new Blob([chunk as BlobPart]))
      chunk.fill(0)
    },
    undefined,
  )
  return new Blob(parts, { type: mimeType })
}

/** The line went away while the file came in: fetch and the body reader both throw a TypeError for it. */
export function isDroppedLine(err: unknown): boolean {
  return err instanceof TypeError || (err as { status?: unknown } | null)?.status === 0
}

/** Hand a finished file to the browser's downloads. */
export function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  // Some phone browsers only start reading the file after this turn.
  setTimeout(() => URL.revokeObjectURL(url), 40_000)
}
