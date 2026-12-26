// The days of Photos: the moment each photo was taken, packed for the browser's store, and the groups the page shows.

/** What the index holds about one photo. */
export interface PhotoDay {
  /** `sealedHash` of the record the moment was read from. */
  hash: string
  /** When it was taken, in milliseconds since 1970 in UTC; null when nothing says so. */
  takenMs: number | null
}

/** By photo id. */
export type PhotoDays = Map<string, PhotoDay>

/** `BBPDX1` and two zero bytes. */
const HEADER = Uint8Array.of(0x42, 0x42, 0x50, 0x44, 0x58, 0x31, 0, 0)
/** Per photo: the id (16), the hash (8) and the moment (8), the highest byte first. */
const ENTRY_BYTES = 32
/** The smallest 64-bit number stands for "no day". */
const NO_DAY = -(2n ** 63n)
/** The end of the year 9999. A record writes a year in four digits, so what lies further away is no moment. */
const LAST_MOMENT = 253_402_300_799_999

const ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const HASH = /^[0-9a-f]{16}$/

function isMoment(ms: number | null | undefined): ms is number {
  return typeof ms === 'number' && Number.isInteger(ms) && Math.abs(ms) <= LAST_MOMENT
}

const hex32 = (value: number) => value.toString(16).padStart(8, '0')

/** An entry without a proper id or hash is left out: its photo is read again next time. */
export function encodeDays(days: PhotoDays): Uint8Array {
  const entries = [...days].filter(([id, day]) => ID.test(id) && HASH.test(day.hash))
  const bytes = new Uint8Array(HEADER.length + entries.length * ENTRY_BYTES)
  bytes.set(HEADER)
  const view = new DataView(bytes.buffer)
  let at = HEADER.length
  for (const [id, { hash, takenMs }] of entries) {
    const hex = id.replaceAll('-', '') + hash
    for (let i = 0; i < hex.length; i += 8) {
      view.setUint32(at + i / 2, Number.parseInt(hex.slice(i, i + 8), 16))
    }
    view.setBigInt64(at + 24, isMoment(takenMs) ? BigInt(takenMs) : NO_DAY)
    at += ENTRY_BYTES
  }
  return bytes
}

/** An unknown header, or a length that doesn't fit, gives an empty index. */
export function decodeDays(bytes: Uint8Array): PhotoDays {
  const days: PhotoDays = new Map()
  if ((bytes.length - HEADER.length) % ENTRY_BYTES !== 0) return days
  if (!HEADER.every((byte, i) => bytes[i] === byte)) return days
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  for (let at = HEADER.length; at < bytes.length; at += ENTRY_BYTES) {
    let hex = ''
    for (let i = 0; i < 24; i += 4) hex += hex32(view.getUint32(at + i))
    const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
    const moment = Number(view.getBigInt64(at + 24))
    days.set(id, { hash: hex.slice(32), takenMs: isMoment(moment) ? moment : null })
  }
  return days
}

/** 64 bits of a sealed text, only to see that it changed: FNV-1a from its start and from its end. */
export function sealedHash(text: string): string {
  let fromStart = 0x811c9dc5
  let fromEnd = 0x811c9dc5
  for (let i = 0, last = text.length - 1; i <= last; i++) {
    fromStart = Math.imul(fromStart ^ text.charCodeAt(i), 0x01000193)
    fromEnd = Math.imul(fromEnd ^ text.charCodeAt(last - i), 0x01000193)
  }
  return hex32(fromStart >>> 0) + hex32(fromEnd >>> 0)
}

/** By row: a refresh keeps the rows that did not change, and a name is a long text. */
const hashes = new WeakMap<object, string>()

function hashOf(file: { name_encrypted: string }): string {
  let hash = hashes.get(file)
  if (hash === undefined) {
    hash = sealedHash(file.name_encrypted)
    hashes.set(file, hash)
  }
  return hash
}

/** `created_at` lies further than this before the upload only when the app of the upload gave the date of the photo. */
const GIVEN_BEFORE_UPLOAD_MS = 60_000

/** The date an app gave a photo, null when the server has the moment of the upload there. */
function givenMoment(file: { created_at: string; uploaded_at?: string }): number | null {
  const given = Date.parse(file.created_at)
  return Date.parse(file.uploaded_at ?? '') - given > GIVEN_BEFORE_UPLOAD_MS ? given : null
}

/** Where a photo stands: the moment it was taken, else the moment of its upload. */
export function photoMoment(file: { id: string; created_at: string }, days: PhotoDays): number {
  return days.get(file.id)?.takenMs ?? (Date.parse(file.created_at) || 0)
}

/**
 * The index after the names were read, with only the photos of the list. A record without a day leaves the date an app
 * gave: the photo then stands in its place too when that date has gone into the record and the record is not read yet.
 * A photo whose record has no day any more, because an older app renamed it, keeps the day it had; one that can't be
 * read now keeps its entry. Gives `before` itself back when nothing changed.
 */
export function nextPhotoDays(
  files: { id: string; name_encrypted: string; created_at: string; uploaded_at?: string }[],
  read: Map<string, { takenMs: number | null }>,
  before: PhotoDays,
): PhotoDays {
  const next: PhotoDays = new Map()
  let changed = false
  for (const file of files) {
    const { id } = file
    const known = before.get(id)
    const record = read.get(id)
    if (!record) {
      if (known) next.set(id, known)
      continue
    }
    const hash = hashOf(file)
    const takenMs = isMoment(record.takenMs) ? record.takenMs : (givenMoment(file) ?? known?.takenMs ?? null)
    if (known && known.hash === hash && known.takenMs === takenMs) {
      next.set(id, known)
    } else {
      next.set(id, { hash, takenMs })
      changed = true
    }
  }
  return changed || next.size !== before.size ? next : before
}

export interface Day {
  /** Midnight at its start, in the zone of the browser. */
  startMs: number
  ids: string[]
}

export interface Month {
  /** 1 to 12. */
  month: number
  days: Day[]
}

export interface Year {
  year: number
  months: Month[]
}

/** Newest first, down to the photos of one day; the same moment goes by id. In the zone of the browser. */
export function groupPhotoDays(rows: { id: string; ms: number }[]): Year[] {
  const newestFirst = [...rows].sort((a, b) => b.ms - a.ms || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const years: Year[] = []
  let day: Day | undefined
  for (const { id, ms } of newestFirst) {
    // The rows come newest first, so only one from before this midnight begins another day.
    if (!day || ms < day.startMs) {
      const date = new Date(ms)
      const year = date.getFullYear()
      const month = date.getMonth() + 1
      let ofYear = years.at(-1)
      if (!ofYear || ofYear.year !== year) {
        ofYear = { year, months: [] }
        years.push(ofYear)
      }
      let ofMonth = ofYear.months.at(-1)
      if (!ofMonth || ofMonth.month !== month) {
        ofMonth = { month, days: [] }
        ofYear.months.push(ofMonth)
      }
      day = { startMs: date.setHours(0, 0, 0, 0), ids: [] }
      ofMonth.days.push(day)
    }
    day.ids.push(id)
  }
  return years
}
