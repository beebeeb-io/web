// Client version commitment 19: the owner rename carries the commitment. Real core crypto in process:
// renameOwnerRow runs over the worker's own ops (the same code the crypto worker serves).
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
const { renameOwnerRow } = await import('../src/lib/owner-rename')
const content = createContentOps(wasm)
const MASTER = new Uint8Array(32).map((_, i) => (i * 7 + 3) & 0xff)
const MIME = 'application/octet-stream'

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

function protectedRow(name = 'cli.bin'): Row & { versionId: string } {
  const id = wasm.newOwnerItemId(MASTER)
  const enc = wasm.WasmChunkEncryptor.forNewItem(id, 10n, 'web')
  enc.pushChunk(new Uint8Array(10))
  const vc = enc.versionCommitment(null) as { versionId: Uint8Array; versionCounter: number }
  enc.finish()
  const nameEncrypted = wasm.encryptNameForNewItemVersion(id, name, MIME, 2, vc.versionId, vc.versionCounter)
  const fileKey = wasm.derive_file_key(MASTER, new TextEncoder().encode(id.idText)) as Uint8Array
  const meta = content.readNameMetadata(fileKey, nameEncrypted)
  return { itemId: id.idText, fileKey, nameEncrypted, versionId: meta.versionId as string }
}

function legacyRow(name = 'old.bin'): Row {
  const id = wasm.newOwnerItemId(MASTER)
  const fileKey = wasm.derive_file_key(MASTER, new TextEncoder().encode(id.idText)) as Uint8Array
  return { itemId: id.idText, fileKey, nameEncrypted: wasm.encrypt_name_for(fileKey, name, null, 0) }
}

function fileOf(row: Row, nameEncrypted = row.nameEncrypted): DriveFile {
  return { id: row.itemId, name_encrypted: nameEncrypted, is_folder: false } as unknown as DriveFile
}

/** `onServer` is the row as the server has it now; without it the server gives no answer. */
function harness(onServer?: DriveFile) {
  const patches: Array<{ id: string; body: { name_encrypted?: string } }> = []
  const deps: RenameDeps = {
    getFile: async () => {
      if (!onServer) throw new Error('no answer')
      return onServer
    },
    resolveWriteTarget: (a) => ops.resolveWriteTarget(a),
    sealRenameName: (id, cur, name, mime) => ops.sealRenameName(id, cur, name, mime),
    sealRenameNameWithKey: (k, cur, name, mime) => ops.sealRenameNameWithKey(k, cur, name, mime),
    releaseWriteTarget: (h) => ops.releaseWriteTarget(h),
    updateFile: async (id, body) => {
      patches.push({ id, body })
      return {} as DriveFile
    },
    assertWritable: async () => {},
  }
  return { deps, patches }
}

async function rename(row: Row, file: DriveFile | undefined, newName: string, deps: RenameDeps) {
  await renameOwnerRow({
    fileId: row.itemId,
    file,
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

describe('renameOwnerRow carries the version commitment', () => {
  test('a protected name keeps its version id and counter and gets the new name', async () => {
    const row = protectedRow()
    const { deps, patches } = harness()
    await rename(row, fileOf(row), 'renamed.bin', deps)
    expect(patches).toHaveLength(1)
    const meta = content.readNameMetadata(row.fileKey, patches[0].body.name_encrypted as string)
    expect(meta.name).toBe('renamed.bin')
    expect(meta.pin).toBe(2)
    expect(meta.versionId).toBe(row.versionId)
    expect(meta.versionCounter).toBe(1)
  })

  test('the new name is sealed from the record the server has now, not from an older one on the page', async () => {
    const row = protectedRow()
    const older = fileOf(row, wasm.encrypt_name_for(row.fileKey, 'cli.bin', MIME, 0))
    const { deps, patches } = harness(fileOf(row))
    await rename(row, older, 'renamed.bin', deps)
    const meta = content.readNameMetadata(row.fileKey, patches[0].body.name_encrypted as string)
    expect(meta.name).toBe('renamed.bin')
    expect(meta.versionId).toBe(row.versionId)
  })

  test('a row the page does not list needs an answer from the server', async () => {
    const row = protectedRow()
    const { deps, patches } = harness()
    await expect(rename(row, undefined, 'x.bin', deps)).rejects.toThrow('no answer')
    expect(patches).toHaveLength(0)
  })

  test('a legacy name stays a plain seal', async () => {
    const row = legacyRow()
    const { deps, patches } = harness()
    await rename(row, fileOf(row), 'new.bin', deps)
    const meta = content.readNameMetadata(row.fileKey, patches[0].body.name_encrypted as string)
    expect(meta.name).toBe('new.bin')
    expect(meta.versionId).toBeNull()
    expect(meta.versionCounter).toBeNull()
  })

  test('an unreadable name throws VersionUnreadableError and sends nothing', async () => {
    const row = protectedRow()
    const other = protectedRow()
    const { deps, patches } = harness()
    await expect(rename(row, fileOf(row, other.nameEncrypted), 'x.bin', deps)).rejects.toMatchObject({ name: 'VersionUnreadableError' })
    expect(patches).toHaveLength(0)
  })

  test("a member's file the owner saved (no uploader named) is renamed under its own key", async () => {
    const itemId = wasm.newForeignItemId(MASTER).idText
    const fileKey = new Uint8Array(32).fill(9)
    const row: Row = { itemId, fileKey, nameEncrypted: wasm.encrypt_name_for(fileKey, 'notes.txt', null, 0) }
    const { deps, patches } = harness()
    await rename(row, fileOf(row), 'plan.txt', deps)
    expect(patches).toHaveLength(1)
    expect(content.readNameMetadata(new Uint8Array(32).fill(9), patches[0].body.name_encrypted as string).name).toBe('plan.txt')
  })

  test("a member's file keeps its type under a new name without an extension", async () => {
    const itemId = wasm.newForeignItemId(MASTER).idText
    const fileKey = new Uint8Array(32).fill(9)
    const row: Row = { itemId, fileKey, nameEncrypted: wasm.encrypt_name_for(fileKey, 'photo.jpg', 'image/jpeg', 0) }
    const { deps, patches } = harness()
    await rename(row, fileOf(row), 'Holiday', deps)
    const meta = content.readNameMetadata(new Uint8Array(32).fill(9), patches[0].body.name_encrypted as string)
    expect(meta.name).toBe('Holiday')
    expect(meta.mimeType).toBe('image/jpeg')
  })

  test('the write target is released after the rename', async () => {
    const row = protectedRow()
    const { deps } = harness()
    await rename(row, fileOf(row), 'a.bin', deps)
    await expect(ops.sealRenameName(row.itemId, row.nameEncrypted, 'b.bin', MIME)).rejects.toMatchObject({ name: 'VersionUnreadableError' })
  })
})
