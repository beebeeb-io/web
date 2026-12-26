// ─── File content + note crypto (core chunk format v2, task 1908 / 1943) ─────
//
// Core 1908 binds every file-content frame to its file, its upload and its
// position (chunk format v2) and gives names, thumbnails and notes their own
// subkeys. A reader must know which format a file's content is in, and it must
// learn that from the file's AUTHENTICATED metadata, never from the server:
// `decrypt_file_metadata` returns the file's "pin" (`chunk_format`, 0 =
// unrecorded, 2 = v2) and every content reader of that file takes it.
//
// These are the ONLY web functions that open file content and notes. They are
// plain functions over the beebeeb-wasm module: the crypto worker runs them
// (`createContentOps(await ensureWasm())`, src/workers/crypto.worker.ts) and
// unit tests run the very same functions over the committed WASM build
// (`initSync`), so a test exercises the code the worker runs. Only the Comlink
// hop between the main thread and the worker is not in that path.
//
// Not here, on purpose: the generic `decrypt_chunk(fileKey, nonce, ct)`. It has
// no position and opens only v1 frames; it stays for key unwrapping
// (`decryptChunk` in crypto.ts) and must never open file content again.

import type * as Wasm from 'beebeeb-wasm'

/** The slice of the beebeeb-wasm module these ops use. */
export type ContentWasm = Pick<
  typeof Wasm,
  | 'WasmChunkDecryptor'
  | 'WasmRequestContentReader'
  | 'decrypt_chunk_frame'
  | 'decrypt_file_metadata_with_key'
  | 'decrypt_name_metadata_with_key'
  | 'encrypt_note_for'
  | 'decrypt_note'
>

/** Core `ExpectedChunkFormat::Unrecorded`: the metadata records no format (every file written before the v2 switch). */
export const PIN_UNRECORDED = 0
/** Core `ExpectedChunkFormat::V2`: every upload of this file id is chunk format v2. */
export const PIN_V2 = 2
/** A file's chunk-format pin, as read from its authenticated metadata. */
export type ContentPin = typeof PIN_UNRECORDED | typeof PIN_V2

/** Accept only the two pin codes core defines; anything else is an error, never a guess. */
export function toContentPin(code: unknown): ContentPin {
  if (code === PIN_UNRECORDED || code === PIN_V2) return code
  throw new Error(`unknown chunk-format pin ${String(code)}`)
}

/**
 * A file's authenticated metadata (and so its pin) could not be read: a
 * plaintext name, a name that does not open under this file's key, or a format
 * this core does not know. Its content is then not opened, and no new version
 * or note is written for it: falling back to "unrecorded" would let a server
 * that swapped the name re-enable format detection (task 1908, P1-B).
 */
export class UnverifiedFileMetadataError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'UnverifiedFileMetadataError'
  }
}

/** A file's (or folder's) decrypted metadata plus the pin its content readers need. */
export interface PinnedMetadata {
  name: string
  mimeType: string | null
  pin: ContentPin
  /** The version commitment's upload id (24 hex chars), or null on a file written without one. */
  versionId: string | null
  /** The commitment's counter, or null with it. */
  versionCounter: number | null
  /** When the photo or video was taken, in milliseconds since 1970 (UTC), or null. For showing and sorting only. */
  takenMs: number | null
}

/**
 * What core's content readers take as `metadata` (the shape `decrypt_file_metadata`
 * returns): the pin and, when the record carries one, the version commitment
 * frame 0 must match. Core refuses a v2 record without it.
 */
export interface ContentMetadata {
  chunk_format: number
  version_id?: string
  version_counter?: number
}

/** The reader metadata of one version's authenticated record. */
export function contentMetadataOf(meta: Pick<PinnedMetadata, 'pin' | 'versionId' | 'versionCounter'>): ContentMetadata {
  const out: ContentMetadata = { chunk_format: toContentPin(meta.pin) }
  if (meta.versionId !== null && meta.versionCounter !== null) {
    out.version_id = meta.versionId
    out.version_counter = meta.versionCounter
  }
  return out
}

/** What `WasmChunkDecryptor.finish()` returns. */
export interface DecryptSummary {
  chunk_count: number
  /** 1 = v1, 2 = v2. */
  format: number
}

function pinnedFrom(raw: unknown): PinnedMetadata {
  const m = raw as {
    name?: unknown
    mime_type?: unknown
    chunk_format?: unknown
    version_id?: unknown
    version_counter?: unknown
    taken_ms?: unknown
  } | null
  if (!m || typeof m.name !== 'string') throw new Error('metadata reader returned no name')
  return {
    name: m.name,
    mimeType: typeof m.mime_type === 'string' ? m.mime_type : null,
    pin: toContentPin(m.chunk_format),
    versionId: typeof m.version_id === 'string' ? m.version_id : null,
    versionCounter: typeof m.version_counter === 'number' ? m.version_counter : null,
    takenMs: typeof m.taken_ms === 'number' ? m.taken_ms : null,
  }
}

/**
 * The content and note operations, bound to one WASM instance. A
 * `WasmChunkDecryptor` is a pointer into that instance's linear memory, so it
 * never leaves it: callers hold an opaque numeric handle (the same pattern as
 * the worker's `WasmChunkEncryptor` registry).
 */
/**
 * LD-0001 r4 (A-R2): the name of the ONE error that means "a frame (or the
 * chunk format it claims) failed authentication". It is set where core
 * throws, inside the worker, and survives Comlink (which keeps an Error's
 * name). A worker, WASM-load or messaging failure never carries it.
 */
export const CHUNK_AUTH_ERROR_NAME = 'ChunkAuthenticationError'

function chunkAuthError(err: unknown): Error {
  const message = err instanceof Error ? err.message : String(err)
  const tagged = new Error(message)
  tagged.name = CHUNK_AUTH_ERROR_NAME
  return tagged
}

/** True for a frame that failed authentication (see CHUNK_AUTH_ERROR_NAME). */
export function isChunkAuthenticationError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: unknown }).name === CHUNK_AUTH_ERROR_NAME
}

export function createContentOps(wasm: ContentWasm) {
  interface LiveDecryptor {
    decryptor: Wasm.WasmChunkDecryptor
    /** A private copy of the file key, wiped when this decryptor or its reader ends. */
    key: Uint8Array
    /** The id the file was uploaded under (v2 frames bind it). */
    fileId: string
    /** The authenticated pin the decryptor was created under. */
    pin: ContentPin
    /** The record the decryptor was created from (pin and commitment); the random-access reader opens frames under it. */
    metadata: ContentMetadata
    /**
     * §15/2326: set when this decryptor came from a request row's reader. Its
     * random-access reader then opens frames THROUGH the request reader and
     * holds no key; `requestReaderFree` owns the reader's lifetime.
     */
    requestReaderHandle?: number
  }
  interface LiveReader {
    key: Uint8Array
    fileId: string
    versionId: Uint8Array
    /** The authenticated record frames open under (core checks the commitment). */
    metadata: ContentMetadata
    /** 1 = v1, 2 = v2. */
    format: number
    /** §15/2326: frames open through this request reader; no key is held. */
    requestReaderHandle?: number
  }
  const liveDecryptors = new Map<number, LiveDecryptor>()
  const liveReaders = new Map<number, LiveReader>()
  /** §15/2326: decrypt-only readers for request rows; they hold no key we can copy. */
  const liveRequestReaders = new Map<number, Wasm.WasmRequestContentReader>()
  let nextHandle = 1

  function decryptor(handle: number): LiveDecryptor {
    const d = liveDecryptors.get(handle)
    if (!d) throw new Error(`No live decryptor for handle ${handle}`)
    return d
  }

  function reader(handle: number): LiveReader {
    const r = liveReaders.get(handle)
    if (!r) throw new Error(`No live chunk reader for handle ${handle}`)
    return r
  }

  function wipeKey(key: Uint8Array | undefined): void {
    key?.fill(0)
  }

  /** Open ONE frame through a registered request reader; no key involved. */
  function openRequestFrame(
    readerHandle: number,
    versionId: Uint8Array,
    index: number,
    isLast: boolean,
    format: number,
    frame: Uint8Array,
  ): Uint8Array {
    const entry = liveRequestReaders.get(readerHandle)
    if (!entry) throw new Error(`No live request reader for handle ${readerHandle}`)
    try {
      return entry.openFrame(versionId, index, isLast, format, frame) as Uint8Array
    } catch (err) {
      throw chunkAuthError(err)
    }
  }

  return {
    /**
     * A streaming decryptor for ONE file's content. `fileId` is the id the file
     * was uploaded under (v2 frames bind it); `metadata` is `readFileMetadata`
     * of THAT version (the file's, or a past version's own). With a commitment
     * only that upload's v2 frames open; without one only v1 frames do.
     */
    createDecryptor(fileKey: Uint8Array, fileId: string, metadata: PinnedMetadata): number {
      const wire = contentMetadataOf(metadata)
      const d = wasm.WasmChunkDecryptor.fromFileKey(fileKey, fileId, wire)
      const handle = nextHandle++
      liveDecryptors.set(handle, {
        decryptor: d,
        key: fileKey.slice(),
        fileId,
        pin: toContentPin(wire.chunk_format),
        metadata: wire,
      })
      return handle
    },

    /** Open the next wire frame (`nonce || ciphertext || tag`), in order from chunk 0. */
    decryptorPushFrame(handle: number, frame: Uint8Array): Uint8Array {
      const entry = decryptor(handle)
      try {
        return entry.decryptor.pushFrame(frame)
      } catch (err) {
        // Core refused the frame: an authentication (or downgrade) failure.
        throw chunkAuthError(err)
      }
    },

    /**
     * End-of-stream check: throws when no frame was opened or a v2 file ended
     * before its last chunk (truncation). Consumes the decryptor either way.
     * Callers must discard every plaintext byte already produced when this, or
     * any `decryptorPushFrame`, throws.
     */
    decryptorFinish(handle: number): DecryptSummary {
      const entry = decryptor(handle)
      // `finish` takes the WASM instance by value: it is gone after this call,
      // whether it returns or throws.
      liveDecryptors.delete(handle)
      try {
        return entry.decryptor.finish() as DecryptSummary
      } finally {
        wipeKey(entry.key)
      }
    },

    /** Free a decryptor that will not be finished (failed or aborted read). Idempotent. */
    decryptorDispose(handle: number): void {
      const entry = liveDecryptors.get(handle)
      if (!entry) return
      liveDecryptors.delete(handle)
      try {
        entry.decryptor.free()
      } catch {
        // Already consumed: nothing to free.
      } finally {
        wipeKey(entry.key)
      }
    },

    /**
     * Turn a decryptor that has opened chunk 0 into a random-access reader
     * handle. The reader owns the key copy, file id, v2 version id and the
     * format chunk 0 established; the decryptor is freed. Nothing in
     * `openChunkAt` takes a key, format or version id from the page.
     *
     * It REFUSES format 1 when the pin says v2 (a downgrade): with a v2 pin,
     * core only ever opens v2 frames, and this is the belt to that suspender.
     */
    createChunkReader(decryptorHandle: number): number {
      const entry = decryptor(decryptorHandle)
      const d = entry.decryptor
      if (d.chunksDecrypted < 1) {
        throw new Error('createChunkReader needs chunk 0 to be pushed first')
      }
      const format = d.format
      if (format !== 1 && format !== 2) {
        throw new Error(`decryptor reports unknown chunk format ${String(format)}`)
      }
      if (entry.pin === PIN_V2 && format === 1) {
        // A downgrade is an authentication failure of the claimed format.
        throw chunkAuthError(new Error('refusing format 1 for a file whose pin says v2'))
      }
      const versionId = d.versionId ? d.versionId.slice() : new Uint8Array(0)
      // A-R3: the reader takes its decryptor's handle (retired here), so a
      // page whose reply was lost can still close it by a handle it knows.
      const handle = decryptorHandle
      liveReaders.set(handle, {
        key: entry.requestReaderHandle === undefined ? entry.key : new Uint8Array(0),
        fileId: entry.fileId,
        versionId,
        metadata: entry.metadata,
        format,
        requestReaderHandle: entry.requestReaderHandle,
      })
      // The key copy moves to the reader; keep the decryptor entry from wiping
      // it on dispose.
      entry.key = new Uint8Array(0)
      liveDecryptors.delete(decryptorHandle)
      try {
        d.free()
      } catch {
        // Consumed already: nothing to free.
      }
      return handle
    },

    /**
     * Open ONE frame at its own index. The caller passes only the index, the
     * `is_last` flag and the frame; the key, format and version id stay in the
     * worker.
     */
    openChunkAt(handle: number, index: number, isLast: boolean, frame: Uint8Array): Uint8Array {
      const r = reader(handle)
      if (r.requestReaderHandle !== undefined) {
        return openRequestFrame(r.requestReaderHandle, r.versionId, index, isLast, r.format, frame)
      }
      try {
        return wasm.decrypt_chunk_frame(r.key, r.fileId, r.metadata, index, isLast, frame)
      } catch (err) {
        // The frame did not open at this index (and last flag, for v2).
        throw chunkAuthError(err)
      }
    },

    /** Close a reader and wipe its key copy. Idempotent. */
    closeChunkReader(handle: number): void {
      const r = liveReaders.get(handle)
      if (!r) return
      liveReaders.delete(handle)
      wipeKey(r.key)
    },

    /** Decryptors not yet finished or disposed (the worker never recycles while one is live). */
    liveDecryptorCount(): number {
      return liveDecryptors.size
    },

    // ── §15 (2326): a request row's decrypt-only reader ─────────────────────
    //
    // Core's `resolveRequestRow` hands back a `WasmRequestContentReader`; it
    // never exposes the row's content key. The reader stays in this worker
    // alongside the other handles, so no key crosses to the page.

    /** Register a reader core produced; returns its worker handle. */
    registerRequestReader(reader: Wasm.WasmRequestContentReader): number {
      const handle = nextHandle++
      liveRequestReaders.set(handle, reader)
      return handle
    },

    /**
     * A FRESH sequential decryptor at chunk 0, registered like any other
     * decryptor so `decryptorPushFrame/Finish/Dispose` drive it.
     */
    requestReaderDecryptor(readerHandle: number): number {
      const reader = liveRequestReaders.get(readerHandle)
      if (!reader) throw new Error(`No live request reader for handle ${readerHandle}`)
      const d = reader.decryptor()
      const handle = nextHandle++
      liveDecryptors.set(handle, {
        decryptor: d,
        key: new Uint8Array(0),
        fileId: reader.fileId,
        pin: toContentPin(reader.chunkFormat),
        metadata: { chunk_format: toContentPin(reader.chunkFormat) },
        requestReaderHandle: readerHandle,
      })
      return handle
    },

    /** Open ONE frame at `index` through the request reader (seek / range read). */
    requestReaderOpenFrame(
      readerHandle: number,
      versionId: Uint8Array,
      index: number,
      isLast: boolean,
      format: number,
      frame: Uint8Array,
    ): Uint8Array {
      return openRequestFrame(readerHandle, versionId, index, isLast, format, frame)
    },

    /** Free a request reader. Idempotent. */
    requestReaderFree(readerHandle: number): void {
      const reader = liveRequestReaders.get(readerHandle)
      if (!reader) return
      liveRequestReaders.delete(readerHandle)
      try {
        reader.free()
      } catch {
        // already freed
      }
    },

    /** Request readers not yet freed. */
    liveRequestReaderCount(): number {
      return liveRequestReaders.size
    },

    /** Random-access readers not yet closed (the worker never recycles while one is live). */
    liveReaderCount(): number {
      return liveReaders.size
    },

    /**
     * The metadata reader for FILES (core `decrypt_file_metadata_with_key`):
     * name subkey first, then the legacy raw key, both envelope shapes. It
     * REFUSES a plaintext `name_encrypted` (a plaintext name carries no
     * authenticated pin) and an unknown recorded format. Every content read,
     * note write and replace of a file takes its pin from here.
     */
    readFileMetadata(fileKey: Uint8Array, nameEncrypted: string): PinnedMetadata {
      return pinnedFrom(wasm.decrypt_file_metadata_with_key(fileKey, nameEncrypted))
    },

    /**
     * The display / folder reader (core `decrypt_name_metadata_with_key`): the
     * same key and envelope matrix, but a plaintext legacy name reads as itself
     * with pin 0. Never use its pin to read file content.
     */
    readNameMetadata(fileKey: Uint8Array, nameEncrypted: string): PinnedMetadata {
      return pinnedFrom(wasm.decrypt_name_metadata_with_key(fileKey, nameEncrypted))
    },

    /**
     * Seal a note of an EXISTING file or folder under the rule of its recorded
     * pin: pin 2 is always sealed under the note subkey; pin 0 follows core's
     * current write rule (the legacy raw key until the gated v2 switch, so web
     * builds not yet on this core still open it). Returns the canonical
     * `EncryptedBlob` JSON stored in `files.note_encrypted`.
     */
    encryptNoteFor(fileKey: Uint8Array, text: string, pin: ContentPin): string {
      return wasm.encrypt_note_for(fileKey, text, toContentPin(pin))
    },

    /** Open a note: the note subkey first, then the legacy raw key (both envelope shapes). Plaintext is refused. */
    decryptNote(fileKey: Uint8Array, noteEncrypted: string): string {
      return wasm.decrypt_note(fileKey, noteEncrypted)
    },
  }
}

export type ContentOps = ReturnType<typeof createContentOps>

/**
 * Replace / new version of an EXISTING file (core checklist item 4): swap the
 * encryptor under `handle` for one that writes the format the file's recorded
 * pin requires (`withRecordedPin` consumes the old instance, so the registry
 * entry is replaced, or removed when the call throws). Returns the format the
 * encryptor now writes (1 = v1, 2 = v2).
 *
 * New-file rule (lead ruling 2026-10-17): this is called ONLY with a pin read
 * from an existing file's authenticated metadata. A brand-new file id never
 * calls it; passing 2 for a new file would create a v2 file before the gated
 * write switch.
 */
export function applyRecordedPinInRegistry(
  registry: Map<number, Wasm.WasmChunkEncryptor>,
  handle: number,
  pin: ContentPin,
): number {
  const enc = registry.get(handle)
  if (!enc) throw new Error(`No live encryptor for handle ${handle}`)
  const code = toContentPin(pin)
  registry.delete(handle)
  const pinned = enc.withRecordedPin(code)
  registry.set(handle, pinned)
  return pinned.format
}
