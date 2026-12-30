/**
 * Client-side bulk download: decrypts multiple files and packages them as a
 * ZIP archive that is written while they arrive (`download/zip-archive.ts`).
 *
 * Memory behaviour:
 *   - A file is read and checked as a whole before its entry begins, so a
 *     partial or unverified file never leaves bytes in the archive. A large one
 *     is kept in parts outside the page's memory (`FOLD_BYTES`).
 *   - Files go into the archive one at a time, a piece at a time. A few small
 *     ones are fetched ahead (`AHEAD_BYTES` at most), so a folder of many small
 *     files does not wait for the server at each of them. After each file is
 *     pushed into the archive, the decrypted reference is dropped so the GC
 *     can reclaim it.
 *   - The growing ZIP output is streamed to disk via the service worker
 *     download proxy (see `public/sw.js`, task 0462). Each archive chunk
 *     is enqueued into the SW's response stream and the
 *     reference dropped — no full archive is held in memory.
 *   - Fallback path (no service worker, Safari without transferable streams,
 *     or registration failure): gather the chunks in Blobs, which the browser
 *     can keep outside the page's memory, and trigger a normal anchor download.
 *
 * Folder selections are expanded recursively, preserving directory structure.
 */

import { ZipPassThrough, ZipDeflate, strToU8 } from 'fflate'
import { decryptToBlob, openFileMetadata, saveBlobAs } from './encrypted-download'
import { ApiError, listAllFiles, type DriveFile } from './api'
import { decryptFileMetadata } from './crypto'
import { awaitController } from './download/streaming-to-disk'
import { ZipArchive } from './download/zip-archive'
import { ensureArchiveNameWasm, safeArchiveName } from './archive-name'
import { contentKeyBytes, type ContentKey } from './request-row'
import { WorkQueue } from './work-queue'
import { mayPass, withNetworkRetry } from './net-retry'
import { userFriendlyError } from './user-friendly-error'
import { startLeaveWarning } from '../hooks/use-leave-warning'

// ─── Constants ───────────────────────────────────────────────────────────────

export const ZIP_SIZE_WARNING_BYTES = 1_073_741_824 // 1 GiB

/** Folders of one archive are listed this many at a time. */
const LISTS_AT_ONCE = 6
/** At most this many files are fetched before their turn, together no larger than `AHEAD_BYTES`. */
const FILES_AHEAD = 4
const AHEAD_BYTES = 32 * 1024 * 1024
/** A file goes into the archive in pieces of this size, so the page stays free in between. */
const PIECE_BYTES = 1024 * 1024
/** What may wait for the disk before the archive pauses. */
const DISK_QUEUE_BYTES = 4 * 1024 * 1024
/** In memory, finished pieces are folded into a Blob at this size. */
const FOLD_BYTES = 32 * 1024 * 1024
/** Progress is told this often; the last step always. */
const PROGRESS_MS = 100

/**
 * Filename extensions whose content is already compressed. We skip DEFLATE
 * for these to save CPU and a bit of overhead — re-deflating an MP4 or
 * encrypted blob produces no meaningful size reduction.
 */
const INCOMPRESSIBLE_EXT = /\.(zip|gz|bz2|zst|7z|rar|png|jpg|jpeg|webp|mp4|mov|mkv|pdf)$/i

// ─── Types ────────────────────────────────────────────────────────────────────

export interface BulkDownloadOptions {
  /** Called after each file is processed. */
  onProgress?: (done: number, total: number, currentName: string) => void
  /** Name for the output zip file (default: beebeeb-files.zip). */
  zipFilename?: string
  /** Override the archive destination (tests, and callers that own a sink). */
  sink?: ZipSink
  /** Stops the archive: nothing more is fetched and the destination is let go. */
  signal?: AbortSignal
}

/**
 * The three capabilities the packager needs. The owner drive and a folder-link
 * guest differ only in how they list children, resolve a key and fetch
 * plaintext, so both share one zip implementation.
 */
export interface BulkDownloadPorts {
  listChildren(folderId: string): Promise<DriveFile[]>
  getFileKey(file: DriveFile): Promise<ContentKey>
  decryptToBlob(
    file: DriveFile,
    fileKey: ContentKey,
    signal?: AbortSignal,
  ): Promise<{ plaintext: Blob; filename: string }>
}

export interface BulkDownloadResult {
  /** Number of files and folders that failed to decrypt / download / list. */
  errorCount: number
  /** Number of entries the selection held: files and empty folders, failed ones included. */
  fileCount: number
  /** True if the estimated total size exceeded the warning threshold. */
  sizeWarning: boolean
}

// ─── Folder expansion ─────────────────────────────────────────────────────────

export interface QueueEntry {
  file: DriveFile
  /** ZIP path prefix, e.g. "Documents/Reports/" */
  prefix: string
}

/**
 * Recursively expand any folders in `items`, returning a flat list of
 * non-folder files with their zip-path prefixes, in the order of the tree.
 * Several folders are read at the same time.
 *
 * Folder names are decrypted on the fly using the per-file key. If
 * decryption fails (key unavailable, encoding error), a fallback name
 * based on the folder ID is used so the download still proceeds.
 */
async function expandToFiles(
  items: DriveFile[],
  ports: BulkDownloadPorts,
  prefix = '',
  onListError?: (prefix: string, err: unknown) => void,
  onEmptyFolder?: (path: string, folder: DriveFile) => void,
  signal?: AbortSignal,
  lists = new WorkQueue(LISTS_AT_ONCE),
): Promise<QueueEntry[]> {
  // Names are rewritten by core's path-safety rule, which needs the module in
  // memory before the first folder name is turned into a path.
  await ensureArchiveNameWasm()

  const readFolder = async (item: DriveFile): Promise<{ childPrefix: string; children: DriveFile[] }> => {
    // Decrypt folder name for the path (folders never use the request-key path,
    // but ports.getFileKey handles that branch transparently).
    let folderName = `folder-${item.id.slice(0, 8)}`
    try {
      const key = contentKeyBytes(await ports.getFileKey(item))
      const { name } = await decryptFileMetadata(key, item.name_encrypted)
      folderName = name
    } catch {
      // Use fallback name — continue rather than failing the whole zip
    }

    // One segment per folder: core's archive rule, with the id-based name as
    // the fallback when the decrypted name is structurally unsafe.
    const safeName = safeArchiveName(folderName, `folder-${item.id.slice(0, 8)}`)
    const childPrefix = `${prefix}${safeName}/`

    if (signal?.aborted) throw new DOMException('The download was cancelled.', 'AbortError')
    try {
      const children = await ports.listChildren(item.id)
      if (children.length === 0) onEmptyFolder?.(childPrefix, item)
      return { childPrefix, children }
    } catch (err) {
      // A folder we cannot list contributes no entries. The caller decides
      // how the gap is reported; it must never pass as a complete archive.
      onListError?.(childPrefix, err)
      return { childPrefix, children: [] }
    }
  }

  const nested = await Promise.all(items.filter((item) => item.is_folder).map(async (item) => {
    const { childPrefix, children } = await lists.run(() => readFolder(item))
    return expandToFiles(children, ports, childPrefix, onListError, onEmptyFolder, signal, lists)
  }))

  const queue: QueueEntry[] = []
  let folder = 0
  for (const item of items) {
    if (item.is_folder) for (const entry of nested[folder++]) queue.push(entry)
    else queue.push({ file: item, prefix })
  }
  return queue
}

/** Expand a selection into the exact files the archive will carry. */
export async function expandDownloadEntries(
  items: DriveFile[],
  ports: BulkDownloadPorts,
  prefix = '',
  onListError?: (prefix: string, err: unknown) => void,
  onEmptyFolder?: (path: string, folder: DriveFile) => void,
  signal?: AbortSignal,
): Promise<QueueEntry[]> {
  return expandToFiles(items, ports, prefix, onListError, onEmptyFolder, signal)
}

/** One archive path per file; a repeat gets " (2)", " (3)" instead of clobbering. */
export function uniqueZipPath(path: string, used: Set<string>): string {
  if (!used.has(path)) {
    used.add(path)
    return path
  }
  const slash = path.lastIndexOf('/')
  const dir = slash >= 0 ? path.slice(0, slash + 1) : ''
  const base = slash >= 0 ? path.slice(slash + 1) : path
  const dot = base.lastIndexOf('.')
  const stem = dot > 0 ? base.slice(0, dot) : base
  const ext = dot > 0 ? base.slice(dot) : ''
  let n = 2
  let candidate = `${dir}${stem} (${n})${ext}`
  while (used.has(candidate)) {
    n += 1
    candidate = `${dir}${stem} (${n})${ext}`
  }
  used.add(candidate)
  return candidate
}

// ─── Service-worker streaming download (0462) ────────────────────────────────

/**
 * Holds the destination for ZIP archive bytes. Two implementations: a
 * service-worker stream (preferred — bytes go straight to disk) and a
 * buffered Blob fallback (chunks accumulate in memory, anchor click at end).
 */
export interface ZipSink {
  /** True when the archive accumulates in memory (no streaming to disk). */
  buffered?: boolean
  /** Aborted when the destination is gone (the browser's own Cancel): nothing more is fetched. */
  stopped?: AbortSignal
  /** Write a chunk of ZIP bytes. */
  write(chunk: Uint8Array): Promise<void>
  /** Mark the archive complete. */
  close(): Promise<void>
  /** Abort the archive (cancel the stream / discard buffered chunks). */
  abort(reason: string): Promise<void>
}

/** Detect whether we can transfer a ReadableStream to a service worker. */
function canStreamToServiceWorker(): boolean {
  if (typeof window === 'undefined') return false
  if (!('serviceWorker' in navigator)) return false
  if (typeof ReadableStream === 'undefined') return false
  // Safari did not support transferable streams until quite recently; the
  // safest feature test is to attempt a transfer with a tiny throwaway
  // stream in a try/catch. We do that lazily inside `createSwSink`.
  return true
}

/**
 * Attempt to wire up a service-worker mediated streaming download. Returns
 * null if the SW is not available, not yet controlling the page, or doesn't
 * support transferable streams.
 */
async function createSwSink(
  filename: string,
  mimeType: string,
): Promise<ZipSink | null> {
  if (!canStreamToServiceWorker()) return null

  // Not `ready`: that never settles when the browser refused the service worker.
  const registration = await navigator.serviceWorker.getRegistration().catch(() => undefined)
  const worker = registration?.active ?? (await awaitController())
  if (!worker) return null

  // Generate a download ID.
  const id = (typeof crypto !== 'undefined' && 'randomUUID' in crypto)
    ? crypto.randomUUID()
    : `dl-${Date.now()}-${Math.random().toString(36).slice(2)}`

  // Build the ReadableStream that the SW will consume. We retain the
  // controller so `write` / `close` / `abort` can drive it from the page.
  let controller!: ReadableStreamDefaultController<Uint8Array>
  let cancelled = false
  // The browser's own Cancel on the save: the stream is gone, so the files stop too.
  const stopped = new AbortController()
  // Set while `write` waits for the disk to catch up.
  let goOn: (() => void) | null = null
  const wake = () => {
    goOn?.()
    goOn = null
  }
  const stream = new ReadableStream<Uint8Array>({
    start(c) { controller = c },
    pull: wake,
    cancel() {
      cancelled = true
      stopped.abort()
      wake()
    },
  }, new ByteLengthQueuingStrategy({ highWaterMark: DISK_QUEUE_BYTES }))

  // Wait for the SW to acknowledge registration (so we know it has the
  // stream before we navigate to the URL).
  const ackPromise = new Promise<boolean>((resolve) => {
    const onMessage = (ev: MessageEvent) => {
      const data = ev.data
      if (!data || typeof data !== 'object' || data.id !== id) return
      if (data.type === 'download-registered') {
        navigator.serviceWorker.removeEventListener('message', onMessage)
        resolve(true)
      } else if (data.type === 'download-error') {
        navigator.serviceWorker.removeEventListener('message', onMessage)
        resolve(false)
      }
    }
    navigator.serviceWorker.addEventListener('message', onMessage)
    // Timeout — if no ack in 2 s, treat as failure and fall back.
    setTimeout(() => {
      navigator.serviceWorker.removeEventListener('message', onMessage)
      resolve(false)
    }, 2000)
  })

  // Try to transfer the stream. Browsers without transferable-stream
  // support throw a DataCloneError here.
  try {
    worker.postMessage(
      { type: 'register-download', id, filename, mimeType, stream },
      [stream as unknown as Transferable],
    )
  } catch {
    try { controller.error(new Error('stream transfer not supported')) } catch { /* noop */ }
    return null
  }

  const acked = await ackPromise
  if (!acked) {
    try { controller.error(new Error('sw registration failed')) } catch { /* noop */ }
    return null
  }

  // Trigger the browser download by opening the registered URL in an
  // invisible iframe. Using an iframe instead of an anchor avoids
  // navigating away if the SW returns 404 for any reason.
  const iframe = document.createElement('iframe')
  iframe.style.display = 'none'
  iframe.src = `/sw-download/${id}`
  document.body.appendChild(iframe)
  // Best-effort cleanup once the download is well underway.
  setTimeout(() => {
    if (iframe.parentNode) iframe.parentNode.removeChild(iframe)
  }, 30_000)

  return {
    stopped: stopped.signal,
    async write(chunk) {
      if (cancelled) throw new DOMException('The download was cancelled.', 'AbortError')
      controller.enqueue(chunk)
      // The browser saves slower than we make it: wait until there is room again.
      if (controller.desiredSize !== null && controller.desiredSize <= 0) {
        await new Promise<void>((resolve) => { goOn = resolve })
      }
    },
    async close() {
      try { controller.close() } catch { /* already closed */ }
    },
    async abort(reason) {
      cancelled = true
      wake()
      try { controller.error(new Error(reason)) } catch { /* noop */ }
      try { worker.postMessage({ type: 'abort-download', id }) } catch { /* noop */ }
    },
  }
}

/** Fallback sink: gather everything in Blobs, one per `FOLD_BYTES`, and save
 *  them as one file on `close()`. */
function createBlobSink(filename: string, mimeType: string): ZipSink {
  let folded: Blob[] = []
  let chunks: Uint8Array[] = []
  let size = 0
  let aborted = false
  const fold = () => {
    folded.push(new Blob(chunks as BlobPart[]))
    chunks = []
    size = 0
  }
  return {
    buffered: true,
    async write(chunk) {
      if (aborted) return
      chunks.push(chunk)
      size += chunk.byteLength
      if (size >= FOLD_BYTES) fold()
    },
    async close() {
      if (aborted) return
      fold()
      saveBlobAs(new Blob(folded, { type: mimeType }), filename)
      folded = []
    },
    async abort() {
      aborted = true
      folded = []
      chunks = []
    },
  }
}

/** What `fetch` throws when the line drops, as the error a retry knows; anything else as it is. */
function asLostLine(err: unknown): unknown {
  return err instanceof TypeError && /fetch|network|load failed|input stream/i.test(err.message) ? new ApiError(err.message, 0) : err
}

// ─── Public API ───────────────────────────────────────────────────────────────

/** A single file the packager will place in the archive. */
export interface ZipSource {
  /** Archive path for the resolved filename (folder prefixes already applied). */
  pathFor: (filename: string) => string
  /** Name shown while the file is still being decrypted. */
  fallbackName: string
  /** Resolve the plaintext at write time, or a little before it when `sizeBytes` is small. */
  load: (signal?: AbortSignal) => Promise<{ plaintext: Blob; filename: string }>
  /** The file's modification time (ISO), written as its entry's date. */
  modified?: string
  /** The file's own name, for the error list when loading it fails. */
  name?: () => Promise<string>
  /** The file's size. Without it the file is not fetched before its turn. */
  sizeBytes?: number
  /**
   * Optional: stream the plaintext into the archive chunk by chunk instead of
   * loading the whole file, so memory stays at about one chunk. The filename
   * must be known up front (it names the entry before any byte is written).
   */
  streamTo?: {
    filename: string
    open: (push: (chunk: Uint8Array) => Promise<void>) => Promise<void>
  }
}

export interface PackageZipOptions extends BulkDownloadOptions {
  /** Caller's size estimate, used for the 1 GiB warning and `bufferedLimitBytes`. */
  totalEstimatedBytes?: number
  /** What was already lost before packing (a folder that could not be read); counted and named like a failed file. */
  initialErrors?: string[]
  /** Folders of their own (ones that hold no files), written after the files and before `_errors.txt`. */
  emptyFolders?: { path: string; modified?: string }[]
  /**
   * Refuse, before anything is fetched, an archive larger than this when the
   * only available sink buffers the whole zip in memory (no service-worker
   * streaming in this browser). Unset: no limit (the owner drive's behaviour).
   */
  bufferedLimitBytes?: number
  /** The message of the `ZipTooLargeError` thrown for `bufferedLimitBytes`. */
  bufferedLimitMessage?: string
}

/** A source's modification date, or now when it is missing or unreadable. */
const dateOf = (iso?: string): Date => {
  const d = new Date(iso ?? Date.now())
  return Number.isNaN(d.getTime()) ? new Date() : d
}

/** The archive is over `bufferedLimitBytes` and this browser cannot stream it. */
export class ZipTooLargeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ZipTooLargeError'
  }
}

/**
 * Assemble a streamed ZIP from `sources`, decrypting each file as it is added.
 *
 * This is the single archive implementation: the owner drive and a folder-link
 * guest differ only in where the sources come from.
 */
export async function packageZip(
  sources: ZipSource[],
  options: PackageZipOptions = {},
): Promise<BulkDownloadResult> {
  const {
    zipFilename = 'beebeeb-files.zip',
    sink: overrideSink,
    totalEstimatedBytes = 0,
    initialErrors = [],
    bufferedLimitBytes,
    bufferedLimitMessage,
    emptyFolders = [],
  } = options

  if (sources.length === 0 && initialErrors.length === 0 && emptyFolders.length === 0) {
    return { errorCount: 0, fileCount: 0, sizeWarning: false }
  }

  if (options.signal?.aborted) throw new DOMException('The download was cancelled.', 'AbortError')

  // Every entry name below goes through core's archive rule.
  await ensureArchiveNameWasm()

  const sizeWarning = totalEstimatedBytes > ZIP_SIZE_WARNING_BYTES

  // Hundreds of small files a second are told in a few steps.
  let toldAt = 0
  const onProgress = (done: number, name: string) => {
    if (done < sources.length && Date.now() - toldAt < PROGRESS_MS) return
    toldAt = Date.now()
    options.onProgress?.(done, sources.length, name)
  }

  // ── Choose sink: SW streaming preferred, Blob fallback otherwise ─────────
  const sink: ZipSink =
    overrideSink ??
    (await createSwSink(zipFilename, 'application/zip').catch(() => null)) ??
    createBlobSink(zipFilename, 'application/zip')

  if (options.signal?.aborted) {
    await sink.abort('cancelled').catch(() => {})
    throw new DOMException('The download was cancelled.', 'AbortError')
  }

  if (bufferedLimitBytes !== undefined && sink.buffered && totalEstimatedBytes > bufferedLimitBytes) {
    await sink.abort('too-large').catch(() => {})
    throw new ZipTooLargeError(
      bufferedLimitMessage ?? 'This archive is too large to build in this browser.',
    )
  }

  const packed = typeof globalThis.window?.addEventListener === 'function' ? startLeaveWarning() : () => {}

  const stop = new AbortController()
  let zipError: Error | null = null
  let closing: Promise<void> | null = null
  /** The archive cannot be finished: nothing more is fetched and the destination is let go, once. */
  const fail = (err: unknown) => {
    if (zipError) return
    zipError = err instanceof Error ? err : new Error(String(err))
    stop.abort(zipError)
    closing = sink.abort('stopped').catch(() => {})
  }
  const cancel = () => fail(new DOMException('The download was cancelled.', 'AbortError'))

  options.signal?.addEventListener('abort', cancel, { once: true })
  sink.stopped?.addEventListener('abort', cancel, { once: true })
  try {
    // ── Streaming ZIP assembly ───────────────────────────────────────────────
    // The archive gives its bytes in order while files are pushed into it; each
    // chunk goes on to the sink. Decrypted file bytes are pushed into per-file
    // streams and the references dropped.

    const errors: string[] = [...initialErrors]
    const usedZipPaths = new Set<string>()

    // The archive gives its bytes at once, the SW takes them in its own time. We chain them so back-pressure is
    // respected; otherwise the SW stream queue could grow unboundedly.
    let sinkChain: Promise<void> = Promise.resolve()
    const enqueue = (chunk: Uint8Array) => {
      sinkChain = sinkChain.then(() => sink.write(chunk)).catch(fail)
    }

    const archive = new ZipArchive(enqueue)

    /** Write one file into a fresh entry, piece by piece, waiting for the sink
     *  after every piece so at most about one piece is in flight. The entry is
     *  created on the first piece: a wrong key or a gone file (which fail before
     *  any plaintext) leaves no partial entry behind. */
    async function writeEntry(
      zipPath: string,
      compress: boolean,
      expectedBytes: number,
      open: (push: (piece: Uint8Array) => Promise<void>) => Promise<void>,
      date: Date,
    ): Promise<void> {
      let entry: ZipDeflate | ZipPassThrough | null = null
      let finished: Promise<void> | null = null
      const begin = (): ZipDeflate | ZipPassThrough => {
        const created = compress ? new ZipDeflate(zipPath, { level: 1 }) : new ZipPassThrough(zipPath)
        finished = archive.add(created, expectedBytes, date)
        // Heard here as well: an archive with a broken file in it is not finished.
        finished.catch(fail)
        entry = created
        return created
      }
      try {
        await open(async (piece) => {
          const target = entry ?? begin()
          target.push(piece, false)
          await sinkChain
          if (zipError) throw zipError
        })
        const target = entry ?? begin()
        target.push(new Uint8Array(0), true)
        await finished
      } catch (err) {
        const msg = userFriendlyError(err)
        const started = entry as ZipDeflate | ZipPassThrough | null
        if (started) {
          // Bytes already went out: close the entry so the archive stays valid,
          // and say plainly that this copy is cut short.
          try {
            started.push(new Uint8Array(0), true)
            await finished
          } catch { /* the error manifest below still names it */ }
          throw new Error(`incomplete in this zip (${msg})`)
        }
        throw err
      }
    }

    /** Every piece is read into a buffer of its own: that is all that is copied on its way to the disk. */
    const piecesOf = (plaintext: Blob) => async (push: (piece: Uint8Array) => Promise<void>) => {
      for (let at = 0; at < plaintext.size; at += PIECE_BYTES) {
        await push(new Uint8Array(await plaintext.slice(at, at + PIECE_BYTES).arrayBuffer()))
      }
    }

    // ── Fetch ahead ──────────────────────────────────────────────────────────
    type Loaded = { plaintext: Blob; filename: string } | { error: unknown }
    const ahead = new Map<number, { bytes: number; loaded: Promise<Loaded> }>()
    // The line or the server stayed away for a whole file: the rest is asked for once, until one arrives again.
    let gone = false
    const load = async (at: number): Promise<Loaded> => {
      const once = () => sources[at].load(stop.signal).catch((err: unknown) => { throw asLostLine(err) })
      try {
        const loaded = await (gone ? once() : withNetworkRetry(once, stop.signal, { patient: true, busy: true }))
        gone = false
        return loaded
      } catch (error) {
        if (mayPass(error)) gone = true
        return { error }
      }
    }
    /** Starts the next few files after `at` that are small enough. */
    const fetchAhead = (at: number) => {
      let bytes = 0
      for (const waiting of ahead.values()) bytes += waiting.bytes
      for (let next = at + 1; next < sources.length && ahead.size < FILES_AHEAD; next++) {
        if (ahead.has(next)) continue
        const size = sources[next].sizeBytes
        if (size === undefined || sources[next].streamTo || bytes + size > AHEAD_BYTES) return
        bytes += size
        ahead.set(next, { bytes: size, loaded: load(next) })
      }
    }

    // ── Decrypt + write the files in order ───────────────────────────────────
    for (let i = 0; i < sources.length; i++) {
      if (zipError) break
      const source = sources[i]
      const date = dateOf(source.modified)

      // Placeholder name while we decrypt
      onProgress(i, source.fallbackName)

      try {
        let filename: string
        if (source.streamTo) {
          filename = source.streamTo.filename
          await writeEntry(
            uniqueZipPath(source.pathFor(filename), usedZipPaths),
            !INCOMPRESSIBLE_EXT.test(filename),
            source.sizeBytes ?? Infinity,
            source.streamTo.open,
            date,
          )
        } else {
          const loading = ahead.get(i)?.loaded ?? load(i)
          ahead.delete(i)
          fetchAhead(i)
          const loaded = await loading
          if ('error' in loaded) throw loaded.error
          filename = loaded.filename
          // Deduplicate zip paths — if a name already exists (e.g. two files
          // called "report.pdf" in the same folder), number the later ones.
          await writeEntry(
            uniqueZipPath(source.pathFor(filename), usedZipPaths),
            !INCOMPRESSIBLE_EXT.test(filename),
            loaded.plaintext.size,
            piecesOf(loaded.plaintext),
            date,
          )
        }
        onProgress(i + 1, filename)
      } catch (err) {
        if (zipError) break
        let name = source.fallbackName
        try {
          const own = await source.name?.()
          if (own) name = own
        } catch { /* keep the fallback name */ }
        errors.push(`${source.pathFor(name)}: ${userFriendlyError(err)}`)
        onProgress(i + 1, source.fallbackName)
      }
    }

    // ── Folders of their own (ones without files), in path order ─────────────
    const folders = [...new Map(emptyFolders.map((f) => [f.path, f])).values()]
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    for (const folder of folders) {
      if (zipError) break
      archive.folder(folder.path, dateOf(folder.modified))
    }

    // ── Append error manifest if any downloads failed ─────────────────────────
    if (errors.length > 0 && !zipError) {
      const lines = [
        'The following files could not be downloaded:',
        '',
        ...errors,
        '',
        'Try downloading them individually from the Beebeeb web app.',
      ]
      try {
        const text = strToU8(lines.join('\n'))
        await writeEntry('_errors.txt', true, text.length, (push) => push(text), new Date())
      } catch {
        // If even the error manifest fails to add, fall through to end().
      }
    }

    // ── Finalise archive ──────────────────────────────────────────────────────
    if (!zipError) archive.end()
    // Make sure every chunk has been written to the sink before closing it.
    await sinkChain

    if (zipError) {
      await closing
      throw zipError
    }

    await sink.close()

    return { errorCount: errors.length, fileCount: sources.length + folders.length, sizeWarning }
  } finally {
    packed()
    options.signal?.removeEventListener('abort', cancel)
    sink.stopped?.removeEventListener('abort', cancel)
  }
}

/** The owner drive's sources: the vault's own list and decrypt routes. */
export function ownerDownloadPorts(
  getFileKeyForFile: (file: DriveFile) => Promise<ContentKey>,
  masterKey?: Uint8Array,
): BulkDownloadPorts {
  if (!masterKey) return { ...OWNER_DOWNLOAD_PORTS, getFileKey: getFileKeyForFile }
  return {
    ...OWNER_DOWNLOAD_PORTS,
    getFileKey: getFileKeyForFile,
    decryptToBlob: (file, fileKey, signal) =>
      decryptToBlob(
        file.id,
        fileKey,
        file.name_encrypted,
        file.mime_type ?? undefined,
        file.chunk_count,
        file.size_bytes,
        { masterKey, signal },
      ),
  }
}

/**
 * The two ports that do not need the vault's key context. `getFileKey` throws
 * here on purpose: an owner key comes from the unlocked vault, never from a
 * module-level default, so callers go through `ownerDownloadPorts`.
 */
export const OWNER_DOWNLOAD_PORTS: BulkDownloadPorts = {
  // Every page: one page would leave the rest of a large folder out unnoticed.
  listChildren: (folderId) => listAllFiles(folderId),
  getFileKey: async () => {
    throw new Error('The owner file key must be supplied by the caller (use ownerDownloadPorts).')
  },
  decryptToBlob: (file, fileKey, signal) =>
    decryptToBlob(
      file.id,
      fileKey,
      file.name_encrypted,
      file.mime_type ?? undefined,
      file.chunk_count,
      file.size_bytes,
      { signal },
    ),
}

/**
 * Download and decrypt `items` through the given ports, then package them into
 * a ZIP file and trigger a browser download.
 *
 * - Folders: expanded recursively, structure preserved in zip paths.
 * - Failed files: skipped, listed in `_errors.txt` inside the zip.
 * - Size > 1 GiB: `sizeWarning: true` in the result (caller shows warning).
 */
export async function downloadAsZipWith(
  ports: BulkDownloadPorts,
  items: DriveFile[],
  options: BulkDownloadOptions = {},
): Promise<BulkDownloadResult> {
  // A folder that cannot be read counts as an error and is named in `_errors.txt`.
  const initialErrors: string[] = []
  const emptyFolders: { path: string; modified?: string }[] = []
  const entries = await expandToFiles(
    items,
    ports,
    '',
    (prefix, err) => {
      initialErrors.push(`${prefix}: ${userFriendlyError(err)}`)
    },
    (path, folder) => {
      emptyFolders.push({ path, modified: folder.updated_at })
    },
    options.signal,
  )
  const totalEstimatedBytes = entries.reduce((s, e) => s + (e.file.size_bytes ?? 0), 0)

  return packageZip(
    entries.map(({ file, prefix }) => ({
      // The resolved name is one component of the path; a refused name keeps
      // its own last segment or the file's id name, never a `..` entry.
      pathFor: (filename: string) =>
        `${prefix}${safeArchiveName(filename, `file-${file.id.slice(0, 8)}`)}`,
      fallbackName: `file-${file.id.slice(0, 8)}`,
      modified: file.updated_at,
      name: async () =>
        (await openFileMetadata(file.id, await ports.getFileKey(file), file.name_encrypted)).name,
      sizeBytes: file.size_bytes,
      load: async (signal?: AbortSignal) => {
        const key = await ports.getFileKey(file)
        return ports.decryptToBlob(file, key, signal)
      },
    })),
    { ...options, totalEstimatedBytes, initialErrors, emptyFolders },
  )
}

/**
 * Download and decrypt `items`, then package them into a ZIP file and
 * trigger a browser download. Owner-vault shorthand for `downloadAsZipWith`.
 *
 * - Single non-folder file: just calls regular download (no zip overhead).
 *   Callers should handle this case before calling `downloadAsZip` if
 *   they want the single-file fast path.
 *
 * @param items      - DriveFile objects (may include folders)
 * @param getFileKeyForFile - async function that returns the decryption key for a
 *                            DriveFile (handles the request-key path for received files)
 * @param options    - progress callback and output filename
 */
export async function downloadAsZip(
  items: DriveFile[],
  getFileKeyForFile: (file: DriveFile) => Promise<ContentKey>,
  options: BulkDownloadOptions = {},
  masterKey?: Uint8Array,
): Promise<BulkDownloadResult> {
  return downloadAsZipWith(ownerDownloadPorts(getFileKeyForFile, masterKey), items, options)
}
