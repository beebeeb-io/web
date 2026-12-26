/**
 * A Retry never sends a file that had arrived and never replaces a version the
 * person did not see; what is left of an attempt is ended only when it is ours.
 */
import { beforeEach, describe, expect, test } from 'bun:test'
import { ApiError } from '@beebeeb/shared'
import { mockModuleScoped } from './helpers/scoped-module-mock'

let row: Record<string, unknown> | Error
let sessionOpen: boolean
const asked: string[] = []
let history: { current_version: number; versions: { id: string }[] } | Error
let abandonError: Error | null
const abandoned: string[] = []
const forgotten: string[] = []

await mockModuleScoped('../src/lib/api', import.meta.dir, {
  getFile: async () => {
    if (row instanceof Error) throw row
    return row
  },
  uploadSessionIsOpen: async (id: string) => {
    asked.push(id)
    return sessionOpen
  },
  listVersions: async () => {
    if (history instanceof Error) throw history
    return history
  },
  abandonUpload: async (id: string) => {
    abandoned.push(id)
    if (abandonError) throw abandonError
  },
})
await mockModuleScoped('../src/lib/upload-resume', import.meta.dir, {
  removeUploadState: async (id: string) => { forgotten.push(id) },
})
await mockModuleScoped('../src/lib/crypto', import.meta.dir, {
  readFileMetadata: async (_key: Uint8Array, name: string) => ({ name, mimeType: null, pin: 0 }),
})

const { endSentUpload, forgetSentUpload, newFileThatLanded, readReplacedFile, replacedVersionChanged } = await import('../src/lib/sent-upload')

beforeEach(() => {
  abandoned.length = 0
  forgotten.length = 0
  asked.length = 0
  abandonError = null
  sessionOpen = false
  row = { id: 'f', is_uploading: false, is_trashed: false }
  history = { current_version: 2, versions: [{ id: 'v2' }, { id: 'v1' }] }
})

describe('a new file', () => {
  const sent = { fileId: 'f', isNew: true }

  test('that arrived is found, and nothing is ended', async () => {
    expect((await newFileThatLanded(sent))?.id).toBe('f')
    expect(abandoned).toEqual([])
    expect(forgotten).toEqual(['f'])
  })

  test('that is half-sent is ended', async () => {
    row = { id: 'f', is_uploading: true, is_trashed: false }
    expect(await newFileThatLanded(sent)).toBeNull()
    expect(abandoned).toEqual(['f'])
  })

  test('that arrived is found while another device uploads its next version', async () => {
    row = { id: 'f', is_uploading: true, is_trashed: false, download_version: { object_version_id: 'v1' } }
    expect((await newFileThatLanded({ ...sent, sessionId: 's' }))?.id).toBe('f')
    expect(abandoned).toEqual([])
  })

  test('with a session of its own is ended only while that is the open one', async () => {
    await endSentUpload({ ...sent, sessionId: 's', versionId: 'v1' })
    expect(asked).toEqual(['s'])
    expect(abandoned).toEqual([])
    expect(forgotten).toEqual(['f'])
  })

  test('whose start got no answer is ended by its own id, without asking', async () => {
    await endSentUpload({ ...sent, sessionId: 'proposed' })
    expect(asked).toEqual([])
    expect(abandoned).toEqual(['f'])
  })

  test('that never reached the server is not an error', async () => {
    row = new ApiError('Not found', 404)
    abandonError = new ApiError('Not found', 404)
    expect(await newFileThatLanded(sent)).toBeNull()
  })

  test('is not sent again while the server gives no answer', async () => {
    row = new ApiError('offline', 0)
    await expect(newFileThatLanded(sent)).rejects.toThrow('offline')
    expect(abandoned).toEqual([])
  })
})

describe('a new version', () => {
  const sent = { fileId: 'f', isNew: false, sessionId: 's', versionId: 'v3' }

  test('is ended only while our own session is the open one', async () => {
    await endSentUpload(sent)
    expect(abandoned).toEqual([])
    sessionOpen = true
    await endSentUpload(sent)
    expect(abandoned).toEqual(['f'])
  })

  test('whose start got no answer is ended only while the proposed session is open', async () => {
    const unanswered = { fileId: 'f', isNew: false, sessionId: 'proposed' }
    await endSentUpload(unanswered)
    expect(asked).toEqual(['proposed'])
    expect(abandoned).toEqual([])
    sessionOpen = true
    await endSentUpload(unanswered)
    expect(abandoned).toEqual(['f'])
  })

  test('that never proposed a session ends nothing', async () => {
    sessionOpen = true
    await endSentUpload({ fileId: 'f', isNew: false })
    expect(asked).toEqual([])
    expect(abandoned).toEqual([])
  })

  test('is not offered again once its card is taken away, also without a connection', async () => {
    sessionOpen = true
    abandonError = new ApiError('offline', 0)
    await forgetSentUpload(sent)
    expect(forgotten).toContain('f')
  })

  test('the file is read from the server; its history is the owner\'s alone', async () => {
    row = { id: 'f', name_encrypted: 'a.txt', size_bytes: 9, download_version: { object_version_id: 'v2' } }
    const read = await readReplacedFile('f', new Uint8Array())
    expect(read.current).toEqual({ name: 'a.txt', versionId: 'v2', versionNumber: 2, sizeBytes: 9 })
    expect(read.versionIds.has('v1')).toBe(true)
    history = new ApiError('Not found', 404)
    expect((await readReplacedFile('f', new Uint8Array())).current.versionNumber).toBeUndefined()
  })

  test('a rename or another version is a change; what is unknown is not', () => {
    const seen = { name: 'a.txt', versionId: 'v2', versionNumber: 2 }
    expect(replacedVersionChanged(seen, { ...seen })).toBe(false)
    expect(replacedVersionChanged(seen, { ...seen, name: 'b.txt' })).toBe(true)
    expect(replacedVersionChanged(seen, { ...seen, versionId: 'v3' })).toBe(true)
    expect(replacedVersionChanged({ name: 'a.txt', versionNumber: 1 }, seen)).toBe(true)
    expect(replacedVersionChanged({ name: null }, seen)).toBe(false)
  })
})
