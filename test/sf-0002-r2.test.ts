// SF-0002 review round 2 (2026-10-31, web #204): the write-time read-only
// check, the flag-off key path and the read/share keys of repaired rows.
// Driven through the real WASM build (core's own vectors) and the real guard.
import { beforeEach, describe, expect, test } from 'bun:test'
import type { DriveFile } from '../src/lib/api'
import { ownedItemWorkerOps } from '../src/workers/crypto-owned-item'
import { hexToBytes, installWasmCryptoMirror, loadVectors, loadWasm, pinMeta } from './helpers/wasm-crypto-mirror'
import {
  OWNER_REPAIR_READ_ONLY,
  clearOwnerRepairReadOnly,
  isOwnerRepairReadOnly,
  markOwnerRepairReadOnly,
  rememberWritableVersion,
} from '../src/lib/owner-repair'

// transferFrames: a pushed frame is detached, as Comlink.transfer does in the app.
const mirror = await installWasmCryptoMirror({ transferFrames: true })
const { assertCurrentVersionWritable, ownerWriteRefusal, OWNER_WRITE_CHECK_FAILED } = await import('../src/lib/owner-write-guard')
const { FILE_CHANGED_ELSEWHERE_COPY, FileChangedElsewhereError } = await import('../src/lib/upload-resume')

const vectors = loadVectors()
const V1 = vectors.upper_repair_v1

function row(over: Partial<DriveFile>): DriveFile {
  return {
    id: V1.file_id,
    name_encrypted: V1.name_encrypted,
    is_folder: false,
    size_bytes: 0,
    chunk_count: 1,
    updated_at: '2026-10-31T00:00:00Z',
    ...over,
  } as unknown as DriveFile
}

interface Call {
  method: string
  url: string
}

/**
 * Replace fetch for one test; every request is recorded as METHOD + URL. With
 * `fresh`, GET /files/:id answers that row (round 3, X7: the write check reads
 * the server's row before it probes).
 */
function installFetch(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
  fresh?: DriveFile,
) {
  const original = globalThis.fetch
  const calls: Call[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const method = (init?.method ?? 'GET').toUpperCase()
    calls.push({ method, url })
    if (fresh && method === 'GET' && url.endsWith(`/api/v1/files/${fresh.id}`)) {
      return new Response(JSON.stringify(fresh), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    return handler(url, init)
  }) as unknown as typeof fetch
  return {
    calls,
    downloads: () => calls.filter((c) => c.url.includes('/download')),
    writes: () => calls.filter((c) => c.method === 'PATCH' || c.method === 'POST' || c.method === 'PUT'),
    restore: () => {
      globalThis.fetch = original
    },
  }
}

describe('W1: a folder has no content version to check', () => {
  beforeEach(() => clearOwnerRepairReadOnly())

  test('a folder rename makes zero /download requests and is allowed', async () => {
    const master = hexToBytes(V1.master_key_hex)
    // A folder's /download answers 4xx; the check must never ask for it.
    const net = installFetch(() => new Response('{"error":"not_found"}', { status: 404 }))
    try {
      await expect(
        assertCurrentVersionWritable(row({ is_folder: true, size_bytes: 0, chunk_count: 0 }), master),
      ).resolves.toBeUndefined()
      expect(net.downloads()).toHaveLength(0)
    } finally {
      net.restore()
    }
  })

  test('a folder whose name resolved as upper_repair is still refused by its mark', async () => {
    const master = hexToBytes(V1.master_key_hex)
    markOwnerRepairReadOnly(V1.file_id)
    const net = installFetch(() => new Response(null, { status: 404 }))
    try {
      await expect(
        assertCurrentVersionWritable(row({ is_folder: true, chunk_count: 0 }), master),
      ).rejects.toThrow(OWNER_REPAIR_READ_ONLY)
      expect(net.downloads()).toHaveLength(0)
      expect(isOwnerRepairReadOnly(V1.file_id)).toBe(true)
    } finally {
      net.restore()
    }
  })
})

// ── W2: the probe fails CLOSED when nothing authenticates ───────────────────

const enc = new TextEncoder()

/** One v1 legacy wire frame (nonce || ciphertext || tag) sealed under `key`. */
function v1Frame(key: Uint8Array, plaintext: Uint8Array): Uint8Array {
  const f = loadWasm().encrypt_chunk(key, plaintext) as { nonce: Uint8Array; ciphertext: Uint8Array }
  const out = new Uint8Array(f.nonce.length + f.ciphertext.length)
  out.set(f.nonce, 0)
  out.set(f.ciphertext, f.nonce.length)
  return out
}

/** A multi-chunk v1 body: `chunks` full chunks of `chunkSize` bytes, then a `tail`-byte last chunk. */
function multiChunkBody(key: Uint8Array, chunkSize: number, chunks: number, tail: number) {
  const frames: Uint8Array[] = []
  for (let i = 0; i < chunks; i++) frames.push(v1Frame(key, new Uint8Array(chunkSize).fill(i + 1)))
  frames.push(v1Frame(key, new Uint8Array(tail).fill(0xee)))
  const total = frames.reduce((n, f) => n + f.length, 0)
  const body = new Uint8Array(total)
  let at = 0
  for (const f of frames) {
    body.set(f, at)
    at += f.length
  }
  return { body, sizeBytes: chunkSize * chunks + tail, chunkCount: chunks + 1 }
}

describe('W2: no verdict is a refusal, never "writable"', () => {
  beforeEach(() => clearOwnerRepairReadOnly())

  test('a multi-chunk upper_repair row whose real chunk size is larger than every candidate is refused', async () => {
    const master = hexToBytes(V1.master_key_hex)
    const upperKey = hexToBytes(V1.expected_key_hex)
    // Real chunk 3000 B; the server's X-Chunk-Size (a legacy row's computed
    // value) says 1000. Candidates: 1028, the 1 MiB / 4 MiB frames (longer than
    // the body) and the average (2061): none is frame 0's length.
    const { body, sizeBytes, chunkCount } = multiChunkBody(upperKey, 3000, 2, 100)
    const target = row({ size_bytes: sizeBytes, chunk_count: chunkCount })
    const net = installFetch(
      () =>
        new Response(body, {
          status: 200,
          headers: { 'X-Chunk-Size': '1000', 'X-Chunk-Count': String(chunkCount) },
        }),
      target,
    )
    try {
      await expect(assertCurrentVersionWritable(target, master)).rejects.toThrow(OWNER_WRITE_CHECK_FAILED)
      expect(net.downloads()).toHaveLength(1)
      // Unknown is not read-only: nothing is marked, a retry asks again.
      expect(isOwnerRepairReadOnly(V1.file_id)).toBe(false)
    } finally {
      net.restore()
    }
  })

  test('a frame core cannot open under any owner convention (it throws for every candidate) is refused', async () => {
    const master = hexToBytes(V1.master_key_hex)
    const garbage = new Uint8Array(64).fill(0x42)
    const target = row({ size_bytes: 36, chunk_count: 1 })
    const net = installFetch(
      () => new Response(garbage, { status: 200, headers: { 'X-Chunk-Size': '36', 'X-Chunk-Count': '1' } }),
      target,
    )
    try {
      await expect(assertCurrentVersionWritable(target, master)).rejects.toThrow(OWNER_WRITE_CHECK_FAILED)
      expect(net.downloads()).toHaveLength(1)
      expect(isOwnerRepairReadOnly(V1.file_id)).toBe(false)
    } finally {
      net.restore()
    }
  })

  test('a failed download is refused with the retryable copy, never marked read-only', async () => {
    const master = hexToBytes(V1.master_key_hex)
    const target = row({ size_bytes: 10, chunk_count: 1 })
    const net = installFetch(() => new Response('{"error":"not_found"}', { status: 404 }), target)
    try {
      await expect(assertCurrentVersionWritable(target, master)).rejects.toThrow(OWNER_WRITE_CHECK_FAILED)
      expect(net.downloads()).toHaveLength(1)
      expect(isOwnerRepairReadOnly(V1.file_id)).toBe(false)
    } finally {
      net.restore()
    }
  })

  test('an ordinary multi-chunk row is writable (frame 0 sized from X-Chunk-Size)', async () => {
    const master = hexToBytes(V1.master_key_hex)
    const derived = loadWasm().derive_file_key(master, enc.encode(V1.file_id))
    const { body, sizeBytes, chunkCount } = multiChunkBody(derived, 3000, 2, 100)
    const target = row({ size_bytes: sizeBytes, chunk_count: chunkCount })
    const net = installFetch(
      () =>
        new Response(body, {
          status: 200,
          headers: { 'X-Chunk-Size': '3000', 'X-Chunk-Count': String(chunkCount) },
        }),
      target,
    )
    try {
      await expect(assertCurrentVersionWritable(target, master)).resolves.toBeUndefined()
    } finally {
      net.restore()
    }
  })

  test('an upper_repair multi-chunk row is read-only when frame 0 is found', async () => {
    const master = hexToBytes(V1.master_key_hex)
    const upperKey = hexToBytes(V1.expected_key_hex)
    const { body, sizeBytes, chunkCount } = multiChunkBody(upperKey, 3000, 2, 100)
    const target = row({ size_bytes: sizeBytes, chunk_count: chunkCount })
    const net = installFetch(
      () =>
        new Response(body, {
          status: 200,
          headers: { 'X-Chunk-Size': '3000', 'X-Chunk-Count': String(chunkCount) },
        }),
      target,
    )
    try {
      await expect(assertCurrentVersionWritable(target, master)).rejects.toThrow(OWNER_REPAIR_READ_ONLY)
      expect(isOwnerRepairReadOnly(V1.file_id)).toBe(true)
    } finally {
      net.restore()
    }
  })

  test("a member's row in a shared folder is not probed (its key is not the owner's)", async () => {
    const master = hexToBytes(V1.master_key_hex)
    const net = installFetch(() => new Response(new Uint8Array(64).fill(1), { status: 200 }))
    try {
      await expect(
        assertCurrentVersionWritable(row({ size_bytes: 36, chunk_count: 1, uploaded_by: 'member-1' }), master, {
          viewerId: 'owner-1',
        }),
      ).resolves.toBeUndefined()
      await expect(
        assertCurrentVersionWritable(row({ size_bytes: 36, chunk_count: 1, acted_via_share_id: 'link-1' }), master, {
          viewerId: 'owner-1',
        }),
      ).resolves.toBeUndefined()
      expect(net.downloads()).toHaveLength(0)
    } finally {
      net.restore()
    }
  })
})

describe('a file under its own key stays so after the owner saved it', () => {
  beforeEach(() => clearOwnerRepairReadOnly())

  test('no uploader named, but a foreign id: not probed with the owner key', async () => {
    const master = hexToBytes(V1.master_key_hex)
    const id = loadWasm().newForeignItemId(master).idText
    const net = installFetch(() => new Response(new Uint8Array(64).fill(1), { status: 200 }))
    try {
      await expect(
        assertCurrentVersionWritable(row({ id, size_bytes: 36, chunk_count: 1, uploaded_by: null }), master, { viewerId: 'owner-1' }),
      ).resolves.toBeUndefined()
      expect(net.downloads()).toHaveLength(0)
    } finally {
      net.restore()
    }
  })
})

// ── W3: the flag-off key path is main's ─────────────────────────────────────

const { resolveOwnerKeyForFile } = await import('../src/lib/key-context')

function hex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
}

describe('W3: shared-folders flag off keeps the derived key (rv-web198d R1)', () => {
  beforeEach(() => clearOwnerRepairReadOnly())

  test('flag off: a row with acted_via_share_id gets the derived key, as on main', async () => {
    const master = hexToBytes(V1.master_key_hex)
    const derived = loadWasm().derive_file_key(master, enc.encode(V1.file_id))
    const key = await resolveOwnerKeyForFile(
      master,
      row({ acted_via_share_id: 'share-id', uploaded_by: null }),
      'me',
      null,
      async () => false,
    )
    expect(hex(key)).toBe(hex(derived))
  })

  test("flag off: a member's row gets the derived key too", async () => {
    const master = hexToBytes(V1.master_key_hex)
    const derived = loadWasm().derive_file_key(master, enc.encode(V1.file_id))
    const key = await resolveOwnerKeyForFile(
      master,
      row({ acted_via_share_id: null, uploaded_by: 'member-1' }),
      'me',
      null,
      async () => false,
    )
    expect(hex(key)).toBe(hex(derived))
  })

  test('flag on: a foreign row the shared path cannot open stays unavailable', async () => {
    const master = hexToBytes(V1.master_key_hex)
    await expect(
      resolveOwnerKeyForFile(master, row({ acted_via_share_id: 'share-id' }), 'me', null, async () => true),
    ).rejects.toThrow("Can't open this file")
  })
})

// ── W4: every write path is guarded, not only the dialog rename ─────────────

const { renameOwnerRow } = await import('../src/lib/owner-rename')
const { writeFileNote } = await import('../src/lib/file-note')
const { restoreOwnerVersion, OWNER_WRITE_NEEDS_UNLOCK } = await import('../src/lib/owner-write-guard')

const UPPER_FRAME = hexToBytes(V1.content_frame_hex)
const UPPER_PLAINTEXT_LEN = V1.content_plaintext_hex.length / 2
const VERSION_ID = '0b9d6f1e-6f2a-4c3e-9a51-1d2e3f4a5b6c'

/** An owner row whose NAME is ordinary but whose current content is upper_repair-sealed, never opened. */
function contentOnlyUpperRow(): DriveFile {
  const master = hexToBytes(V1.master_key_hex)
  const derived = loadWasm().derive_file_key(master, enc.encode(V1.file_id))
  return row({
    name_encrypted: loadWasm().encrypt_name_for(derived, 'notes.txt', null, 0) as string,
    size_bytes: UPPER_PLAINTEXT_LEN,
    chunk_count: 1,
    acted_via_share_id: null,
    uploaded_by: 'me',
  })
}

/** The server: /download and /versions/:id/download answer with the given frames; writes answer JSON. */
/**
 * The server: /download and /versions/:id/download answer with the given
 * frames; GET /files/:id answers with `fresh` (the row as the server has it
 * now); writes answer JSON.
 */
function server(current: Uint8Array, version: Uint8Array = current, fresh: () => DriveFile = contentOnlyUpperRow) {
  return installFetch((url, init) => {
    const method = (init?.method ?? 'GET').toUpperCase()
    if (method === 'GET' && url.endsWith(`/api/v1/files/${V1.file_id}`)) {
      return new Response(JSON.stringify(fresh()), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (method === 'GET' && url.endsWith(`/versions/${VERSION_ID}/download`)) {
      return new Response(version, { status: 200, headers: { 'X-Chunk-Count': '1', 'X-Chunk-Size': String(version.length - 28) } })
    }
    if (method === 'GET' && url.endsWith('/download')) {
      return new Response(current, { status: 200, headers: { 'X-Chunk-Count': '1', 'X-Chunk-Size': String(current.length - 28) } })
    }
    // cvc 06: a restore lists the versions first (a legacy file: none carries metadata).
    if (method === 'GET' && url.endsWith('/versions')) {
      return new Response(JSON.stringify({ file_id: V1.file_id, current_version: 2, versions: [{ id: VERSION_ID, version_number: 1 }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    if (method === 'POST' && url.includes('/restore')) {
      return new Response(JSON.stringify({ message: 'restored', version_number: 3 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    return new Response(JSON.stringify(row({})), { status: 200, headers: { 'Content-Type': 'application/json' } })
  })
}

function ordinaryFrame(): Uint8Array {
  const master = hexToBytes(V1.master_key_hex)
  const derived = loadWasm().derive_file_key(master, enc.encode(V1.file_id))
  return v1Frame(derived, new Uint8Array(UPPER_PLAINTEXT_LEN).fill(7))
}

/** The crypto worker is absent under bun: the rename's seal runs over the worker's own ops in process. */
function inProcessSeal() {
  const wasm = loadWasm()
  const ops = ownedItemWorkerOps(
    async () => wasm,
    () => 1,
    () => 1,
    () => undefined,
  )
  return {
    resolveWriteTarget: (a: Parameters<typeof ops.resolveWriteTarget>[0]) => ops.resolveWriteTarget(a),
    sealRenameName: (id: string, cur: string, name: string, mime?: string) => ops.sealRenameName(id, cur, name, mime),
    sealRenameNameWithKey: (k: Uint8Array, cur: string, name: string, mime?: string) => ops.sealRenameNameWithKey(k, cur, name, mime),
    releaseWriteTarget: (h: number | string) => ops.releaseWriteTarget(h),
  }
}

function renameArgs(file: DriveFile) {
  const master = hexToBytes(V1.master_key_hex)
  const derived = () => loadWasm().derive_file_key(master, enc.encode(V1.file_id))
  return {
    fileId: file.id,
    file,
    newName: 'renamed.txt',
    viewerId: null,
    residentUserId: 'me',
    masterKey: master,
    getFileKey: async () => derived(),
    getFileKeyForFile: async () => derived(),
    readName: async () => undefined,
    deps: inProcessSeal(),
  }
}

describe('W4: inline rename (file list) goes through the write check', () => {
  beforeEach(() => clearOwnerRepairReadOnly())

  test('a never-opened content-only upper_repair row is refused and nothing is PATCHed', async () => {
    const net = server(UPPER_FRAME)
    try {
      await expect(renameOwnerRow(renameArgs(contentOnlyUpperRow()))).rejects.toThrow(OWNER_REPAIR_READ_ONLY)
      expect(net.writes()).toHaveLength(0)
      expect(isOwnerRepairReadOnly(V1.file_id)).toBe(true)
    } finally {
      net.restore()
    }
  })

  test('an ordinary row is renamed: one PATCH carrying the new name', async () => {
    const net = server(ordinaryFrame())
    try {
      await renameOwnerRow(renameArgs(contentOnlyUpperRow()))
      const writes = net.writes()
      expect(writes).toHaveLength(1)
      expect(writes[0].method).toBe('PATCH')
      expect(writes[0].url).toEndWith(`/api/v1/files/${V1.file_id}`)
    } finally {
      net.restore()
    }
  })
})

describe('W4: note writes go through the write check', () => {
  beforeEach(() => clearOwnerRepairReadOnly())

  for (const text of ['a private note', '']) {
    test(`a never-opened content-only upper_repair row gets no note ${text ? 'write' : 'clear'}, and nothing is PATCHed`, async () => {
      const master = hexToBytes(V1.master_key_hex)
      const file = contentOnlyUpperRow()
      const net = server(UPPER_FRAME)
      try {
        await expect(
          writeFileNote({
            target: file,
            text,
            owner: { nameEncrypted: file.name_encrypted },
            masterKey: master,
            residentUserId: 'me',
            getFileKey: async () => loadWasm().derive_file_key(master, enc.encode(V1.file_id)),
          }),
        ).rejects.toThrow(OWNER_REPAIR_READ_ONLY)
        expect(net.writes()).toHaveLength(0)
      } finally {
        net.restore()
      }
    })
  }

  test('an ordinary row gets its note cleared: one PATCH', async () => {
    const master = hexToBytes(V1.master_key_hex)
    const file = contentOnlyUpperRow()
    const net = server(ordinaryFrame())
    try {
      await expect(
        writeFileNote({
          target: file,
          text: '',
          owner: { nameEncrypted: file.name_encrypted },
          masterKey: master,
          residentUserId: 'me',
          getFileKey: async () => loadWasm().derive_file_key(master, enc.encode(V1.file_id)),
        }),
      ).resolves.toBeNull()
      expect(net.writes().map((w) => w.method)).toEqual(['PATCH'])
    } finally {
      net.restore()
    }
  })
})

describe('W4: version restore goes through the write check', () => {
  beforeEach(() => clearOwnerRepairReadOnly())

  const version = { id: VERSION_ID, size_bytes: UPPER_PLAINTEXT_LEN, chunk_count: 1 }

  test('a never-opened row whose CURRENT version is upper_repair is refused; nothing is POSTed', async () => {
    const net = server(UPPER_FRAME, ordinaryFrame())
    try {
      await expect(
        restoreOwnerVersion({ file: contentOnlyUpperRow(), version, masterKey: hexToBytes(V1.master_key_hex), residentUserId: 'me' }),
      ).rejects.toThrow(OWNER_REPAIR_READ_ONLY)
      expect(net.writes()).toHaveLength(0)
    } finally {
      net.restore()
    }
  })

  test('restoring an upper_repair VERSION to current is refused and marks the row; nothing is POSTed', async () => {
    const net = server(ordinaryFrame(), UPPER_FRAME)
    try {
      await expect(
        restoreOwnerVersion({ file: contentOnlyUpperRow(), version, masterKey: hexToBytes(V1.master_key_hex), residentUserId: 'me' }),
      ).rejects.toThrow(OWNER_REPAIR_READ_ONLY)
      expect(net.writes()).toHaveLength(0)
      expect(isOwnerRepairReadOnly(V1.file_id)).toBe(true)
    } finally {
      net.restore()
    }
  })

  test('an ordinary row and version restore: one POST', async () => {
    const net = server(ordinaryFrame(), ordinaryFrame())
    try {
      await restoreOwnerVersion({ file: contentOnlyUpperRow(), version, masterKey: hexToBytes(V1.master_key_hex), residentUserId: 'me' })
      expect(net.writes().map((w) => w.method)).toEqual(['POST'])
      expect(net.writes()[0].url).toEndWith(`/versions/${VERSION_ID}/restore`)
    } finally {
      net.restore()
    }
  })
})

// ── W5: server-busy retry, abort, and one probe per version ─────────────────

function ordinaryRow(over: Partial<DriveFile> = {}): DriveFile {
  return row({
    size_bytes: UPPER_PLAINTEXT_LEN,
    chunk_count: 1,
    acted_via_share_id: null,
    uploaded_by: 'me',
    version_number: 2,
    ...over,
  })
}

function frameResponse(frame: Uint8Array): Response {
  return new Response(frame, { status: 200, headers: { 'X-Chunk-Count': '1', 'X-Chunk-Size': String(frame.length - 28) } })
}

/** Every caller passes the resident user id; these rows are the viewer's own. */
const ME = { viewerId: 'me' }

describe('W5: transient errors and repeated cost', () => {
  beforeEach(() => clearOwnerRepairReadOnly())

  test('a 429 server_busy, then 200, is allowed after one retry', async () => {
    const master = hexToBytes(V1.master_key_hex)
    const frame = ordinaryFrame()
    let n = 0
    const net = installFetch(() => {
      n++
      if (n === 1) {
        return new Response(JSON.stringify({ error: 'server_busy', retry_after: 0 }), {
          status: 429,
          headers: { 'Content-Type': 'application/json', 'Retry-After': '0' },
        })
      }
      return frameResponse(frame)
    }, freshRow('1b2c3d4e-0000-4000-8000-0000000000a2'))
    try {
      await expect(assertCurrentVersionWritable(ordinaryRow(), master, ME)).resolves.toBeUndefined()
      expect(net.downloads()).toHaveLength(2)
    } finally {
      net.restore()
    }
  })

  test('a 503 is not retried by the server-busy helper: refused with the retryable copy, never read-only', async () => {
    const master = hexToBytes(V1.master_key_hex)
    const net = installFetch(() => new Response('unavailable', { status: 503 }), freshRow('1b2c3d4e-0000-4000-8000-0000000000a2'))
    try {
      await expect(assertCurrentVersionWritable(ordinaryRow(), master, ME)).rejects.toThrow(OWNER_WRITE_CHECK_FAILED)
      expect(net.downloads()).toHaveLength(1)
      expect(isOwnerRepairReadOnly(V1.file_id)).toBe(false)
    } finally {
      net.restore()
    }
  })

  test('a second rename of the same row (same version) makes no /download request', async () => {
    const master = hexToBytes(V1.master_key_hex)
    const frame = ordinaryFrame()
    // Round 3 (X7): the version is the server's current object version.
    let ov = '1b2c3d4e-0000-4000-8000-0000000000a2'
    const net = installFetch((url) => {
      if (url.endsWith(`/api/v1/files/${V1.file_id}`)) {
        return new Response(JSON.stringify(freshRow(ov)), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      return frameResponse(frame)
    })
    try {
      await assertCurrentVersionWritable(ordinaryRow(), master, ME)
      // A rename changes updated_at but not the content version.
      await assertCurrentVersionWritable(ordinaryRow({ updated_at: '2026-10-31T01:00:00Z' }), master, ME)
      expect(net.downloads()).toHaveLength(1)
      // A new content version on the server is checked again.
      ov = '1b2c3d4e-0000-4000-8000-0000000000a3'
      await assertCurrentVersionWritable(ordinaryRow(), master, ME)
      expect(net.downloads()).toHaveLength(2)
      // Locking the vault forgets every verdict.
      clearOwnerRepairReadOnly()
      await assertCurrentVersionWritable(ordinaryRow(), master, ME)
      expect(net.downloads()).toHaveLength(3)
    } finally {
      net.restore()
    }
  })

  test('an aborted check rejects as an abort, not as a verdict', async () => {
    const master = hexToBytes(V1.master_key_hex)
    const frame = ordinaryFrame()
    const net = installFetch((_url, init) => {
      if (init?.signal?.aborted) return Promise.reject(new DOMException('Cancelled', 'AbortError'))
      return frameResponse(frame)
    }, freshRow('1b2c3d4e-0000-4000-8000-0000000000a2'))
    const ctl = new AbortController()
    ctl.abort()
    try {
      const err = await assertCurrentVersionWritable(ordinaryRow(), master, { ...ME, signal: ctl.signal }).then(
        () => null,
        (e: unknown) => e,
      )
      expect((err as Error | null)?.name).toBe('AbortError')
      expect(isOwnerRepairReadOnly(V1.file_id)).toBe(false)
      // Nothing was cached: the next check asks again.
      await assertCurrentVersionWritable(ordinaryRow(), master, ME)
      expect(net.downloads()).toHaveLength(2)
    } finally {
      net.restore()
    }
  })
})

// ── W6: a split row (uppercase name, lowercase content) opens its content ───

const { decryptEncryptedBytes, pipeDecryptedChunks, pushHeadWithRepair } = await import('../src/lib/encrypted-download')
const { rememberOwnerRepairKey } = await import('../src/lib/owner-repair')
const SPLIT = vectors.upper_repair_split_v1
const PIN_UNRECORDED = 0 as const

function splitRow(): DriveFile {
  return row({
    id: SPLIT.file_id,
    name_encrypted: SPLIT.name_encrypted,
    acted_via_share_id: null,
    uploaded_by: 'me',
  })
}

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(bytes)
      c.close()
    },
  })
}

describe('W6 instrument: the worker hop detaches a pushed frame, as in the browser', () => {
  beforeEach(() => clearOwnerRepairReadOnly())

  test('a frame pushed into the decryptor is detached afterwards', async () => {
    const { startDecryptStream } = await import('../src/lib/crypto')
    const master = hexToBytes(V1.master_key_hex)
    const derived = loadWasm().derive_file_key(master, enc.encode(V1.file_id))
    const frame = v1Frame(derived, enc.encode('detach me'))
    const dec = await startDecryptStream(derived, V1.file_id, pinMeta(0))
    try {
      await dec.pushFrame(frame)
      expect(frame.byteLength).toBe(0)
    } finally {
      await dec.dispose()
    }
  })

  test('upper_repair_v1 (derived key, uppercase content) still opens: chunk 0 survives the failed push', async () => {
    const master = hexToBytes(V1.master_key_hex)
    const derived = loadWasm().derive_file_key(master, enc.encode(V1.file_id))
    const plaintext = await decryptEncryptedBytes(
      derived,
      { fileId: V1.file_id, metadata: pinMeta(0) },
      hexToBytes(V1.content_frame_hex),
      1,
      UPPER_PLAINTEXT_LEN,
      undefined,
      master,
    )
    expect(hex(plaintext)).toBe(V1.content_plaintext_hex)
    expect(isOwnerRepairReadOnly(V1.file_id)).toBe(true)
  })
})

describe('W6: the content fallback follows the owner key the caller resolved', () => {
  beforeEach(() => clearOwnerRepairReadOnly())

  test('uppercase name + lowercase content: the name key the row resolved to opens the content (buffered)', async () => {
    const master = hexToBytes(SPLIT.master_key_hex)
    // The real resolver: the name only opens under the uppercase key.
    const nameKey = await resolveOwnerKeyForFile(master, splitRow(), 'me', null, async () => false)
    expect(hex(nameKey)).toBe(SPLIT.expected_name_key_hex)
    expect(isOwnerRepairReadOnly(SPLIT.file_id)).toBe(true)

    const plaintext = await decryptEncryptedBytes(
      nameKey,
      { fileId: SPLIT.file_id, metadata: pinMeta(0) },
      hexToBytes(SPLIT.content_v2_frame_hex),
      1,
      SPLIT.content_v2_plaintext_hex.length / 2,
      undefined,
      master,
    )
    expect(hex(plaintext)).toBe(SPLIT.content_v2_plaintext_hex)
  })

  test('uppercase name + lowercase content opens on the streamed path too', async () => {
    const master = hexToBytes(SPLIT.master_key_hex)
    const nameKey = await resolveOwnerKeyForFile(master, splitRow(), 'me', null, async () => false)
    const frame = hexToBytes(SPLIT.content_v2_frame_hex)
    const out: Uint8Array[] = []
    await pipeDecryptedChunks(
      streamOf(frame),
      nameKey,
      { fileId: SPLIT.file_id, metadata: pinMeta(0) },
      1,
      SPLIT.content_v2_plaintext_hex.length / 2,
      frame.length - 28,
      undefined,
      async (chunk) => {
        out.push(new Uint8Array(chunk))
      },
      undefined,
      master,
    )
    expect(hex(out[0])).toBe(SPLIT.content_v2_plaintext_hex)
  })

  test('a WRITABLE row (binary-convention name) is never switched to a different content key', async () => {
    const master = hexToBytes(V1.master_key_hex)
    const binaryKey = loadWasm().derive_file_key(master, hexToBytes(V1.file_id.replace(/-/g, '')))
    const derived = loadWasm().derive_file_key(master, enc.encode(V1.file_id))
    // The name resolved as binary (writable, cached); the content is string-sealed.
    rememberOwnerRepairKey(V1.file_id, { fileKey: binaryKey, convention: 'binary' })
    await expect(
      decryptEncryptedBytes(
        binaryKey,
        { fileId: V1.file_id, metadata: pinMeta(0) },
        v1Frame(derived, enc.encode('string content')),
        1,
        'string content'.length,
        undefined,
        master,
      ),
    ).rejects.toThrow()
    expect(isOwnerRepairReadOnly(V1.file_id)).toBe(false)
  })
})

// ── W7: the repaired content key is wiped once it seeds the decryptor ───────

describe('W7: repaired content keys are zeroized', () => {
  beforeEach(() => clearOwnerRepairReadOnly())

  const allZero = (k: Uint8Array) => k.length === 32 && k.every((b) => b === 0)

  test('buffered read (decryptEncryptedBytes)', async () => {
    const master = hexToBytes(V1.master_key_hex)
    const derived = loadWasm().derive_file_key(master, enc.encode(V1.file_id))
    mirror.contentRepairKeys.length = 0
    const plaintext = await decryptEncryptedBytes(
      derived,
      { fileId: V1.file_id, metadata: pinMeta(0) },
      hexToBytes(V1.content_frame_hex),
      1,
      UPPER_PLAINTEXT_LEN,
      undefined,
      master,
    )
    expect(hex(plaintext)).toBe(V1.content_plaintext_hex)
    expect(mirror.contentRepairKeys.length).toBeGreaterThan(0)
    expect(mirror.contentRepairKeys.every(allZero)).toBe(true)
  })

  test('streamed read (pipeDecryptedChunks)', async () => {
    const master = hexToBytes(V1.master_key_hex)
    const derived = loadWasm().derive_file_key(master, enc.encode(V1.file_id))
    const frame = hexToBytes(V1.content_frame_hex)
    mirror.contentRepairKeys.length = 0
    const out: Uint8Array[] = []
    await pipeDecryptedChunks(
      streamOf(frame),
      derived,
      { fileId: V1.file_id, metadata: pinMeta(0) },
      1,
      UPPER_PLAINTEXT_LEN,
      frame.length - 28,
      undefined,
      async (chunk) => {
        out.push(new Uint8Array(chunk))
      },
      undefined,
      master,
    )
    expect(hex(out[0])).toBe(V1.content_plaintext_hex)
    expect(mirror.contentRepairKeys.length).toBeGreaterThan(0)
    expect(mirror.contentRepairKeys.every(allZero)).toBe(true)
  })
})

// ── W8: a share of a repaired row wraps the key that opens it ───────────────

const { shareFileKey } = await import('../src/lib/share-file-key')
const { wrapKeyForShare, unwrapKeyFromShare } = await import('../src/lib/crypto')

describe('W8: share links and invites of a repaired row', () => {
  beforeEach(() => clearOwnerRepairReadOnly())

  test('the link wraps the repair key: the recipient opens the name and the content', async () => {
    const master = hexToBytes(V1.master_key_hex)
    const file = row({ acted_via_share_id: null, uploaded_by: 'me' })
    const key = await shareFileKey(V1.file_id, {
      file,
      // What the dialog used before: the plain lowercase derivation.
      getFileKey: async () => loadWasm().derive_file_key(master, enc.encode(V1.file_id)),
      getFileKeyForFile: (f) => resolveOwnerKeyForFile(master, f, 'me', null, async () => false),
    })
    expect(hex(key)).toBe(V1.expected_key_hex)

    // The recipient: unwrap from the URL-fragment key, then open the row.
    const clientKey = crypto.getRandomValues(new Uint8Array(32))
    const opened = await unwrapKeyFromShare(clientKey, await wrapKeyForShare(clientKey, key))
    const name = loadWasm().decrypt_name_metadata_with_key(opened, V1.name_encrypted) as { name: string }
    expect(name.name).toBe('uppercase-repair.pdf')
    const frame = hexToBytes(V1.content_frame_hex)
    const content = loadWasm().decrypt_chunk(opened, frame.slice(0, 12), frame.slice(12))
    expect(hex(content)).toBe(V1.content_plaintext_hex)
  })

  test('without a row (forwarding a received file) the dialog keeps its previous key', async () => {
    const plain = new Uint8Array(32).fill(3)
    const key = await shareFileKey(V1.file_id, {
      getFileKey: async () => plain,
      getFileKeyForFile: async () => {
        throw new Error('not asked')
      },
    })
    expect(key).toBe(plain)
  })
})

// ══ Round 3 (delta review of 292b0f91..56478b8) ═════════════════════════════

// ── X1: a rename of a row that is not in the listing is still checked ───────

describe('X1: renameOwnerRow without the listed row', () => {
  beforeEach(() => clearOwnerRepairReadOnly())

  test('a never-opened content-only upper_repair row that is not in `files` is refused; nothing is PATCHed', async () => {
    const net = server(UPPER_FRAME)
    try {
      await expect(renameOwnerRow({ ...renameArgs(contentOnlyUpperRow()), file: undefined })).rejects.toThrow(
        OWNER_REPAIR_READ_ONLY,
      )
      expect(net.writes()).toHaveLength(0)
      expect(isOwnerRepairReadOnly(V1.file_id)).toBe(true)
    } finally {
      net.restore()
    }
  })

  test('a marked row that is not in `files` is refused before any request', async () => {
    markOwnerRepairReadOnly(V1.file_id)
    const net = server(ordinaryFrame())
    try {
      await expect(renameOwnerRow({ ...renameArgs(contentOnlyUpperRow()), file: undefined })).rejects.toThrow(
        OWNER_REPAIR_READ_ONLY,
      )
      expect(net.calls).toHaveLength(0)
    } finally {
      net.restore()
    }
  })

  test('an ordinary row that is not in `files` is renamed under the key resolved for the fetched row', async () => {
    const net = server(ordinaryFrame())
    const seen: string[] = []
    try {
      await renameOwnerRow({
        ...renameArgs(contentOnlyUpperRow()),
        file: undefined,
        getFileKey: async () => {
          throw new Error('the plain derivation must not be used')
        },
        getFileKeyForFile: async (f: DriveFile) => {
          seen.push(f.id)
          return loadWasm().derive_file_key(hexToBytes(V1.master_key_hex), enc.encode(V1.file_id))
        },
      })
      expect(seen).toEqual([V1.file_id])
      expect(net.writes().map((w) => w.method)).toEqual(['PATCH'])
    } finally {
      net.restore()
    }
  })
})

// ── X2: no master key is a refusal, not a pass ──────────────────────────────

describe('X2: writes that need no key are refused while the vault is locked', () => {
  beforeEach(() => clearOwnerRepairReadOnly())

  test('a version restore while locked is refused; nothing is POSTed', async () => {
    const net = server(UPPER_FRAME)
    try {
      await expect(
        restoreOwnerVersion({
          file: contentOnlyUpperRow(),
          version: { id: VERSION_ID, size_bytes: UPPER_PLAINTEXT_LEN, chunk_count: 1 },
          masterKey: undefined,
          residentUserId: 'me',
        }),
      ).rejects.toThrow(OWNER_WRITE_NEEDS_UNLOCK)
      expect(net.writes()).toHaveLength(0)
    } finally {
      net.restore()
    }
  })

  test('a note clear while locked is refused; nothing is PATCHed', async () => {
    const file = contentOnlyUpperRow()
    const net = server(UPPER_FRAME)
    try {
      await expect(
        writeFileNote({
          target: file,
          text: '',
          owner: { nameEncrypted: file.name_encrypted },
          masterKey: undefined,
          residentUserId: 'me',
          getFileKey: async () => {
            throw new Error('locked')
          },
        }),
      ).rejects.toThrow(OWNER_WRITE_NEEDS_UNLOCK)
      expect(net.writes()).toHaveLength(0)
    } finally {
      net.restore()
    }
  })

  test('a folder note clear while locked still goes through (a folder has no content version)', async () => {
    const folder = row({ is_folder: true, chunk_count: 0, uploaded_by: 'me' })
    const net = server(UPPER_FRAME)
    try {
      await writeFileNote({
        target: folder,
        text: '',
        owner: { nameEncrypted: folder.name_encrypted },
        masterKey: undefined,
        residentUserId: 'me',
        getFileKey: async () => new Uint8Array(32),
      })
      expect(net.writes().map((w) => w.method)).toEqual(['PATCH'])
    } finally {
      net.restore()
    }
  })
})

// ── X3: the repaired key is wiped even when the old decryptor's dispose rejects ─

describe('X3: pushHeadWithRepair wipes the repaired key on every path', () => {
  beforeEach(() => clearOwnerRepairReadOnly())

  test('a rejecting dispose still leaves every repaired key zeroed', async () => {
    const master = hexToBytes(V1.master_key_hex)
    const derived = loadWasm().derive_file_key(master, enc.encode(V1.file_id))
    const failing = {
      pushFrame: async () => {
        throw new Error('chunk 0 did not authenticate')
      },
      dispose: async () => {
        throw new Error('dispose failed')
      },
    } as unknown as Parameters<typeof pushHeadWithRepair>[0]
    mirror.contentRepairKeys.length = 0
    await expect(
      pushHeadWithRepair(failing, hexToBytes(V1.content_frame_hex), derived, { fileId: V1.file_id, metadata: pinMeta(0) }, master),
    ).rejects.toThrow('dispose failed')
    expect(mirror.contentRepairKeys.length).toBeGreaterThan(0)
    expect(mirror.contentRepairKeys.every((k) => k.length === 32 && k.every((b) => b === 0))).toBe(true)
  })
})

// ── X4: an unknown viewer never probes a member's row under the owner key ───

describe("X4: the viewer decides whose row it is", () => {
  beforeEach(() => clearOwnerRepairReadOnly())

  test("viewer unknown + a member's row: refused with the unlock copy, not probed", async () => {
    const master = hexToBytes(V1.master_key_hex)
    // The member's content is sealed under its own key: nothing an owner key opens.
    const memberFrame = v1Frame(new Uint8Array(32).fill(0x33), new Uint8Array(UPPER_PLAINTEXT_LEN).fill(1))
    const member = row({ size_bytes: UPPER_PLAINTEXT_LEN, chunk_count: 1, uploaded_by: 'member-1', acted_via_share_id: null })
    const net = server(memberFrame, memberFrame, () => member)
    try {
      await expect(assertCurrentVersionWritable(member, master, { viewerId: null })).rejects.toThrow(
        OWNER_WRITE_NEEDS_UNLOCK,
      )
      expect(net.downloads()).toHaveLength(0)
      expect(isOwnerRepairReadOnly(V1.file_id)).toBe(false)
    } finally {
      net.restore()
    }
  })

  test("viewer known + a member's row: not probed, allowed", async () => {
    const master = hexToBytes(V1.master_key_hex)
    const member = row({ size_bytes: UPPER_PLAINTEXT_LEN, chunk_count: 1, uploaded_by: 'member-1', acted_via_share_id: null })
    const net = server(UPPER_FRAME, UPPER_FRAME, () => member)
    try {
      await expect(assertCurrentVersionWritable(member, master, { viewerId: 'me' })).resolves.toBeUndefined()
      expect(net.downloads()).toHaveLength(0)
    } finally {
      net.restore()
    }
  })

  test('viewer unknown + a row with no uploader recorded (legacy owner row): still checked', async () => {
    const master = hexToBytes(V1.master_key_hex)
    const legacy = row({ size_bytes: UPPER_PLAINTEXT_LEN, chunk_count: 1, uploaded_by: null, acted_via_share_id: null })
    const net = server(UPPER_FRAME, UPPER_FRAME, () => legacy)
    try {
      await expect(assertCurrentVersionWritable(legacy, master, { viewerId: null })).rejects.toThrow(OWNER_REPAIR_READ_ONLY)
      expect(net.downloads()).toHaveLength(1)
    } finally {
      net.restore()
    }
  })
})

// ── X5: with X-Chunk-Size, the probe reads only frame 0 ─────────────────────

describe('X5: the prefix read follows the server chunk size', () => {
  beforeEach(() => clearOwnerRepairReadOnly())

  /** A body served in 512-byte pieces; `pulled()` says how many bytes left the server. */
  function trickle(body: Uint8Array) {
    let at = 0
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(c) {
          if (at >= body.length) {
            c.close()
            return
          }
          const end = Math.min(at + 512, body.length)
          c.enqueue(body.slice(at, end))
          at = end
        },
      },
      { highWaterMark: 0 },
    )
    return { stream, pulled: () => at }
  }

  for (const sealed of ['upper', 'ordinary'] as const) {
    test(`an ${sealed} multi-chunk row: at most frame 0 (+ one piece) is read, and the verdict holds`, async () => {
      const master = hexToBytes(V1.master_key_hex)
      const key =
        sealed === 'upper'
          ? hexToBytes(V1.expected_key_hex)
          : loadWasm().derive_file_key(master, enc.encode(V1.file_id))
      const { body, sizeBytes, chunkCount } = multiChunkBody(key, 3000, 3, 100)
      const t = trickle(body)
      const target = row({ size_bytes: sizeBytes, chunk_count: chunkCount, uploaded_by: 'me', acted_via_share_id: null })
      const net = installFetch((url) => {
        if (url.endsWith(`/api/v1/files/${V1.file_id}`)) {
          return new Response(JSON.stringify(target), { status: 200, headers: { 'Content-Type': 'application/json' } })
        }
        return new Response(t.stream, {
          status: 200,
          headers: { 'X-Chunk-Size': '3000', 'X-Chunk-Count': String(chunkCount) },
        })
      })
      try {
        const run = assertCurrentVersionWritable(target, master, { viewerId: 'me' })
        if (sealed === 'upper') await expect(run).rejects.toThrow(OWNER_REPAIR_READ_ONLY)
        else await expect(run).resolves.toBeUndefined()
        expect(t.pulled()).toBeLessThanOrEqual(3028 + 512)
        expect(body.length).toBeGreaterThan(9000)
      } finally {
        net.restore()
      }
    })
  }
})

// ── X6: a restore is decided by the version it restores ─────────────────────

describe('X6: an undecided current version does not block a restore', () => {
  beforeEach(() => clearOwnerRepairReadOnly())

  const version = { id: VERSION_ID, size_bytes: UPPER_PLAINTEXT_LEN, chunk_count: 1 }
  // Nothing an owner key opens: the current version's check reaches no verdict.
  const undecided = () => new Uint8Array(UPPER_PLAINTEXT_LEN + 28).fill(0x42)

  test('undecided current + ordinary version: restored (one POST)', async () => {
    const net = server(undecided(), ordinaryFrame())
    try {
      await restoreOwnerVersion({ file: contentOnlyUpperRow(), version, masterKey: hexToBytes(V1.master_key_hex), residentUserId: 'me' })
      expect(net.writes().map((w) => w.method)).toEqual(['POST'])
      expect(isOwnerRepairReadOnly(V1.file_id)).toBe(false)
    } finally {
      net.restore()
    }
  })

  test('undecided current + upper_repair version: refused by that version (marked; nothing POSTed)', async () => {
    const net = server(undecided(), UPPER_FRAME)
    try {
      await expect(
        restoreOwnerVersion({ file: contentOnlyUpperRow(), version, masterKey: hexToBytes(V1.master_key_hex), residentUserId: 'me' }),
      ).rejects.toThrow(OWNER_REPAIR_READ_ONLY)
      expect(net.writes()).toHaveLength(0)
      expect(isOwnerRepairReadOnly(V1.file_id)).toBe(true)
    } finally {
      net.restore()
    }
  })

  test('undecided current + undecided version: refused with the retryable copy', async () => {
    const net = server(undecided(), undecided())
    try {
      await expect(
        restoreOwnerVersion({ file: contentOnlyUpperRow(), version, masterKey: hexToBytes(V1.master_key_hex), residentUserId: 'me' }),
      ).rejects.toThrow(OWNER_WRITE_CHECK_FAILED)
      expect(net.writes()).toHaveLength(0)
    } finally {
      net.restore()
    }
  })
})

// ── X7: the verdict cache is keyed on the server's current version ──────────

/** The row as GET /files/:id answers it, with its current object version. */
function freshRow(objectVersionId: string | null): DriveFile {
  return {
    ...row({ size_bytes: UPPER_PLAINTEXT_LEN, chunk_count: 1, uploaded_by: 'me', acted_via_share_id: null, version_number: 2 }),
    download_version: objectVersionId ? { object_version_id: objectVersionId, chunk_count: 1 } : null,
  } as unknown as DriveFile
}

describe('X7: a stale listing row never skips the probe', () => {
  beforeEach(() => clearOwnerRepairReadOnly())

  test('a new upper_repair version with the same size and chunk count is refused', async () => {
    const master = hexToBytes(V1.master_key_hex)
    // The listing row the page holds: it never changes in this test.
    const listed = row({ size_bytes: UPPER_PLAINTEXT_LEN, chunk_count: 1, uploaded_by: 'me', acted_via_share_id: null, version_number: 2 })
    let current = { ov: '1b2c3d4e-0000-4000-8000-000000000002', frame: ordinaryFrame() }
    const net = installFetch((url) => {
      if (url.endsWith(`/api/v1/files/${V1.file_id}`)) {
        return new Response(JSON.stringify(freshRow(current.ov)), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response(current.frame, { status: 200, headers: { 'X-Chunk-Count': '1', 'X-Chunk-Size': String(UPPER_PLAINTEXT_LEN) } })
    })
    try {
      await assertCurrentVersionWritable(listed, master, { viewerId: 'me' })
      // Same version on the server: no second probe.
      await assertCurrentVersionWritable(listed, master, { viewerId: 'me' })
      expect(net.downloads()).toHaveLength(1)
      // The old iOS app writes a new version: same size, same chunk count.
      current = { ov: '1b2c3d4e-0000-4000-8000-000000000003', frame: UPPER_FRAME }
      await expect(assertCurrentVersionWritable(listed, master, { viewerId: 'me' })).rejects.toThrow(OWNER_REPAIR_READ_ONLY)
      expect(net.downloads()).toHaveLength(2)
    } finally {
      net.restore()
    }
  })

  test('a row with no object version (legacy) is probed on every write', async () => {
    const master = hexToBytes(V1.master_key_hex)
    const listed = row({ size_bytes: UPPER_PLAINTEXT_LEN, chunk_count: 1, uploaded_by: 'me', acted_via_share_id: null, version_number: 2 })
    const frame = ordinaryFrame()
    const net = installFetch((url) => {
      if (url.endsWith(`/api/v1/files/${V1.file_id}`)) {
        return new Response(JSON.stringify(freshRow(null)), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response(frame, { status: 200, headers: { 'X-Chunk-Count': '1', 'X-Chunk-Size': String(UPPER_PLAINTEXT_LEN) } })
    })
    try {
      await assertCurrentVersionWritable(listed, master, { viewerId: 'me' })
      await assertCurrentVersionWritable(listed, master, { viewerId: 'me' })
      expect(net.downloads()).toHaveLength(2)
    } finally {
      net.restore()
    }
  })
})

// ── A new version is uploading on another device ────────────────────────────

describe('a file with an open upload says so', () => {
  beforeEach(() => clearOwnerRepairReadOnly())

  const uploading = (objectVersionId: string) => ({ ...freshRow(objectVersionId), is_uploading: true }) as unknown as DriveFile

  test('an unchecked version is refused with the existing copy; nothing is downloaded or marked', async () => {
    const net = installFetch(() => new Response('{}', { status: 409 }), uploading('1b2c3d4e-0000-4000-8000-0000000000b1'))
    try {
      const err = await assertCurrentVersionWritable(ordinaryRow(), hexToBytes(V1.master_key_hex), ME).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(FileChangedElsewhereError)
      expect(ownerWriteRefusal(err)).toBe(FILE_CHANGED_ELSEWHERE_COPY)
      expect(net.downloads()).toHaveLength(0)
      expect(isOwnerRepairReadOnly(V1.file_id)).toBe(false)
    } finally {
      net.restore()
    }
  })

  test('a version already checked this session stays writable', async () => {
    const ov = '1b2c3d4e-0000-4000-8000-0000000000b2'
    rememberWritableVersion(`${V1.file_id}|ov:${ov}`)
    const net = installFetch(() => new Response('{}', { status: 409 }), uploading(ov))
    try {
      await assertCurrentVersionWritable(ordinaryRow(), hexToBytes(V1.master_key_hex), ME)
      expect(net.downloads()).toHaveLength(0)
    } finally {
      net.restore()
    }
  })

  test('a restore is refused before anything is POSTed', async () => {
    const net = installFetch(() => new Response('{}', { status: 409 }), uploading('1b2c3d4e-0000-4000-8000-0000000000b3'))
    try {
      await expect(
        restoreOwnerVersion({
          file: ordinaryRow(),
          version: { id: VERSION_ID, size_bytes: UPPER_PLAINTEXT_LEN, chunk_count: 1 },
          masterKey: hexToBytes(V1.master_key_hex),
          residentUserId: 'me',
          getFileKeyForFile: async () => {
            throw new Error('not used')
          },
        }),
      ).rejects.toBeInstanceOf(FileChangedElsewhereError)
      expect(net.writes()).toHaveLength(0)
    } finally {
      net.restore()
    }
  })
})
