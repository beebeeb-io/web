/**
 * The day a photo or video was taken, asked once when it is uploaded.
 *
 * Core finds it: in the photo, in the clock of the video, else in the name of the file. This module reads the few
 * bytes core asks for, and puts a clock time without a zone in the zone of this browser. When the file was last
 * changed is never used: a copy has the day of the copy there.
 */
import type { TakenDayFound } from 'beebeeb-wasm'
import { takenDayFromHead, takenDayFromMoov } from './crypto'

/** How much of the start of a file core reads. */
const HEAD_BYTES = 262_144
/** How much of the `moov` box of a video is read: its clock stands in front. */
const MOOV_BYTES = 1024 * 1024
/** How many boxes are passed on the way to `moov`. */
const MAX_BOXES = 64

/** The moment in milliseconds since 1970 (UTC). Null for any other file, for one without a day, and for one that can't be read. */
export async function takenDayOf(file: File): Promise<number | null> {
  if (!file.type.startsWith('image/') && !file.type.startsWith('video/')) return null
  const nowMs = Date.now()
  try {
    const found = await takenDayFromHead(await bytesOf(file, 0, HEAD_BYTES), file.name, nowMs)
    const moov = found?.moov ? await moovOf(file) : null
    const inMoov = moov ? momentOf(await takenDayFromMoov(moov, nowMs), nowMs) : null
    // Of a video, `found` itself is what the name says.
    return inMoov ?? momentOf(found, nowMs)
  } catch {
    return null
  }
}

/** Null without a day, and for one before 1970 or in the future. */
function momentOf(day: TakenDayFound | undefined, nowMs: number): number | null {
  const ms = day?.ms ?? (day?.local === undefined ? NaN : onThisClock(day.local))
  return ms >= 0 && ms <= nowMs ? ms : null
}

/** "2025-06-15T15:06:40" on the clock of this browser. */
function onThisClock(local: string): number {
  const [year, month, date, hour, minute, second] = local.split(/[-T:]/).map(Number)
  return new Date(year, month - 1, date, hour, minute, second).getTime()
}

async function bytesOf(file: File, from: number, length: number): Promise<Uint8Array> {
  return new Uint8Array(await file.slice(from, from + length).arrayBuffer())
}

/** The `moov` box from its own header on, found by passing the boxes in front of it. */
async function moovOf(file: File): Promise<Uint8Array | null> {
  let at = 0
  for (let passed = 0; passed < MAX_BOXES; passed++) {
    const header = await bytesOf(file, at, 16)
    if (header.length < 8) return null
    const view = new DataView(header.buffer)
    const short = view.getUint32(0)
    const headerBytes = short === 1 ? 16 : 8
    if (header.length < headerBytes) return null
    // 0: the box goes on to the end of the file. 1: its size stands behind its kind, in 64 bits.
    const size = short === 0 ? file.size - at : short === 1 ? Number(view.getBigUint64(8)) : short
    if (size < headerBytes) return null
    if (String.fromCharCode(...header.subarray(4, 8)) === 'moov') return bytesOf(file, at, Math.min(size, MOOV_BYTES))
    at += size
  }
  return null
}
