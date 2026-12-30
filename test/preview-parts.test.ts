// The small pieces behind the previews: worker calls that always end, the head
// of a long text, keys that move a player and the place of a zoomed-in photo.
import { describe, expect, test } from 'bun:test'
import { workerCalls } from '../src/lib/worker-calls'
import { HEAD_BYTES, LINE_CHARS, MAX_LINES, textHead } from '../src/lib/text-head'
import { seekTo } from '../src/components/preview/player-keys'
import { placeWithin } from '../src/components/preview/photo-place'

/** Speaks just enough of Comlink's wire protocol for a `call((api) => api.x())`. */
class StubWorker {
  terminated = false
  hang = false
  private listeners = new Map<string, Set<(e: unknown) => void>>()

  constructor() {
    workers.push(this)
  }

  addEventListener(type: string, fn: (e: unknown) => void, opts?: { once?: boolean }) {
    const set = this.listeners.get(type) ?? new Set()
    const wrapped = opts?.once
      ? (e: unknown) => {
          set.delete(wrapped)
          fn(e)
        }
      : fn
    set.add(wrapped)
    this.listeners.set(type, set)
  }

  removeEventListener(type: string, fn: (e: unknown) => void) {
    this.listeners.get(type)?.delete(fn)
  }

  emit(type: string, event: unknown) {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event)
  }

  postMessage(message: { id?: string; type?: string; argumentList?: Array<{ value: unknown }> }) {
    if (this.hang) return
    if (message.type !== 'APPLY' || !message.id) return
    const value = (message.argumentList ?? []).map((a) => a.value)
    const answer = value[0] as number
    queueMicrotask(() => {
      this.emit('message', { data: { id: message.id, type: 'RAW', value: answer * 2 } })
    })
  }

  terminate() {
    this.terminated = true
  }
}

let workers: StubWorker[] = []

interface Doubler {
  double(n: number): Promise<number>
}

describe('workerCalls', () => {
  test('a call answers through the worker that was started once', async () => {
    workers = []
    const call = workerCalls<Doubler>(() => new StubWorker() as unknown as Worker)
    expect(await call((api) => api.double(21))).toBe(42)
    expect(await call((api) => api.double(3))).toBe(6)
    expect(workers).toHaveLength(1)
  })

  test('an error rejects the running call and the next call starts a second worker', async () => {
    workers = []
    const call = workerCalls<Doubler>(() => new StubWorker() as unknown as Worker)
    const ready = call((api) => api.double(1))
    const first = workers[0]!
    await ready
    first.hang = true
    const pending = call((api) => api.double(5))
    first.emit('error', { message: 'failed to load' })
    await expect(pending).rejects.toThrow('The background worker stopped.')
    expect(first.terminated).toBe(true)

    const answer = await call((api) => api.double(7))
    expect(answer).toBe(14)
    expect(workers).toHaveLength(2)
    expect(workers[1].terminated).toBe(false)
  })

  test('a messageerror also ends the call', async () => {
    workers = []
    const call = workerCalls<Doubler>(() => new StubWorker() as unknown as Worker)
    await call((api) => api.double(1))
    const worker = workers[0]!
    worker.hang = true
    const pending = call((api) => api.double(2))
    worker.emit('messageerror', {})
    await expect(pending).rejects.toThrow('The background worker stopped.')
  })
})

describe('textHead', () => {
  test('a short text is shown whole and not cut', () => {
    const head = textHead('one\ntwo\nthree', false)
    expect(head).toEqual({ read: 'one\ntwo\nthree', text: 'one\ntwo\nthree', cut: null, plain: false })
  })

  test('drops the last partial line when more of the file follows', () => {
    const head = textHead('first\nsecond\nthird', true)
    expect(head.read).toBe('first\nsecond')
    expect(head.text).toBe('first\nsecond')
    expect(head.cut).toBe('size')
    expect(head.plain).toBe(false)
  })

  test('keeps the first 500 lines and names what was cut', () => {
    const raw = Array.from({ length: MAX_LINES + 5 }, (_, i) => `line ${i}`).join('\n')
    const head = textHead(raw, false)
    expect(head.text.split('\n')).toHaveLength(MAX_LINES)
    expect(head.cut).toBe('lines')
  })

  test('cuts a very long line at 20,000 characters with an ellipsis and marks it plain', () => {
    const head = textHead('a'.repeat(LINE_CHARS + 50), false)
    expect(head.plain).toBe(true)
    expect(head.cut).toBe('size')
    expect(head.text).toBe(`${'a'.repeat(LINE_CHARS)}…`)
  })

  test('HEAD_BYTES is 2 MiB', () => {
    expect(HEAD_BYTES).toBe(2 * 1024 * 1024)
  })
})

describe('seekTo', () => {
  test('arrows move five seconds and stay inside the file', () => {
    expect(seekTo('ArrowRight', 10, 100)).toBe(15)
    expect(seekTo('ArrowUp', 10, 100)).toBe(15)
    expect(seekTo('ArrowLeft', 3, 100)).toBe(0)
    expect(seekTo('ArrowDown', 98, 100)).toBe(93)
  })

  test('PageUp and PageDown move a tenth, Home and End go to the edges', () => {
    expect(seekTo('PageUp', 50, 100)).toBe(60)
    expect(seekTo('PageDown', 50, 100)).toBe(40)
    expect(seekTo('Home', 50, 100)).toBe(0)
    expect(seekTo('End', 50, 100)).toBe(100)
  })

  test('another key or an unknown duration gives null', () => {
    expect(seekTo('a', 10, 100)).toBeNull()
    expect(seekTo('ArrowRight', 10, 0)).toBeNull()
    expect(seekTo('ArrowRight', 10, Number.NaN)).toBeNull()
    expect(seekTo('ArrowRight', 10, Number.POSITIVE_INFINITY)).toBeNull()
  })
})

describe('placeWithin', () => {
  const photo = { width: 1000, height: 800 }
  const room = { width: 500, height: 400 }

  test('at a zoom of 1 or less the photo stays in the middle', () => {
    expect(placeWithin({ x: 200, y: -100 }, photo, room, 1, 0)).toEqual({ x: 0, y: 0 })
    expect(placeWithin({ x: 200, y: -100 }, photo, room, 0.5, 0)).toEqual({ x: 0, y: 0 })
  })

  test('a zoomed-in photo moves only as far as it still covers the room', () => {
    // zoom 2: 2000 x 1600 in a 500 x 400 room -> 750 x 600 of travel each way
    expect(placeWithin({ x: 100000, y: -100000 }, photo, room, 2, 0)).toEqual({ x: 750, y: -600 })
    expect(placeWithin({ x: 100, y: -50 }, photo, room, 2, 0)).toEqual({ x: 100, y: -50 })
  })

  test('a quarter turn swaps width and height about', () => {
    // rotation 90: the turned photo is 800 x 1000, at zoom 2 -> 1600 x 2000
    // in a 500 x 400 room -> 550 x 800 of travel each way
    expect(placeWithin({ x: 100000, y: -100000 }, photo, room, 2, 90)).toEqual({ x: 550, y: -800 })
  })

  test('when the zoomed photo is smaller than the room it stays in the middle', () => {
    expect(placeWithin({ x: 50, y: 50 }, { width: 100, height: 100 }, room, 2, 0)).toEqual({ x: 0, y: 0 })
  })
})
