/**
 * Client version commitment, web upload and replace (CLI 0.17.5 order).
 * A replace seals the encryptor's frame 0 first, takes versionCommitment(previous), seals the name
 * with sealVersionName, and sends the same sealed name at init and at complete. A new file does the
 * same with sealNewItemVersionName and counter 1. An unreadable current name makes no init, and the
 * v1 fallback of initUpload posts nothing for a protected file.
 */
import { beforeEach, describe, expect, test } from 'bun:test'
import { mockModuleScoped } from './helpers/scoped-module-mock'

class VersionUnreadableError extends Error {
  constructor() {
    super('unreadable')
    this.name = 'VersionUnreadableError'
  }
}

const cap = {
  events: [] as string[],
  inits: [] as Array<Record<string, unknown>>,
  completes: [] as Array<{ fileId: string; commit: unknown }>,
  seals: [] as Array<Record<string, unknown>>,
  previous: [] as Array<number | null>,
}
let currentCommitment: { pin: number; versionId: string; versionCounter: number } | null = null
let unreadable = false
const VERSION_ID = 'ab'.repeat(12)

function encryptor() {
  return {
    applyRecordedPin: async () => 2,
    format: async () => 2,
    resumePolicy: async () => 'restart' as const,
    versionCommitment: async (previous: number | null) => {
      cap.events.push('commitment')
      cap.previous.push(previous)
      return { versionId: VERSION_ID, versionCounter: (previous ?? 0) + 1 }
    },
    pushChunk: async () => {
      cap.events.push('push')
      return new Uint8Array([7])
    },
    finish: async () => ({ chunk_count: 1, total_plaintext: 4, total_ciphertext: 32, chunk_size_bytes: 4 }),
    dispose: async () => {},
  }
}

await mockModuleScoped('../src/lib/crypto', import.meta.dir, {
  planChunks: async () => ({ chunk_size_bytes: 4, chunk_count: 1 }),
  VersionUnreadableError,
  readFileMetadata: async () => ({ pin: 2 }),
  resolveWriteTarget: async () => {
    cap.events.push('resolve')
    if (unreadable) throw new VersionUnreadableError()
    return { handle: 9, itemId: 'row', pin: 2, versionId: null, versionCounter: null, name: 'a', mime: null }
  },
  releaseWriteTarget: async () => {
    cap.events.push('release')
  },
  readVersionCommitment: async () => {
    if (unreadable) throw new VersionUnreadableError()
    return currentCommitment
  },
  createTargetEncryptor: async () => encryptor(),
  startEncryptedStreamForNewItem: async () => encryptor(),
  startEncryptedStream: async () => encryptor(),
  startEncryptedStreamWithChunkSize: async () => encryptor(),
  sealVersionName: async (_id: string, current: string, name: string, _m: unknown, versionId: string, counter: number) => {
    cap.seals.push({ kind: 'replace', current, name, versionId, counter })
    return 'sealed-replace'
  },
  sealNewItemVersionName: async (_mk: unknown, _id: unknown, name: string, _m: unknown, _pin: number, versionId: string, counter: number) => {
    cap.seals.push({ kind: 'new', name, versionId, counter })
    return 'sealed-new'
  },
  encryptFilename: async () => ({ nonce: new Uint8Array([1]), ciphertext: new Uint8Array([2]) }),
  serializeEncryptedBlob: () => 'plain-legacy-name',
})
await mockModuleScoped('../src/lib/net-retry', import.meta.dir, {
  withNetworkRetry: <T,>(fn: () => Promise<T>) => fn(),
})
await mockModuleScoped('../src/lib/owned-item', import.meta.dir, {
  ownedItem: { resume: async () => {}, mint: async () => ({ idText: 'new', tag: new Uint8Array(1) }) },
})
await mockModuleScoped('../src/lib/api', import.meta.dir, {
  initUpload: async (metadata: Record<string, unknown>) => {
    cap.events.push('init')
    cap.inits.push(metadata)
    return {
      protocol: 'v2', file_id: metadata.file_id, tenant_id: 't', object_version_id: 'ov', upload_session_id: 'us',
      chunk_size_bytes: 4, chunk_count: 1, storage_format_version: 2, storage_pool_id: 'p', region: 'Europe',
    }
  },
  uploadChunk: async (_f: string, index: number) => ({ index, size: 1 }),
  completeUpload: async (fileId: string, _s: unknown, commit: unknown) => {
    cap.events.push('complete')
    cap.completes.push({ fileId, commit })
    return {
      id: fileId, name_encrypted: '', mime_type: null, size_bytes: 4, chunk_count: 1, is_folder: false,
      is_uploading: false, created_at: '2026-12-19T00:00:00Z', updated_at: '2026-12-19T00:00:00Z',
    }
  },
  getUploadStatus: async () => ({ uploaded_chunks: [] }),
  abandonUpload: async () => ({}),
})
await mockModuleScoped('../src/lib/upload-resume', import.meta.dir, {
  computeFingerprint: async () => 'fp',
  findByFingerprint: async () => null,
  saveUploadState: async () => {},
  removeUploadState: async () => {},
})

const { encryptedUpload } = await import('../src/lib/encrypted-upload')

beforeEach(() => {
  for (const k of Object.keys(cap) as Array<keyof typeof cap>) cap[k].length = 0
  currentCommitment = null
  unreadable = false
})

const file = () => new File([new Uint8Array([1, 2, 3, 4])], 'report.txt', { type: 'text/plain' })
const key = new Uint8Array(32)

describe('web upload version commitment', () => {
  test('a replace: frame 0 before init, counter = previous + 1, same sealed name at init and complete', async () => {
    currentCommitment = { pin: 2, versionId: 'cd'.repeat(12), versionCounter: 4 }
    await encryptedUpload(file(), 'row', key, key, undefined, undefined, undefined, undefined, undefined, {
      replaceOf: { nameEncrypted: 'old-name' },
    })
    expect(cap.previous).toEqual([4])
    expect(cap.seals).toEqual([{ kind: 'replace', current: 'old-name', name: 'report.txt', versionId: VERSION_ID, counter: 5 }])
    expect(cap.events.indexOf('push')).toBeLessThan(cap.events.indexOf('init'))
    expect(cap.events.indexOf('commitment')).toBeLessThan(cap.events.indexOf('init'))
    expect(cap.inits[0].version_metadata_encrypted).toBe('sealed-replace')
    expect(cap.inits[0].name_encrypted).toBe('sealed-replace')
    expect(cap.completes[0].commit).toBe('sealed-replace')
    expect(cap.events).toContain('release')
  })

  test('a replace of an unprotected current version starts at counter 1', async () => {
    await encryptedUpload(file(), 'row', key, key, undefined, undefined, undefined, undefined, undefined, {
      replaceOf: { nameEncrypted: 'old-name' },
    })
    expect(cap.previous).toEqual([null])
    expect(cap.seals[0].counter).toBe(1)
  })

  test('a new file seals with sealNewItemVersionName at counter 1', async () => {
    await encryptedUpload(file(), 'new', key, key, undefined, undefined, undefined, undefined, undefined, {
      newItemId: { idText: 'new', tag: new Uint8Array(1) },
    })
    expect(cap.previous).toEqual([null])
    expect(cap.seals).toEqual([{ kind: 'new', name: 'report.txt', versionId: VERSION_ID, counter: 1 }])
    expect(cap.inits[0].version_metadata_encrypted).toBe('sealed-new')
    expect(cap.completes[0].commit).toBe('sealed-new')
  })

  test('an unreadable current name makes no init', async () => {
    unreadable = true
    await expect(
      encryptedUpload(file(), 'row', key, key, undefined, undefined, undefined, undefined, undefined, {
        replaceOf: { nameEncrypted: 'old-name' },
      }),
    ).rejects.toThrow('unreadable')
    expect(cap.inits.length).toBe(0)
    expect(cap.completes.length).toBe(0)
  })
})

describe('initUpload v1 fallback', () => {
  test('posts nothing for a protected file', async () => {
    const urls: string[] = []
    const realFetch = globalThis.fetch
    globalThis.fetch = (async (url: string) => {
      urls.push(String(url))
      return new Response(JSON.stringify({ error: 'not_found' }), { status: 404, headers: { 'content-type': 'application/json' } })
    }) as unknown as typeof fetch
    try {
      const { initUpload } = await import('../src/lib/api-files.ts?fresh' as string)
      await expect(
        initUpload({
          file_id: 'row', name_encrypted: 'sealed', version_metadata_encrypted: 'sealed', size_bytes: 4, chunk_count: 1,
        }),
      ).rejects.toThrow()
      expect(urls.some((u) => u.includes('/files/upload/init'))).toBe(false)
    } finally {
      globalThis.fetch = realFetch
    }
  })
})
