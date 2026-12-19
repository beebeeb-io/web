/**
 * LD-0001 PR-A round 3 (web #207): the review fixes for the stream session.
 * One describe block per review row (A1-A8). Fixtures are real core WASM
 * frames; a row that needs 1 MiB chunks uses the synthetic reader instead.
 */
import { describe, expect, test } from 'bun:test'
import { loadWasm, pinMeta, toHex, v2Meta } from './helpers/wasm-crypto-mirror'
import {
  deterministicFileId,
  encryptFixture,
  FakeChunkSource,
  FakeClock,
  inProcessReaderFactory,
  patternBytes,
  seededKey,
  settle,
  syntheticReaderFactory,
  type Fixture,
} from './helpers/media-stream-fixtures'
import { createContentOps, type ContentOps } from '../src/lib/content-crypto'
import {
  createChunkReader,
  StreamingDecryptor,
  type ChunkReaderPort,
  type DecryptorPort,
} from '../src/lib/crypto'
import {
  createWorkerReaderFactory,
  openStreamSession,
  type OpenStreamOptions,
  type StreamEvent,
  type StreamObserver,
  type StreamReaderFactory,
  type StreamRow,
  type StreamSession,
} from '../src/lib/media-stream/session'

const wasm = loadWasm()
const MiB = 1024 * 1024

function rowFor(fx: Fixture): StreamRow {
  const ciphertext = fx.frames.reduce((n, f) => n + f.length, 0)
  return {
    chunk_count: fx.chunkCount,
    size_bytes: fx.plaintext.length,
    download_version: {
      object_version_id: 'ov-1',
      version_number: 1,
      chunk_count: fx.chunkCount,
      chunk_size_bytes: fx.chunkSize,
      plaintext_size_bytes: fx.plaintext.length,
      ciphertext_size_bytes: ciphertext,
      chunks: fx.frames.map((f, index) => ({ index, size_bytes: f.length })),
    },
  }
}

function open(fx: Fixture, extra: Partial<OpenStreamOptions> = {}): Promise<StreamSession> {
  return openStreamSession({
    fileId: fx.fileId,
    fileKey: fx.fileKey,
    content: { fileId: fx.fileId, metadata: fx.metadata },
    row: rowFor(fx),
    source: new FakeChunkSource(fx.frames),
    clock: new FakeClock(),
    readerFactory: inProcessReaderFactory(createContentOps(wasm)),
    ...extra,
  })
}

function allZero(bytes: Uint8Array): boolean {
  return bytes.every((b) => b === 0)
}

function errorsOf(session: StreamSession): StreamEvent[] {
  const out: StreamEvent[] = []
  session.onEvent((event) => {
    if (event.type === 'error') out.push(event)
  })
  return out
}

interface CacheLog {
  cached: Array<{ index: number; bytes: Uint8Array }>
  wiped: Array<{ index: number; bytes: Uint8Array }>
}

function observed(): { log: CacheLog; observer: StreamObserver } {
  const log: CacheLog = { cached: [], wiped: [] }
  return {
    log,
    observer: {
      onChunkCached: (index, bytes) => log.cached.push({ index, bytes }),
      onChunkWiped: (index, bytes) => log.wiped.push({ index, bytes }),
    },
  }
}

// @@ A1
describe('LD-0001 r3 A1: a single-chunk file declares its upload stride', () => {
  test('single_chunk_300KB_with_a_4MiB_declared_stride_opens', async () => {
    for (const pin of [0, 2] as const) {
      const plaintext = patternBytes(300 * 1024)
      const fx = encryptFixture({ pin, chunkSize: 4 * MiB, plaintext })
      expect(fx.chunkCount).toBe(1)
      const row = rowFor(fx)
      expect(row.download_version!.chunk_size_bytes).toBe(4 * MiB)
      const session = await open(fx, { row })
      expect(session.totalSize).toBe(plaintext.length)
      expect(session.chunkSize).toBe(plaintext.length)
      expect(await session.read('r', 0, 4096)).toEqual(plaintext.slice(0, 4096))
      expect(await session.read('r', plaintext.length - 10, 4096)).toEqual(plaintext.slice(-10))
      await session.close()
    }
  })

  test('single_chunk_larger_than_its_declared_stride_is_refused', async () => {
    const fx = encryptFixture({ pin: 2, chunkSize: 4 * MiB, plaintext: patternBytes(300 * 1024) })
    const row = rowFor(fx)
    await expect(
      open(fx, {
        row: { ...row, download_version: { ...row.download_version!, chunk_size_bytes: 256 * 1024 } },
      }),
    ).rejects.toMatchObject({ kind: 'unavailable', index: 0 })
  })
})

// @@ A2
describe('LD-0001 r3 A2: a superseded read-ahead never ends the session', () => {
  test('seek_back_into_an_aborted_read_ahead_serves_bytes', async () => {
    const S = 32
    const N = 48
    const fx = encryptFixture({ pin: 2, chunkSize: S, plaintext: patternBytes(S * N) })
    const source = new FakeChunkSource(fx.frames)
    for (let i = 6; i <= 13; i++) source.deferred.add(i)
    const session = await open(fx, { source })
    const errors = errorsOf(session)

    expect(await session.read('a', 5 * S, 4)).toEqual(fx.plaintext.slice(5 * S, 5 * S + 4))
    await settle(4)
    expect(source.calls).toEqual(expect.arrayContaining([6, 7, 8, 9]))

    // Seek far ahead: the 6..13 read-ahead is superseded and aborted.
    const far = session.read('b', 40 * S, 4)
    expect(source.aborted).toEqual(expect.arrayContaining([6, 7, 8, 9]))
    for (let i = 6; i <= 13; i++) source.deferred.delete(i)

    // Seek back into the aborted window.
    const back = await session.read('c', 7 * S, 4)
    expect(back).toEqual(fx.plaintext.slice(7 * S, 7 * S + 4))
    expect(await far).toEqual(fx.plaintext.slice(40 * S, 40 * S + 4))
    expect(errors).toEqual([])
    await session.close()
  })
})

// @@ A3
/** What Comlink.transfer does to the sender: the buffer moves, the sender's view is left empty. */
function detach(frame: Uint8Array): Uint8Array {
  return structuredClone(frame, { transfer: [frame.buffer] })
}

/** The production worker factory over in-process ports that transfer like the worker hop. */
function transferringWorkerFactory(ops: ContentOps): StreamReaderFactory {
  const decryptorPort: DecryptorPort = {
    decryptorPushFrame: async (handle, frame) => ops.decryptorPushFrame(handle, detach(frame)),
    decryptorFinish: async (handle) => ops.decryptorFinish(handle),
    decryptorDispose: async (handle) => ops.decryptorDispose(handle),
  }
  const readerPort: ChunkReaderPort = {
    createChunkReader: async (handle) => ops.createChunkReader(handle),
    openChunkAt: async (handle, index, isLast, frame) =>
      ops.openChunkAt(handle, index, isLast, detach(frame)),
    closeChunkReader: async (handle) => ops.closeChunkReader(handle),
  }
  return createWorkerReaderFactory({
    startDecryptStream: async (fileKey, fileId, pin) =>
      new StreamingDecryptor(ops.createDecryptor(fileKey, fileId, pin), decryptorPort),
    createChunkReader: (decryptor) => createChunkReader(decryptor, readerPort),
  })
}

describe('LD-0001 r3 A3: the chunk-0 repair path in the worker factory', () => {
  test('repair_receives_the_whole_head_frame_and_the_retry_opens', async () => {
    const ops = createContentOps(wasm)
    const fx = encryptFixture({ pin: 2, chunkSize: 32, plaintext: patternBytes(96) })
    const seen: Uint8Array[] = []
    const repairedKey = fx.fileKey.slice()
    const session = await open(fx, {
      fileKey: seededKey(99),
      readerFactory: transferringWorkerFactory(ops),
      repair: async (frame) => {
        seen.push(frame.slice())
        return repairedKey
      },
    })
    expect(seen.length).toBe(1)
    expect(seen[0]).toEqual(fx.frames[0])
    expect(await session.read('r', 32, 32)).toEqual(fx.plaintext.slice(32, 64))
    // The page's copy of the repaired key is wiped once the reader exists.
    expect(allZero(repairedKey)).toBe(true)
    expect(ops.liveDecryptorCount()).toBe(0)
    expect(ops.liveReaderCount()).toBe(1)
    await session.close()
    expect(ops.liveReaderCount()).toBe(0)
  })

  test('a_failing_retry_leaves_no_live_decryptor_and_wipes_the_repaired_key', async () => {
    const ops = createContentOps(wasm)
    const fx = encryptFixture({ pin: 2, chunkSize: 32, plaintext: patternBytes(96) })
    const wrongRepair = seededKey(98)
    await expect(
      open(fx, {
        fileKey: seededKey(99),
        readerFactory: transferringWorkerFactory(ops),
        repair: async () => wrongRepair,
      }),
    ).rejects.toMatchObject({ kind: 'auth', index: 0 })
    expect(ops.liveDecryptorCount()).toBe(0)
    expect(ops.liveReaderCount()).toBe(0)
    expect(allZero(wrongRepair)).toBe(true)
  })
})

// @@ A4
describe('LD-0001 r3 A4: no setup failure leaves plaintext behind', () => {
  test('every_setup_failure_after_the_head_is_cached_wipes_it', async () => {
    const fx = encryptFixture({ pin: 2, chunkSize: 32, plaintext: patternBytes(96) })
    const dv = rowFor(fx).download_version!
    const tailSwapped = new FakeChunkSource(fx.frames)
    tailSwapped.overrides.set(2, fx.frames[1])
    // Round 4 (A-R2): size disagreements are 'unavailable'; the swapped tail is 'auth'.
    const cases: Array<{ extra: Partial<OpenStreamOptions>; cachedIndices: number[]; kind: string }> = [
      { extra: { row: { ...rowFor(fx), download_version: { ...dv, plaintext_size_bytes: 95 } } }, cachedIndices: [0, 2], kind: 'unavailable' },
      { extra: { row: { ...rowFor(fx), size_bytes: 95 } }, cachedIndices: [0, 2], kind: 'unavailable' },
      { extra: { source: tailSwapped }, cachedIndices: [0], kind: 'auth' },
    ]
    for (const c of cases) {
      const ops = createContentOps(wasm)
      const { log, observer } = observed()
      await expect(
        open(fx, { ...c.extra, observer, readerFactory: inProcessReaderFactory(ops) }),
      ).rejects.toMatchObject({ kind: c.kind })
      expect(log.cached.map((e) => e.index)).toEqual(c.cachedIndices)
      for (const entry of log.cached) expect(allZero(entry.bytes)).toBe(true)
      expect(ops.liveReaderCount()).toBe(0)
    }
  })

  test('a_wrong_size_head_plaintext_is_zeroed_before_the_throw', async () => {
    const ops = createContentOps(wasm)
    const fx = encryptFixture({ pin: 2, chunkSize: 32, plaintext: patternBytes(96) })
    const base = inProcessReaderFactory(ops)
    const handed: { bytes?: Uint8Array } = {}
    const factory: StreamReaderFactory = async (args) => {
      const out = await base(args)
      const padded = new Uint8Array(out.headPlaintext.length + 1)
      padded.set(out.headPlaintext)
      padded[padded.length - 1] = 0x5a
      out.headPlaintext.fill(0)
      handed.bytes = padded
      return { ...out, headPlaintext: padded }
    }
    await expect(open(fx, { readerFactory: factory })).rejects.toMatchObject({ kind: 'unavailable', index: 0 })
    expect(handed.bytes).toBeDefined()
    expect(allZero(handed.bytes!)).toBe(true)
    expect(ops.liveReaderCount()).toBe(0)
  })
})

// @@ A5
function emptyFile(pin: 0 | 2) {
  const masterKey = seededKey(7)
  const fileId = deterministicFileId(`empty-${pin}`)
  const fileKey = wasm.derive_file_key(masterKey, new TextEncoder().encode(fileId)) as Uint8Array
  if (pin === 0) {
    // A legacy v1 file: core only writes v2 now, so the frame is the generic v1 seal.
    const sealed = wasm.encrypt_chunk(fileKey, new Uint8Array(0)) as { nonce: Uint8Array; ciphertext: Uint8Array }
    return { fileId, fileKey, frame: new Uint8Array([...sealed.nonce, ...sealed.ciphertext]), metadata: pinMeta(0) }
  }
  const enc = wasm.WasmChunkEncryptor.withChunkSize(masterKey, fileId, 0n, BigInt(4 * MiB))
  const frame = enc.pushChunk(new Uint8Array(0)) as Uint8Array
  const vc = enc.versionCommitment(null) as { versionId: Uint8Array; versionCounter: number }
  enc.finish()
  return { fileId, fileKey, frame, metadata: v2Meta(toHex(vc.versionId), vc.versionCounter) }
}

function emptyRow(chunkCount: number): StreamRow {
  return {
    chunk_count: chunkCount,
    size_bytes: 0,
    download_version: {
      object_version_id: 'ov-empty',
      version_number: 1,
      chunk_count: chunkCount,
      chunk_size_bytes: 4 * MiB,
      plaintext_size_bytes: 0,
      ciphertext_size_bytes: 28 * chunkCount,
      chunks: Array.from({ length: chunkCount }, (_, index) => ({ index, size_bytes: 28 })),
    },
  }
}

describe('LD-0001 r3 A5: a zero-length file', () => {
  test('zero_length_file_is_an_empty_stream', async () => {
    for (const pin of [0, 2] as const) {
      const empty = emptyFile(pin)
      expect(empty.frame.length).toBe(28)
      const session = await openStreamSession({
        fileId: empty.fileId,
        fileKey: empty.fileKey,
        content: { fileId: empty.fileId, metadata: empty.metadata },
        row: emptyRow(1),
        source: new FakeChunkSource([empty.frame]),
        clock: new FakeClock(),
        readerFactory: inProcessReaderFactory(createContentOps(wasm)),
      })
      expect(session.totalSize).toBe(0)
      expect(session.chunkCount).toBe(1)
      expect([...session.verified]).toEqual([0])
      expect(session.retainedBytes()).toBe(0)
      await expect(session.read('r', 0, 1)).rejects.toThrow(RangeError)
      await session.close()
    }
  })

  test('a_28_byte_head_on_a_multi_chunk_row_is_refused', async () => {
    const empty = emptyFile(0)
    await expect(
      openStreamSession({
        fileId: empty.fileId,
        fileKey: empty.fileKey,
        content: { fileId: empty.fileId, metadata: pinMeta(0) },
        row: emptyRow(2),
        source: new FakeChunkSource([empty.frame, empty.frame]),
        clock: new FakeClock(),
        readerFactory: inProcessReaderFactory(createContentOps(wasm)),
      }),
    ).rejects.toMatchObject({ kind: 'unavailable', index: 0 })
  })
})

// @@ A6
function syntheticRow(chunkSize: number, chunkCount: number): StreamRow {
  const plaintext = chunkSize * chunkCount
  return {
    chunk_count: chunkCount,
    size_bytes: plaintext,
    download_version: {
      object_version_id: 'ov-1',
      version_number: 1,
      chunk_count: chunkCount,
      chunk_size_bytes: chunkSize,
      plaintext_size_bytes: plaintext,
      ciphertext_size_bytes: chunkCount * (chunkSize + 28),
      chunks: Array.from({ length: chunkCount }, (_, index) => ({ index, size_bytes: chunkSize + 28 })),
    },
  }
}

describe('LD-0001 r3 A6: a re-fetched tail', () => {
  test('a_refetched_tail_must_match_the_setup_tail_size', async () => {
    const S = MiB
    const N = 100
    const source = FakeChunkSource.lazy((index) => {
      const frame = new Uint8Array(S + 28)
      frame.fill(index + 1, 28)
      return frame
    }, N)
    const wiped = new Set<number>()
    const session = await openStreamSession({
      fileId: 'tail-size',
      fileKey: new Uint8Array(32),
      content: { fileId: 'tail-size', metadata: pinMeta(0) },
      row: syntheticRow(S, N),
      source,
      clock: new FakeClock(),
      readerFactory: syntheticReaderFactory({ openAt: [] }),
      observer: { onChunkWiped: (index) => wiped.add(index) },
    })
    const errors = errorsOf(session)
    // Read forward until the budget evicts the tail cached at setup.
    for (let i = 0; i < 64 && !wiped.has(N - 1); i++) {
      await session.read('r', i * S, 16)
      await settle(1)
    }
    expect(wiped.has(N - 1)).toBe(true)

    const short = new Uint8Array(S / 2 + 28)
    short.fill(N, 28)
    source.overrides.set(N - 1, short)
    await expect(session.read('r', (N - 1) * S, 16)).rejects.toMatchObject({
      kind: 'unavailable',
      index: N - 1,
    })
    expect(errors.map((e) => e.type === 'error' && e.kind)).toEqual(['unavailable'])
    await session.close()
  })
})

// @@ A7
describe('LD-0001 r3 A7: an open can be abandoned', () => {
  test('a_failed_head_aborts_the_tail_fetch', async () => {
    const fx = encryptFixture({ pin: 2, chunkSize: 32, plaintext: patternBytes(96) })
    const source = FakeChunkSource.lazy(
      (index) => (index === 0 ? undefined : fx.frames[index]) as Uint8Array,
      3,
    )
    source.stalls.add(2)
    await expect(open(fx, { source })).rejects.toMatchObject({ kind: 'unavailable', index: 0 })
    await settle(2)
    expect(source.aborted).toEqual([2])
  })

  test('abort_while_fetching_rejects_and_aborts_both_fetches', async () => {
    const fx = encryptFixture({ pin: 2, chunkSize: 32, plaintext: patternBytes(96) })
    const source = new FakeChunkSource(fx.frames)
    source.stalls.add(0)
    source.stalls.add(2)
    const controller = new AbortController()
    const pending = open(fx, { source, signal: controller.signal }).then(
      () => 'opened',
      (err: unknown) => err,
    )
    await settle(2)
    controller.abort()
    const result = await pending
    expect((result as { name?: string }).name).toBe('AbortError')
    expect([...source.aborted].sort((a, b) => a - b)).toEqual([0, 2])
  })

  test('an_abandoned_open_closes_the_worker_reader', async () => {
    const ops = createContentOps(wasm)
    const fx = encryptFixture({ pin: 2, chunkSize: 32, plaintext: patternBytes(96) })
    const base = inProcessReaderFactory(ops)
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const factory: StreamReaderFactory = async (args) => {
      const out = await base(args)
      await gate
      return out
    }
    const controller = new AbortController()
    const pending = open(fx, { readerFactory: factory, signal: controller.signal }).then(
      () => 'opened',
      (err: unknown) => err,
    )
    await settle(4)
    expect(ops.liveReaderCount()).toBe(1)
    controller.abort()
    release()
    const result = await pending
    expect((result as { name?: string }).name).toBe('AbortError')
    expect(ops.liveReaderCount()).toBe(0)
    expect(ops.liveDecryptorCount()).toBe(0)
  })

  test('aborting_after_open_closes_the_session', async () => {
    const ops = createContentOps(wasm)
    const fx = encryptFixture({ pin: 2, chunkSize: 32, plaintext: patternBytes(96) })
    const controller = new AbortController()
    const session = await open(fx, {
      readerFactory: inProcessReaderFactory(ops),
      signal: controller.signal,
    })
    expect(ops.liveReaderCount()).toBe(1)
    controller.abort()
    await settle(2)
    expect(ops.liveReaderCount()).toBe(0)
    expect(session.retainedBytes()).toBe(0)
    await expect(session.read('r', 0, 1)).rejects.toMatchObject({ kind: 'network' })
  })
})

// @@ A8
/** Wrap a factory so a test can hold chunk opens at a gate (per index and call number). */
function gatedFactory(
  ops: ContentOps,
  gate: (index: number, call: number) => Promise<void> | null,
): { factory: StreamReaderFactory; calls: Map<number, number> } {
  const base = inProcessReaderFactory(ops)
  const calls = new Map<number, number>()
  const factory: StreamReaderFactory = async (args) => {
    const out = await base(args)
    const inner = out.reader
    return {
      ...out,
      reader: {
        openAt: async (index, isLast, frame) => {
          const call = (calls.get(index) ?? 0) + 1
          calls.set(index, call)
          const wait = gate(index, call)
          if (wait) await wait
          return inner.openAt(index, isLast, frame)
        },
        close: () => inner.close(),
      },
    }
  }
  return { factory, calls }
}

describe('LD-0001 r3 A8: racing opens of one index', () => {
  test('two_opens_racing_for_one_index_return_identical_non_zero_bytes', async () => {
    const S = 32
    const N = 48
    const fx = encryptFixture({ pin: 2, chunkSize: S, plaintext: patternBytes(S * N) })
    const source = new FakeChunkSource(fx.frames)
    let releaseFirst!: () => void
    let releaseSecond!: () => void
    const first = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const second = new Promise<void>((resolve) => {
      releaseSecond = resolve
    })
    const { factory, calls } = gatedFactory(createContentOps(wasm), (index, call) =>
      index === 7 ? (call === 1 ? first : second) : null,
    )
    const session = await open(fx, { source, readerFactory: factory })
    const errors = errorsOf(session)

    // The read-ahead for 6..13 starts; chunk 7's open waits at the first gate.
    await session.read('a', 5 * S, 4)
    for (let i = 0; i < 20 && (calls.get(7) ?? 0) < 1; i++) await settle(1)
    expect(calls.get(7)).toBe(1)

    // A far seek supersedes chunk 7's read-ahead while its open is still running;
    // the seek back starts a second open of chunk 7.
    const far = session.read('b', 40 * S, 4)
    const back = session.read('c', 7 * S, 4)
    for (let i = 0; i < 40 && (calls.get(7) ?? 0) < 2; i++) await settle(1)
    expect(calls.get(7)).toBe(2)

    // The superseded open stores chunk 7 first; the second open finds it cached.
    releaseFirst()
    await settle(4)
    releaseSecond()
    const bytes = await back
    expect(bytes).toEqual(fx.plaintext.slice(7 * S, 7 * S + 4))
    expect(allZero(bytes)).toBe(false)
    expect(await session.read('d', 7 * S, 4)).toEqual(bytes)
    expect(await far).toEqual(fx.plaintext.slice(40 * S, 40 * S + 4))
    expect(errors).toEqual([])
    await session.close()
  })
})
