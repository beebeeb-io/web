/**
 * Single-file share link: the content reference the share page decrypts with.
 * v2 frames bind the file id, so the share response's `file_id` must reach the
 * decryptor; without it a v2 file is refused (older server), v1 still opens.
 */
import { describe, expect, test } from 'bun:test'
import { inProcessPort, loadWasm, pinMeta, toHex, v2Meta } from './helpers/wasm-crypto-mirror'
import { applyRecordedPinInRegistry, createContentOps } from '../src/lib/content-crypto'
import { shareContentRef } from '../src/pages/share-view/share-content-ref'

const wasm = loadWasm()
const ops = createContentOps(wasm)
const mk = new Uint8Array(32).map((_, i) => (i * 7 + 3) & 0xff)
const fileId = 'a1b2c3d4-0000-4000-8000-000000000042'

const V2_META = v2Meta('0a'.repeat(12), 1)

describe('shareContentRef', () => {
  test('file_id present: used for both pins', () => {
    expect(shareContentRef(fileId, V2_META)).toEqual({ fileId, metadata: V2_META })
    expect(shareContentRef(fileId, pinMeta(0))).toEqual({ fileId, metadata: pinMeta(0) })
  })
  test('file_id absent: v2 refused, v1 still opens', () => {
    expect(shareContentRef(undefined, V2_META)).toBeNull()
    expect(shareContentRef(undefined, pinMeta(0))).toEqual({ fileId: '', metadata: pinMeta(0) })
  })
})

describe('a v2 file opened through the share path', () => {
  const plain = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9])
  let metadata = V2_META
  function frames() {
    const reg = new Map<number, InstanceType<typeof wasm.WasmChunkEncryptor>>()
    reg.set(1, wasm.WasmChunkEncryptor.withChunkSize(mk, fileId, BigInt(plain.length), 4n))
    applyRecordedPinInRegistry(reg, 1, 2)
    const enc = reg.get(1)!
    const out = [enc.pushChunk(plain.slice(0, 4)), enc.pushChunk(plain.slice(4, 8)), enc.pushChunk(plain.slice(8))] as Uint8Array[]
    const vc = enc.versionCommitment(null) as { versionId: Uint8Array; versionCounter: number }
    metadata = v2Meta(toHex(vc.versionId), vc.versionCounter)
    enc.finish()
    return out
  }
  const fileKey = wasm.derive_file_key(mk, new TextEncoder().encode(fileId)) as Uint8Array

  test('decrypts with the share response file_id', async () => {
    const wire = frames()
    const ref = shareContentRef(fileId, metadata)!
    const { StreamingDecryptor } = await import('../src/lib/crypto')
    const dec = new StreamingDecryptor(ops.createDecryptor(fileKey, ref.fileId, ref.metadata), inProcessPort(ops))
    const out: number[] = []
    for (const f of wire) out.push(...(await dec.pushFrame(f)))
    expect(out).toEqual([...plain])
  })

  test('fails with the old empty file id', async () => {
    const { StreamingDecryptor } = await import('../src/lib/crypto')
    const wire = frames()
    const dec = new StreamingDecryptor(ops.createDecryptor(fileKey, '', metadata), inProcessPort(ops))
    await expect(dec.pushFrame(wire[0])).rejects.toBeDefined()
  })
})
