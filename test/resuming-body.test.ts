/**
 * The sealed body of a whole file that goes on where it was when the line
 * drops. A fake source plays the server's per-piece endpoint; the body comes
 * from a stream that breaks, ends early or goes silent.
 */
import { describe, expect, test } from 'bun:test'
import { resumable, CHANGED_COPY } from '../src/lib/download/resuming-body'
import { StreamChangedError } from '../src/lib/media-stream/source'
import type { ChunkFrameSource } from '../src/lib/media-stream/source'

const CHUNK = 16
const SEAL = 28
const PIECE = CHUNK + SEAL
const VERSION = 'ver-1'

function makeFrames(count: number): Uint8Array[] {
  return Array.from({ length: count }, (_, i) =>
    new Uint8Array(PIECE).map((_, j) => (i * 37 + j * 11 + 5) & 0xff),
  )
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let o = 0
  for (const p of parts) {
    out.set(p, o)
    o += p.length
  }
  return out
}

function bytesOf(frames: Uint8Array[]): Uint8Array {
  return concat(frames)
}

interface FakeSource extends ChunkFrameSource {
  calls: number[]
}

function fakeSource(
  frames: Uint8Array[],
  fail?: (index: number, call: number) => unknown,
): FakeSource {
  const calls: number[] = []
  return {
    calls,
    async fetchFrame(index) {
      calls.push(index)
      const problem = fail?.(index, calls.length)
      if (problem) throw problem
      return { frame: frames[index], chunkCount: frames.length }
    },
  }
}

function headers(over: Record<string, string | undefined> = {}): Headers {
  const h = new Headers({
    'Content-Length': String(4 * PIECE),
    'X-Chunk-Size': String(CHUNK),
    'X-Chunk-Count': '4',
    'X-Object-Version-Id': VERSION,
  })
  for (const [k, v] of Object.entries(over)) {
    if (v === undefined) h.delete(k)
    else h.set(k, v)
  }
  return h
}

type Ending = 'error' | 'close' | 'hang'

function partialResponse(frames: Uint8Array[], cut: number, ending: Ending, h = headers()): Response {
  const all = bytesOf(frames)
  let sent = cut === 0
  const stream = new ReadableStream<Uint8Array>({
    // The end comes at the next read: an error at once would drop the bytes that nobody read yet.
    pull(c) {
      if (!sent) {
        sent = true
        c.enqueue(all.slice(0, cut))
        return
      }
      if (ending === 'error') c.error(new TypeError('Failed to fetch'))
      if (ending === 'close') c.close()
      // 'hang': nothing more, the body stays open.
      if (ending === 'hang') return new Promise<void>(() => {})
    },
  }, { highWaterMark: 0 })
  return new Response(stream, { status: 200, headers: h })
}

function fullResponse(bytes: Uint8Array, h = headers()): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(bytes)
      c.close()
    },
  })
  return new Response(stream, { status: 200, headers: h })
}

async function readAll(res: Response): Promise<Uint8Array> {
  const reader = res.body!.getReader()
  const chunks: Uint8Array[] = []
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
  }
  return concat(chunks)
}

async function rejection(p: Promise<unknown>): Promise<unknown> {
  try {
    await p
  } catch (err) {
    return err
  }
  throw new Error('expected a rejection')
}

describe('resuming-body', () => {
  test('a_break_in_the_middle_of_a_piece_gives_the_same_bytes_and_asks_the_rest', async () => {
    const frames = makeFrames(4)
    const all = bytesOf(frames)
    const source = fakeSource(frames)
    // 50 bytes arrived: piece 1 with 6 bytes in. The line then breaks.
    const res = resumable(partialResponse(frames, 50, 'error'), 'file-1', undefined, { source, silentMs: 5_000 })
    expect(await readAll(res)).toEqual(all)
    expect(source.calls).toEqual([1, 2, 3])
  })

  test('a_body_that_ends_early_without_an_error_is_mended_the_same_way', async () => {
    const frames = makeFrames(4)
    const all = bytesOf(frames)
    const source = fakeSource(frames)
    const res = resumable(partialResponse(frames, 50, 'close'), 'file-1', undefined, { source, silentMs: 5_000 })
    expect(await readAll(res)).toEqual(all)
    expect(source.calls).toEqual([1, 2, 3])
  })

  test('a_body_that_goes_silent_is_taken_over_after_the_limit', async () => {
    const frames = makeFrames(4)
    const all = bytesOf(frames)
    const source = fakeSource(frames)
    const res = resumable(partialResponse(frames, 50, 'hang'), 'file-1', undefined, { source, silentMs: 20 })
    expect(await readAll(res)).toEqual(all)
    expect(source.calls).toEqual([1, 2, 3])
  })

  test('a_complete_body_asks_no_piece', async () => {
    const frames = makeFrames(4)
    const all = bytesOf(frames)
    const source = fakeSource(frames)
    const res = resumable(fullResponse(all), 'file-1', undefined, { source, silentMs: 5_000 })
    expect(await readAll(res)).toEqual(all)
    expect(source.calls).toEqual([])
  })

  test('without_a_version_header_the_same_response_comes_back', () => {
    const frames = makeFrames(1)
    const res = fullResponse(bytesOf(frames), headers({ 'X-Object-Version-Id': undefined }))
    expect(resumable(res, 'file-1', undefined, { source: fakeSource(frames) })).toBe(res)
  })

  test('sizes_that_do_not_fit_give_the_same_response_back', () => {
    const frames = makeFrames(1)
    const wrongCount = fullResponse(bytesOf(frames), headers({ 'X-Chunk-Count': '3' }))
    expect(resumable(wrongCount, 'file-1', undefined, { source: fakeSource(frames) })).toBe(wrongCount)

    const noLength = fullResponse(bytesOf(frames), headers({ 'Content-Length': undefined }))
    expect(resumable(noLength, 'file-1', undefined, { source: fakeSource(frames) })).toBe(noLength)

    const noChunkSize = fullResponse(bytesOf(frames), headers({ 'X-Chunk-Size': undefined }))
    expect(resumable(noChunkSize, 'file-1', undefined, { source: fakeSource(frames) })).toBe(noChunkSize)
  })

  test('cancel_asks_no_more_pieces', async () => {
    const frames = makeFrames(4)
    const source = fakeSource(frames)
    const res = resumable(partialResponse(frames, PIECE, 'hang'), 'file-1', undefined, { source, silentMs: 5_000 })
    const reader = res.body!.getReader()
    const first = await reader.read()
    expect(first.done).toBe(false)
    expect(first.value).toEqual(frames[0])
    await reader.cancel('stop')
    expect(source.calls).toEqual([])
  })

  test('a_changed_file_gives_the_sentence', async () => {
    const frames = makeFrames(4)
    const source = fakeSource(frames, () => new StreamChangedError('gone'))
    const res = resumable(partialResponse(frames, 0, 'close'), 'file-1', undefined, { source, silentMs: 5_000 })
    const err = await rejection(readAll(res))
    expect((err as Error).message).toBe(CHANGED_COPY)
    expect((err as Error).message).toBe('This file changed in the meantime. Open or download it again.')
  })

  test('one_TypeError_on_a_piece_is_asked_again', async () => {
    const frames = makeFrames(4)
    const all = bytesOf(frames)
    const source = fakeSource(frames, (index, call) => (index === 2 && call === 2 ? new TypeError('Failed to fetch') : null))
    const res = resumable(partialResponse(frames, PIECE, 'close'), 'file-1', undefined, { source, silentMs: 5_000 })
    expect(await readAll(res)).toEqual(all)
    expect(source.calls).toEqual([1, 2, 2, 3])
  })
})
