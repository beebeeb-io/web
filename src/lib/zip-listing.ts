/**
 * zip-listing — reads a `.zip` archive's file listing (names, sizes, folders)
 * from its Central Directory alone, without decompressing or extracting any
 * entry. Reads are bounded: only the tail that can hold the End Of Central
 * Directory is read to find it, then at most `MAX_CENTRAL_DIRECTORY_BYTES` of
 * the directory itself, and never past the end of the archive. A Blob is read
 * through `slice`; any other source through `ArchiveBytes`.
 *
 * Large archives (ZIP64) work: the EOCD locator points at the 64-bit record
 * for the real entry count, directory size and directory offset, and an entry
 * whose size is `0xffffffff` is looked up in its ZIP64 extra field.
 */

export interface ZipEntryInfo {
  /** Full path within the archive, as stored (e.g. "photos/2024/img.jpg"). */
  name: string
  isDirectory: boolean
  /** `null` when the archive marks the size as large but gives no value. */
  compressedSize: number | null
  uncompressedSize: number | null
}

export interface ZipListing {
  entries: ZipEntryInfo[]
  /** Total entry count the archive's own record declares — may be
   *  larger than `entries.length` when the listing was truncated. */
  totalEntries: number
  /** True when `entries` is not the complete listing — either the Central
   *  Directory itself was larger than this reader will read
   *  (`MAX_CENTRAL_DIRECTORY_BYTES`), or the parsed entries were capped for
   *  display (`MAX_LISTED_ENTRIES`). */
  truncated: boolean
}

/** Bytes of an archive, read a piece at a time. */
export interface ArchiveBytes {
  size: number
  read(offset: number, length: number): Promise<Uint8Array>
}

const EOCD_SIGNATURE = 0x06054b50
const EOCD_FIXED_SIZE = 22
/** The ZIP format's own hard ceiling on an EOCD comment (a 16-bit length
 * field) — this is what bounds the tail-search window, not an arbitrary
 * choice. */
const MAX_EOCD_COMMENT_BYTES = 65535
export const EOCD_SEARCH_WINDOW_BYTES = EOCD_FIXED_SIZE + MAX_EOCD_COMMENT_BYTES

const CENTRAL_DIR_SIGNATURE = 0x02014b50
const CENTRAL_DIR_FIXED_SIZE = 46

/** Central Directory bytes read cap — generous for any realistic upload
 * (a CD entry is ~50-100 bytes; 8MB covers on the order of 100k+ entries)
 * while still being a hard bound, never "read however much the archive
 * claims to have". An archive whose CD is bigger than this gets an honest
 * partial listing (`truncated: true`), never an unbounded read. */
export const MAX_CENTRAL_DIRECTORY_BYTES = 8 * 1024 * 1024

/** Display cap — independent of the byte cap above (a pathological archive
 * could have millions of tiny-named entries well within the byte cap). */
export const MAX_LISTED_ENTRIES = 500

export interface EocdRecord {
  totalEntries: number
  centralDirectorySize: number
  centralDirectoryOffset: number
  /** Where the record starts in the bytes given. */
  at: number
  /** True when a field holds the large-archive marker (0xffff / 0xffffffff). */
  wide: boolean
}

/**
 * Locates the End Of Central Directory record within `tail` (bytes read
 * from the END of the archive — see `readZipListing`) and returns its
 * entry-count/size/offset fields, or `null` when no valid EOCD is found
 * (not a ZIP file at all, or one too corrupt to trust). A record whose
 * fields hold the large-archive markers is returned with `wide: true`; the
 * real values live in the ZIP64 record it points at.
 *
 * Scans BACKWARD from the end of `tail`, because the EOCD's own comment
 * field can contain the signature earlier in the buffer — the validity check
 * (`at + EOCD_FIXED_SIZE + commentLength === tail.length`) guards this.
 */
export function findEocdInTail(tail: Uint8Array): EocdRecord | null {
  if (tail.length < EOCD_FIXED_SIZE) return null
  const view = new DataView(tail.buffer, tail.byteOffset, tail.byteLength)

  for (let i = tail.length - EOCD_FIXED_SIZE; i >= 0; i--) {
    if (view.getUint32(i, true) !== EOCD_SIGNATURE) continue
    const commentLength = view.getUint16(i + 20, true)
    if (i + EOCD_FIXED_SIZE + commentLength !== tail.length) continue // not the real EOCD — keep scanning backward

    const totalEntries = view.getUint16(i + 10, true)
    const centralDirectorySize = view.getUint32(i + 12, true)
    const centralDirectoryOffset = view.getUint32(i + 16, true)
    const wide =
      totalEntries === 0xffff ||
      centralDirectorySize === 0xffffffff ||
      centralDirectoryOffset === 0xffffffff

    return { totalEntries, centralDirectorySize, centralDirectoryOffset, at: i, wide }
  }
  return null
}

/** The real values of a large archive. The pointer to them stands right before the last record. */
async function largeRecord(from: ArchiveBytes, tail: Uint8Array, eocdAt: number) {
  const at = eocdAt - 20
  const view = new DataView(tail.buffer, tail.byteOffset, tail.byteLength)
  if (at < 0 || view.getUint32(at, true) !== 0x07064b50) return null
  const place = Number(view.getBigUint64(at + 8, true))
  if (place + 56 > from.size) return null
  const bytes = await from.read(place, 56)
  const record = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (record.getUint32(0, true) !== 0x06064b50) return null
  const big = (offset: number) => Number(record.getBigUint64(offset, true))
  return { totalEntries: big(32), centralDirectorySize: big(40), centralDirectoryOffset: big(48) }
}

/** MS-DOS directory attribute bit (external attributes, low byte, bit 4) —
 * used as a fallback for archives that never bothered to write the
 * conventional trailing "/" (rare, but real: some Windows zippers omit
 * it). */
const MSDOS_DIRECTORY_BIT = 0x10

/** The sizes of an entry whose Central Directory fields hold `0xffffffff`,
 * taken from its ZIP64 extra field (id 1: full size first, then packed). */
function zip64Sizes(
  extra: Uint8Array,
  needUncompressed: boolean,
  needCompressed: boolean,
): { uncompressed: number | null; compressed: number | null } {
  const view = new DataView(extra.buffer, extra.byteOffset, extra.byteLength)
  let offset = 0
  while (offset + 4 <= extra.length) {
    const id = view.getUint16(offset, true)
    const size = view.getUint16(offset + 2, true)
    const start = offset + 4
    const end = start + size
    if (end > extra.length) break
    if (id === 0x0001) {
      let at = start
      let uncompressed: number | null = null
      let compressed: number | null = null
      if (needUncompressed && at + 8 <= end) {
        uncompressed = Number(view.getBigUint64(at, true))
        at += 8
      }
      if (needCompressed && at + 8 <= end) {
        compressed = Number(view.getBigUint64(at, true))
      }
      return { uncompressed, compressed }
    }
    offset = end
  }
  return { uncompressed: null, compressed: null }
}

/**
 * Parses sequential Central Directory File Header entries starting at the
 * very beginning of `cdBytes` (already sliced at the Central Directory's
 * offset). Stops early — returning whatever was parsed so far, never
 * throwing — the moment a header doesn't match the expected signature, or
 * once `maxEntries` have been read.
 */
export function parseCentralDirectoryEntries(cdBytes: Uint8Array, maxEntries: number): ZipEntryInfo[] {
  const entries: ZipEntryInfo[] = []
  const view = new DataView(cdBytes.buffer, cdBytes.byteOffset, cdBytes.byteLength)
  let offset = 0

  while (entries.length < maxEntries && offset + CENTRAL_DIR_FIXED_SIZE <= cdBytes.length) {
    if (view.getUint32(offset, true) !== CENTRAL_DIR_SIGNATURE) break

    const generalPurposeFlag = view.getUint16(offset + 8, true)
    const rawCompressed = view.getUint32(offset + 20, true)
    const rawUncompressed = view.getUint32(offset + 24, true)
    const nameLength = view.getUint16(offset + 28, true)
    const extraLength = view.getUint16(offset + 30, true)
    const commentLength = view.getUint16(offset + 32, true)
    const externalAttributes = view.getUint32(offset + 38, true)

    const nameStart = offset + CENTRAL_DIR_FIXED_SIZE
    const nameEnd = nameStart + nameLength
    if (nameEnd > cdBytes.length) break // truncated read — stop, keep what we have

    // Bit 11 of the general-purpose flag (0x0800) means the name/comment
    // are UTF-8; otherwise assume the historical IBM Code Page 437
    // default, approximated here with latin1 (exact for the printable
    // ASCII range every test fixture and the overwhelming majority of
    // real filenames use — a documented approximation, not a full CP437
    // table, for the rare non-ASCII legacy-encoded name).
    const isUtf8 = (generalPurposeFlag & 0x0800) !== 0
    const nameBytes = cdBytes.subarray(nameStart, nameEnd)
    const name = isUtf8 ? new TextDecoder('utf-8').decode(nameBytes) : latin1Decode(nameBytes)

    let compressedSize: number | null = rawCompressed
    let uncompressedSize: number | null = rawUncompressed
    if (rawCompressed === 0xffffffff || rawUncompressed === 0xffffffff) {
      const extraEnd = Math.min(cdBytes.length, nameEnd + extraLength)
      const sizes = zip64Sizes(
        cdBytes.subarray(nameEnd, extraEnd),
        rawUncompressed === 0xffffffff,
        rawCompressed === 0xffffffff,
      )
      if (rawUncompressed === 0xffffffff) uncompressedSize = sizes.uncompressed
      if (rawCompressed === 0xffffffff) compressedSize = sizes.compressed
    }

    const isDirectory = name.endsWith('/') || (externalAttributes & MSDOS_DIRECTORY_BIT) !== 0

    entries.push({ name, isDirectory, compressedSize, uncompressedSize })

    offset = nameEnd + extraLength + commentLength
  }

  return entries
}

function latin1Decode(bytes: Uint8Array): string {
  let s = ''
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]!)
  return s
}

function asBytes(from: Blob | ArchiveBytes): ArchiveBytes {
  if ('read' in from) return from
  return {
    size: from.size,
    async read(offset, length) {
      return new Uint8Array(await from.slice(offset, offset + length).arrayBuffer())
    },
  }
}

async function readWithin(from: ArchiveBytes, offset: number, length: number): Promise<Uint8Array> {
  const start = Math.max(0, Math.min(offset, from.size))
  const end = Math.max(start, Math.min(offset + length, from.size))
  if (end === start) return new Uint8Array(0)
  const bytes = await from.read(start, end - start)
  return bytes.length > end - start ? bytes.subarray(0, end - start) : bytes
}

/**
 * Reads a `.zip` archive's file listing from its Central Directory alone —
 * see this file's top comment for the bounded-read strategy. Returns `null`
 * when the archive isn't a valid ZIP this reader can parse at all, or when
 * its large-archive record is missing or unreadable.
 */
export async function readZipListing(from: Blob | ArchiveBytes): Promise<ZipListing | null> {
  const source = asBytes(from)
  const tailSize = Math.min(source.size, EOCD_SEARCH_WINDOW_BYTES)
  const tail = await readWithin(source, source.size - tailSize, tailSize)
  const eocd = findEocdInTail(tail)
  if (!eocd) return null

  let totalEntries = eocd.totalEntries
  let centralDirectorySize = eocd.centralDirectorySize
  let centralDirectoryOffset = eocd.centralDirectoryOffset

  if (eocd.wide) {
    const large = await largeRecord(source, tail, eocd.at)
    if (large) {
      totalEntries = large.totalEntries
      centralDirectorySize = large.centralDirectorySize
      centralDirectoryOffset = large.centralDirectoryOffset
    } else if (
      eocd.totalEntries !== 0xffff ||
      eocd.centralDirectorySize === 0xffffffff ||
      eocd.centralDirectoryOffset === 0xffffffff
    ) {
      return null
    }
  }

  if (
    !Number.isFinite(centralDirectoryOffset) ||
    centralDirectoryOffset < 0 ||
    centralDirectoryOffset > source.size
  ) {
    return null
  }

  const cdReadSize = Math.min(centralDirectorySize, MAX_CENTRAL_DIRECTORY_BYTES, source.size - centralDirectoryOffset)
  const cdBytes = await readWithin(source, centralDirectoryOffset, Math.max(0, cdReadSize))
  const parsed = parseCentralDirectoryEntries(cdBytes, MAX_LISTED_ENTRIES)

  const byteCapHit = centralDirectorySize > MAX_CENTRAL_DIRECTORY_BYTES
  const displayCapHit = totalEntries > parsed.length
  return {
    entries: parsed,
    totalEntries,
    truncated: byteCapHit || displayCapHit,
  }
}
