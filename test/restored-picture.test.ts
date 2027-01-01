// A restored photo reads its current version once and hands it on with its own name and type;
// anything else does nothing, and any failure is swallowed.
import { beforeEach, describe, expect, test } from 'bun:test'
import { mockModuleScoped } from './helpers/scoped-module-mock'

const calls = {
  getFile: [] as unknown[],
  decryptToBlob: [] as unknown[][],
  uploadThumbnails: [] as unknown[][],
}
let sizeBytes = 1024
let decryptImpl: (() => Promise<{ plaintext: Blob; filename: string }>) | null = null
let uploadThrows = false
let getFileThrows = false

await mockModuleScoped('../src/lib/api', import.meta.dir, (r) => ({
  ...r,
  getFile: async (id: string) => {
    calls.getFile.push(id)
    if (getFileThrows) throw new Error('network')
    return {
      id,
      name_encrypted: 'sealed-name',
      chunk_count: 1,
      size_bytes: sizeBytes,
      mime_type: null,
      version_number: 4,
    } as never
  },
}))

await mockModuleScoped('../src/lib/encrypted-download', import.meta.dir, (r) => ({
  ...r,
  decryptToBlob: async (...args: unknown[]) => {
    calls.decryptToBlob.push(args)
    if (decryptImpl) return decryptImpl()
    return { plaintext: new Blob(['pixels'], { type: 'image/png' }), filename: 'pic.png' }
  },
}))

await mockModuleScoped('../src/lib/encrypted-upload', import.meta.dir, (r) => ({
  ...r,
  uploadThumbnails: async (...args: unknown[]) => {
    calls.uploadThumbnails.push(args)
    if (uploadThrows) throw new Error('upload failed')
  },
}))

const { remakePictures, RESTORED_PICTURE_MAX_BYTES } = await import('../src/lib/restored-picture')

const KEY = new Uint8Array(32).fill(7)
const MASTER = new Uint8Array(32).fill(9)

beforeEach(() => {
  calls.getFile = []
  calls.decryptToBlob = []
  calls.uploadThumbnails = []
  sizeBytes = 1024
  decryptImpl = null
  uploadThrows = false
  getFileThrows = false
})

describe('remakePictures', () => {
  test('no work for a PDF', async () => {
    await remakePictures({ fileId: 'f-1', name: 'doc.pdf', mimeType: 'application/pdf', fileKey: KEY, masterKey: MASTER })
    expect(calls.getFile).toEqual([])
    expect(calls.decryptToBlob).toEqual([])
    expect(calls.uploadThumbnails).toEqual([])
  })

  test('no work for a PDF named only by its extension', async () => {
    await remakePictures({ fileId: 'f-1', name: 'doc.pdf', mimeType: null, fileKey: KEY, masterKey: MASTER })
    expect(calls.getFile).toEqual([])
    expect(calls.decryptToBlob).toEqual([])
    expect(calls.uploadThumbnails).toEqual([])
  })

  test('a photo without a type but with .jpg gets new pictures', async () => {
    await remakePictures({ fileId: 'f-1', name: 'pic.jpg', mimeType: null, fileKey: KEY, masterKey: MASTER })
    expect(calls.getFile).toEqual(['f-1'])
    expect(calls.decryptToBlob.length).toBe(1)
    const decryptArgs = calls.decryptToBlob[0]
    expect(decryptArgs[3]).toBe('image/jpeg')
    expect((decryptArgs[6] as { masterKey?: Uint8Array }).masterKey).toBe(MASTER)
    expect(calls.uploadThumbnails.length).toBe(1)
    const [fileId, file, key, version] = calls.uploadThumbnails[0] as [string, File, Uint8Array, number]
    expect(fileId).toBe('f-1')
    expect(file.name).toBe('pic.jpg')
    expect(file.type).toBe('image/jpeg')
    expect(key).toBe(KEY)
    expect(version).toBe(4)
  })

  test('no work for a request row (a key that is not bytes)', async () => {
    await remakePictures({
      fileId: 'f-1',
      name: 'pic.png',
      mimeType: 'image/png',
      fileKey: { fileId: 'f-1', startStream: async () => null } as never,
      masterKey: MASTER,
    })
    expect(calls.getFile).toEqual([])
    expect(calls.decryptToBlob).toEqual([])
    expect(calls.uploadThumbnails).toEqual([])
  })

  test('no work over 64 MiB', async () => {
    sizeBytes = RESTORED_PICTURE_MAX_BYTES + 1
    await remakePictures({ fileId: 'f-1', name: 'big.png', mimeType: 'image/png', fileKey: KEY, masterKey: MASTER })
    expect(calls.getFile).toEqual(['f-1'])
    expect(calls.decryptToBlob).toEqual([])
    expect(calls.uploadThumbnails).toEqual([])
  })

  test('a photo reads the current version once and hands on its name and type', async () => {
    await remakePictures({ fileId: 'f-1', name: 'pic.png', mimeType: 'image/png', fileKey: KEY, masterKey: MASTER })
    expect(calls.getFile).toEqual(['f-1'])
    expect(calls.decryptToBlob.length).toBe(1)
    const decryptArgs = calls.decryptToBlob[0]
    expect(decryptArgs[0]).toBe('f-1')
    expect(decryptArgs[1]).toBe(KEY)
    expect(decryptArgs[2]).toBe('sealed-name')
    expect(decryptArgs[3]).toBe('image/png')
    expect((decryptArgs[6] as { masterKey?: Uint8Array }).masterKey).toBe(MASTER)

    expect(calls.uploadThumbnails.length).toBe(1)
    const [fileId, file, key, version] = calls.uploadThumbnails[0] as [string, File, Uint8Array, number]
    expect(fileId).toBe('f-1')
    expect(file).toBeInstanceOf(File)
    expect(file.name).toBe('pic.png')
    expect(file.type).toBe('image/png')
    expect(key).toBe(KEY)
    expect(version).toBe(4)
    expect(await file.text()).toBe('pixels')
  })

  test('an error is swallowed', async () => {
    decryptImpl = async () => {
      throw new Error('decrypt failed')
    }
    await expect(
      remakePictures({ fileId: 'f-1', name: 'pic.png', mimeType: 'image/png', fileKey: KEY, masterKey: MASTER }),
    ).resolves.toBeUndefined()
    expect(calls.uploadThumbnails).toEqual([])
  })

  test('a failing file lookup or thumbnail upload is swallowed too', async () => {
    getFileThrows = true
    await expect(
      remakePictures({ fileId: 'f-1', name: 'pic.png', mimeType: 'image/png', fileKey: KEY, masterKey: MASTER }),
    ).resolves.toBeUndefined()
    expect(calls.decryptToBlob).toEqual([])

    getFileThrows = false
    uploadThrows = true
    await expect(
      remakePictures({ fileId: 'f-1', name: 'pic.png', mimeType: 'image/png', fileKey: KEY, masterKey: MASTER }),
    ).resolves.toBeUndefined()
  })
})
