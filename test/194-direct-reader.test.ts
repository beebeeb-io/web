import { afterEach, expect, test } from 'bun:test'
import { mockModuleScoped } from './helpers/scoped-module-mock'
import { hexToBytes, installWasmCryptoMirror, toHex } from './helpers/wasm-crypto-mirror'

const mirror = await installWasmCryptoMirror()
const { wasm } = mirror
// Core 57e8116 opens v2 content only against the commitment sealed in the name, so each file is made
// like a new upload: a new owner item, core's frames, the name sealed with the commitment.
function made(length: number, chunk: number) {
  const master = new Uint8Array(32).fill(3)
  const id = wasm.newOwnerItemId(master)
  const plain = new Uint8Array(length).map((_, i) => (i * 7 + 1) & 0xff)
  const enc = wasm.WasmChunkEncryptor.withChunkSize(master, id.idText, BigInt(length), BigInt(chunk))
  const frames: Uint8Array[] = []
  for (let off = 0; off < length; off += chunk) frames.push(enc.pushChunk(plain.slice(off, off + chunk)) as Uint8Array)
  const vc = enc.versionCommitment(null) as { versionId: Uint8Array; versionCounter: number }
  enc.finish()
  return {
    file_id: id.idText,
    file_key_hex: toHex(wasm.derive_file_key(master, new TextEncoder().encode(id.idText)) as Uint8Array),
    plaintext_hex: toHex(plain),
    frames,
    name: wasm.encryptNameForNewItemVersion(id, 'direct.bin', null, 2, vc.versionId, vc.versionCounter),
  }
}
const single = made(40, 64)
const multi = made(96, 32)
const pair = { host: 's3.storage.test', bucket: 'bb-01' }
let initFailure = false
await mockModuleScoped('../src/lib/direct/session', import.meta.dir, {
  getDirectSession: async () => {
    if (initFailure) throw new Error('Direct transport initialization failed')
    const controller = new AbortController()
    return { wasm, controller, apiBase: 'http://api.test', current: () => true,
      cache: new wasm.WasmDirectDiscoveryCache(), health: new wasm.WasmDirectHealth() }
  },
})
await mockModuleScoped('../src/lib/direct/allowlist', import.meta.dir, { configuredPairs: () => [pair] })
await mockModuleScoped('../src/lib/api', import.meta.dir, { getToken: () => null, getApiUrl: () => 'http://api.test' })
await mockModuleScoped('../src/lib/decrypt-events', import.meta.dir, { dispatchDecrypted: () => {} })
const { decryptToBlob } = await import('../src/lib/encrypted-download')
const original = globalThis.fetch
let calls: string[] = []
afterEach(() => { globalThis.fetch = original; initFailure = false; calls = [] })

for (const mode of ['recover', 'init', 'truncated'] as const) {
  const fallback = mode === 'init'
  test(`${mode}: direct reader authenticates content and checks completion`, async () => {
    initFailure = fallback
    const vector = mode === 'truncated' ? multi : single
    const name = vector.name
    const healthy = vector.frames[0].slice()
    const bad = healthy.slice(); bad[bad.length - 1] ^= 1
    const size = healthy.length - 28
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input); calls.push(url)
      if (url.endsWith('capabilities')) return Response.json({ download: ['object-download-v1'], storage_hosts: [pair.host], storage_buckets: [pair] })
      if (url.endsWith('download-grants')) return Response.json({ transport: 'object-download-v1', file_id: vector.file_id,
        object_version_id: '22222222-2222-4222-8222-222222222222', chunk_count: 1, chunk_size: size,
        original_size: size, encrypted_size: healthy.length, next_index: null,
        grants: [{ index: 0, method: 'GET', length: healthy.length, expires_at: new Date(Date.now() + 300000).toISOString(), url: 'https://s3.storage.test/bb-01/frame' }] })
      const bytes = url.startsWith('https://s3.') ? bad : healthy
      return new Response(bytes.slice(), { headers: { 'Content-Length': String(bytes.length), 'X-Chunk-Count': '1', 'X-Chunk-Size': String(size) } })
    }) as typeof fetch
    const download = decryptToBlob(vector.file_id, hexToBytes(vector.file_key_hex), name, null, 1, size)
    if (mode === 'truncated') {
      await expect(download).rejects.toThrow()
      expect(calls.filter(url => url.includes('/chunks/0?object_version_id=')).length).toBe(1)
      return
    }
    const result = await download
    expect(toHex(new Uint8Array(await result.plaintext.arrayBuffer()))).toBe(vector.plaintext_hex)
    expect(calls.filter(url => url.endsWith('/download')).length).toBe(fallback ? 1 : 0)
    expect(calls.filter(url => url.includes('/chunks/0?object_version_id=')).length).toBe(fallback ? 0 : 1)
  })
}
