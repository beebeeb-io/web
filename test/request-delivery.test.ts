/**
 * Sending files to a file request: every file is counted in the loop, "all
 * arrived" is only true when each one did, and a lost answer never leads to a
 * second copy.
 */
import { describe, expect, test } from 'bun:test'
import { ApiError } from '../src/lib/api'
import {
  arrivedSince,
  deliverFiles,
  DELIVERY_TEXT,
  MAX_FILE_BYTES,
  type DeliveryPorts,
  type DeliveryState,
  type DeliveryTask,
  type RequestCounts,
} from '../src/lib/request-delivery'

function task(id: string, size: number, before?: RequestCounts): DeliveryTask {
  return { id, file: new File([new Uint8Array(size)], `${id}.bin`), before }
}

/** A request on a server; `answers` says per send how it goes (default: it arrives). */
function server(answers: Array<'ok' | 'lost-after' | 'lost-before' | ApiError> = []) {
  const counts: RequestCounts = { files_received: 0, total_bytes_received: 0 }
  const sent: number[] = []
  const state = { reachable: true, closed: false, onSend: () => {}, waited: [] as number[] }
  const ports: DeliveryPorts = {
    prepare: async (file) => {
      const form = new FormData()
      form.append('size', String(file.size))
      return form
    },
    send: async (form) => {
      const size = Number(form.get('size'))
      const answer = answers[sent.length] ?? 'ok'
      sent.push(size)
      state.onSend()
      if (answer instanceof ApiError) throw answer
      if (answer !== 'lost-before') {
        counts.files_received += 1
        counts.total_bytes_received += size
      }
      if (answer !== 'ok') throw new TypeError('Failed to fetch')
      return { ...counts }
    },
    counts: async () => {
      if (!state.reachable) throw new TypeError('Failed to fetch')
      if (state.closed) throw new ApiError('Not found', 404)
      return { ...counts }
    },
    wait: async (ms) => { state.waited.push(ms) },
  }
  return { counts, sent, state, ports }
}

async function run(tasks: DeliveryTask[], ports: DeliveryPorts, limits = { max_files: 10, max_total_bytes: null as number | null }) {
  const last = new Map<string, DeliveryState>()
  const outcome = await deliverFiles({ tasks, limits, ports, onState: (id, s) => last.set(id, s) })
  return { outcome, last }
}

describe('deliverFiles', () => {
  test('one failure among deliveries is counted, and the others still go', async () => {
    const s = server(['ok', new ApiError('quota', 413), 'ok'])
    const { outcome, last } = await run([task('a', 1), task('b', 2), task('c', 3)], s.ports)

    expect(outcome).toMatchObject({ delivered: 2, failed: 1, unsure: 0 })
    expect(last.get('b')).toEqual({ status: 'error', error: DELIVERY_TEXT.tooLarge })
    expect(last.get('c')).toEqual({ status: 'done' })
  })

  test('all delivered: no failures', async () => {
    const s = server()
    const { outcome } = await run([task('a', 1), task('b', 2)], s.ports)
    expect(outcome).toEqual({
      delivered: 2, failed: 0, retryable: 0, unsure: 0, counts: { files_received: 2, total_bytes_received: 3 },
    })
  })

  test('the answer got lost but the file arrived: delivered, sent once', async () => {
    const s = server(['lost-after'])
    const { outcome } = await run([task('a', 7)], s.ports)
    expect(outcome.delivered).toBe(1)
    expect(s.sent).toEqual([7])
  })

  test('the file did not arrive: failed, and the next one is still sent', async () => {
    const s = server(['lost-before', 'ok'])
    const { outcome, last } = await run([task('a', 7), task('b', 8)], s.ports)
    expect(outcome).toMatchObject({ delivered: 1, failed: 1, retryable: 1 })
    // Kept, and moved past the file that was delivered after it.
    expect(last.get('a')).toEqual({
      status: 'error', error: DELIVERY_TEXT.network, before: { files_received: 1, total_bytes_received: 8 },
    })
  })

  test('a file that lands after it was judged missing is found by the next run, not sent again', async () => {
    const s = server(['lost-before', 'ok'])
    const first = await run([task('a', 7), task('b', 8)], s.ports)
    s.counts.files_received += 1
    s.counts.total_bytes_received += 7

    const a = first.last.get('a')
    if (a?.status !== 'error') throw new Error('a must have failed first')
    const second = await run([task('a', 7, a.before)], s.ports)
    expect(second.last.get('a')).toEqual({ status: 'done' })
    expect(s.sent).toEqual([7, 8])
  })

  test('a file that lands later in the same run is found in that run', async () => {
    const s = server(['lost-before', 'ok'])
    s.state.onSend = () => {
      if (s.sent.length !== 2) return
      s.counts.files_received += 1
      s.counts.total_bytes_received += 7
    }
    const { outcome } = await run([task('a', 7), task('b', 8)], s.ports)
    expect(outcome).toMatchObject({ delivered: 2, failed: 0 })
    expect(s.sent).toEqual([7, 8])
  })

  test('two open files of one size and one arrival: neither is called delivered', async () => {
    const s = server()
    s.counts.files_received = 1
    s.counts.total_bytes_received = 7
    const before = { files_received: 0, total_bytes_received: 0 }
    const { outcome } = await run([task('a', 7, before), task('b', 7, before)], s.ports)
    expect(outcome).toMatchObject({ delivered: 0, unsure: 2 })
    expect(s.sent).toEqual([])
  })

  test('closed after a lost answer: the question cannot be answered any more', async () => {
    const s = server(['lost-after'])
    s.state.onSend = () => { s.state.closed = true }
    const { outcome, last } = await run([task('a', 7), task('b', 8)], s.ports)
    expect(outcome).toMatchObject({ failed: 1, retryable: 0, unsure: 1 })
    expect(last.get('a')).toEqual({ status: 'unsure', error: DELIVERY_TEXT.unsure })
    expect(last.get('b')).toEqual({ status: 'error', error: DELIVERY_TEXT.closed })
  })

  test('closed during the upload itself: said so, and the run stops', async () => {
    const s = server([new ApiError('full, closed, or expired', 400)])
    s.state.onSend = () => { s.state.closed = true }
    const { last } = await run([task('a', 7), task('b', 8)], s.ports)
    expect(last.get('a')).toEqual({ status: 'error', error: DELIVERY_TEXT.closed })
    expect(last.get('b')).toEqual({ status: 'error', error: DELIVERY_TEXT.closed })
    expect(s.sent).toEqual([7])
  })

  test('a short rate limit is waited out with the same file; a long one stops the run', async () => {
    const short = server([new ApiError('slow down', 429, undefined, { retry_after: 20 })])
    const first = await run([task('a', 7), task('b', 8)], short.ports)
    expect(first.outcome).toMatchObject({ delivered: 2, failed: 0 })
    expect(short.state.waited).toEqual([20_000])
    expect(short.sent).toEqual([7, 7, 8])

    const long = server([new ApiError('slow down', 429, undefined, { retry_after: 600 })])
    const second = await run([task('a', 7), task('b', 8)], long.ports)
    expect(second.last.get('b')).toEqual({ status: 'error', error: DELIVERY_TEXT.rate })
    expect(long.state.waited).toEqual([])
  })

  test('a file over the upload limit is never encrypted or sent', async () => {
    const s = server()
    const huge = task('huge', 1)
    Object.defineProperty(huge.file, 'size', { value: MAX_FILE_BYTES + 1 })
    const { outcome, last } = await run([huge], s.ports)
    expect(last.get('huge')).toEqual({ status: 'error', error: DELIVERY_TEXT.tooLarge })
    expect(outcome.retryable).toBe(0)
    expect(s.sent).toEqual([])
  })

  test('offline after a lost answer: the rest waits, and the next run finds the file instead of sending it twice', async () => {
    const s = server(['lost-after'])
    s.state.onSend = () => { s.state.reachable = false }
    const first = await run([task('a', 7), task('b', 8)], s.ports)
    expect(first.outcome).toMatchObject({ delivered: 0, failed: 2 })
    expect(first.last.get('b')).toEqual({ status: 'error', error: DELIVERY_TEXT.notSent })
    const a = first.last.get('a')
    if (a?.status !== 'error' || !a.before) throw new Error('the open question must be kept')

    // Still offline: the question stays open.
    const still = await run([task('a', 7, a.before)], s.ports)
    expect(still.last.get('a')).toEqual({ status: 'error', error: DELIVERY_TEXT.unconfirmed, before: a.before })

    s.state.reachable = true
    s.state.onSend = () => {}
    const second = await run([task('b', 8), task('a', 7, a.before)], s.ports)
    expect(second.outcome).toMatchObject({ delivered: 2, failed: 0 })
    expect(s.sent).toEqual([7, 8])
  })

  test('somebody else sent files at the same time: unsure, and not sent again', async () => {
    const s = server(['lost-before'])
    s.state.onSend = () => {
      s.counts.files_received += 2
      s.counts.total_bytes_received += 100
    }
    const { outcome, last } = await run([task('a', 7)], s.ports)
    expect(outcome.unsure).toBe(1)
    expect(last.get('a')).toEqual({ status: 'unsure', error: DELIVERY_TEXT.unsure })
    expect(s.sent).toEqual([7])
  })

  test('a closed request stops the run and says so with every file', async () => {
    const s = server([new ApiError('Not found', 404)])
    const { outcome, last } = await run([task('a', 1), task('b', 2)], s.ports)
    expect(outcome.failed).toBe(2)
    expect(last.get('b')).toEqual({ status: 'error', error: DELIVERY_TEXT.closed })
    expect(s.sent).toEqual([1])
  })

  test('an empty file, a full request and a file over the room left are never sent', async () => {
    const s = server()
    const { last } = await run([task('empty', 0), task('big', 50), task('a', 5), task('b', 1)], s.ports, { max_files: 1, max_total_bytes: 10 })
    expect(last.get('empty')).toEqual({ status: 'error', error: DELIVERY_TEXT.empty })
    expect(last.get('big')).toEqual({ status: 'error', error: DELIVERY_TEXT.noRoom })
    expect(last.get('a')).toEqual({ status: 'done' })
    expect(last.get('b')).toEqual({ status: 'error', error: DELIVERY_TEXT.full })
    expect(s.sent).toEqual([5])
  })
})

describe('arrivedSince', () => {
  const zero = { files_received: 0, total_bytes_received: 0 }
  test.each([
    [0, 0, 'missing'],
    [1, 7, 'arrived'],
    [1, 8, 'missing'],
    [2, 7, 'missing'],
    [2, 8, 'unsure'],
  ] as const)('%i files and %i bytes more, for a file of 7 bytes: %s', (files, bytes, verdict) => {
    expect(arrivedSince(zero, { files_received: files, total_bytes_received: bytes }, 7)).toBe(verdict)
  })
})
