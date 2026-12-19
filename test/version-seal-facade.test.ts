// Client version commitment 18: the shared web seal facade (worker ops + header helper).
// Real core crypto in process: the worker's ops (src/workers/crypto-owned-item.ts) run over the committed
// wasm, the same code the crypto worker spreads into its Comlink surface.
import { afterEach, describe, expect, test } from 'bun:test'
import { loadWasm } from './helpers/wasm-crypto-mirror'
import { createContentOps } from '../src/lib/content-crypto'
import { ownedItemWorkerOps } from '../src/workers/crypto-owned-item'
import { VersionUnreadableError, rethrowVersionUnreadable } from '../src/lib/crypto'
import { VERSION_METADATA_CAPABILITY, updateFile, versionMetadataHeaders } from '../src/lib/api-files'

const wasm = loadWasm()
const content = createContentOps(wasm)
const MASTER = new Uint8Array(32).map((_, i) => (i * 7 + 3) & 0xff)
const KIND_FILE = 1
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

/** A file as CLI 0.17.5 writes it: the name carries the upload's version id and counter 1. */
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

/** A legacy file: a plain v1 name, no commitment. */
function legacyRow(name = 'old.bin'): Row {
  const id = wasm.newOwnerItemId(MASTER)
  const fileKey = wasm.derive_file_key(MASTER, new TextEncoder().encode(id.idText)) as Uint8Array
  return { itemId: id.idText, fileKey, nameEncrypted: wasm.encrypt_name_for(fileKey, name, null, 0) }
}

async function resolve(row: Row) {
  // Only resolveWriteTarget holds a target; a read resolve frees it.
  const r = await ops.resolveWriteTarget({ masterKey: MASTER, itemId: row.itemId, kind: KIND_FILE, nameEncrypted: row.nameEncrypted })
  expect(r.itemId).toBe(row.itemId)
  return r
}

describe('sealRenameName (owned row, through the worker-held write target)', () => {
  test('a protected name keeps its version id and counter and changes the name', async () => {
    const row = protectedRow()
    await resolve(row)
    const sealed = await ops.sealRenameName(row.itemId, row.nameEncrypted, 'renamed.bin', MIME)
    const meta = content.readNameMetadata(row.fileKey, sealed)
    expect(meta.name).toBe('renamed.bin')
    expect(meta.pin).toBe(2)
    expect(meta.versionId).toBe(row.versionId)
    expect(meta.versionCounter).toBe(1)
  })

  test('a legacy name stays a plain seal', async () => {
    const row = legacyRow()
    await resolve(row)
    const sealed = await ops.sealRenameName(row.itemId, row.nameEncrypted, 'new.bin', MIME)
    const meta = content.readNameMetadata(row.fileKey, sealed)
    expect(meta.name).toBe('new.bin')
    expect(meta.versionId).toBeNull()
    expect(meta.versionCounter).toBeNull()
  })

  test('an unreadable current name throws VersionUnreadableError', async () => {
    const row = protectedRow()
    await resolve(row)
    const other = protectedRow()
    // The target was resolved from another name than the one passed in.
    await expect(ops.sealRenameName(row.itemId, other.nameEncrypted, 'x.bin', MIME)).rejects.toMatchObject({ name: 'VersionUnreadableError' })
    // Nothing resolved for this id at all.
    await expect(ops.sealRenameName('00000000-0000-4000-8000-000000000000', row.nameEncrypted, 'x.bin', MIME)).rejects.toMatchObject({
      name: 'VersionUnreadableError',
    })
  })

  test('releasing the target frees it; a seal after the release throws', async () => {
    const row = protectedRow()
    await resolve(row)
    await ops.releaseWriteTarget(row.itemId)
    await expect(ops.sealRenameName(row.itemId, row.nameEncrypted, 'x.bin', MIME)).rejects.toMatchObject({ name: 'VersionUnreadableError' })
    await ops.releaseWriteTarget(row.itemId) // idempotent
  })
})

describe('sealRenameNameWithKey (member and request rows)', () => {
  test('a protected name keeps its version id and counter', async () => {
    const row = protectedRow()
    const sealed = await ops.sealRenameNameWithKey(row.fileKey, row.nameEncrypted, 'member.bin', MIME)
    const meta = content.readNameMetadata(row.fileKey, sealed)
    expect(meta.name).toBe('member.bin')
    expect(meta.versionId).toBe(row.versionId)
    expect(meta.versionCounter).toBe(1)
  })

  test('a legacy name stays plain', async () => {
    const row = legacyRow()
    const sealed = await ops.sealRenameNameWithKey(row.fileKey, row.nameEncrypted, 'member.bin', MIME)
    expect(content.readNameMetadata(row.fileKey, sealed).versionId).toBeNull()
  })

  test('an unreadable name throws VersionUnreadableError', async () => {
    const row = protectedRow()
    const wrongKey = new Uint8Array(32).fill(9)
    await expect(ops.sealRenameNameWithKey(wrongKey, row.nameEncrypted, 'x.bin', MIME)).rejects.toMatchObject({ name: 'VersionUnreadableError' })
    await expect(ops.sealRenameNameWithKey(row.fileKey, protectedRow().nameEncrypted, 'x.bin', MIME)).rejects.toMatchObject({ name: 'VersionUnreadableError' })
  })
})

describe('sealVersionName and readVersionCommitment', () => {
  test('a replace seals the new version id under the next counter', async () => {
    const row = protectedRow()
    const r = await resolve(row)
    expect(r.writeTarget).not.toBeNull()
    const enc = wasm.WasmChunkEncryptor.forNewItem(wasm.newOwnerItemId(MASTER), 4n, 'web')
    enc.pushChunk(new Uint8Array(4))
    const next = enc.versionCommitment(1) as { versionId: Uint8Array; versionCounter: number }
    enc.finish()
    const versionId = Array.from(next.versionId, (b) => b.toString(16).padStart(2, '0')).join('')
    const sealed = await ops.sealVersionName(row.itemId, row.nameEncrypted, 'v2.bin', MIME, versionId, 2)
    const meta = content.readNameMetadata(row.fileKey, sealed)
    expect(meta.name).toBe('v2.bin')
    expect(meta.versionId).toBe(versionId)
    expect(meta.versionCounter).toBe(2)
  })

  test('readVersionCommitment returns the commitment, or null for a legacy name', async () => {
    const p = protectedRow()
    await resolve(p)
    expect(await ops.readVersionCommitment(p.itemId, p.nameEncrypted)).toEqual({ pin: 2, versionId: p.versionId, versionCounter: 1 })
    const l = legacyRow()
    await resolve(l)
    expect(await ops.readVersionCommitment(l.itemId, l.nameEncrypted)).toBeNull()
  })

  test('readVersionCommitment throws VersionUnreadableError when the name does not open', async () => {
    const p = protectedRow()
    await resolve(p)
    await expect(ops.readVersionCommitment(p.itemId, protectedRow().nameEncrypted)).rejects.toMatchObject({ name: 'VersionUnreadableError' })
  })
})

describe('sealRequestRename takes the row version', () => {
  test('with a version it carries it; without one it is the plain seal', async () => {
    const id = wasm.newOwnerItemId(MASTER).idText
    const key = wasm.derive_file_key(MASTER, new TextEncoder().encode(id)) as Uint8Array
    const versionId = 'ab'.repeat(12)
    const sealed = await ops.sealRequestRename(MASTER, id, 2, 'r.bin', null, { versionId, versionCounter: 3 })
    const meta = content.readNameMetadata(key, sealed)
    expect([meta.name, meta.versionId, meta.versionCounter]).toEqual(['r.bin', versionId, 3])
    const plain = await ops.sealRequestRename(MASTER, id, 0, 'r2.bin', null)
    expect(content.readNameMetadata(key, plain).versionId).toBeNull()
  })
})

const resolveArgs = (row: Row) => ({ masterKey: MASTER, itemId: row.itemId, kind: KIND_FILE, nameEncrypted: row.nameEncrypted })

describe('resolveWriteTarget and the handle', () => {
  test('returns the handle, item id, pin, commitment, name and mime; release by handle frees it', async () => {
    const row = protectedRow('shown.bin')
    const wt = await ops.resolveWriteTarget(resolveArgs(row))
    expect(wt).toMatchObject({ itemId: row.itemId, pin: 2, versionId: row.versionId, versionCounter: 1, name: 'shown.bin' })
    expect(typeof wt.handle).toBe('number')
    await ops.releaseWriteTarget(wt.handle)
    await expect(ops.sealRestoreName(wt.handle, 'x', undefined, row.nameEncrypted, [])).rejects.toMatchObject({
      name: 'VersionUnreadableError',
    })
    await ops.releaseWriteTarget(wt.handle) // idempotent
  })

  test('a legacy row has no commitment', async () => {
    const wt = await ops.resolveWriteTarget(resolveArgs(legacyRow()))
    expect(wt.versionId).toBeNull()
    expect(wt.versionCounter).toBeNull()
  })

  test('the item-id keyed seals keep working on a handle-resolved row', async () => {
    const row = protectedRow()
    await ops.resolveWriteTarget(resolveArgs(row))
    const sealed = await ops.sealRenameName(row.itemId, row.nameEncrypted, 'n.bin', MIME)
    expect(content.readNameMetadata(row.fileKey, sealed).versionId).toBe(row.versionId)
  })
})

describe('sealNewItemVersionName', () => {
  test('seals a new upload\'s first version under the minted id', async () => {
    const id = wasm.newOwnerItemId(MASTER)
    const versionId = 'cd'.repeat(12)
    const sealed = await ops.sealNewItemVersionName(MASTER, id.idText, id.tag, 'up.bin', MIME, 2, versionId, 1)
    const key = wasm.derive_file_key(MASTER, new TextEncoder().encode(id.idText)) as Uint8Array
    const meta = content.readNameMetadata(key, sealed)
    expect([meta.name, meta.pin, meta.versionId, meta.versionCounter]).toEqual(['up.bin', 2, versionId, 1])
    await expect(ops.sealNewItemVersionName(MASTER, id.idText, new Uint8Array(32), 'x', MIME, 2, versionId, 1)).rejects.toThrow()
  })
})

describe('sealRestoreName', () => {
  test('keeps the restored version id under a counter above every one seen', async () => {
    const row = protectedRow() // counter 1
    const wt = await ops.resolveWriteTarget(resolveArgs(row))
    const older = row.nameEncrypted
    const listed = [await ops.sealVersionName(row.itemId, row.nameEncrypted, 'c.bin', MIME, 'ef'.repeat(12), 2)]
    const sealed = await ops.sealRestoreName(wt.handle, 'restored.bin', MIME, older, listed)
    const meta = content.readNameMetadata(row.fileKey, sealed as string)
    expect([meta.name, meta.versionId, meta.versionCounter]).toEqual(['restored.bin', row.versionId, 3])
  })

  test('nothing protected is undefined; a protected file with an unprotected restored version throws', async () => {
    const l = legacyRow()
    const wl = await ops.resolveWriteTarget(resolveArgs(l))
    expect(await ops.sealRestoreName(wl.handle, 'r.bin', MIME, l.nameEncrypted, [l.nameEncrypted])).toBeUndefined()
    expect(await ops.sealRestoreName(wl.handle, 'r.bin', MIME, undefined, [])).toBeUndefined()
    const p = protectedRow()
    const wp = await ops.resolveWriteTarget(resolveArgs(p))
    await expect(ops.sealRestoreName(wp.handle, 'r.bin', MIME, undefined, [])).rejects.toMatchObject({ name: 'VersionUnreadableError' })
    await expect(ops.sealRestoreName(wp.handle, 'r.bin', MIME, legacyRow().nameEncrypted, [])).rejects.toBeDefined()
  })
})

describe('createTargetEncryptor and the encryptor commitment', () => {
  test('a replace encryptor keeps the pin and reports a commitment above the previous counter', async () => {
    const row = protectedRow()
    const wt = await ops.resolveWriteTarget(resolveArgs(row))
    const h = await ops.createTargetEncryptor(wt.handle, 4, 'web')
    encryptors.get(h)!.pushChunk(new Uint8Array(4))
    const vc = await ops.encryptorVersionCommitment(h, 1)
    expect(vc.versionId).toMatch(/^[0-9a-f]{24}$/)
    expect(vc.versionCounter).toBe(2)
    // and it seals through sealVersionName
    const sealed = await ops.sealVersionName(row.itemId, row.nameEncrypted, 'r.bin', MIME, vc.versionId, vc.versionCounter)
    expect(content.readNameMetadata(row.fileKey, sealed).versionCounter).toBe(2)
    await expect(ops.createTargetEncryptor(99999, 4, 'web')).rejects.toMatchObject({ name: 'VersionUnreadableError' })
  })
})

describe('VersionUnreadableError on the main thread', () => {
  test('the worker error (Comlink keeps only name and message) becomes the class', () => {
    const wire = Object.assign(new Error('cannot open the current name'), { name: 'VersionUnreadableError' })
    let thrown: unknown
    try {
      rethrowVersionUnreadable(wire)
    } catch (e) {
      thrown = e
    }
    expect(thrown).toBeInstanceOf(VersionUnreadableError)
    expect(() => rethrowVersionUnreadable(new Error('other'))).toThrow('other')
    expect(() => rethrowVersionUnreadable(new Error('other'))).not.toThrow(VersionUnreadableError)
  })
})

describe('updateFile and the capability header', () => {
  const realFetch = globalThis.fetch
  let seen: Headers | null = null
  afterEach(() => {
    globalThis.fetch = realFetch
    seen = null
  })
  function capture() {
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      seen = new Headers(init?.headers)
      return new Response(JSON.stringify({ id: 'f1' }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }) as unknown as typeof fetch
  }

  test('the helper names the capability and joins others with a comma', () => {
    expect(VERSION_METADATA_CAPABILITY).toBe('version-metadata-v1')
    expect(versionMetadataHeaders()).toEqual({ 'X-Beebeeb-Capabilities': 'version-metadata-v1' })
    expect(versionMetadataHeaders(['file-write-v2'])['X-Beebeeb-Capabilities'].split(',').sort()).toEqual([
      'file-write-v2',
      'version-metadata-v1',
    ])
    expect(versionMetadataHeaders(['file-write-v2'])['X-Beebeeb-Capabilities']).toContain(',')
  })

  test('a rename (name_encrypted set) sends the header', async () => {
    capture()
    await updateFile('11111111-1111-4111-8111-111111111111', { name_encrypted: '{"v":1}' })
    expect(seen!.get('X-Beebeeb-Capabilities')).toBe('version-metadata-v1')
  })

  test('a move (no name) does not send it', async () => {
    capture()
    await updateFile('11111111-1111-4111-8111-111111111111', { parent_id: null })
    expect(seen!.get('X-Beebeeb-Capabilities')).toBeNull()
  })
})
