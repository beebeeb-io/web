/**
 * The container of a streamed ZIP: headers, sizes and the index. fflate compresses the files; its own
 * container writes every size and place in 32 bits, so an archive or a file over 4 GiB, or more than
 * 65,535 files, got an index that programs read wrongly. Here those values go in the Zip64 records.
 *
 * Files go in one after the other. A small archive is laid out as fflate does it.
 */
import { strToU8, type ZipInputFile } from 'fflate'

/** From here on a size, a place or a count no longer fits its old field; the field then says to look in the Zip64 record. */
export const ZIP32_BYTES = 0xffffffff
export const ZIP32_ENTRIES = 0xffff

/** The index goes out in pieces of about this size, not in one for each file. */
const INDEX_PIECE_BYTES = 256 * 1024

/** Deflate can make a file that does not compress a little larger. */
const DEFLATE_ROOM = 0.99

interface Entry {
  name: Uint8Array
  flags: number
  method: number
  time: number
  crc: number
  packed: number
  size: number
  at: number
  folder?: boolean
}

/** `[bytes, value]` one after the other; 8 bytes hold any size a file can have here. */
function record(length: number, fields: [bytes: 2 | 4 | 8, value: number][]): Uint8Array {
  const out = new Uint8Array(length)
  const view = new DataView(out.buffer)
  let at = 0
  for (const [bytes, value] of fields) {
    if (bytes === 2) view.setUint16(at, value, true)
    else if (bytes === 4) view.setUint32(at, value, true)
    else view.setBigUint64(at, BigInt(value), true)
    at += bytes
  }
  return out
}

/** Date and time as a ZIP keeps them: local time, in steps of two seconds, from 1980. */
function dosTime(d: Date): number {
  const year = Math.min(Math.max(d.getFullYear() - 1980, 0), 127)
  return (
    ((year << 25) | ((d.getMonth() + 1) << 21) | (d.getDate() << 16) |
      (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1)) >>> 0
  )
}

export class ZipArchive {
  private readonly entries: Entry[] = []
  private at = 0
  private open = false

  /** The limits are there for the tests: an archive of 4 GiB is too much for one. */
  constructor(
    private readonly write: (chunk: Uint8Array) => void,
    private readonly maxBytes = ZIP32_BYTES,
    private readonly maxEntries = ZIP32_ENTRIES,
  ) {}

  private put(chunk: Uint8Array): void {
    this.at += chunk.length
    if (chunk.length > 0) this.write(chunk)
  }

  /**
   * Starts a file; what is pushed into it goes to the archive. Resolves once its last piece is in.
   * `expectedBytes` is its size as far as known, Infinity when it is not: a program that reads the
   * archive from the front has to be told before the file that its sizes take 8 bytes.
   */
  add(file: ZipInputFile, expectedBytes: number, date = new Date()): Promise<void> {
    if (this.open) throw new Error('The file before this one is not finished.')
    const name = strToU8(file.filename)
    if (name.length > 0xffff) throw new Error('The name is too long for an archive.')
    this.open = true
    // Also when only its place does not fit: the index then has a Zip64 record for it, and some versions
    // of `unzip` then expect 8-byte sizes behind the file: with 4 bytes there they read into the next one and stop.
    const wide = this.at >= this.maxBytes || expectedBytes >= this.maxBytes * DEFLATE_ROOM
    const entry: Entry = {
      name,
      // Bit 3: crc and sizes follow the file. Bit 11: the name is UTF-8. fflate gives the level in bits 1 and 2.
      flags: ((file.flag ?? 0) << 1) | 8 | (name.length === file.filename.length ? 0 : 0x800),
      method: file.compression,
      time: dosTime(date),
      crc: 0,
      packed: 0,
      size: 0,
      at: this.at,
    }
    const start = record(30 + name.length + (wide ? 20 : 0), [
      [4, 0x04034b50], [2, wide ? 45 : 20], [2, entry.flags], [2, entry.method], [4, entry.time],
      [4, 0], [4, wide ? ZIP32_BYTES : 0], [4, wide ? ZIP32_BYTES : 0], [2, name.length], [2, wide ? 20 : 0],
    ])
    start.set(name, 30)
    if (wide) start.set(record(20, [[2, 1], [2, 16], [8, 0], [8, 0]]), 30 + name.length)
    this.put(start)

    return new Promise<void>((resolve, reject) => {
      file.ondata = (err, chunk, final) => {
        if (err) {
          reject(err)
          return
        }
        entry.packed += chunk.length
        this.put(chunk)
        if (!final) return
        entry.crc = file.crc
        entry.size = file.size
        const long = wide || entry.packed >= this.maxBytes || entry.size >= this.maxBytes
        this.put(record(long ? 24 : 16, [
          [4, 0x08074b50], [4, entry.crc], [long ? 8 : 4, entry.packed], [long ? 8 : 4, entry.size],
        ]))
        this.entries.push(entry)
        this.open = false
        resolve()
      }
    })
  }

  /** A folder of its own, for one that holds no files. `path` ends in a slash. */
  folder(path: string, date = new Date()): void {
    if (this.open) throw new Error('The file before this one is not finished.')
    const name = strToU8(path)
    if (name.length > 0xffff) throw new Error('The name is too long for an archive.')
    const flags = name.length === path.length ? 0 : 0x800
    const time = dosTime(date)
    const start = record(30 + name.length, [
      [4, 0x04034b50], [2, 20], [2, flags], [2, 0], [4, time], [4, 0], [4, 0], [4, 0], [2, name.length], [2, 0],
    ])
    start.set(name, 30)
    this.entries.push({ name, flags, method: 0, time, crc: 0, packed: 0, size: 0, at: this.at, folder: true })
    this.put(start)
  }

  /** Writes the index. */
  end(): void {
    if (this.open) throw new Error('The last file is not finished.')
    const start = this.at
    let rows: Uint8Array[] = []
    let waiting = 0
    const flush = () => {
      const piece = new Uint8Array(waiting)
      let to = 0
      for (const row of rows) {
        piece.set(row, to)
        to += row.length
      }
      rows = []
      waiting = 0
      this.put(piece)
    }
    for (const e of this.entries) {
      // In this order, and only what does not fit its own field.
      const long: [8, number][] = []
      const field = (value: number): number => {
        if (value < this.maxBytes) return value
        long.push([8, value])
        return ZIP32_BYTES
      }
      const size = field(e.size)
      const packed = field(e.packed)
      const at = field(e.at)
      const extra = long.length > 0 ? 4 + 8 * long.length : 0
      const version = extra > 0 ? 45 : 20
      const row = record(46 + e.name.length + extra, [
        [4, 0x02014b50], [2, version], [2, version], [2, e.flags], [2, e.method], [4, e.time],
        [4, e.crc], [4, packed], [4, size], [2, e.name.length], [2, extra], [2, 0], [2, 0], [2, 0],
        [4, e.folder ? 0x10 : 0], [4, at],
      ])
      row.set(e.name, 46)
      if (extra > 0) row.set(record(extra, [[2, 1], [2, 8 * long.length], ...long]), 46 + e.name.length)
      rows.push(row)
      waiting += row.length
      if (waiting >= INDEX_PIECE_BYTES) flush()
    }
    flush()

    const count = this.entries.length
    const end = this.at
    const bytes = end - start
    if (count >= this.maxEntries || bytes >= this.maxBytes || start >= this.maxBytes) {
      this.put(record(56, [
        [4, 0x06064b50], [8, 44], [2, 45], [2, 45], [4, 0], [4, 0], [8, count], [8, count], [8, bytes], [8, start],
      ]))
      this.put(record(20, [[4, 0x07064b50], [4, 0], [8, end], [4, 1]]))
    }
    const shown = count >= this.maxEntries ? ZIP32_ENTRIES : count
    this.put(record(22, [
      [4, 0x06054b50], [2, 0], [2, 0], [2, shown], [2, shown],
      [4, bytes >= this.maxBytes ? ZIP32_BYTES : bytes], [4, start >= this.maxBytes ? ZIP32_BYTES : start], [2, 0],
    ]))
  }
}
