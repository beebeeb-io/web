/**
 * Sending files to a file request: every file is counted in the loop, "all
 * arrived" is only true when each one did, and a lost answer never leads to a
 * second copy.
 */
import { describe, expect, test } from 'bun:test'
import { ApiError } from '../src/lib/api'
import {
  canHaveArrived,
  deliverFiles,
  DELIVERY_TEXT,
  MAX_FILE_BYTES,
  type DeliveryPorts,
  type DeliveryState,
  type DeliveryTask,
  type RequestCounts,
} from '../src/lib/request-delivery'

function question(id: string): FormData {
  const form = new FormData()
  form.append('metadata', JSON.stringify({ id }))
  return form
}

function task(id: string, size: number, before?: RequestCounts): DeliveryTask {
  return {
    id,
    file: new File([new Uint8Array(size)], `${id}.bin`),
    open: before && { before, question: question(id) },
  }
}

/**
 * A request on a server; `answers` says per send how it goes (default: it arrives).
 * With `keepsIds` it answers a question about a file, and takes no file twice.
 */
function server(answers: Array<'ok' | 'lost-after' | 'lost-before' | ApiError> = [], keepsIds = true) {
  const counts: RequestCounts = { files_received: 0, total_bytes_received: 0 }
  const sent: number[] = []
  const ids = new Set<string>()
  const state = { reachable: true, closed: false, onSend: () => {}, waited: [] as number[] }
  const ports: DeliveryPorts = {
    prepare: async (id, file) => {
      const form = question(id)
      form.append('chunk_0', String(file.size))
      return form
    },
    send: async (form) => {
      const { id } = JSON.parse(String(form.get('metadata'))) as { id: string }
      const chunk = form.get('chunk_0')
      if (chunk === null) {
        if (!state.reachable) throw new TypeError('Failed to fetch')
        if (keepsIds && ids.has(id)) return { ...counts, file_id: id }
        throw state.closed ? new ApiError('Not found', 404) : new ApiError('no chunks provided', 400)
      }
      const size = Number(chunk)
      const answer = answers[sent.length] ?? 'ok'
      sent.push(size)
      state.onSend()
      if (answer instanceof ApiError) throw answer
      if (answer !== 'lost-before' && !(keepsIds && ids.has(id))) {
        ids.add(id)
        counts.files_received += 1
        counts.total_bytes_received += size
      }
      if (answer !== 'ok') throw new TypeError('Failed to fetch')
      return { ...counts, file_id: keepsIds ? id : 'made-by-the-server' }
    },
    counts: async () => {
      if (!state.reachable) throw new TypeError('Failed to fetch')
      if (state.closed) throw new ApiError('Not found', 404)
      return { ...counts }
    },
    wait: async (ms) => { state.waited.push(ms) },
  }
  /** A file whose answer was lost arrives after all. */
  const land = (id: string, size: number) => {
    ids.add(id)
    counts.files_received += 1
    counts.total_bytes_received += size
  }
  return { counts, sent, state, ports, land }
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
    expect(outcome).toMatchObject({
      delivered: 2, failed: 0, retryable: 0, unsure: 0, counts: { files_received: 2, total_bytes_received: 3 },
    })
  })

  test('the answer got lost but the file arrived: delivered, sent once', async () => {
    const s = server(['lost-after'])
    const { outcome } = await run([task('a', 7)], s.ports)
    expect(outcome.delivered).toBe(1)
    expect(s.sent).toEqual([7])
  })

  test('a counter that rose without the file is never called delivered, nor sent again', async () => {
    const s = server(['lost-before'])
    s.state.onSend = () => {
      s.counts.files_received += 1
      s.counts.total_bytes_received += 7
    }
    const { outcome, last } = await run([task('a', 7)], s.ports)
    expect(outcome).toMatchObject({ delivered: 0, unsure: 1 })
    expect(last.get('a')).toEqual({ status: 'unsure', error: DELIVERY_TEXT.unsure })
    expect(s.sent).toEqual([7])
  })

  test('a server that does not know the ids: a lost answer stays unsure', async () => {
    const s = server(['lost-after', 'ok'], false)
    const { outcome, last } = await run([task('a', 7), task('b', 8)], s.ports)
    expect(outcome).toMatchObject({ delivered: 1, unsure: 1 })
    expect(last.get('a')).toEqual({ status: 'unsure', error: DELIVERY_TEXT.unsure })
    expect(s.sent).toEqual([7, 8])
  })

  test('the file did not arrive: failed, and the next one is still sent', async () => {
    const s = server(['lost-before', 'ok'])
    const { outcome, last } = await run([task('a', 7), task('b', 8)], s.ports)
    expect(outcome).toMatchObject({ delivered: 1, failed: 1, retryable: 1 })
    // Kept, and moved past the file that was delivered after it.
    expect(last.get('a')).toMatchObject({
      status: 'error', error: DELIVERY_TEXT.network, open: { before: { files_received: 1, total_bytes_received: 8 } },
    })
  })

  test('a file that lands after it was judged missing is found by the next run, not sent again', async () => {
    const s = server(['lost-before', 'ok'])
    const first = await run([task('a', 7), task('b', 8)], s.ports)
    s.land('a', 7)

    const a = first.last.get('a')
    if (a?.status !== 'error') throw new Error('a must have failed first')
    const second = await run([task('a', 7, a.open?.before)], s.ports)
    expect(second.last.get('a')).toEqual({ status: 'done' })
    expect(s.sent).toEqual([7, 8])
  })

  test('a file that lands later in the same run is found in that run', async () => {
    const s = server(['lost-before', 'ok'])
    s.state.onSend = () => {
      if (s.sent.length === 2) s.land('a', 7)
    }
    const { outcome } = await run([task('a', 7), task('b', 8)], s.ports)
    expect(outcome).toMatchObject({ delivered: 2, failed: 0 })
    expect(s.sent).toEqual([7, 8])
  })

  test('two open files of one size and one arrival: only the one that is not there is sent', async () => {
    const s = server()
    s.land('b', 7)
    const before = { files_received: 0, total_bytes_received: 0 }
    const { outcome } = await run([task('a', 7, before), task('b', 7, before)], s.ports)
    expect(outcome).toMatchObject({ delivered: 2, unsure: 0 })
    expect(s.sent).toEqual([7])
    expect(s.counts.files_received).toBe(2)
  })

  test('closed after a lost answer: the server still says that the file arrived', async () => {
    const s = server(['lost-after'])
    s.state.onSend = () => { s.state.closed = true }
    const { outcome, last } = await run([task('a', 7), task('b', 8)], s.ports)
    expect(outcome).toMatchObject({ delivered: 1, failed: 1 })
    expect(last.get('b')).toEqual({ status: 'error', error: DELIVERY_TEXT.closed })
  })

  test('closed after a lost answer, and the server does not know the ids: unsure', async () => {
    const s = server(['lost-after'], false)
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

    // The wait shows on the file.
    const states: DeliveryState[] = []
    const shown = server([new ApiError('slow down', 429, undefined, { retry_after: 20 })])
    await deliverFiles({
      tasks: [task('a', 7)], limits: { max_files: 10, max_total_bytes: null }, ports: shown.ports,
      onState: (_, state) => states.push(state),
    })
    expect(states).toContainEqual({ status: 'uploading', progress: 75, waiting: true })
    expect(states.at(-1)).toEqual({ status: 'done' })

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
    if (a?.status !== 'error' || !a.open) throw new Error('the open question must be kept')

    // Still offline: the question stays open.
    const still = await run([task('a', 7, a.open.before)], s.ports)
    expect(still.last.get('a')).toMatchObject({ status: 'error', error: DELIVERY_TEXT.unconfirmed, open: { before: a.open.before } })

    s.state.reachable = true
    s.state.onSend = () => {}
    const second = await run([task('b', 8), task('a', 7, a.open.before)], s.ports)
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

describe('canHaveArrived', () => {
  const zero = { files_received: 0, total_bytes_received: 0 }
  test.each([
    [0, 0, false],
    [1, 7, true],
    [1, 8, false],
    [2, 7, false],
    [2, 8, true],
  ] as const)('%i files and %i bytes more, for a file of 7 bytes: %s', (files, bytes, verdict) => {
    expect(canHaveArrived(zero, { files_received: files, total_bytes_received: bytes }, 7)).toBe(verdict)
  })
})
