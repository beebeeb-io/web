// The sealed body of a whole file that goes on where it was when the line drops: the rest comes piece by piece.
import { ApiError } from '../api'
import { apiChunkSource, StreamChangedError, type ChunkFrameSource } from '../media-stream/source'
import { withNetworkRetry } from '../net-retry'

/** What sealing adds to a piece: 12 bytes in front, 16 behind. */
const SEAL_BYTES = 28
/** This long without a byte, while somebody waits for it, means that the line is gone. */
const SILENT_MS = 30_000
export const CHANGED_COPY = 'This file changed in the meantime. Open or download it again.'

export interface ResumeDeps { source?: ChunkFrameSource; silentMs?: number }

/** The same answer with a body that mends itself; the answer as it is when it does not name its version. */
export function resumable(res: Response, fileId: string, signal?: AbortSignal, deps: ResumeDeps = {}): Response {
  const version = res.headers.get('X-Object-Version-Id')
  const size = (name: string) => Number(res.headers.get(name)) || 0
  const total = size('Content-Length')
  const piece = size('X-Chunk-Size') + SEAL_BYTES
  if (!version || !res.body || total === 0 || Math.ceil(total / piece) !== size('X-Chunk-Count')) return res
  const source = deps.source ?? apiChunkSource(fileId, version)
  const silentMs = deps.silentMs ?? SILENT_MS
  const stop = new AbortController()
  if (signal?.aborted) stop.abort(signal.reason)
  else signal?.addEventListener('abort', () => stop.abort(signal.reason), { once: true })

  /** The next bytes of the body as it came; null when it ended, broke off or went silent. */
  async function read(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<Uint8Array | null> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const silent = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), silentMs) })
    try {
      for (;;) {
        const part = await Promise.race([reader.read().then((r) => (r.done ? null : r.value)), silent])
        if (part === null) { reader.cancel().catch(() => {}); return null }
        if (part.byteLength > 0) return part
      }
    } catch { return null } finally { clearTimeout(timer) }
  }

  /** One sealed piece by its number. A lost line or a busy server is waited for; a changed file is not. */
  const fetchPiece = (index: number): Promise<Uint8Array> => withNetworkRetry(async () => {
    try {
      const { frame } = await source.fetchFrame(index, stop.signal)
      if (frame.byteLength !== Math.min(piece, total - index * piece)) throw new ApiError('Cut off', 0)
      return frame
    } catch (err) {
      if (stop.signal.aborted || err instanceof ApiError) throw err
      if (err instanceof StreamChangedError) throw new Error(CHANGED_COPY)
      throw new ApiError('No connection', 0)
    }
  }, stop.signal, { patient: true, busy: true })

  let arrived = 0
  let first: ReadableStreamDefaultReader<Uint8Array> | null = res.body.getReader()
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (first) {
        const part = await read(first)
        if (part) { arrived += part.byteLength; controller.enqueue(part); return }
        first = null
      }
      stop.signal.throwIfAborted()
      if (arrived >= total) { controller.close(); return }
      const index = Math.floor(arrived / piece)
      const rest = (await fetchPiece(index)).subarray(arrived - index * piece)
      arrived += rest.byteLength
      controller.enqueue(rest)
    },
    async cancel(reason) {
      stop.abort(reason)
      await first?.cancel(reason).catch(() => {})
    },
  })
  return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers })
}
