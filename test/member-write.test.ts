/**
 * Task 2237b — what a member may do in a shared folder, and how the write is
 * sealed. The crypto is the real core WASM behind the worker-free mirror; the
 * upload pipeline and the API are fakes that record what they were handed.
 */
import { beforeEach, describe, expect, test } from 'bun:test'
import { mockModuleScoped } from './helpers/scoped-module-mock'
import { ApiError } from '@beebeeb/shared'
import { loadWasm } from './helpers/wasm-crypto-mirror'
import { ownedFolderCrypto } from './helpers/owned-folder-wasm'

const wasm = loadWasm()
const encoder = new TextEncoder()

const MEMBER_MASTER = new Uint8Array(32).fill(3)
const FOLDER_KEY = new Uint8Array(32).fill(0x5a)
const FOLDER_ID = '11111111-1111-4111-8111-111111111111'
const INVITE_ID = 'invite-1'
const FILE_ID = '22222222-2222-4222-8222-222222222222'

const real = await mockModuleScoped('../src/lib/crypto', import.meta.dir, (r) => ({
  ...r,
  unwrapFolderChild: ownedFolderCrypto().unwrapFolderChild,
  // F9 (L13): memberUploadFiles mints each create's id through core. Without
  // this mirror the call crosses to the crypto worker, which has no worker
  // under `bun test`, and every upload hangs until the test times out.
  mintItemIdWorker: async (masterKey: Uint8Array, foreign: boolean) =>
    foreign ? wasm.newForeignItemId(masterKey) : wasm.newOwnerItemId(masterKey),
  deriveFileKey: async (masterKey: Uint8Array, fileId: string) =>
    wasm.derive_file_key(masterKey, encoder.encode(fileId)),
  encryptChunk: async (key: Uint8Array, plaintext: Uint8Array) => {
    const out = wasm.encrypt_chunk(key, plaintext)
    return { nonce: out.nonce as Uint8Array, ciphertext: out.ciphertext as Uint8Array }
  },
  decryptChunk: async (key: Uint8Array, nonce: Uint8Array, ciphertext: Uint8Array) =>
    wasm.decrypt_chunk(key, nonce, ciphertext),
  // The name writer is a worker crossing too; seal it here so the assertion can
  // open the blob with the item key and prove the folder key cannot.
  // W-P3-2 moved the envelope writer behind the crypto worker; seal it here in
  // the same numeric form the assertions open with `decrypt_chunk`.
  serializeEncryptedBlob: async (nonce: Uint8Array, ciphertext: Uint8Array) =>
    JSON.stringify({ nonce: Array.from(nonce), ciphertext: Array.from(ciphertext) }),
  readNameMetadata: async (_key: Uint8Array, name: string) => ({ name, mimeType: null, pin: 0 }),
  // The version seal is a worker crossing too; a legacy name stays a plain blob.
  sealRenameNameWithKey: async (key: Uint8Array, _current: string, newName: string) => {
    const out = wasm.encrypt_chunk(key, encoder.encode(newName))
    return JSON.stringify({ nonce: Array.from(out.nonce as Uint8Array), ciphertext: Array.from(out.ciphertext as Uint8Array) })
  },
  encryptFileMetadata: async (key: Uint8Array, name: string) => {
    const out = wasm.encrypt_chunk(key, encoder.encode(JSON.stringify({ name, mime_type: null })))
    return { nonce: out.nonce as Uint8Array, ciphertext: out.ciphertext as Uint8Array }
  },
  encryptFilename: async (key: Uint8Array, filename: string) => {
    const out = wasm.encrypt_chunk(key, encoder.encode(filename))
    return { nonce: out.nonce as Uint8Array, ciphertext: out.ciphertext as Uint8Array }
  },
}))

interface UploadCall {
  args: unknown[]
}

const uploadCalls: UploadCall[] = []
let uploadFails = 0
let uploadRefusal: Error | null = null
/** Every chunk goes up, then the connection drops. */
let answerLost = false
/** What the server says about a file when it is looked up; null: it has none. */
let row: ((id: string) => unknown) | null = null
const folders: Array<{ parentId?: string; folderId: string; sharedWrite?: boolean }> = []
const folderKeys: Array<{ sharedFolderId: string; itemId: string; isFolder: boolean }> = []

await mockModuleScoped('../src/lib/owner-upload-key', import.meta.dir, {
  createOwnerFolder: async (args: { parentId?: string; folderId: string; sharedWrite?: boolean }) => {
    folders.push({ parentId: args.parentId, folderId: args.folderId, sharedWrite: args.sharedWrite })
    return { id: args.folderId }
  },
})

await mockModuleScoped('../src/lib/encrypted-upload', import.meta.dir, {
  uploadThumbnails: async () => undefined,
  addSharedFolderKey: async (ctx: { sharedFolderId: string }, itemId: string, isFolder: boolean) => {
    folderKeys.push({ sharedFolderId: ctx.sharedFolderId, itemId, isFolder })
  },
  encryptedUpload: async (...args: unknown[]) => {
    uploadCalls.push({ args })
    if (uploadRefusal) throw uploadRefusal
    if (uploadFails > 0) {
      uploadFails -= 1
      throw new Error('upload refused')
    }
    const file = args[0] as File
    const onProgress = args[5] as ((p: unknown) => void) | undefined
    if (answerLost) {
      onProgress?.({ stage: 'Uploading', progress: 95, uploadedChunks: 1, totalChunks: 1 })
      throw new Error('connection lost')
    }
    onProgress?.({ stage: 'Uploading', progress: 50 })
    return {
      id: args[1] as string,
      name_encrypted: '',
      mime_type: file.type || null,
      size_bytes: file.size,
      is_folder: false,
      is_trashed: false,
      parent_id: (args[4] as string | undefined) ?? null,
      chunk_count: 1,
    }
  },
})

const patches: Array<{ id: string; body: unknown; sharedWrite: unknown }> = []

const forgotten: string[] = []
await mockModuleScoped('../src/lib/upload-resume', import.meta.dir, { removeUploadState: async (id: string) => { forgotten.push(id) } })

await mockModuleScoped('../src/lib/api', import.meta.dir, {
  getFile: async (id: string) => {
    if (!row) throw new ApiError('not found', 404, 'not_found')
    return row(id)
  },
  abandonUpload: async () => {
    throw new ApiError('not found', 404, 'not_found')
  },
  updateFile: async (id: string, body: unknown, _signal: unknown, sharedWrite: unknown) => {
    patches.push({ id, body, sharedWrite })
    return { id, name_encrypted: (body as { name_encrypted: string }).name_encrypted }
  },
})

/** Base64 of `nonce || ciphertext`, the wire form every folder wrap uses. */
function seal(key: Uint8Array, plaintext: Uint8Array): string {
  const out = wasm.encrypt_chunk(key, plaintext)
  const nonce = out.nonce as Uint8Array
  const ct = out.ciphertext as Uint8Array
  const bytes = new Uint8Array(nonce.length + ct.length)
  bytes.set(nonce, 0)
  bytes.set(ct, nonce.length)
  return real.toBase64(bytes as Uint8Array) as string
}

const {
  memberPermissions,
  memberUploadFiles,
  memberUploadTasks,
  memberRename,
} = await import('../src/lib/member-write')

function context(
  level: 'view' | 'add' | 'edit',
  fileKeys?: Record<string, string>,
  format: 'l7' | 'legacy_invite' = 'legacy_invite',
) {
  return {
    folderId: FOLDER_ID,
    inviteId: INVITE_ID,
    folderKey: FOLDER_KEY,
    format,
    level,
    displayName: 'Sam',
    masterKey: MEMBER_MASTER,
    fileKeys,
  }
}

function file(overrides: Record<string, unknown> = {}) {
  return {
    id: FILE_ID,
    name_encrypted: '',
    mime_type: 'text/plain',
    size_bytes: 5,
    is_folder: false,
    is_trashed: false,
    parent_id: FOLDER_ID,
    chunk_count: 1,
    ...overrides,
  }
}

describe('memberPermissions', () => {
  test('view can do nothing', () => {
    expect(memberPermissions('view')).toEqual({
      canUpload: false,
      canCreateFolder: false,
      canRename: false,
    })
  })

  test('add can upload and create folders but not edit', () => {
    expect(memberPermissions('add')).toEqual({
      canUpload: true,
      canCreateFolder: true,
      canRename: false,
    })
  })

  test('edit can rename too; nobody but the owner can move or delete', () => {
    expect(memberPermissions('edit')).toEqual({
      canUpload: true,
      canCreateFolder: true,
      canRename: true,
    })
  })
})

describe('memberUploadFiles', () => {
  const pick = (file: File, relativePath = file.name) => ({ file, relativePath })
  const send = (
    ctx: ReturnType<typeof context>,
    picked: ReturnType<typeof pick>[],
    onProgress: (name: string) => void = () => undefined,
  ) => memberUploadFiles(ctx, memberUploadTasks(FOLDER_ID, picked), (task) => onProgress(task.relativePath))
  const names = (result: Awaited<ReturnType<typeof memberUploadFiles>>) => result.failed.map((task) => task.relativePath)

  beforeEach(() => {
    uploadCalls.length = 0
    forgotten.length = 0
    folders.length = 0
    folderKeys.length = 0
    answerLost = false
    row = null
  })

  test('seals each child key with the member folder key and the invite', async () => {
    const progress: string[] = []
    const result = await send(
      context('add'),
      [pick(new File([new Uint8Array(5)], 'note.txt', { type: 'text/plain' }))],
      (name) => progress.push(name),
    )

    expect(result).toEqual({ added: 1, failed: [] })
    expect(uploadCalls).toHaveLength(1)
    const args = uploadCalls[0].args
    expect(args[4]).toBe(FOLDER_ID)
    expect(args[6]).toBeUndefined()
    expect(args[7]).toMatchObject({ folderKey: FOLDER_KEY, sharedFolderId: FOLDER_ID, inviteId: INVITE_ID, format: 'legacy_invite' })
    expect(progress).toEqual(['note.txt'])
  })

  test('L7b: in a custody folder the upload is handed the L7 format (also after a flag rollback: the custody read still answers)', async () => {
    await send(context('add', undefined, 'l7'), [pick(new File([new Uint8Array(5)], 'note.txt', { type: 'text/plain' }))])
    expect(uploadCalls[0].args[7]).toMatchObject({ format: 'l7', sharedFolderId: FOLDER_ID })
  })

  test('a failed file is kept for a retry and does not stop the batch', async () => {
    uploadFails = 1
    const result = await send(context('add'), [pick(new File(['a'], 'a.txt')), pick(new File(['b'], 'b.txt'))])
    expect(result.added).toBe(1)
    expect(names(result)).toEqual(['a.txt'])
    // Only this page offers it again, not Drive as a paused upload.
    expect(forgotten).toEqual([uploadCalls[0].args[1] as string])

    const again = await memberUploadFiles(context('add'), result.failed, () => undefined)
    expect(again).toEqual({ added: 1, failed: [] })
    expect(uploadCalls).toHaveLength(3)
  })

  test('a server that takes no change here is asked once, and every file is reported as not sent', async () => {
    uploadRefusal = new ApiError('refused', 403, 'shared_write_unsupported')
    try {
      const result = await send(context('add'), [pick(new File(['a'], 'a.txt')), pick(new File(['b'], 'b.txt'))])
      expect(result).toMatchObject({ added: 0, refusal: uploadRefusal })
      expect(names(result)).toEqual(['a.txt', 'b.txt'])
      expect(uploadCalls).toHaveLength(1)
    } finally {
      uploadRefusal = null
    }
  })

  test('a picked folder and its subfolders are made once, each with its key for the shared folder', async () => {
    const result = await send(context('add'), [
      pick(new File(['a'], 'a.txt'), 'Trip/a.txt'),
      pick(new File(['b'], 'b.txt'), 'Trip/2026/b.txt'),
      pick(new File(['c'], 'c.txt'), 'Trip/2026/c.txt'),
    ])
    expect(result).toEqual({ added: 3, failed: [] })
    expect(folders).toHaveLength(2)
    const [trip, year] = folders
    expect(trip).toMatchObject({ parentId: FOLDER_ID, sharedWrite: true })
    expect(year).toMatchObject({ parentId: trip.folderId, sharedWrite: true })
    expect(folderKeys).toEqual([
      { sharedFolderId: FOLDER_ID, itemId: trip.folderId, isFolder: true },
      { sharedFolderId: FOLDER_ID, itemId: year.folderId, isFolder: true },
    ])
    expect(uploadCalls.map((call) => call.args[4])).toEqual([trip.folderId, year.folderId, year.folderId])
  })

  test('only the answer was lost: the file counts as added and is not sent again', async () => {
    answerLost = true
    row = (id) => ({ id, is_uploading: false, is_trashed: false })
    expect(await send(context('add'), [pick(new File(['a'], 'a.txt'))])).toEqual({ added: 1, failed: [] })
    expect(uploadCalls).toHaveLength(1)
  })

  test('no answer at all: not called failed for certain, and a retry looks before it sends', async () => {
    answerLost = true
    row = () => {
      throw new ApiError('boom', 500, 'server_error')
    }
    const result = await send(context('add'), [pick(new File(['a'], 'a.txt'))])
    expect(result.failed).toMatchObject([{ relativePath: 'a.txt', unsure: true }])

    row = (id) => ({ id, is_uploading: false, is_trashed: false })
    expect(await memberUploadFiles(context('add'), result.failed, () => undefined)).toEqual({ added: 1, failed: [] })
    expect(uploadCalls).toHaveLength(1)
  })
})

describe('memberRename', () => {
  test('re-seals the name with the item key, not the folder key', async () => {
    patches.length = 0
    const fileKey = wasm.derive_file_key(MEMBER_MASTER, encoder.encode(FILE_ID))
    const ctx = context('edit', { [FILE_ID]: seal(FOLDER_KEY, fileKey) })

    await memberRename(ctx, file({ name_encrypted: 'legacy' }), 'Trip notes.txt')

    expect(patches).toHaveLength(1)
    expect(patches[0].id).toBe(FILE_ID)
    expect(patches[0].sharedWrite).toBe(true)
    const nameEncrypted = (patches[0].body as { name_encrypted: string }).name_encrypted
    const blob = JSON.parse(nameEncrypted) as { nonce: number[]; ciphertext: number[] }
    const plain = wasm.decrypt_chunk(
      fileKey,
      new Uint8Array(blob.nonce),
      new Uint8Array(blob.ciphertext),
    )
    expect(new TextDecoder().decode(plain)).toBe('Trip notes.txt')

    // The folder key must NOT open the name blob.
    expect(() =>
      wasm.decrypt_chunk(FOLDER_KEY, new Uint8Array(blob.nonce), new Uint8Array(blob.ciphertext)),
    ).toThrow()
  })

  test('L7b: in a custody folder the item key comes from its L7 wrap; a legacy wrap on the row is refused', async () => {
    const fileKey = wasm.derive_file_key(MEMBER_MASTER, encoder.encode(FILE_ID))
    const l7 = real.toBase64(wasm.wrapFolderChild(FOLDER_KEY, FOLDER_ID, FILE_ID, 1, fileKey) as Uint8Array) as string
    patches.length = 0
    await memberRename(context('edit', { [FILE_ID]: l7 }, 'l7'), file({ name_encrypted: 'x' }), 'L7 notes.txt')
    expect(patches).toHaveLength(1)
    const blob = JSON.parse((patches[0].body as { name_encrypted: string }).name_encrypted) as { nonce: number[]; ciphertext: number[] }
    expect(new TextDecoder().decode(wasm.decrypt_chunk(fileKey, new Uint8Array(blob.nonce), new Uint8Array(blob.ciphertext)))).toBe('L7 notes.txt')

    patches.length = 0
    await expect(
      memberRename(context('edit', { [FILE_ID]: seal(FOLDER_KEY, fileKey) }, 'l7'), file({ name_encrypted: 'x' }), 'nope.txt'),
    ).rejects.toThrow()
    expect(patches).toHaveLength(0)
  })

  test('a context with no format is refused, never read as legacy', async () => {
    const fileKey = wasm.derive_file_key(MEMBER_MASTER, encoder.encode(FILE_ID))
    const ctx = { ...context('edit', { [FILE_ID]: seal(FOLDER_KEY, fileKey) }), format: undefined as never }
    patches.length = 0
    await expect(memberRename(ctx, file({ name_encrypted: 'x' }), 'nope.txt')).rejects.toThrow(/unknown folder wrap format/)
    expect(patches).toHaveLength(0)
  })
})


test('B member rename refuses a missing shared wrap instead of guessing a member key', async () => {
  const before = patches.length
  await expect(memberRename({ folderId: FOLDER_ID, inviteId: INVITE_ID, folderKey: FOLDER_KEY,
    level: 'edit', displayName: 'Member', masterKey: MEMBER_MASTER, fileKeys: {} },
    { id: FILE_ID, is_folder: false } as any, 'corrupt.txt')).rejects.toThrow(/key/)
  expect(patches).toHaveLength(before)
})
