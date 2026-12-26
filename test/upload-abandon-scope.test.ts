/**
 * The abandon the server offers is file-wide, so a 409 on a resumed upload's init may only abandon when it
 * proves the open session is ours or stale. Another client's live session is never abandoned.
 * A start proposes its own session id, so a 409 after a lost answer can be asked about that id.
 */
import { beforeEach, describe, expect, test } from 'bun:test'
import { ApiError, getAuthStamp, setAuthIdentity } from '@beebeeb/shared'
import { FileChangedElsewhereError, initOverOwnSession, type UploadState } from '../src/lib/upload-resume'
import { mockModuleScoped } from './helpers/scoped-module-mock'

/** The server model: a file holds at most one session; init 409s while a live one is open; abandon is file-wide. */
function server(open: { id: string; expired: boolean } | null, body: 'bare' | 'named' = 'bare') {
  const log: string[] = []
  return {
    log,
    get open() { return open },
    init: async () => {
      log.push('init')
      if (open && !open.expired) {
        throw new ApiError('upload is already in progress for this file', 409, undefined,
          body === 'named' ? { upload_session_id: open.id } : undefined)
      }
      open = { id: 'new', expired: false }
    },
    abandon: async () => { log.push('abandon'); open = null },
  }
}

describe('init over a stored session of ours', () => {
  test("another client's live session is not abandoned: a plain message, its upload survives", async () => {
    const s = server({ id: 'OTHER', expired: false })
    await expect(initOverOwnSession(s.init, s.abandon, 'MINE')).rejects.toBeInstanceOf(FileChangedElsewhereError)
    expect(s.log).toEqual(['init'])
    expect(s.open).toEqual({ id: 'OTHER', expired: false })
  })

  test("a 409 naming another client's session is not abandoned either", async () => {
    const s = server({ id: 'OTHER', expired: false }, 'named')
    await expect(initOverOwnSession(s.init, s.abandon, 'MINE')).rejects.toThrow(/changed somewhere else/)
    expect(s.log).toEqual(['init'])
    expect(s.open?.id).toBe('OTHER')
  })

  test('a 409 naming our own stored session: abandon it, retry succeeds', async () => {
    const s = server({ id: 'MINE', expired: false }, 'named')
    await initOverOwnSession(s.init, s.abandon, 'MINE')
    expect(s.log).toEqual(['init', 'abandon', 'init'])
    expect(s.open?.id).toBe('new')
  })

  test('a 409 saying the lease expired: abandon, retry succeeds', async () => {
    const s = server(null)
    let first = true
    const init = async () => {
      s.log.push('init')
      if (first) { first = false; throw new ApiError('in progress', 409, undefined, { lease_expired: true }) }
    }
    await initOverOwnSession(init, s.abandon, 'MINE')
    expect(s.log).toEqual(['init', 'abandon', 'init'])
  })

  test('a 409 about the replaced version keeps its own reason, nothing abandoned', async () => {
    const s = server(null)
    const stale = async () => { throw new ApiError('stale base version for replacement upload', 409) }
    await expect(initOverOwnSession(stale, s.abandon, 'MINE')).rejects.toThrow('stale base version')
    expect(s.log).toEqual([])
  })

  test('a non-409 error passes through untouched', async () => {
    const s = server(null)
    const boom = async () => { throw new ApiError('nope', 500) }
    await expect(initOverOwnSession(boom, s.abandon, 'MINE')).rejects.toThrow('nope')
    expect(s.log).toEqual([])
  })
})

// ─── A start whose answer was lost ──────────────────

const BUSY = 'upload is already in progress for this file'
const log: string[] = []
const proposedIds: string[] = []
let initFailures: Error[] = []
let openSession: (id: string) => boolean | Error = () => false
let completeFailure: Error | null = null
let completes = 0
let removedRecords: string[] = []
let onChunk: () => void = () => {}
let encryptorFailure: Error | null = null
let storedRecord: UploadState | null = null

const encryptor = () => {
  log.push('encryptor')
  return {
    applyRecordedPin: async () => 2,
    format: async () => 2,
    resumePolicy: async () => 'restart' as const,
    versionCommitment: async (previous: number | null) => ({ versionId: 'ab'.repeat(12), versionCounter: (previous ?? 0) + 1 }),
    pushChunk: async () => new Uint8Array([7]),
    finish: async () => ({ chunk_count: 1, total_plaintext: 4, total_ciphertext: 32, chunk_size_bytes: 4 }),
    dispose: async () => {},
  }
}

await mockModuleScoped('../src/lib/crypto', import.meta.dir, {
  planChunks: async () => ({ chunk_size_bytes: 4, chunk_count: 1 }),
  deriveFileKey: async () => new Uint8Array(32),
  readFileMetadata: async () => ({ pin: 2 }),
  resolveWriteTarget: async (args: { itemId: string }) =>
    ({ handle: 9, itemId: args.itemId, pin: 2, versionId: null, versionCounter: null, name: 'a', mime: null }),
  releaseWriteTarget: async () => {},
  readVersionCommitment: async () => null,
  wrapFolderChild: async () => new Uint8Array([4, 2]),
  wrapOwnerFileKey: async () => new Uint8Array([8, 8]),
  createTargetEncryptor: async () => {
    if (encryptorFailure) throw encryptorFailure
    return encryptor()
  },
  startEncryptedStreamForNewItem: async () => encryptor(),
  startEncryptedStream: async () => encryptor(),
  startEncryptedStreamWithChunkSize: async () => encryptor(),
  sealVersionName: async () => 'sealed',
  sealNewItemVersionName: async () => 'sealed',
  encryptFilename: async () => ({ nonce: new Uint8Array([1]), ciphertext: new Uint8Array([2]) }),
  serializeEncryptedBlob: () => 'plain-name',
})
await mockModuleScoped('../src/lib/folder-share-crypto', import.meta.dir, {
  sealFolderChild: async () => 'child-wrap',
  folderKeyId: async () => 'kid',
  wireWrapFormat: () => 'l7',
})
await mockModuleScoped('../src/lib/net-retry', import.meta.dir, {
  // One repeat after a network failure, without the wait.
  withNetworkRetry: async <T,>(fn: () => Promise<T>) => {
    try {
      return await fn()
    } catch (err) {
      if (err instanceof ApiError && err.status === 0) return fn()
      throw err
    }
  },
})
await mockModuleScoped('../src/lib/owned-item', import.meta.dir, {
  ownedItem: {
    resume: async () => {},
    isForeign: async (id: string) => id.startsWith('F-'),
    mint: async () => ({ idText: 'new', tag: new Uint8Array(1) }),
  },
})
await mockModuleScoped('../src/lib/api', import.meta.dir, {
  initUpload: async (metadata: { file_id: string; upload_session_id: string }) => {
    log.push('init')
    proposedIds.push(metadata.upload_session_id)
    const failure = initFailures.shift()
    if (failure) throw failure
    return {
      protocol: 'v2', file_id: metadata.file_id, tenant_id: 't', object_version_id: 'ov',
      upload_session_id: metadata.upload_session_id, chunk_size_bytes: 4, chunk_count: 1,
      storage_format_version: 2, storage_pool_id: 'p', region: 'Europe',
    }
  },
  uploadSessionIsOpen: async (id: string) => {
    log.push('ask')
    const answer = openSession(id)
    if (answer instanceof Error) throw answer
    return answer
  },
  abandonUpload: async () => {
    log.push('abandon')
    return {}
  },
  uploadChunk: async (_f: string, index: number) => {
    onChunk()
    return { index, size: 1 }
  },
  completeUpload: async (id: string) => {
    completes += 1
    if (completeFailure) throw completeFailure
    return {
      id, name_encrypted: '', mime_type: null, size_bytes: 4, chunk_count: 1, is_folder: false,
      is_uploading: false, created_at: '2026-12-19T00:00:00Z', updated_at: '2026-12-19T00:00:00Z',
    }
  },
  addFolderKeys: async () => ({}),
  getUploadStatus: async () => ({ uploaded_chunks: [] }),
  getFile: async (id: string) => ({ id, name_encrypted: 'row-name', is_folder: false, is_trashed: false }),
})
await mockModuleScoped('../src/lib/upload-resume', import.meta.dir, {
  computeFingerprint: async () => 'fp',
  findByFingerprint: async () => storedRecord,
  saveUploadState: async () => {},
  removeUploadState: async (id: string) => { removedRecords.push(id) },
})

const { encryptedUpload } = await import('../src/lib/encrypted-upload')

describe('a new version whose start got no answer', () => {
  const key = new Uint8Array(32)
  const lost = () => new ApiError('offline', 0)
  const busy = (details?: Record<string, unknown>) => new ApiError(BUSY, 409, undefined, details)
  let sessions: { sessionId: string; versionId?: string }[]

  beforeEach(() => {
    log.length = 0
    proposedIds.length = 0
    initFailures = []
    openSession = () => false
    completeFailure = null
    completes = 0
    removedRecords = []
    onChunk = () => {}
    encryptorFailure = null
    storedRecord = null
    sessions = []
  })

  const replace = (signal?: AbortSignal, fileId = 'row') =>
    encryptedUpload(new File([new Uint8Array([1, 2, 3, 4])], 'report.txt', { type: 'text/plain' }),
      fileId, key, key, undefined, undefined, undefined, undefined, signal, {
        replaceOf: { nameEncrypted: 'old-name' },
        onSession: (session) => { sessions.push(session) },
      })

  const steps = () => log.filter((step) => step !== 'encryptor')

  test('the session is told before the init, without a version, and again with the ids of the server', async () => {
    await replace()
    expect(sessions).toEqual([{ sessionId: proposedIds[0] }, { sessionId: proposedIds[0], versionId: 'ov' }])
    expect('versionId' in sessions[0]).toBe(false)
  })

  test('a repeat carries the same id; our own open session is ended and the start is made anew', async () => {
    initFailures = [lost(), busy()]
    openSession = (id) => id === proposedIds[0]
    await replace()
    expect(steps()).toEqual(['init', 'init', 'ask', 'abandon', 'init'])
    expect(proposedIds[1]).toBe(proposedIds[0])
    expect(proposedIds[2]).not.toBe(proposedIds[0])
    expect(log.filter((step) => step === 'encryptor')).toHaveLength(2)
  })

  test("another client's live session is never abandoned: a plain message", async () => {
    initFailures = [busy()]
    await expect(replace()).rejects.toBeInstanceOf(FileChangedElsewhereError)
    expect(steps()).toEqual(['init', 'ask'])
  })

  test('no answer about the session is no proof', async () => {
    initFailures = [busy()]
    openSession = () => lost()
    await expect(replace(undefined, 'row-no-answer')).rejects.toBeInstanceOf(FileChangedElsewhereError)
    expect(steps()).toEqual(['init', 'ask'])
  })

  test('a start that never got an answer is asked about at the next upload of that file', async () => {
    initFailures = [lost(), lost()]
    openSession = () => lost()
    await expect(replace(undefined, 'row-lost-start')).rejects.toThrow('offline')
    expect(steps()).toEqual(['init', 'init'])
    const first = proposedIds[0]

    log.length = 0
    initFailures = [busy()]
    openSession = (id) => id === first
    await replace(undefined, 'row-lost-start')
    expect(steps()).toEqual(['init', 'ask', 'ask', 'abandon', 'init'])
  })

  test('an upload that failed while nothing could be asked is asked about at the next one', async () => {
    completeFailure = lost()
    openSession = () => lost()
    await expect(replace(undefined, 'row-lost-end')).rejects.toThrow('offline')
    expect(steps()).toEqual(['init', 'ask'])
    const first = proposedIds[0]

    log.length = 0
    completeFailure = null
    initFailures = [busy()]
    openSession = () => lost()
    await expect(replace(undefined, 'row-lost-end')).rejects.toBeInstanceOf(FileChangedElsewhereError)
    expect(steps()).toEqual(['init', 'ask', 'ask'])

    log.length = 0
    initFailures = [busy()]
    openSession = (id) => id === first
    await replace(undefined, 'row-lost-end')
    expect(steps()).toEqual(['init', 'ask', 'ask', 'abandon', 'init'])
  })

  test('it starts over once, never twice', async () => {
    initFailures = [busy(), busy()]
    openSession = () => true
    await expect(replace()).rejects.toBeInstanceOf(FileChangedElsewhereError)
    expect(steps()).toEqual(['init', 'ask', 'abandon', 'init'])
  })

  test('a 409 that names the open session is passed on as it is', async () => {
    const named = busy({ upload_session_id: 'other' })
    initFailures = [named]
    await expect(replace()).rejects.toBe(named)
    expect(steps()).toEqual(['init', 'ask'])
  })

  test('every other 409 is passed on, and nothing is asked', async () => {
    for (const other of [new ApiError('stale base version for replacement upload', 409), new ApiError('x', 409, 'plan_required')]) {
      log.length = 0
      initFailures = [other]
      await expect(replace()).rejects.toBe(other)
      expect(steps()).toEqual(['init'])
    }
  })

  test('a cancelled upload does not start again', async () => {
    const controller = new AbortController()
    initFailures = [busy()]
    openSession = () => {
      controller.abort()
      return true
    }
    await expect(replace(controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(steps()).toEqual(['init', 'ask'])
  })

  test('an upload that failed at the end is ended only while its session is the open one', async () => {
    completeFailure = new ApiError('server error', 500)
    await expect(replace()).rejects.toThrow('server error')
    expect(steps()).toEqual(['init', 'ask'])

    log.length = 0
    openSession = (id) => id === proposedIds.at(-1)
    await expect(replace()).rejects.toThrow('server error')
    expect(steps()).toEqual(['init', 'ask', 'abandon'])
  })

  test('an upload stops when another account signs in, and its record is kept', async () => {
    const before = getAuthStamp().userId
    const gone = () => new ApiError('not found', 404)
    try {
      for (const answer of [gone(), lost(), null]) {
        log.length = 0
        let chunks = 0
        setAuthIdentity('a')
        onChunk = () => {
          chunks += 1
          setAuthIdentity('b')
          if (answer) throw answer
        }
        await expect(replace(undefined, 'row-account')).rejects.toMatchObject({ name: 'AbortError' })
        expect(chunks).toBe(1)
        expect(steps()).toEqual(['init'])
        expect(completes).toBe(0)
        expect(removedRecords).toEqual([])
      }
    } finally {
      setAuthIdentity(before)
    }
  })

  test('a session taken from a stored record is left alone when this upload fails', async () => {
    storedRecord = {
      fingerprint: 'fp', fileId: 'row', fileName: 'report.txt', fileSize: 4, totalChunks: 1,
      upload_session_id: 'stored-session', object_version_id: 'ov', chunk_size_bytes: 4, chunk_count: 1,
      chunk_format: 2, selfMinted: true, parentId: null, createdAt: Date.now(),
    }
    encryptorFailure = new Error('the file could not be read')
    openSession = () => true
    await expect(replace()).rejects.toThrow('the file could not be read')
    expect(steps()).toEqual([])
  })

  const addToSharedFolder = () =>
    encryptedUpload(new File([new Uint8Array([1, 2, 3, 4])], 'report.txt', { type: 'text/plain' }),
      'F-new', key, key, 'folder', undefined, undefined,
      { folderKey: key, format: 'l7' as const, sharedFolderId: 'folder', inviteId: 'inv' }, undefined,
      { newItemId: { idText: 'F-new', tag: new Uint8Array(1) } })

  test("in somebody else's folder it starts once more and abandons nothing", async () => {
    initFailures = [busy()]
    await addToSharedFolder()
    expect(steps()).toEqual(['init', 'ask', 'init'])
  })

  test("in somebody else's folder a 403 on the start is asked about and started once more", async () => {
    initFailures = [new ApiError('forbidden', 403)]
    await addToSharedFolder()
    expect(steps()).toEqual(['init', 'ask', 'init'])
  })

  test('a second 403 is passed on, and nothing is abandoned', async () => {
    const second = new ApiError('forbidden', 403)
    initFailures = [new ApiError('forbidden', 403), second]
    await expect(addToSharedFolder()).rejects.toBe(second)
    expect(steps()).toEqual(['init', 'ask', 'init'])
  })
})
