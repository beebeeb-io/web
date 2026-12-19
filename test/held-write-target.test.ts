// A held write target must survive a list refresh, count as a live instance, and be freed on lock.
import { describe, expect, test } from 'bun:test'
import { loadWasm } from './helpers/wasm-crypto-mirror'
import { ownedItemWorkerOps } from '../src/workers/crypto-owned-item'

const wasm = loadWasm()
const MASTER = new Uint8Array(32).map((_, i) => (i * 5 + 1) & 0xff)

function setup() {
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
  const id = wasm.newOwnerItemId(MASTER)
  const fileKey = wasm.derive_file_key(MASTER, new TextEncoder().encode(id.idText)) as Uint8Array
  const nameEncrypted = wasm.encrypt_name_for(fileKey, 'a.bin', null, 0)
  const args = { masterKey: MASTER, itemId: id.idText, kind: 1, nameEncrypted } as Parameters<typeof ops.resolveOwnedItem>[0]
  return { ops, args }
}

describe('held write targets', () => {
  test('a list refresh (resolveOwnedItem) does not free an upload target', async () => {
    const { ops, args } = setup()
    const t = await ops.resolveWriteTarget(args)
    await ops.resolveOwnedItem(args)
    await expect(ops.createTargetEncryptor(t.handle, 10, 'web')).resolves.toBeGreaterThan(0)
  })

  test('resolveOwnedItem holds nothing', async () => {
    const { ops, args } = setup()
    await ops.resolveOwnedItem(args)
    expect(ops.liveWriteTargetCount()).toBe(0)
  })

  test('a second resolveWriteTarget does not evict the first handle', async () => {
    const { ops, args } = setup()
    const a = await ops.resolveWriteTarget(args)
    await ops.resolveWriteTarget(args)
    await expect(ops.createTargetEncryptor(a.handle, 10, 'web')).resolves.toBeGreaterThan(0)
  })

  test('held handles are counted and released', async () => {
    const { ops, args } = setup()
    await ops.resolveWriteTarget(args)
    expect(ops.liveWriteTargetCount()).toBe(1)
    await ops.releaseAllWriteTargets()
    expect(ops.liveWriteTargetCount()).toBe(0)
  })
})
