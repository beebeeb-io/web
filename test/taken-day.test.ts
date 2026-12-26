/**
 * The day a photo or video was taken: which bytes core is asked about, and what becomes of its answer.
 * What the bytes themselves say is core's; its own tests cover that.
 */
import { beforeEach, describe, expect, test } from 'bun:test'
import type { TakenDayFound } from 'beebeeb-wasm'
import type { SyncNode } from '../src/lib/api'
import { applyOpToTree } from '../src/lib/sync/tree-ops'
import { mockModuleScoped } from './helpers/scoped-module-mock'

const DAY = 1_750_000_000_000
const HEAD = 262_144
const MB = 1024 * 1024

let inHead: () => TakenDayFound | undefined
let inMoov: () => TakenDayFound | undefined
const heads: Array<{ bytes: Uint8Array; name: string }> = []
const moovs: Uint8Array[] = []

await mockModuleScoped('../src/lib/crypto', import.meta.dir, {
  takenDayFromHead: async (bytes: Uint8Array, name: string) => {
    heads.push({ bytes, name })
    return inHead()
  },
  takenDayFromMoov: async (bytes: Uint8Array) => {
    moovs.push(bytes)
    return inMoov()
  },
})
const { takenDayOf } = await import('../src/lib/taken-day')

beforeEach(() => {
  inHead = () => undefined
  inMoov = () => undefined
  heads.length = 0
  moovs.length = 0
})

const fileOf = (parts: Uint8Array[], name: string, type: string) =>
  new File(parts as BlobPart[], name, { type, lastModified: DAY })

/** A box of a video: its size, its kind and what is in it. `wide`: with the size in 64 bits behind the kind. */
function box(kind: string, content: number, wide = false): Uint8Array {
  const header = wide ? 16 : 8
  const bytes = new Uint8Array(header + content).fill(7)
  const view = new DataView(bytes.buffer)
  view.setUint32(0, wide ? 1 : bytes.length)
  bytes.set(new TextEncoder().encode(kind), 4)
  if (wide) view.setBigUint64(8, BigInt(bytes.length))
  return bytes
}

describe('takenDayOf', () => {
  test('gives the moment core finds, and hands over the start of the file and its name', async () => {
    inHead = () => ({ ms: DAY })
    expect(await takenDayOf(fileOf([new Uint8Array(HEAD + 500)], 'Beach.jpg', 'image/jpeg'))).toBe(DAY)
    expect(heads.map((h) => [h.bytes.length, h.name])).toEqual([[HEAD, 'Beach.jpg']])
    expect(moovs).toHaveLength(0)
  })

  test('reads a clock time without a zone on the clock of this browser', async () => {
    inHead = () => ({ local: '2025-06-15T15:06:40' })
    expect(await takenDayOf(fileOf([new Uint8Array(20)], 'Beach.jpg', 'image/jpeg'))).toBe(
      new Date(2025, 5, 15, 15, 6, 40).getTime(),
    )
  })

  test('finds the clock of a video at the end of the file, and hands over that box from its header on', async () => {
    inHead = () => ({ moov: true })
    inMoov = () => ({ ms: DAY })
    const moov = box('moov', 120)
    const video = fileOf([box('ftyp', 16), box('mdat', HEAD, true), moov], 'Beach.mp4', 'video/mp4')
    expect(await takenDayOf(video)).toBe(DAY)
    expect(moovs).toEqual([moov])
  })

  test('hands over at most 1 MB of that box', async () => {
    inHead = () => ({ moov: true })
    inMoov = () => ({ ms: DAY })
    expect(await takenDayOf(fileOf([box('ftyp', 16), box('moov', MB)], 'Beach.mov', 'video/quicktime'))).toBe(DAY)
    expect(moovs.map((bytes) => bytes.length)).toEqual([MB])
  })

  test('takes the day in the name of a video whose clock says nothing', async () => {
    inHead = () => ({ ms: DAY, moov: true })
    expect(await takenDayOf(fileOf([box('ftyp', 16), box('moov', 120)], 'VID_20250615.mp4', 'video/mp4'))).toBe(DAY)
    expect(moovs).toHaveLength(1)

    // No such box at all, and one that says it is smaller than its own header.
    expect(await takenDayOf(fileOf([box('ftyp', 16)], 'VID_20250615.mp4', 'video/mp4'))).toBe(DAY)
    expect(await takenDayOf(fileOf([new Uint8Array(40).fill(2, 3, 4)], 'VID_20250615.mp4', 'video/mp4'))).toBe(DAY)
    expect(moovs).toHaveLength(1)
  })

  test('asks nothing about any other file', async () => {
    inHead = () => ({ ms: DAY })
    expect(await takenDayOf(fileOf([new Uint8Array(20)], 'notes.txt', 'text/plain'))).toBeNull()
    expect(await takenDayOf(fileOf([new Uint8Array(20)], 'IMG_20250615', ''))).toBeNull()
    expect(heads).toHaveLength(0)
  })

  test('has no day without an answer, after an error and for a day in the future, never the day the file changed', async () => {
    const photo = () => takenDayOf(fileOf([new Uint8Array(20)], 'Beach.jpg', 'image/jpeg'))
    expect(await photo()).toBeNull()
    inHead = () => {
      throw new Error('the worker stopped')
    }
    expect(await photo()).toBeNull()
    inHead = () => ({ ms: Date.now() + 3_600_000 })
    expect(await photo()).toBeNull()
    inHead = () => ({ local: '2199-01-01T00:00:00' })
    expect(await photo()).toBeNull()
  })
})

describe('a file_dates change in the sync tree', () => {
  const node = {
    id: 'f1', name_encrypted: 'sealed-1', is_folder: false, created_at: '2025-06-15T13:06:40Z', updated_at: '2026-01-02T00:00:00Z',
  } as unknown as SyncNode

  test('brings the name with the day in it and the moment of the upload; when the file changed stays', () => {
    const tree = new Map([['f1', node]])
    const payload = { id: 'f1', name_encrypted: 'sealed-2', created_at: '2026-01-02T00:00:00Z' }
    expect(applyOpToTree(tree, new Set(), 'file_dates', payload)).toBe('applied')
    expect(tree.get('f1')).toEqual({ ...node, name_encrypted: 'sealed-2', created_at: '2026-01-02T00:00:00Z' })
  })

  test('without that moment the old one stays, and a file that is not in the tree asks for nothing', () => {
    const tree = new Map([['f1', node]])
    applyOpToTree(tree, new Set(), 'file_dates', { id: 'f1', name_encrypted: 'sealed-2' })
    expect(tree.get('f1')).toEqual({ ...node, name_encrypted: 'sealed-2' })
    expect(applyOpToTree(tree, new Set(), 'file_dates', { id: 'in-trash', name_encrypted: 'sealed-3' })).toBe('applied')
    expect(tree.size).toBe(1)
  })
})
