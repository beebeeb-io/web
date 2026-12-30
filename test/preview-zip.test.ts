// A ZIP's list is read from its first and last pieces; the rest of the file is not fetched.
import { describe, expect, test } from 'bun:test'
import { listZipInPieces } from '../src/lib/preview-zip'
import { MAX_MESSAGE_BYTES } from '../src/lib/media-stream/session'
import type { DriveFile } from '../src/lib/api'

type Version = NonNullable<DriveFile['download_version']>

const MiB = 1024 * 1024
const EOCD_SIZE = 22

function u16le(n: number): number[] {
  return [n & 0xff, (n >> 8) & 0xff]
}
function u32le(n: number): number[] {
  return [n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >> 24) & 0xff]
}
function ascii(s: string): number[] {
  return [...s].map((c) => c.charCodeAt(0))
}

/** One Central Directory entry (stored, size 10). */
function centralEntry(name: string): number[] {
  const nameBytes = ascii(name)
  return [
    ...u32le(0x02014b50),
    ...u16le(20), ...u16le(20), ...u16le(0), ...u16le(0),
    ...u16le(0), ...u16le(0),
    ...u32le(0), ...u32le(10), ...u32le(10),
    ...u16le(nameBytes.length), ...u16le(0), ...u16le(0),
    ...u16le(0), ...u16le(0), ...u32le(0), ...u32le(0),
    ...nameBytes,
  ]
}

/**
 * A 3 MiB "archive" whose EOCD claims a 2 MiB Central Directory, so reading
 * the list asks for more than one message's worth of bytes. The entries sit
 * at the start of the directory; zeros follow and end the parse.
 */
function buildArchive(): { bytes: Uint8Array; names: string[] } {
  const names = ['a.txt', 'dir/b.bin']
  const size = 3 * MiB
  const cdOffset = size - 2 * MiB - EOCD_SIZE
  const bytes = new Uint8Array(size)
  bytes.set(names.flatMap(centralEntry), cdOffset)
  bytes.set(
    [
      ...u32le(0x06054b50),
      ...u16le(0), ...u16le(0),
      ...u16le(names.length), ...u16le(names.length),
      ...u32le(2 * MiB), ...u32le(cdOffset), ...u16le(0),
    ],
    size - EOCD_SIZE,
  )
  return { bytes, names }
}

function makeFile(sizeBytes: number, chunkCount: number, version: Version | null): DriveFile {
  return {
    id: 'file-1',
    name_encrypted: 'sealed-name',
    mime_type: null,
    size_bytes: sizeBytes,
    is_folder: false,
    is_trashed: false,
    parent_id: null,
    chunk_count: chunkCount,
    download_version: version,
  } as DriveFile
}

const version = (chunkCount: number, sizeBytes: number): Version => ({
  object_version_id: 'ov-1',
  version_number: 1,
  chunk_count: chunkCount,
  chunk_size_bytes: 1024,
  plaintext_size_bytes: sizeBytes,
  ciphertext_size_bytes: sizeBytes,
  chunks: [],
})

function fakeSession(bytes: Uint8Array, failAfter?: number) {
  const reads: number[] = []
  const state = { closed: false }
  const session = {
    totalSize: bytes.length,
    chunkCount: 6,
    chunkSize: 512 * 1024,
    verified: new Set<number>(),
    read: async (_reqId: string, offset: number, max: number) => {
      reads.push(max)
      if (failAfter !== undefined && reads.length > failAfter) throw new Error('network gone')
      const length = Math.min(max, bytes.length - offset)
      return bytes.slice(offset, offset + length)
    },
    close: async () => {
      state.closed = true
    },
    onEvent: () => () => {},
    retainedBytes: () => 0,
  }
  return { session, state, reads }
}

function fakeDeps(opts: { failAfter?: number } = {}) {
  const { bytes } = buildArchive()
  const made = fakeSession(bytes, opts.failAfter)
  const calls: {
    details: number
    open: number
    lastDetails: unknown[] | null
    openOpts: Record<string, unknown> | null
  } = { details: 0, open: 0, lastDetails: null, openOpts: null }
  const deps = {
    details: async (...args: unknown[]) => {
      calls.details += 1
      calls.lastDetails = args
      return { name: 'x.zip', mimeType: 'application/zip', content: { fileId: 'file-1', metadata: {} } }
    },
    open: async (openOpts: unknown) => {
      calls.open += 1
      calls.openOpts = openOpts as Record<string, unknown>
      return made.session
    },
  }
  return { deps, calls, made }
}

type Deps = NonNullable<Parameters<typeof listZipInPieces>[4]>

describe('listZipInPieces', () => {
  test('an archive over 5 pieces gives its names, in reads of at most 1 MiB', async () => {
    const { bytes, names } = buildArchive()
    const { deps, calls, made } = fakeDeps()
    const fileKey = new Uint8Array(32).fill(3)
    const nameKey = new Uint8Array(32).fill(4)
    const file = makeFile(bytes.length, 6, version(6, bytes.length))
    const listing = await listZipInPieces(file, fileKey, nameKey, new AbortController().signal, deps as unknown as Deps)
    expect(listing).not.toBeNull()
    expect(listing!.entries.map((e) => e.name)).toEqual(names)
    expect(listing!.truncated).toBe(false)
    expect(calls.details).toBe(1)
    expect(calls.lastDetails).toEqual([file.id, fileKey, 'sealed-name', nameKey])
    expect(calls.open).toBe(1)
    expect(calls.openOpts).toMatchObject({
      fileId: file.id,
      row: { chunk_count: 6, size_bytes: bytes.length, download_version: file.download_version },
    })
    expect(made.reads.length).toBeGreaterThan(1)
    expect(made.reads.every((max) => max <= MAX_MESSAGE_BYTES)).toBe(true)
    expect(made.reads.some((max) => max === MAX_MESSAGE_BYTES)).toBe(true)
    expect(made.state.closed).toBe(true)
  })

  test('the session is closed after a read fails, and the failure goes on', async () => {
    const { bytes } = buildArchive()
    const { deps, made } = fakeDeps({ failAfter: 1 })
    const file = makeFile(bytes.length, 6, version(6, bytes.length))
    await expect(
      listZipInPieces(file, new Uint8Array(32), null, new AbortController().signal, deps as unknown as Deps),
    ).rejects.toThrow('network gone')
    expect(made.state.closed).toBe(true)
  })

  test('4 pieces: read whole, the session is never opened', async () => {
    const { bytes } = buildArchive()
    const { deps, calls } = fakeDeps()
    const file = makeFile(bytes.length, 4, version(4, bytes.length))
    const result = await listZipInPieces(file, new Uint8Array(32), null, new AbortController().signal, deps as unknown as Deps)
    expect(result).toBeUndefined()
    expect(calls.details).toBe(0)
    expect(calls.open).toBe(0)
  })

  test('no download_version: read whole, the session is never opened', async () => {
    const { bytes } = buildArchive()
    const { deps, calls } = fakeDeps()
    const file = makeFile(bytes.length, 9, null)
    const result = await listZipInPieces(file, new Uint8Array(32), null, new AbortController().signal, deps as unknown as Deps)
    expect(result).toBeUndefined()
    expect(calls.details).toBe(0)
    expect(calls.open).toBe(0)
  })
})
