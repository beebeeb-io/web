/**
 * Client version commitment, web upload and replace (CLI 0.17.5 order).
 * A replace seals the encryptor's frame 0 first, takes versionCommitment(previous), seals the name
 * with sealVersionName, and sends the same sealed name at init and at complete. A new file does the
 * same with sealNewItemVersionName and counter 1. An unreadable current name makes no init, and the
 * v1 fallback of initUpload posts nothing for a protected file.
 */
import { beforeEach, describe, expect, test } from 'bun:test'
import { mockModuleScoped } from './helpers/scoped-module-mock'

import { ApiError } from '@beebeeb/shared'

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
  resolves: [] as Array<Record<string, unknown>>,
  ownerWraps: [] as unknown[],
  /** Per step, whether it declared the write into somebody else's folder. */
  declared: [] as Array<[string, unknown]>,
}
let currentCommitment: { pin: number; versionId: string; versionCounter: number } | null = null
let unreadable = false
let storedRecord: Record<string, unknown> | null = null
let initFailures: Error[] = []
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
  deriveFileKey: async () => new Uint8Array(32),
  VersionUnreadableError,
  readFileMetadata: async () => ({ pin: 2 }),
  resolveWriteTarget: async (args: Record<string, unknown>) => {
    cap.events.push('resolve')
    cap.resolves.push({ itemId: args.itemId, sharedFolderId: args.sharedFolderId, hasWrap: !!args.folderWrap, name: args.nameEncrypted })
    cap.ownerWraps.push(args.ownerWrap ?? null)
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
  wrapFolderChild: async () => new Uint8Array([4, 2]),
  wrapOwnerFileKey: async () => new Uint8Array([8, 8]),
  createTargetEncryptor: async () => encryptor(),
  startEncryptedStreamForNewItem: async () => encryptor(),
  startEncryptedStream: async () => encryptor(),
  startEncryptedStreamWithChunkSize: async () => encryptor(),
  sealVersionName: async (_id: string, current: string, name: string, _m: unknown, versionId: string, counter: number) => {
    cap.seals.push({ kind: 'replace', current, name, versionId, counter })
    return 'sealed-replace'
  },
  sealNewItemVersionName: async (_mk: unknown, id: { idText: string }, name: string, _m: unknown, _pin: number, versionId: string, counter: number) => {
    // Core (encrypt.rs new_item_name_key): only an owner id is sealed this way.
    if (id.idText.startsWith('F-')) throw new Error('a new foreign item is sealed after adoption, through its write target')
    cap.seals.push({ kind: 'new', name, versionId, counter })
    return 'sealed-new'
  },
  encryptFilename: async () => ({ nonce: new Uint8Array([1]), ciphertext: new Uint8Array([2]) }),
  serializeEncryptedBlob: () => 'plain-legacy-name',
})
await mockModuleScoped('../src/lib/folder-share-crypto', import.meta.dir, {
  sealFolderChild: async () => 'child-wrap',
  folderKeyId: async () => 'kid',
  wireWrapFormat: () => 'l7',
})
await mockModuleScoped('../src/lib/net-retry', import.meta.dir, {
  withNetworkRetry: <T,>(fn: () => Promise<T>) => fn(),
})
await mockModuleScoped('../src/lib/owned-item', import.meta.dir, {
  ownedItem: { resume: async () => {}, isForeign: async (id: string) => id.startsWith('F-'), mint: async (_mk: unknown, idClass: string) => ({ idText: idClass === 'foreign' ? 'F-new' : 'new', tag: new Uint8Array(1) }) },
})
await mockModuleScoped('../src/lib/api', import.meta.dir, {
  initUpload: async (metadata: Record<string, unknown>, _signal: unknown, sharedWrite: unknown) => {
    cap.events.push('init')
    cap.declared.push(['init', sharedWrite])
    cap.inits.push(metadata)
    const failure = initFailures.shift()
    if (failure) throw failure
    return {
      protocol: 'v2', file_id: metadata.file_id, tenant_id: 't', object_version_id: 'ov', upload_session_id: 'us',
      chunk_size_bytes: 4, chunk_count: 1, storage_format_version: 2, storage_pool_id: 'p', region: 'Europe',
    }
  },
  uploadChunk: async (_f: string, index: number, _d: unknown, _s: unknown, _signal: unknown, sharedWrite: unknown) => {
    cap.declared.push(['chunk', sharedWrite])
    return { index, size: 1 }
  },
  completeUpload: async (fileId: string, _s: unknown, commit: unknown, sharedWrite: unknown) => {
    cap.events.push('complete')
    cap.declared.push(['complete', sharedWrite])
    cap.completes.push({ fileId, commit })
    return {
      id: fileId, name_encrypted: '', mime_type: null, size_bytes: 4, chunk_count: 1, is_folder: false,
      is_uploading: false, created_at: '2026-12-19T00:00:00Z', updated_at: '2026-12-19T00:00:00Z',
    }
  },
  addFolderKeys: async () => ({}),
  getUploadStatus: async () => ({ uploaded_chunks: [] }),
  // The session proposed by the refused start was never opened.
  uploadSessionIsOpen: async () => false,
  abandonUpload: async () => {
    cap.events.push('abandon')
    return {}
  },
  getFile: async (id: string) => ({ id, name_encrypted: 'row-name', is_folder: false, is_trashed: false }),
})
await mockModuleScoped('../src/lib/upload-resume', import.meta.dir, {
  computeFingerprint: async () => 'fp',
  findByFingerprint: async () => storedRecord,
  saveUploadState: async () => {},
  removeUploadState: async () => {},
})

const { encryptedUpload } = await import('../src/lib/encrypted-upload')

beforeEach(() => {
  for (const k of Object.keys(cap) as Array<keyof typeof cap>) cap[k].length = 0
  currentCommitment = null
  unreadable = false
  storedRecord = null
  initFailures = []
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

  // rc-fix D: a member's new file in a shared folder has a foreign (F) id. Core cannot seal its name with a
  // commitment before adoption, so it goes out the way web main sent it: a plain sealed name, no version metadata.
  test('a member\'s new file (foreign id) uploads with the plain name and no commitment', async () => {
    await encryptedUpload(file(), 'F-member', key, key, 'folder', undefined, undefined, undefined, undefined, {
      newItemId: { idText: 'F-member', tag: new Uint8Array(1) },
    })
    expect(cap.seals).toEqual([])
    expect(cap.previous).toEqual([])
    expect(cap.inits).toHaveLength(1)
    expect(cap.inits[0].name_encrypted).toBe('plain-legacy-name')
    expect(cap.inits[0].version_metadata_encrypted).toBeUndefined()
    expect(cap.completes[0].commit).toBeUndefined()
  })

  // The same member in an L7 custody folder: core seals the first name through a write target opened by
  // the member's own child wrap (folder_wrap origin), so the owner can open the content (v2 frames need it).
  test('a member\'s new file in an L7 shared folder seals its name through the child wrap target', async () => {
    const ctx = { folderKey: key, format: 'l7' as const, sharedFolderId: 'folder', inviteId: 'inv' }
    await encryptedUpload(file(), 'F-member', key, key, 'folder', undefined, undefined, ctx, undefined, {
      newItemId: { idText: 'F-member', tag: new Uint8Array(1) },
    })
    expect(cap.resolves).toEqual([{ itemId: 'F-member', sharedFolderId: 'folder', hasWrap: true, name: 'plain-legacy-name' }])
    expect(cap.seals).toEqual([{ kind: 'replace', current: 'plain-legacy-name', name: 'report.txt', versionId: VERSION_ID, counter: 1 }])
    expect(cap.previous).toEqual([null])
    expect(cap.inits[0].version_metadata_encrypted).toBe('sealed-replace')
    expect(cap.completes[0].commit).toBe('sealed-replace')
    expect(cap.events).toContain('release')
    expect(cap.declared).toEqual([['init', true], ['chunk', true], ['complete', true]])
  })

  test('only a new id of the foreign kind, sealed for the shared folder, declares the shared write', async () => {
    const ctx = { folderKey: key, format: 'l7' as const, sharedFolderId: 'folder', inviteId: 'inv' }
    await encryptedUpload(file(), 'new', key, key, 'folder', undefined, undefined, ctx, undefined, {
      newItemId: { idText: 'new', tag: new Uint8Array(1) },
    })
    await encryptedUpload(file(), 'F-member', key, key, 'folder', undefined, undefined, undefined, undefined, {
      newItemId: { idText: 'F-member', tag: new Uint8Array(1) },
    })
    expect(cap.declared).toHaveLength(6)
    expect(cap.declared.every(([, sharedWrite]) => sharedWrite === false)).toBe(true)
  })

  test("saving a guest's file hands core the key it opened with; an own file needs none", async () => {
    for (const id of ['F-guest', 'row']) {
      await encryptedUpload(file(), id, key, key, undefined, undefined, undefined, undefined, undefined, {
        replaceOf: { nameEncrypted: 'old-name' },
      })
    }
    expect(cap.ownerWraps).toEqual([new Uint8Array([8, 8]), null])
    expect(cap.completes.map((c) => c.commit)).toEqual(['sealed-replace', 'sealed-replace'])
    expect(cap.declared.every(([, sharedWrite]) => sharedWrite === false)).toBe(true)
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

const record = (extra: Record<string, unknown>) => ({
  fingerprint: 'fp', fileId: 'row', fileName: 'report.txt', fileSize: 4, totalChunks: 1, upload_session_id: 'old-session',
  object_version_id: 'ov0', chunk_size_bytes: 4, chunk_count: 1, chunk_format: 2, selfMinted: true, parentId: null,
  createdAt: 1, ...extra,
})

describe('a paused upload resumed by the user', () => {
  test('a paused replace restarts as a version carrying the commitment, never a bare init', async () => {
    currentCommitment = { pin: 2, versionId: 'cd'.repeat(12), versionCounter: 1 }
    storedRecord = record({ replace_pin: 2, replace_pin_file_id: 'row' })
    await encryptedUpload(file(), 'row', key, key, undefined, undefined, 'row')
    expect(cap.inits.length).toBe(1)
    expect(cap.inits[0].version_metadata_encrypted).toBe('sealed-replace')
    expect(cap.seals).toEqual([{ kind: 'replace', current: 'row-name', name: 'report.txt', versionId: VERSION_ID, counter: 2 }])
    expect(cap.completes[0].commit).toBe('sealed-replace')
  })

  test('a 409 that proves the open session is ours (or stale): abandon it, init again with the commitment', async () => {
    storedRecord = record({ replace_pin: 2, replace_pin_file_id: 'row' })
    initFailures = [new ApiError('upload is already in progress for this file', 409, undefined, { upload_session_id: 'old-session' })]
    await encryptedUpload(file(), 'row', key, key, undefined, undefined, 'row')
    expect(cap.events.filter((e) => e === 'init' || e === 'abandon')).toEqual(['init', 'abandon', 'init'])
    expect(cap.inits.every((i) => i.version_metadata_encrypted === 'sealed-replace')).toBe(true)
  })

  test('a paused create (no stored tag) restarts under a fresh minted id and seals its name', async () => {
    storedRecord = record({})
    await encryptedUpload(file(), 'row', key, key, undefined, undefined, 'row')
    expect(cap.inits[0].file_id).toBe('new')
    expect(cap.inits[0].version_metadata_encrypted).toBe('sealed-new')
    expect(cap.seals).toEqual([{ kind: 'new', name: 'report.txt', versionId: VERSION_ID, counter: 1 }])
  })

  test("a paused create in somebody else's folder restarts under a fresh foreign id and declares every step", async () => {
    storedRecord = record({})
    const ctx = { folderKey: key, format: 'l7' as const, sharedFolderId: 'folder', inviteId: 'inv' }
    await encryptedUpload(file(), 'row', key, key, 'folder', undefined, 'row', ctx)
    expect(cap.inits[0].file_id).toBe('F-new')
    expect(cap.declared).toEqual([['init', true], ['chunk', true], ['complete', true]])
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
