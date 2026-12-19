/**
 * Task 1943 — a replace pin belongs to ONE file id (Codex P2 on web#170).
 * and L13 (contract 2275, SF-0001) — a replace init answered with ANOTHER
 * file id now ABORTS: nothing is sealed, pinned, recorded or written under the
 * echoed id (previously it continued as a brand-new file). The pin rules for
 * the ids this client chose still hold, through the real `encryptedUpload`
 * with an encryptor whose format and resume policy are core's.
 */
import { beforeEach, describe, expect, test } from 'bun:test'
import type * as Wasm from 'beebeeb-wasm'
import { mockModuleScoped } from './helpers/scoped-module-mock'
import { hexToBytes, loadVectors, loadWasm } from './helpers/wasm-crypto-mirror'
import { createContentOps } from '../src/lib/content-crypto'
import type { UploadState } from '../src/lib/upload-resume'
import { SERVER_CHANGED_ITEM_ID_MESSAGE, ServerChangedItemIdError, assertEchoedItemId } from '../src/lib/item-id-echo'
import { versionSealMocks, withCommitment } from './helpers/version-seal-mocks'

const wasm = loadWasm()
const ops = createContentOps(wasm)
const V = loadVectors()
const V2_KEY = hexToBytes(V.metadata_v2_name.file_key_hex)
const V2_FILE_ID = V.metadata_v2_name.file_id as string
const V2_NAME = V.metadata_v2_name.name_encrypted as string
/** The id the server hands back instead of the replaced file's id. */
const NEW_ID = '1943feed-0000-4000-8000-00000000aaaa'
const NEW_KEY = new Uint8Array(32).fill(9)

const MK = new Uint8Array(32).fill(5)

const cap = {
  events: [] as string[],
  puts: [] as Array<{ fileId: string; session: string | null | undefined }>,
  inits: [] as string[],
  abandons: [] as string[],
  saved: [] as UploadState[],
}
let stored: UploadState | null = null
/** Answers each init in turn; the last answer repeats. */
let initAnswers: Array<(requested: string) => object> = []
/** Throws from the next N chunk PUTs (an interrupted upload or a swept session). */
let putFailures: Array<() => never> = []

function v2Init(fileId: string, session: string) {
  return {
    protocol: 'v2', file_id: fileId, tenant_id: 't', object_version_id: `ov-${session}`,
    upload_session_id: session, chunk_size_bytes: 4, chunk_count: 1,
    storage_format_version: 2, storage_pool_id: 'p', region: 'Europe',
  }
}

function coreBackedEncryptor(fileId: string) {
  let real: Wasm.WasmChunkEncryptor = wasm.WasmChunkEncryptor.withChunkSize(MK, 'remap-pin', 4n, 4n)
  cap.events.push(`enc:${fileId}`)
  return {
    applyRecordedPin: async (pin: 0 | 2) => {
      cap.events.push(`pin:${pin}@${fileId}`)
      real = real.withRecordedPin(pin)
      return real.format
    },
    format: async () => real.format,
    resumePolicy: async (storedFormat: number | undefined) => {
      const answer = real.resumePolicy(storedFormat ?? null) as 'continue' | 'restart'
      cap.events.push(`policy(${storedFormat ?? 'none'})=${answer}`)
      return answer
    },
    pushChunk: async () => new Uint8Array([7]),
    finish: async () => ({ chunk_count: 1, total_plaintext: 4, total_ciphertext: 32, chunk_size_bytes: 4 }),
    dispose: async () => {},
  }
}

let lastPin = 0
await mockModuleScoped('../src/lib/crypto', import.meta.dir, {
  deriveFileKey: async () => new Uint8Array(32),
  ...versionSealMocks((id) => coreBackedEncryptor(id as string), () => lastPin),
  planChunks: async () => ({ chunk_size_bytes: 4, chunk_count: 1 }),
  startEncryptedStream: async (_mk: Uint8Array, fileId: string) => withCommitment(coreBackedEncryptor(fileId)),
  startEncryptedStreamWithChunkSize: async (_mk: Uint8Array, fileId: string) => withCommitment(coreBackedEncryptor(fileId)),
  encryptFilename: async (_key: Uint8Array, plaintext: string) => ({
    nonce: new Uint8Array([1]),
    ciphertext: new TextEncoder().encode(plaintext),
  }),
  serializeEncryptedBlob: (nonce: Uint8Array, ciphertext: Uint8Array) =>
    JSON.stringify({ nonce: Array.from(nonce), ciphertext: Array.from(ciphertext) }),
  readFileMetadata: async (fileKey: Uint8Array, nameEncrypted: string) => {
    const meta = await ops.readFileMetadata(fileKey, nameEncrypted)
    lastPin = meta.pin as number
    return meta
  },
})
await mockModuleScoped('../src/lib/owned-item', import.meta.dir, {
  // A resumed create has no stored tag: it restarts under an id minted here (the suite's own id again).
  ownedItem: { resume: async () => {}, mint: async () => ({ idText: V2_FILE_ID, tag: new Uint8Array(1) }) },
})
await mockModuleScoped('../src/lib/net-retry', import.meta.dir, {
  withNetworkRetry: <T>(fn: () => Promise<T>) => fn(),
})
await mockModuleScoped('../src/lib/api', import.meta.dir, {
  // A resumed replace reads its row as it is now (the suite's v2 name).
  getFile: async (id: string) => ({ id, name_encrypted: V2_NAME, is_folder: false, is_trashed: false }),
  initUpload: async (metadata: { file_id: string }) => {
    cap.inits.push(metadata.file_id)
    const answer = initAnswers.length > 1 ? initAnswers.shift()! : initAnswers[0]
    const init = answer(metadata.file_id) as { file_id: string; upload_session_id: string }
    cap.events.push(`init:${metadata.file_id}->${init.file_id}`)
    // L13: the real initUpload (api.ts) checks the answer against the id it
    // proposed; this mock answers like the server and checks like the primitive.
    assertEchoedItemId(metadata.file_id, init.file_id)
    return init
  },
  uploadChunk: async (fileId: string, index: number, _data: Uint8Array, session?: string | null) => {
    const fail = putFailures.shift()
    if (fail) fail()
    cap.puts.push({ fileId, session })
    cap.events.push(`put:${fileId}:${session}`)
    return { index, size: 1 }
  },
  completeUpload: async (fileId: string) => ({
    id: fileId, name_encrypted: '', mime_type: null, size_bytes: 4, chunk_count: 1,
    is_folder: false, is_uploading: false, created_at: '2026-10-18T00:00:00Z', updated_at: '2026-10-18T00:00:00Z',
  }),
  getUploadStatus: async () => ({ uploaded_chunks: [] }),
  updateFile: async (fileId: string) => ({ id: fileId }),
  abandonUpload: async (fileId: string) => {
    cap.abandons.push(fileId)
    cap.events.push(`abandon:${fileId}`)
    return { outcome: 'reverted_to_previous_version' }
  },
})
await mockModuleScoped('../src/lib/upload-resume', import.meta.dir, {
  computeFingerprint: async () => 'fp',
  findByFingerprint: async () => stored,
  saveUploadState: async (state: UploadState) => {
    cap.saved.push({ ...state })
  },
  removeUploadState: async () => {},
})

const { encryptedUpload } = await import('../src/lib/encrypted-upload')

beforeEach(() => {
  for (const k of Object.keys(cap) as Array<keyof typeof cap>) cap[k].length = 0
  stored = null
  initAnswers = [(id) => v2Init(id, 'fresh-session')]
  putFailures = []
})

const interrupted = (): never => {
  throw Object.assign(new TypeError('Failed to fetch'), { status: 0 })
}
const swept = (): never => {
  throw Object.assign(new Error('upload session not found'), { status: 404 })
}

function file(): File {
  return new File([new Uint8Array([1, 2, 3, 4])], 'report.bin')
}

async function upload(
  fileId: string,
  fileKey: Uint8Array,
  options?: { replaceOf?: { nameEncrypted: string } },
  resumeFileId?: string,
) {
  return encryptedUpload(
    file(), fileId, fileKey, MK, undefined, undefined, resumeFileId, undefined, undefined, options,
  )
}

/** Every record saved under `id`. */
const savedFor = (id: string) => cap.saved.filter((s) => s.fileId === id)

describe('L13: a replace answered with another file id aborts before anything is written under it', () => {
  test('a replace init answering a different id aborts: no pin, no chunk, no record, no write', async () => {
    initAnswers = [(_requested) => v2Init(NEW_ID, 'new-session')]
    const err = await upload(V2_FILE_ID, V2_KEY, { replaceOf: { nameEncrypted: V2_NAME } }).then(
      () => null,
      (e: unknown) => e,
    )
    expect(err).toBeInstanceOf(ServerChangedItemIdError)
    expect((err as ServerChangedItemIdError).code).toBe('server_changed_item_id')
    expect((err as Error).message).toBe(SERVER_CHANGED_ITEM_ID_MESSAGE)

    // Nothing was sealed, pinned or written under the echoed id.
    expect(cap.events.filter((e) => e.startsWith('put:'))).toEqual([])
    expect(cap.puts).toEqual([])
    expect(cap.saved).toEqual([])
  })

  test('a swept session re-inited under another id aborts instead of writing the new file', async () => {
    initAnswers = [
      (requested) => v2Init(requested, 'first-session'),
      (_requested) => v2Init(NEW_ID, 'reinit-session'),
    ]
    putFailures = [swept]
    await expect(upload(V2_FILE_ID, V2_KEY, { replaceOf: { nameEncrypted: V2_NAME } })).rejects.toBeInstanceOf(
      ServerChangedItemIdError,
    )

    expect(cap.inits).toEqual([V2_FILE_ID, V2_FILE_ID])
    expect(cap.puts).toEqual([])
    // Records under the client's own id from the first attempt are fine; the
    // answered id gets nothing.
    expect(savedFor(NEW_ID)).toEqual([])
    // Each init seals a fresh encryptor first (frame 0, commitment): two, both the replaced file's own pin and id.
    expect(cap.events.filter((e) => e.startsWith('pin:'))).toEqual([`pin:2@${V2_FILE_ID}`, `pin:2@${V2_FILE_ID}`])
  })

  test('a resume-rule restart re-inited under another id aborts instead of writing the new file', async () => {
    stored = {
      fingerprint: 'fp', fileId: V2_FILE_ID, fileName: 'report.bin', fileSize: 4, totalChunks: 1,
      upload_session_id: 'old-session', object_version_id: 'ov-old', chunk_size_bytes: 4, chunk_count: 1,
      region: 'Europe', parentId: null, createdAt: 1,
      replace_pin: 2, replace_pin_file_id: V2_FILE_ID,
      selfMinted: true,
    } as UploadState
    initAnswers = [(_requested) => v2Init(NEW_ID, 'restart-session')]
    await expect(upload(V2_FILE_ID, V2_KEY, undefined, V2_FILE_ID)).rejects.toBeInstanceOf(ServerChangedItemIdError)

    expect(cap.events).toContain('policy(none)=restart')
    expect(cap.abandons).toEqual([])
    expect(cap.events.filter((e) => e.startsWith('pin:'))).toEqual([`pin:2@${V2_FILE_ID}`, `pin:2@${V2_FILE_ID}`])
    expect(cap.puts).toEqual([])
    expect(cap.saved).toEqual([])
  })
})

describe('resume never applies a pin recorded for a different file id', () => {
  const recordFor = (over: Partial<UploadState>): UploadState => ({
    fingerprint: 'fp', fileId: NEW_ID, fileName: 'report.bin', fileSize: 4, totalChunks: 1,
    upload_session_id: 'new-session', object_version_id: 'ov-new', chunk_size_bytes: 4, chunk_count: 1,
    region: 'Europe', parentId: null, createdAt: 1, chunk_format: 1,
    // L13 (SF-0001): a record THIS client wrote (marked), so these tests are
    // about core's resume rule; an unmarked record restarts (l13-r2.test.ts E3).
    selfMinted: true,
    ...over,
  })

  test('a record whose pin names another file (written before this fix) is resumed without the pin', async () => {
    stored = recordFor({ replace_pin: 2, replace_pin_file_id: V2_FILE_ID } as Partial<UploadState>)
    await upload(NEW_ID, NEW_KEY, undefined, NEW_ID)
    expect(cap.events.filter((e) => e.startsWith('pin:'))).toEqual([])
    // Core 57e8116 writes only v2, so a recorded v1 session restarts (it continued before); the pin is still not applied.
    expect(cap.events).toContain('policy(1)=restart')
    expect(cap.puts.map((p) => p.session)).not.toContain('new-session')
  })

  test('a record with a pin but no owning file id (unknown origin) is resumed without the pin', async () => {
    stored = recordFor({ replace_pin: 2 })
    await upload(NEW_ID, NEW_KEY, undefined, NEW_ID)
    expect(cap.events.filter((e) => e.startsWith('pin:'))).toEqual([])
    expect(cap.events).toContain('policy(1)=restart')
  })

  test('a record whose pin names its own file still resumes with that pin (a resumed replace)', async () => {
    stored = recordFor({ fileId: V2_FILE_ID, chunk_format: 2, replace_pin: 2, replace_pin_file_id: V2_FILE_ID } as Partial<UploadState>)
    await upload(V2_FILE_ID, V2_KEY, undefined, V2_FILE_ID)
    expect(cap.events.filter((e) => e.startsWith('pin:')).every((e) => e === `pin:2@${V2_FILE_ID}`)).toBe(true)
    expect(cap.events.filter((e) => e.startsWith('pin:')).length).toBeGreaterThan(0)
  })
})
