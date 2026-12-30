// The container of an archive: laid out as before when it is small, with Zip64 records where a size, a place
// or the number of files does not fit. The limits are set low here; the records are the same as over 4 GiB.
import { describe, expect, test } from 'bun:test'
import { strToU8, unzipSync, ZipDeflate, ZipPassThrough } from 'fflate'
import { ZipArchive } from '../src/lib/download/zip-archive'

type File = { name: string; text: string; deflate?: boolean; expected?: number; folder?: boolean }

async function pack(files: File[], maxBytes?: number, maxEntries?: number): Promise<Uint8Array> {
  const parts: Uint8Array[] = []
  const archive = new ZipArchive((chunk) => { parts.push(chunk.slice()) }, maxBytes, maxEntries)
  for (const f of files) {
    if (f.folder) {
      archive.folder(f.name)
      continue
    }
    const entry = f.deflate ? new ZipDeflate(f.name, { level: 1 }) : new ZipPassThrough(f.name)
    const bytes = strToU8(f.text)
    const done = archive.add(entry, f.expected ?? bytes.length)
    entry.push(bytes.subarray(0, 3), false)
    entry.push(bytes.subarray(3), true)
    await done
  }
  archive.end()
  return new Uint8Array(await new Blob(parts as BlobPart[]).arrayBuffer())
}

/** Reads an archive the way the format says: from the end, and in the Zip64 record only what its own field does not hold. */
function read(bytes: Uint8Array): { name: string; data: Uint8Array; method: number; local64: boolean }[] {
  const v = new DataView(bytes.buffer)
  const big = (at: number) => Number(v.getBigUint64(at, true))
  const eocd = bytes.length - 22
  expect(v.getUint32(eocd, true)).toBe(0x06054b50)
  let count = v.getUint16(eocd + 10, true)
  let start = v.getUint32(eocd + 16, true)
  let size = v.getUint32(eocd + 12, true)
  if (count === 0xffff || start === 0xffffffff || size === 0xffffffff) {
    expect(v.getUint32(eocd - 20, true)).toBe(0x07064b50)
    const at = big(eocd - 12)
    expect(v.getUint32(at, true)).toBe(0x06064b50)
    expect(at + 56).toBe(eocd - 20)
    count = big(at + 32)
    size = big(at + 40)
    start = big(at + 48)
  }
  const out = []
  let at = start
  for (let i = 0; i < count; i++) {
    expect(v.getUint32(at, true)).toBe(0x02014b50)
    const nameLength = v.getUint16(at + 28, true)
    const extraLength = v.getUint16(at + 30, true)
    const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength))
    let extra = at + 46 + nameLength + 4
    const field = (value: number) => {
      if (value !== 0xffffffff) return value
      extra += 8
      return big(extra - 8)
    }
    const full = field(v.getUint32(at + 24, true))
    const packed = field(v.getUint32(at + 20, true))
    const local = field(v.getUint32(at + 42, true))
    expect(extra).toBe(at + 46 + nameLength + (extraLength || 4))
    expect(v.getUint32(local, true)).toBe(0x04034b50)
    const localExtra = v.getUint16(local + 28, true)
    const from = local + 30 + v.getUint16(local + 26, true) + localExtra
    const after = from + packed
    expect(v.getUint32(after, true)).toBe(0x08074b50)
    expect(v.getUint32(after + 4, true)).toBe(v.getUint32(at + 16, true))
    if (localExtra > 0) expect([big(after + 8), big(after + 16)]).toEqual([packed, full])
    out.push({ name, data: bytes.slice(from, after), method: v.getUint16(at + 10, true), local64: localExtra > 0 })
    at += 46 + nameLength + extraLength
  }
  expect(at).toBe(start + size)
  return out
}

const FILES: File[] = [
  { name: 'a/one.txt', text: 'one one one one one one one one', deflate: true },
  { name: 'a/twee-é.txt', text: 'the second file' },
  { name: 'empty', text: '' },
]

describe('ZipArchive', () => {
  test('a small archive has no Zip64 records and opens with fflate', async () => {
    const bytes = await pack(FILES)
    const opened = unzipSync(bytes)
    expect(Object.keys(opened)).toEqual(FILES.map((f) => f.name))
    for (const f of FILES) expect(new TextDecoder().decode(opened[f.name])).toBe(f.text)
    expect(read(bytes).some((e) => e.local64)).toBe(false)
  })

  test('a folder of its own opens with fflate, also with the low limits', async () => {
    const files: File[] = [
      { name: 'empty/', text: '', folder: true },
      { name: 'a.txt', text: 'hello' },
    ]
    const small = await pack(files)
    const opened = unzipSync(small)
    expect(Object.keys(opened)).toEqual(['empty/', 'a.txt'])
    expect(opened['empty/'].length).toBe(0)
    expect(new TextDecoder().decode(opened['a.txt'])).toBe('hello')

    // The archive's own sizes and count go wide; the two tiny entries stay as they are.
    expect(Object.keys(unzipSync(await pack(files, 64)))).toEqual(['empty/', 'a.txt'])
    expect(Object.keys(unzipSync(await pack(files, undefined, 2)))).toEqual(['empty/', 'a.txt'])
  })

  test('sizes and places over the limit stand in the Zip64 records', async () => {
    const files = read(await pack(FILES, 16))
    expect(files.map((f) => f.name)).toEqual(FILES.map((f) => f.name))
    // The first by its size, the others by their place: each has 8-byte sizes before and behind it.
    expect(files.map((f) => f.local64)).toEqual([true, true, true])
    expect(new TextDecoder().decode(files[1].data)).toBe(FILES[1].text)
    expect(files[2].data.length).toBe(0)
  })

  test('a size that is not known before the file is announced as 8 bytes', async () => {
    const [file] = read(await pack([{ name: 'one', text: 'one', expected: Infinity }]))
    expect(file.local64).toBe(true)
    expect(new TextDecoder().decode(file.data)).toBe('one')
  })

  test('more files than the old count holds', async () => {
    const many = Array.from({ length: 40 }, (_, i) => ({ name: `f${i}`, text: `file ${i}` }))
    const files = read(await pack(many, undefined, 40))
    expect(files.length).toBe(40)
    expect(new TextDecoder().decode(files[39].data)).toBe('file 39')
  })

  test('a file cannot start before the last one is finished', () => {
    const archive = new ZipArchive(() => {})
    void archive.add(new ZipPassThrough('one'), 1)
    expect(() => archive.add(new ZipPassThrough('two'), 1)).toThrow()
    expect(() => archive.end()).toThrow()
  })
})
