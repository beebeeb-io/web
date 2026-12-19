/**
 * A resume by resumeFileId with no stored session whose status check fails must not fall back to the
 * bare-id writer (v2 frames, plain name, no version commitment: core refuses to read that file).
 */
import { beforeEach, describe, expect, test } from 'bun:test'
import type * as Wasm from 'beebeeb-wasm'
import { mockModuleScoped } from './helpers/scoped-module-mock'
import { hexToBytes, loadVectors, loadWasm } from './helpers/wasm-crypto-mirror'
import { createContentOps } from '../src/lib/content-crypto'
import type { UploadState } from '../src/lib/upload-resume'
import { versionSealMocks, withCommitment } from './helpers/version-seal-mocks'

const wasm = loadWasm()
const ops = createContentOps(wasm)
const V = loadVectors()
const V2_KEY = hexToBytes(V.metadata_v2_name.file_key_hex)
const V2_FILE_ID = V.metadata_v2_name.file_id as string
const V2_NAME = V.metadata_v2_name.name_encrypted as string

const MK = new Uint8Array(32).fill(5)

const cap = {
  events: [] as string[],
  puts: [] as Array<{ index: number; session: string | null | undefined }>,
  inits: [] as string[],
  abandons: [] as string[],
  saved: [] as UploadState[],
  removed: [] as string[],
}
let stored: UploadState | null = null
let initAnswer: (fileId: string) => object = (fileId) => v2Init(fileId, 'fresh-session')

function v2Init(fileId: string, session: string) {
  return {
    protocol: 'v2', file_id: fileId, tenant_id: 't', object_version_id: `ov-${session}`,
    upload_session_id: session, chunk_size_bytes: 4, chunk_count: 1,
    storage_format_version: 2, storage_pool_id: 'p', region: 'Europe',
  }
}

/** The worker-side encryptor's surface, with core deciding format and resume policy. */
function coreBackedEncryptor() {
  let real: Wasm.WasmChunkEncryptor = wasm.WasmChunkEncryptor.withChunkSize(MK, 'resume-rule', 4n, 4n)
  return {
    applyRecordedPin: async (pin: 0 | 2) => {
      cap.events.push(`pin:${pin}`)
      real = real.withRecordedPin(pin)
      return real.format
    },
    format: async () => real.format,
    resumePolicy: async (storedFormat: number | undefined) => {
      const answer = real.resumePolicy(storedFormat ?? null) as 'continue' | 'restart'
      cap.events.push(`policy(${storedFormat ?? 'none'})=${answer}`)
      return answer
    },
    pushChunk: async () => {
      cap.events.push('push')
      return new Uint8Array([7])
    },
    finish: async () => {
      cap.events.push('finish')
      return { chunk_count: 1, total_plaintext: 4, total_ciphertext: 32, chunk_size_bytes: 4 }
    },
    dispose: async () => {
      cap.events.push('dispose')
    },
  }
}

let lastPin = 0
await mockModuleScoped('../src/lib/crypto', import.meta.dir, {
  deriveFileKey: async () => new Uint8Array(32),
  ...versionSealMocks((id) => coreBackedEncryptor(), () => lastPin),
  planChunks: async () => ({ chunk_size_bytes: 4, chunk_count: 1 }),
  startEncryptedStream: async () => { cap.events.push('bare'); return withCommitment(coreBackedEncryptor()) },
  startEncryptedStreamWithChunkSize: async () => { cap.events.push('bare'); return withCommitment(coreBackedEncryptor()) },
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
  ownedItem: { resume: async () => {}, mint: async () => ({ idText: stored?.fileId ?? V2_FILE_ID, tag: new Uint8Array(1) }) },
})
await mockModuleScoped('../src/lib/net-retry', import.meta.dir, {
  withNetworkRetry: <T>(fn: () => Promise<T>) => fn(),
})
await mockModuleScoped('../src/lib/api', import.meta.dir, {
  // A resumed replace reads its row as it is now (the suite's v2 name).
  getFile: async (id: string) => ({ id, name_encrypted: V2_NAME, is_folder: false, is_trashed: false }),
  initUpload: async (metadata: { file_id: string }) => {
    cap.inits.push(metadata.file_id)
    cap.events.push('init')
    return initAnswer(metadata.file_id)
  },
  uploadChunk: async (_fileId: string, index: number, _data: Uint8Array, session?: string | null) => {
    cap.puts.push({ index, session })
    cap.events.push(`put:${session}`)
    return { index, size: 1 }
  },
  completeUpload: async (fileId: string) => ({
    id: fileId, name_encrypted: '', mime_type: null, size_bytes: 4, chunk_count: 1,
    is_folder: false, is_uploading: false, created_at: '2026-10-18T00:00:00Z', updated_at: '2026-10-18T00:00:00Z',
  }),
  getUploadStatus: async () => { throw new Error('gone') },
  updateFile: async (fileId: string) => ({ id: fileId }),
  abandonUpload: async (fileId: string) => {
    cap.abandons.push(fileId)
    cap.events.push('abandon')
    return { outcome: 'reverted_to_previous_version' }
  },
})
await mockModuleScoped('../src/lib/upload-resume', import.meta.dir, {
  computeFingerprint: async () => 'fp',
  findByFingerprint: async () => stored,
  saveUploadState: async (state: UploadState) => {
    cap.saved.push({ ...state })
  },
  removeUploadState: async (fileId: string) => {
    cap.removed.push(fileId)
  },
})

const { encryptedUpload } = await import('../src/lib/encrypted-upload')

beforeEach(() => {
  for (const k of Object.keys(cap) as Array<keyof typeof cap>) cap[k].length = 0
  stored = null
  initAnswer = (fileId) => v2Init(fileId, 'fresh-session')
})

function file(): File {
  return new File([new Uint8Array([1, 2, 3, 4])], 'report.bin')
}

function record(over: Partial<UploadState>): UploadState {
  return {
    fingerprint: 'fp', fileId: V2_FILE_ID, fileName: 'report.bin', fileSize: 4, totalChunks: 1,
    upload_session_id: 'old-session', object_version_id: 'ov-old', chunk_size_bytes: 4, chunk_count: 1,
    region: 'Europe', parentId: null, createdAt: 1,
    // L13 (SF-0001): a record THIS client wrote (marked), so these tests are
    // about core's resume rule; an unmarked record restarts (l13-r2.test.ts E3).
    selfMinted: true,
    ...over,
  }
}

async function upload(fileId: string, fileKey: Uint8Array, options?: { replaceOf?: { nameEncrypted: string } }, resumeFileId?: string) {
  return encryptedUpload(
    file(), fileId, fileKey, MK, undefined, undefined, resumeFileId, undefined, undefined, options,
  )
}


describe('resume with a failed status check', () => {
  test('never writes with the bare-id encryptor (no version commitment)', async () => {
    const id = '1943feed-0000-4000-8000-0000000000aa'
    stored = record({ fileId: id, upload_session_id: undefined, chunk_format: undefined })
    await upload(id, new Uint8Array(32).fill(9), undefined, id).catch(() => {})
    expect(cap.events).not.toContain('bare')
  })
})
