/**
 * rv-web198c P2-4 and P2-5: owner writes inside a shared folder.
 *
 *  P2-4  renaming a row a guest or member added must seal the new name under
 *        THAT row's key, proven to open its current name, or be refused: it
 *        used to seal under the owner's derived key and destroy the name for
 *        everyone.
 *  P2-5  moving (or copying, which the drive treats as a move) an item into a
 *        custody folder publishes the wrap of every item moved in, a moved
 *        folder's subtree included, as an upload does; with the flag off
 *        nothing shared-folder is asked at all.
 */
import { beforeEach, describe, expect, test } from 'bun:test'
import { ApiError } from '@beebeeb/shared'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { mockModuleScoped } from './helpers/scoped-module-mock'
import { ownedFolderCrypto } from './helpers/owned-folder-wasm'
import { loadWasm } from './helpers/wasm-crypto-mirror'
import { encodeEnvelope } from '../src/lib/metadata-envelope'

const wasm = loadWasm()
const encoder = new TextEncoder()
const MASTER = new Uint8Array(32).fill(7)
const ROOT = '11111111-1111-4111-8111-111111111111'
const DEST = '77777777-7777-4777-8777-777777777777'
const MOVED_FILE = '22222222-2222-4222-8222-222222222222'
const MOVED_FOLDER = '33333333-3333-4333-8333-333333333333'
const CHILD_OWN = '44444444-4444-4444-8444-444444444444'
// What a member added carries an id of its own class and a key of its own.
const CHILD_MEMBER = '55555555-5555-8555-8555-555555555555'
const MEMBER_KEY = new Uint8Array(32).fill(0x31)
const FOLDER_KEY = new Uint8Array(32).fill(0x5a)
const VIEWER = 'owner-user'

let flagOn = true
let publishFails = false
/** The owner's copy of the key of CHILD_MEMBER. */
let memberWrap: string | null = null
const moveFailsFor = new Set<string>()
const answerLostFor = new Set<string>()
const moved: Array<{ id: string; parent: string | null }> = []
const published: Array<{ root: string; keys: { file_id: string; encrypted_file_key: string }[] }> = []
let requests = 0

await mockModuleScoped('../src/lib/use-feature-flag', import.meta.dir, (r) => ({
  ...r,
  sharedFoldersEnabled: async () => flagOn,
  sharedFoldersEnabledForWrite: async () => flagOn,
}))
const real = await mockModuleScoped('../src/lib/crypto', import.meta.dir, (r) => ({
  ...r,
  ...ownedFolderCrypto(),
  deriveFileKey: async (m: Uint8Array, id: string) => wasm.derive_file_key(m, encoder.encode(id)),
}))
await mockModuleScoped('../src/lib/api', import.meta.dir, () => ({
  updateFile: async (id: string, body: { parent_id?: string | null }) => {
    if (moveFailsFor.has(id)) throw new Error('refused')
    moved.push({ id, parent: body.parent_id ?? null })
    if (answerLostFor.has(id)) throw new ApiError('No answer', 0)
    return { id }
  },
  getSharedFolder: async (folderId: string) => {
    requests += 1
    if (folderId !== ROOT) throw Object.assign(new Error('not found'), { status: 404 })
    return {
      folder_id: ROOT, role: 'owner', access_level: 'edit', key_version: 1,
      owner_wrapped_folder_key: real.toBase64(wasm.wrapFolderCustody(MASTER, ROOT, FOLDER_KEY) as Uint8Array),
      wrapped_folder_key: null,
    }
  },
  getFile: async (id: string) => {
    requests += 1
    return { id, parent_id: id === DEST ? ROOT : answerLostFor.has(id) ? DEST : null }
  },
  getSentInvites: async () => {
    requests += 1
    return []
  },
  listFilesPage: async (opts: { parentId?: string }) => {
    requests += 1
    if (opts.parentId === MOVED_FOLDER) {
      return {
        files: [
          { id: CHILD_OWN, is_folder: false, uploaded_by: null, acted_via_share_id: null, name_encrypted: nameOf(CHILD_OWN) },
          { id: CHILD_MEMBER, is_folder: false, uploaded_by: 'member-user', acted_via_share_id: null, name_encrypted: nameOf(CHILD_MEMBER, MEMBER_KEY), owner_wrapped_file_key: memberWrap },
        ],
        next_cursor: null,
      }
    }
    return { files: [], next_cursor: null }
  },
  publishSharedFolderKeys: async (root: string, keys: { file_id: string; encrypted_file_key: string }[]) => {
    requests += 1
    if (publishFails) throw Object.assign(new Error('boom'), { status: 500 })
    published.push({ root, keys })
    return { written: keys.length, skipped: 0 }
  },
}))

// The owned-item port crosses into the worker; the same core calls run here.
await mockModuleScoped('../src/lib/owned-item', import.meta.dir, (r) => ({
  ...r,
  ownedItem: {
    ...r.ownedItem,
    async isForeign(itemId: string) {
      return wasm.isForeignItemId(itemId)
    },
    async resolve(args: {
      masterKey: Uint8Array
      itemId: string
      kind: number
      ownerWrap?: Uint8Array | null
      nameEncrypted: string
      sharedFolderId?: string | null
      folderKey?: Uint8Array | null
    }) {
      const v = wasm.resolveOwnedKey(
        args.masterKey,
        args.itemId,
        args.kind,
        args.ownerWrap ?? null,
        args.nameEncrypted,
        args.sharedFolderId ?? null,
        args.folderKey ?? null,
        null,
        null,
      ) as Record<string, unknown>
      return {
        key: v.key as Uint8Array,
        contentKey: (v.contentKey as Uint8Array | null) ?? null,
        origin: v.origin as never,
        name: (v.name as never) ?? null,
        writeTarget: (v.writeTarget as never) ?? null,
      }
    },
  },
}))

const { moveOwnerItems } = await import('../src/lib/owner-upload-key')
const { renameKeyFor, RENAME_KEY_UNAVAILABLE } = await import('../src/lib/owner-rename')
const { saveTargetFor } = await import('../src/lib/owner-save-target')
const { createOwnedItemOps } = await import('../src/lib/owned-item')
const { clearSharedFolderLookups, wrapFileKeyToMaster } = await import('../src/lib/owner-adoption')
const { resetCustodyMemoryForTests } = await import('../src/lib/custody-memory')

beforeEach(() => {
  flagOn = true
  publishFails = false
  memberWrap = null
  moveFailsFor.clear()
  answerLostFor.clear()
  moved.length = 0
  published.length = 0
  requests = 0
  clearSharedFolderLookups()
  resetCustodyMemoryForTests()
})

// L15 (T5.4): the resolver proves an O row's key against its sealed name, so
// these rows carry the names they really have.
const nameOf = (id: string, key = wasm.derive_file_key(MASTER, encoder.encode(id)) as Uint8Array): string => {
  const meta = wasm.encrypt_metadata(key, JSON.stringify({ name: `${id}.bin`, mime_type: null })) as {
    nonce: Uint8Array
    ciphertext: Uint8Array
  }
  return encodeEnvelope(wasm, meta.nonce, meta.ciphertext)
}
const rows = [
  { id: MOVED_FILE, is_folder: false, uploaded_by: null, acted_via_share_id: null, name_encrypted: nameOf(MOVED_FILE) },
  { id: MOVED_FOLDER, is_folder: true, uploaded_by: null, acted_via_share_id: null, name_encrypted: nameOf(MOVED_FOLDER) },
]

describe('P2-5: a move into a custody folder publishes its wraps', () => {
  test('the moved file, the moved folder and its own child get L7 wraps, and a member-added child one with its own key', async () => {
    // L15 (T5.4): the move picker showed R is what makes the move a share-time
    // event; the picker's own answer travels with the move (review F1).
    memberWrap = await wrapFileKeyToMaster(MASTER, CHILD_MEMBER, MEMBER_KEY)
    const outcome = await moveOwnerItems({ ids: [MOVED_FILE, MOVED_FOLDER], destinationId: DEST, rows, masterKey: MASTER, viewerId: VIEWER, pickerRootId: ROOT })
    expect(outcome.notOpenable).toBeUndefined()
    expect(moved.map((m) => m.parent)).toEqual([DEST, DEST])
    const keys = published.flatMap((p) => p.keys)
    expect(published.every((p) => p.root === ROOT)).toBe(true)
    expect(keys.map((k) => k.file_id).sort()).toEqual([CHILD_OWN, CHILD_MEMBER, MOVED_FILE, MOVED_FOLDER].sort())
    for (const { file_id, encrypted_file_key } of keys) {
      const kind = file_id === MOVED_FOLDER ? 2 : 1
      const opened = wasm.unwrapFolderChild(FOLDER_KEY, ROOT, file_id, kind, real.fromBase64(encrypted_file_key) as Uint8Array) as Uint8Array
      const own = file_id === CHILD_MEMBER ? MEMBER_KEY : (wasm.derive_file_key(MASTER, encoder.encode(file_id)) as Uint8Array)
      expect(Array.from(opened)).toEqual(Array.from(own))
    }
  })

  test('a member-added child the owner has no copy of a key for is left out, and the move says so', async () => {
    const outcome = await moveOwnerItems({ ids: [MOVED_FOLDER], destinationId: DEST, rows, masterKey: MASTER, viewerId: VIEWER, pickerRootId: ROOT })
    expect(outcome.done).toEqual([MOVED_FOLDER])
    expect(outcome.notOpenable).toBe('not_published')
    expect(published.flatMap((p) => p.keys).map((k) => k.file_id).sort()).toEqual([CHILD_OWN, MOVED_FOLDER].sort())
  })

  test('an id the caller did not list is treated as someone else\'s: moved, and nothing is sealed without the picker\'s answer', async () => {
    await moveOwnerItems({ ids: [MOVED_FILE], destinationId: DEST, rows: [], masterKey: MASTER, viewerId: VIEWER })
    expect(moved).toHaveLength(1)
    expect(published.flatMap((p) => p.keys)).toHaveLength(0)
  })

  test('with the flag off a move asks nothing shared-folder', async () => {
    flagOn = false
    await moveOwnerItems({ ids: [MOVED_FILE, MOVED_FOLDER], destinationId: DEST, rows, masterKey: MASTER, viewerId: VIEWER })
    expect(moved).toHaveLength(2)
    expect(requests).toBe(0)
  })

  test('a publish that fails after the move says so plainly (the move itself stands)', async () => {
    publishFails = true
    expect(
      await moveOwnerItems({ ids: [MOVED_FILE], destinationId: DEST, rows, masterKey: MASTER, viewerId: VIEWER, pickerRootId: ROOT }),
    ).toEqual({ done: [MOVED_FILE], failed: [], unpublished: true })
    expect(moved).toHaveLength(1)
  })

  test('one item that cannot be moved does not keep the others from being published', async () => {
    moveFailsFor.add(MOVED_FOLDER)
    const outcome = await moveOwnerItems({ ids: [MOVED_FOLDER, MOVED_FILE], destinationId: DEST, rows, masterKey: MASTER, viewerId: VIEWER, pickerRootId: ROOT })
    expect(outcome.done).toEqual([MOVED_FILE])
    expect(outcome.failed.map((f) => f.item)).toEqual([MOVED_FOLDER])
    expect(outcome.unpublished).toBe(false)
    expect(published.flatMap((p) => p.keys).map((k) => k.file_id)).toEqual([MOVED_FILE])
  })

  test('an item that moved while the answer was lost counts as moved and is published', async () => {
    answerLostFor.add(MOVED_FILE)
    const outcome = await moveOwnerItems({ ids: [MOVED_FILE], destinationId: DEST, rows, masterKey: MASTER, viewerId: VIEWER, pickerRootId: ROOT })
    expect(outcome).toEqual({ done: [MOVED_FILE], failed: [], unpublished: false })
    expect(published.flatMap((p) => p.keys).map((k) => k.file_id)).toEqual([MOVED_FILE])
  })

  test('every move in src/ goes through moveOwnerItems', () => {
    const root = join(import.meta.dir, '..')
    const sources = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => {
        const path = join(dir, name)
        if (statSync(path).isDirectory()) return sources(path)
        return /\.(ts|tsx)$/.test(name) ? [path] : []
      })
    const offenders: string[] = []
    for (const file of sources(join(root, 'src'))) {
      const relative = file.slice(root.length + 1)
      if (relative === 'src/lib/owner-upload-key.ts' || relative === 'src/lib/api.ts') continue
      readFileSync(file, 'utf8').split('\n').forEach((line, index) => {
        if (/updateFile\([^)]*parent_id:/.test(line)) offenders.push(`${relative}:${index + 1}`)
      })
    }
    expect(offenders).toEqual([])
  })
})

describe("P2-4: renaming a guest's or member's row seals under ITS key or not at all", () => {
  const guestRow = { id: MOVED_FILE, name_encrypted: 'NAME', acted_via_share_id: 'share', uploaded_by: null } as never
  const ownRow = { id: MOVED_FILE, name_encrypted: 'NAME', acted_via_share_id: null, uploaded_by: null } as never
  const derived = new Uint8Array(32).fill(1)
  const shared = new Uint8Array(32).fill(2)

  test('a guest row: the shared-path key that opens its current name', async () => {
    const key = await renameKeyFor({
      fileId: MOVED_FILE, file: guestRow, viewerId: VIEWER,
      getFileKey: async () => new Uint8Array(derived),
      getFileKeyForFile: async () => new Uint8Array(shared),
      readName: async (k) => {
        if (k[0] !== 2) throw new Error('does not open')
      },
    })
    expect(Array.from(key)).toEqual(Array.from(shared))
  })

  test('a guest row whose resolved key does NOT open its name is refused, never sealed under the derived key', async () => {
    const fallen = new Uint8Array(derived) // the shared path fell through to the derived key
    await expect(
      renameKeyFor({
        fileId: MOVED_FILE, file: guestRow, viewerId: VIEWER,
        getFileKey: async () => new Uint8Array(derived),
        getFileKeyForFile: async () => fallen,
        readName: async () => {
          throw new Error('does not open')
        },
      }),
    ).rejects.toThrow(RENAME_KEY_UNAVAILABLE)
    expect(Array.from(fallen).every((b) => b === 0)).toBe(true) // zeroized
  })

  test("the owner's own row is renamed under the key that authenticated its name", async () => {
    // SF-0002 review: an owner row goes through the RESOLVED key, so a
    // binary-convention row is renamed under its binary key, not the plain
    // string derivation.
    const key = await renameKeyFor({
      fileId: MOVED_FILE, file: ownRow, viewerId: VIEWER,
      getFileKey: async () => {
        throw new Error('the plain derivation is not used for owner renames')
      },
      getFileKeyForFile: async () => new Uint8Array(derived),
      readName: async () => undefined,
    })
    expect(Array.from(key)).toEqual(Array.from(derived))
  })

  test('without a viewer id, a member-added row (uploaded_by set) is still verified', async () => {
    const memberRow = { id: MOVED_FILE, name_encrypted: 'NAME', acted_via_share_id: null, uploaded_by: 'member-user' } as never
    await expect(
      renameKeyFor({
        fileId: MOVED_FILE, file: memberRow, viewerId: null,
        getFileKey: async () => new Uint8Array(derived),
        getFileKeyForFile: async () => new Uint8Array(derived),
        readName: async () => {
          throw new Error('does not open')
        },
      }),
    ).rejects.toThrow(RENAME_KEY_UNAVAILABLE)
  })

  test('A9: a request row has no key here — its rename goes only through sealRequestRename', async () => {
    // §15 (2326 = A): core no longer hands web a request row's content key C,
    // so no local "derived or C" choice exists. renameOwnerRow routes a request
    // row to `sealRequestRename` (core derives the string convention) and never
    // asks getFileKeyForFile for a key — asking here would be the C fallback.
    const requestRow = {
      id: MOVED_FILE, name_encrypted: 'NAME', acted_via_share_id: null, uploaded_by: null,
      file_request_id: 'req-1', sender_ephemeral_pubkey: 'ePub', wrapped_content_key: 'wrapped',
    } as never
    await expect(
      renameKeyFor({
        fileId: MOVED_FILE, file: requestRow, viewerId: VIEWER,
        getFileKey: async () => new Uint8Array(derived),
        getFileKeyForFile: async () => {
          throw new Error('the request content key C is not used for the name')
        },
        readName: async () => undefined,
      }),
    ).rejects.toThrow('the request content key C is not used for the name')
  })
})

describe('A9b: a request-row content edit is saved as a NEW owner item', () => {
  const requestRow = {
    id: MOVED_FILE, name_encrypted: 'NAME', parent_id: ROOT, acted_via_share_id: null, uploaded_by: null,
    file_request_id: 'req-1', sender_ephemeral_pubkey: 'ePub', wrapped_content_key: 'wrapped',
  } as never
  const ownerRow = {
    id: MOVED_FILE, name_encrypted: 'NAME', parent_id: ROOT, acted_via_share_id: null, uploaded_by: null,
  } as never
  const ops = createOwnedItemOps(wasm)
  const mint = (masterKey: Uint8Array) => ops.mint(masterKey, 'owner')

  test('a save targeting the request row id mints a fresh owner id and never replaces that row', async () => {
    const target = await saveTargetFor({ file: requestRow, targetFileId: MOVED_FILE, masterKey: MASTER, mint })
    expect(target.uploadFileId).not.toBe(MOVED_FILE)
    expect(target.isNewItem).toBe(true)
    expect(target.newItemId?.idText).toBe(target.uploadFileId)
    expect(target.replaceOf).toBeUndefined()
    // Core's id class: the minted item is an owner row, so its key is the plain
    // string derivation — never the request row's content key C.
    expect(await wasm.isForeignItemId(target.uploadFileId)).toBe(false)
    expect((wasm.derive_file_key(MASTER, encoder.encode(target.uploadFileId)) as Uint8Array).length).toBe(32)
  })

  test('a save on an owner row still replaces that row under its own id', async () => {
    const target = await saveTargetFor({ file: ownerRow, targetFileId: MOVED_FILE, masterKey: MASTER, mint })
    expect(target.uploadFileId).toBe(MOVED_FILE)
    expect(target.isNewItem).toBe(false)
    expect(target.replaceOf).toEqual({ nameEncrypted: 'NAME' })
    expect(target.newItemId).toBeUndefined()
  })

  test('Keep Both on a request row stays a brand-new id with no replacement', async () => {
    const target = await saveTargetFor({ file: requestRow, targetFileId: undefined, masterKey: MASTER, mint })
    expect(target.uploadFileId).not.toBe(MOVED_FILE)
    expect(target.isNewItem).toBe(true)
    expect(target.replaceOf).toBeUndefined()
  })
})
