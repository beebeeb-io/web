// A rename tells the server which name it replaces, and a refused
// `name_changed` reads the row again and redoes the rename once. Twice says so.
import { describe, expect, test } from 'bun:test'
import { loadWasm } from './helpers/wasm-crypto-mirror'
import { createContentOps } from '../src/lib/content-crypto'
import { ownedItemWorkerOps } from '../src/workers/crypto-owned-item'
import type { RenameDeps } from '../src/lib/owner-rename'
import { mockModuleScoped } from './helpers/scoped-module-mock'
import type { DriveFile } from '../src/lib/api'

const wasm = loadWasm()
await mockModuleScoped('../src/lib/crypto', import.meta.dir, {
  isForeignItemIdWorker: async (id: string) => wasm.isForeignItemId(id),
})
const { ApiError } = await import('../src/lib/api')
const { NAME_CHANGED_ELSEWHERE, renameOwnerRow } = await import('../src/lib/owner-rename')
const { sha256Hex } = await import('../src/lib/sha256-hex')
const content = createContentOps(wasm)
const MASTER = new Uint8Array(32).map((_, i) => (i * 11 + 5) & 0xff)

const encryptors = new Map<number, InstanceType<typeof wasm.WasmChunkEncryptor>>()
const ops = ownedItemWorkerOps(
  async () => wasm,
  (enc) => {
    const h = encryptors.size + 1
    encryptors.set(h, enc)
    return h
  },
  () => 1,
  (h) => encryptors.get(h),
)

interface Row {
  itemId: string
  fileKey: Uint8Array
  nameEncrypted: string
}

function legacyRow(name: string): Row {
  const id = wasm.newOwnerItemId(MASTER)
  const fileKey = wasm.derive_file_key(MASTER, new TextEncoder().encode(id.idText)) as Uint8Array
  return { itemId: id.idText, fileKey, nameEncrypted: wasm.encrypt_name_for(fileKey, name, null, 0) }
}

/** The same item with another name: what somebody else's rename leaves on the server. */
function renamedRow(row: Row, name: string): Row {
  return { ...row, nameEncrypted: wasm.encrypt_name_for(row.fileKey, name, null, 0) }
}

function fileOf(row: Row): DriveFile {
  return { id: row.itemId, name_encrypted: row.nameEncrypted, is_folder: false } as unknown as DriveFile
}

interface Patch {
  id: string
  body: { name_encrypted?: string; was?: string }
}

function harness(rows: DriveFile[], refuse?: (call: number) => Error | null) {
  const patches: Patch[] = []
  let reads = 0
  const deps: RenameDeps = {
    getFile: async () => {
      const row = rows[Math.min(reads, rows.length - 1)]
      reads++
      return row
    },
    resolveWriteTarget: (a) => ops.resolveWriteTarget(a),
    sealRenameName: (id, cur, name, mime) => ops.sealRenameName(id, cur, name, mime),
    sealRenameNameWithKey: (k, cur, name, mime) => ops.sealRenameNameWithKey(k, cur, name, mime),
    releaseWriteTarget: (h) => ops.releaseWriteTarget(h),
    updateFile: async (id, body) => {
      patches.push({ id, body })
      const refused = refuse?.(patches.length)
      if (refused) throw refused
      return { id, name_encrypted: body.name_encrypted } as unknown as DriveFile
    },
    assertWritable: async () => {},
  }
  return { deps, patches, reads: () => reads }
}

async function rename(row: Row, newName: string, deps: RenameDeps) {
  return renameOwnerRow({
    fileId: row.itemId,
    file: undefined,
    viewerId: null,
    getFileKey: async () => row.fileKey,
    getFileKeyForFile: async () => row.fileKey,
    readName: async (key, name) => content.readFileMetadata(key, name),
    newName,
    masterKey: MASTER,
    residentUserId: null,
    deps,
  })
}

describe('renameOwnerRow tells the server which name it replaces', () => {
  test('the PATCH carries the hash of the row it read', async () => {
    const row = legacyRow('was.bin')
    const { deps, patches } = harness([fileOf(row)])
    await rename(row, 'now.bin', deps)
    expect(patches).toHaveLength(1)
    expect(patches[0].body.was).toBe(await sha256Hex(row.nameEncrypted))
  })

  test('name_changed once: the row is read again and the rename redone with the new hash', async () => {
    const first = legacyRow('first.bin')
    const second = renamedRow(first, 'second.bin')
    const { deps, patches, reads } = harness([fileOf(first), fileOf(second)], (call) =>
      call === 1 ? new ApiError('name changed', 409, 'name_changed') : null,
    )
    await rename(first, 'renamed.bin', deps)
    expect(reads()).toBe(2)
    expect(patches).toHaveLength(2)
    expect(patches[0].body.was).toBe(await sha256Hex(first.nameEncrypted))
    expect(patches[1].body.was).toBe(await sha256Hex(second.nameEncrypted))
    const meta = content.readNameMetadata(first.fileKey, patches[1].body.name_encrypted as string)
    expect(meta.name).toBe('renamed.bin')
  })

  test('name_changed twice gives the sentence written for the person', async () => {
    const first = legacyRow('first.bin')
    const second = renamedRow(first, 'second.bin')
    const { deps, patches } = harness([fileOf(first), fileOf(second)], (call) =>
      call >= 1 ? new ApiError('name changed', 409, 'name_changed') : null,
    )
    await expect(rename(first, 'renamed.bin', deps)).rejects.toThrow(NAME_CHANGED_ELSEWHERE)
    expect(patches).toHaveLength(2)
    expect(NAME_CHANGED_ELSEWHERE).toBe('This item was changed somewhere else just now. Try again.')
  })

  test('another refusal is not retried', async () => {
    const row = legacyRow('busy.bin')
    const { deps, patches, reads } = harness([fileOf(row)], () => new ApiError('busy', 409, 'file_busy'))
    await expect(rename(row, 'renamed.bin', deps)).rejects.toThrow('busy')
    expect(reads()).toBe(1)
    expect(patches).toHaveLength(1)
  })
})
