// Wave 1 / task 02 (client version commitment): web reads what CLI 0.17.5 writes.
//
// CLI 0.17.5 writes v2 content frames and seals the file's name with the
// version commitment (the upload id of frame 0 and a counter). Core 57e8116
// opens v2 content only against that commitment, so every reader carries the
// whole authenticated metadata (pin, version id, counter) into
// startDecryptStream. Real core crypto, in process (test/helpers/wasm-crypto-mirror.ts);
// the frames are written by the same core writers the CLI uses
// (forNewItem + encryptNameForNewItemVersion; forTarget + encryptNameForTargetVersion).
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { installWasmCryptoMirror, loadWasm, pinMeta } from './helpers/wasm-crypto-mirror'
import { patternBytes, encryptFixture, legacyV1Frames } from './helpers/media-stream-fixtures'

const mirror = await installWasmCryptoMirror()
const wasm = loadWasm()
const { decryptEncryptedBytes, openFileMetadata, decryptVersionToBlob } = await import('../src/lib/encrypted-download')
const MASTER = new Uint8Array(32).map((_, i) => (i * 5 + 9) & 0xff)
// The web profile's chunk size (core's ladder); a file under it is one frame, so one case spans two.
const CHUNK = wasm.WasmChunkEncryptor.forNewItem(wasm.newOwnerItemId(MASTER), 1n, 'web').chunkSize
const KIND_FILE = 1

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let o = 0
  for (const p of parts) {
    out.set(p, o)
    o += p.length
  }
  return out
}

function chunksOf(plain: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = []
  for (let off = 0; off < plain.length; off += CHUNK) out.push(plain.slice(off, off + CHUNK))
  return out
}

interface Written {
  itemId: string
  fileKey: Uint8Array
  /** The sealed name carrying the commitment of THIS upload. */
  nameEncrypted: string
  wire: Uint8Array
  chunkCount: number
  plain: Uint8Array
}

/** A new file as CLI 0.17.5 writes it: v2 frames, then the name sealed with the commitment. */
function cliNewFile(plain: Uint8Array, name = 'cli.bin'): Written {
  const id = wasm.newOwnerItemId(MASTER)
  const enc = wasm.WasmChunkEncryptor.forNewItem(id, BigInt(plain.length), 'web')
  const frames = chunksOf(plain).map((c) => enc.pushChunk(c) as Uint8Array)
  const vc = enc.versionCommitment(null) as { versionId: Uint8Array; versionCounter: number }
  enc.finish()
  const nameEncrypted = wasm.encryptNameForNewItemVersion(id, name, 'application/octet-stream', 2, vc.versionId, vc.versionCounter)
  const fileKey = wasm.derive_file_key(MASTER, new TextEncoder().encode(id.idText)) as Uint8Array
  return { itemId: id.idText, fileKey, nameEncrypted, wire: concat(frames), chunkCount: frames.length, plain }
}

/** A replacement of that file (what a second `bb push` does): new frames under the next counter. */
function cliReplace(prev: Written, plain: Uint8Array, name = 'cli.bin'): Written {
  const resolved = wasm.resolveOwnedKey(MASTER, prev.itemId, KIND_FILE, null, prev.nameEncrypted, null, null, null, null) as {
    writeTarget: InstanceType<typeof wasm.WasmWriteTarget>
  }
  const target = resolved.writeTarget
  const enc = wasm.WasmChunkEncryptor.forTarget(target, BigInt(plain.length), 'web')
  const frames = chunksOf(plain).map((c) => enc.pushChunk(c) as Uint8Array)
  const vc = enc.versionCommitment(target.versionCounter ?? null) as { versionId: Uint8Array; versionCounter: number }
  enc.finish()
  const nameEncrypted = wasm.encryptNameForTargetVersion(target, name, 'application/octet-stream', vc.versionId, vc.versionCounter)
  return { ...prev, nameEncrypted, wire: concat(frames), chunkCount: frames.length, plain }
}

async function open(w: Written, metaName: string = w.nameEncrypted): Promise<Uint8Array> {
  const meta = await openFileMetadata(w.itemId, w.fileKey, metaName)
  return decryptEncryptedBytes(w.fileKey, meta.content, w.wire, w.chunkCount, w.plain.length, CHUNK)
}

describe('web reads a file CLI 0.17.5 wrote', () => {
  test('a v2 file with a commitment opens, and the reader passed the commitment on', async () => {
    const w = cliNewFile(patternBytes(CHUNK + 150))
    const before = mirror.decryptStreams.length
    const out = await open(w)
    expect(Array.from(out)).toEqual(Array.from(w.plain))
    const call = mirror.decryptStreams.slice(before).at(-1)!
    expect(call.metadata.pin).toBe(2)
    expect(call.metadata.versionId).toMatch(/^[0-9a-f]{24}$/)
    expect(call.metadata.versionCounter).toBe(1)
  })

  test('a v2 file does not open when the reader is given a pin and no commitment', async () => {
    const w = cliNewFile(patternBytes(150))
    await expect(
      decryptEncryptedBytes(w.fileKey, { fileId: w.itemId, metadata: pinMeta(2) }, w.wire, w.chunkCount, w.plain.length, CHUNK),
    ).rejects.toThrow()
  })

  test('a legacy v1 file (no format, no commitment) still opens', async () => {
    const fx = encryptFixture({ pin: 0, chunkSize: 64, plaintext: patternBytes(150) })
    const nameEncrypted = wasm.encrypt_name_for(fx.fileKey, 'old.bin', null, 0)
    const meta = await openFileMetadata(fx.fileId, fx.fileKey, nameEncrypted)
    expect(meta.content.metadata.pin).toBe(0)
    expect(meta.content.metadata.versionId).toBeNull()
    const out = await decryptEncryptedBytes(fx.fileKey, meta.content, concat(fx.frames), fx.chunkCount, fx.plaintext.length, 64)
    expect(Array.from(out)).toEqual(Array.from(fx.plaintext))
  })
})

describe('a past version opens with its own metadata', () => {
  const realFetch = globalThis.fetch
  const realWindow = (globalThis as { window?: unknown }).window
  let served: Uint8Array = new Uint8Array()
  let chunkCount = 0
  let chunkSize = CHUNK
  beforeEach(() => {
    // decryptVersionToBlob announces the finished decrypt on window.
    ;(globalThis as { window?: unknown }).window = new EventTarget()
    globalThis.fetch = (async () =>
      new Response(served, {
        status: 200,
        headers: { 'X-Chunk-Count': String(chunkCount), 'X-Chunk-Size': String(chunkSize), 'Content-Length': String(served.length) },
      })) as unknown as typeof fetch
  })
  afterEach(() => {
    ;(globalThis as { window?: unknown }).window = realWindow
    globalThis.fetch = realFetch
  })

  test('version 1 opens under its own version_metadata_encrypted, not under the replaced file\'s', async () => {
    const v1 = cliNewFile(patternBytes(150))
    const v2 = cliReplace(v1, patternBytes(100).map((b) => b ^ 0x5a))
    // The file's current metadata is version 2's; the versions list carries version 1's own.
    const current = await openFileMetadata(v2.itemId, v2.fileKey, v2.nameEncrypted)
    expect(current.content.metadata.versionCounter).toBe(2)
    served = v1.wire
    chunkCount = v1.chunkCount
    chunkSize = CHUNK

    // With the file's metadata, version 1's frames are refused (another upload's commitment).
    await expect(
      decryptVersionToBlob(v2.itemId, 'ver-1', v2.fileKey, v2.nameEncrypted, null, v1.chunkCount, v1.plain.length),
    ).rejects.toThrow()

    // With its own, they open, byte for byte.
    const blob = await decryptVersionToBlob(v2.itemId, 'ver-1', v2.fileKey, v2.nameEncrypted, null, v1.chunkCount, v1.plain.length, {
      versionMetadataEncrypted: v1.nameEncrypted,
    })
    expect(Array.from(new Uint8Array(await blob.arrayBuffer()))).toEqual(Array.from(v1.plain))
  })

  test('a version without its own metadata is not opened under the current upload\'s commitment', async () => {
    const v1 = cliNewFile(patternBytes(150))
    const v2 = cliReplace(v1, patternBytes(100).map((b) => b ^ 0x5a))
    served = v1.wire
    chunkCount = v1.chunkCount
    chunkSize = CHUNK
    for (const own of [undefined, null, '']) {
      const before = mirror.decryptStreams.length
      await decryptVersionToBlob(v2.itemId, 'ver-1', v2.fileKey, v2.nameEncrypted, null, v1.chunkCount, v1.plain.length, {
        versionMetadataEncrypted: own,
      }).catch(() => undefined)
      const call = mirror.decryptStreams.slice(before).at(-1)!
      expect(call.metadata.versionId).toBeNull()
      expect(call.metadata.versionCounter).toBeNull()
    }
  })

  test('a version without its own metadata opens with the file\'s (legacy v1 history)', async () => {
    const fx = encryptFixture({ pin: 0, chunkSize: 64, plaintext: patternBytes(150) })
    const nameEncrypted = wasm.encrypt_name_for(fx.fileKey, 'old.bin', null, 0)
    served = concat(fx.frames)
    chunkCount = fx.chunkCount
    chunkSize = 64
    for (const own of [undefined, null, '']) {
      const blob = await decryptVersionToBlob(fx.fileId, 'ver-0', fx.fileKey, nameEncrypted, null, fx.chunkCount, fx.plaintext.length, {
        versionMetadataEncrypted: own,
      })
      expect(Array.from(new Uint8Array(await blob.arrayBuffer()))).toEqual(Array.from(fx.plaintext))
    }
  })

  // rc-fix B: a file uploaded by today's web (v1 frames, no version metadata) and then replaced
  // by CLI 0.17.5: the FILE's name now carries pin 2 and a commitment, version 1 has neither.
  test('a v1-frame version without its own metadata opens under no pin, though the file is pinned 2', async () => {
    const v2 = cliNewFile(patternBytes(100).map((b) => b ^ 0x5a))
    const plain = patternBytes(150)
    const frames = legacyV1Frames(v2.fileKey, plain, 64)
    served = concat(frames)
    chunkCount = frames.length
    chunkSize = 64
    const fileMeta = await openFileMetadata(v2.itemId, v2.fileKey, v2.nameEncrypted)
    expect(fileMeta.content.metadata.pin).toBe(2)
    for (const own of [undefined, null, '']) {
      const before = mirror.decryptStreams.length
      const blob = await decryptVersionToBlob(v2.itemId, 'ver-0', v2.fileKey, v2.nameEncrypted, null, frames.length, plain.length, {
        versionMetadataEncrypted: own,
      })
      expect(Array.from(new Uint8Array(await blob.arrayBuffer()))).toEqual(Array.from(plain))
      const call = mirror.decryptStreams.slice(before).at(-1)!
      expect(call.metadata.pin).toBe(0)
      expect(call.metadata.versionId).toBeNull()
    }
  })

  test('a version WITH its own metadata keeps its pin and commitment', async () => {
    const v1 = cliNewFile(patternBytes(150))
    const v2 = cliReplace(v1, patternBytes(100).map((b) => b ^ 0x5a))
    served = v1.wire
    chunkCount = v1.chunkCount
    chunkSize = CHUNK
    const before = mirror.decryptStreams.length
    await decryptVersionToBlob(v2.itemId, 'ver-1', v2.fileKey, v2.nameEncrypted, null, v1.chunkCount, v1.plain.length, {
      versionMetadataEncrypted: v1.nameEncrypted,
    })
    const call = mirror.decryptStreams.slice(before).at(-1)!
    expect(call.metadata.pin).toBe(2)
    expect(call.metadata.versionCounter).toBe(1)
  })
})
