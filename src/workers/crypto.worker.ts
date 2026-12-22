// ─── Crypto Web Worker ─────────────────────────────
// Runs all WASM crypto operations off the main thread.
// Exposed via Comlink so the main thread calls these as async functions.

import * as Comlink from 'comlink'
import type * as WasmTypes from 'beebeeb-wasm'
import { requireWasmIntegrity } from '../lib/wasm-integrity'
import {
  applyRecordedPinInRegistry,
  createContentOps,
  type ContentOps,
  type ContentPin,
  type DecryptSummary,
  type PinnedMetadata,
} from '../lib/content-crypto'
import { decodeEnvelope, encodeEnvelope, type EnvelopeBytes } from '../lib/metadata-envelope'
import { ownedItemWorkerOps } from './crypto-owned-item'
import { requestRowWorkerOps } from './crypto-request-row'
import { l16WorkerOps } from './crypto-l16'

// Import the .wasm binary URL via Vite's ?url suffix so it resolves
// correctly inside a bundled worker (import.meta.url in the wasm-pack
// JS glue points at the worker bundle, not the original source).
import wasmUrl from 'beebeeb-wasm/beebeeb_wasm_bg.wasm?url'

let wasmModule: typeof WasmTypes | null = null
// Captured from the wasm-bindgen InitOutput so we can report linear-memory
// growth back to the worker owner (used for the memory-cap restart logic).
let wasmMemory: WebAssembly.Memory | null = null

// ── Worker-owned streaming-encryptor registry ───────────────────────────────
// A `WasmChunkEncryptor` is a stateful struct whose instance is a pointer into
// THIS worker's WASM linear memory. Comlink cannot structured-clone that
// pointer across the worker boundary, so instances NEVER leave the worker:
// they are created here, kept in `liveEncryptors`, and addressed from the main
// thread by an opaque numeric handle. `crypto.ts` mirrors each handle behind a
// `StreamingEncryptor` proxy.
const liveEncryptors = new Map<number, WasmTypes.WasmChunkEncryptor>()
let nextEncryptorHandle = 1

// ── File content + note crypto (core 1908 chunk format v2, task 1943) ───────
// One `createContentOps` bound to this worker's WASM instance: the streaming
// content decryptors (handle-addressed, like the encryptors above), core's
// file / name metadata readers (which return the file's chunk-format pin) and
// the note sealer / opener. Unit tests run the same ops over the same WASM
// build (src/lib/content-crypto.ts).
let contentOps: ContentOps | null = null
async function content(): Promise<ContentOps> {
  if (!contentOps) contentOps = createContentOps(await ensureWasm())
  return contentOps
}

// ── Worker-owned search-index registry (B4, task 0871) ──────────────────────
// `WasmSearchIndex` is a stateful struct (a pointer into THIS worker's WASM
// linear memory), exactly like `WasmChunkEncryptor`, so it cannot be proxied
// through Comlink. Instances live here, addressed from the main thread by an
// opaque numeric handle; `crypto.ts`'s `SearchIndexProxy` mirrors each handle.
// All search crypto (per-shard key derivation, AES-256-GCM) runs in core via
// these methods — the master key crosses as 32 raw bytes and is never logged.
const liveSearchIndexes = new Map<number, WasmTypes.WasmSearchIndex>()
let nextSearchIndexHandle = 1


// ── Worker-owned signup-ceremony + breach-check registries (task 1745) ──────
// `WasmSignupCeremony` / `WasmBreachCheck` hold the password, the recovery
// phrase and the master key in zeroizing WASM buffers. Like the encryptor they
// are pointers into THIS worker's linear memory and never cross Comlink; the
// main thread addresses them by opaque handle (`crypto.ts` `CeremonyProxy`).
// A wasm-bindgen `Error` carries its stable `code` as an own property, which
// Comlink's error serialiser drops, so every ceremony call returns a
// `CeremonyResult` instead of throwing across the boundary.
const liveCeremonies = new Map<number, WasmTypes.WasmSignupCeremony>()
const liveBreachChecks = new Map<number, WasmTypes.WasmBreachCheck>()
let nextCeremonyHandle = 1
let nextBreachHandle = 1

export type CeremonyResult<T = unknown> =
  | { ok: true; value: T }
  | { ok: false; code: string; message: string }

function ceremonyResult<T>(fn: () => T): CeremonyResult<T> {
  try {
    return { ok: true, value: fn() }
  } catch (err) {
    const e = err as { code?: unknown; message?: unknown }
    return {
      ok: false,
      code: typeof e?.code === 'string' ? e.code : 'unknown',
      message: typeof e?.message === 'string' ? e.message : 'ceremony call failed',
    }
  }
}

/** Every ceremony call the renderer makes, with its argument and result types. */
export type CeremonyOps = {
  emailVerified: { args: []; result: null }
  emailChanged: { args: []; result: null }
  emailTicketInvalidated: { args: []; result: null }
  /** `breachHandle` is null only for a document that declares no breach check. */
  setPassword: { args: [password: string, confirmation: string, breachHandle: number | null]; result: unknown }
  beginPhrase: { args: []; result: null }
  adoptPhrase: { args: [phrase: string]; result: null }
  phrase: { args: []; result: string }
  acknowledgePhraseSaved: { args: []; result: null }
  startRegistration: { args: []; result: Uint8Array }
  finishRegistration: {
    args: [serverMessage: Uint8Array]
    result: { upload: Uint8Array; x25519_public: Uint8Array; recovery_check: Uint8Array }
  }
  registrationFailed: { args: []; result: null }
  accountCreated: { args: []; result: Uint8Array }
  /** The new account's key entry, sealed. Given once, after `accountCreated`. */
  keyEntryDraft: { args: [email: string, apiBase: string, userId: string]; result: Uint8Array | null }
  step: { args: []; result: { step: string; spec_step_id: string } }
  abandon: { args: []; result: null }
}

// ── Key entry (core `KeyEntryFlow`: the 12 words in the account's Pass vault) ──
export type KeyEntryStatus = 'stored' | 'not_stored' | 'hidden'

export type KeyEntryCall =
  | { op: 'status' }
  | { op: 'storeDraft'; draft: Uint8Array }
  | { op: 'storeWords'; words: string; email: string; apiBase: string; userId: string }
  | { op: 'reveal' }

/** What a finished call answers: `status`, or after `reveal` the `words` (null: nothing to show). */
export interface KeyEntryDone {
  done: true
  status?: KeyEntryStatus
  words?: string[] | null
}

interface KeyEntryRequest {
  method: string
  path: string
  body: unknown
}

/** The main thread's HTTP client. `null` when no answer came. */
export type KeyEntrySend = (request: KeyEntryRequest) => Promise<{ status: number; body: string } | null>

function startKeyEntry(flow: WasmTypes.KeyEntryFlow, masterKey: Uint8Array, call: KeyEntryCall) {
  switch (call.op) {
    case 'status': return flow.status(masterKey, Date.now())
    case 'storeDraft': return flow.storeDraft(masterKey, call.draft, Date.now())
    case 'storeWords':
      return flow.storeWords(masterKey, call.words, call.email, call.apiBase, call.userId, Date.now())
    case 'reveal': return flow.reveal(masterKey)
  }
}

/** An encrypted shard page as core produces / consumes it. */
interface EncryptedShardJs {
  bucket: number
  page: number
  blob: Uint8Array
}

/** Shape returned by `WasmChunkEncryptor.finish()` (the core summary). */
interface ChunkEncryptorSummary {
  chunk_count: number
  total_plaintext: number
  total_ciphertext: number
  chunk_size_bytes: number
}

/** Manifest written by gen-wasm-sri.mjs at build time. */
interface WasmSriManifest {
  integrity: string
  file: string
  generated: string
}

/**
 * In production, load the WASM with integrity verification:
 *  1. Fetch the SRI manifest written at build time → dist/wasm-sri.json
 *  2. Pass integrity= to fetch() so the browser rejects any tampered binary
 *  3. Hand the verified ArrayBuffer to wasm-bindgen's init()
 *
 * In development, skip the manifest (no wasm-sri.json generated) and load
 * via URL directly — Vite HMR and source-map support remain unaffected.
 */
async function ensureWasm(): Promise<typeof WasmTypes> {
  if (wasmModule) return wasmModule
  const mod = await import('beebeeb-wasm')

  if (typeof mod.default === 'function') {
    if (import.meta.env.PROD) {
      // Fetch the build-time SRI manifest
      let manifest: WasmSriManifest
      try {
        const resp = await fetch('/wasm-sri.json')
        if (!resp.ok) {
          throw new Error(`WASM integrity verification failed: SRI manifest returned HTTP ${resp.status}`)
        }
        manifest = await resp.json() as WasmSriManifest
      } catch (e) {
        if (e instanceof Error && e.message.startsWith('WASM integrity verification failed')) {
          throw e
        }
        throw new Error(`WASM integrity verification failed: could not load SRI manifest (${e})`)
      }

      const integrity = requireWasmIntegrity(manifest)

      // fetch() with integrity= enforces SHA-384 — browser throws on mismatch
      const wasmResp = await fetch(wasmUrl, {
        integrity,
        credentials: 'same-origin',
      })
      if (!wasmResp.ok) {
        throw new Error(`WASM integrity verification failed: binary returned HTTP ${wasmResp.status}`)
      }
      const wasmBuffer = await wasmResp.arrayBuffer()
      const init = await mod.default(wasmBuffer)
      wasmMemory = init.memory
    } else {
      // Development: pass URL directly (no manifest generated)
      const init = await mod.default(wasmUrl)
      wasmMemory = init.memory
    }
  }

  wasmModule = mod
  return wasmModule
}

const cryptoWorker = {
  /** Initialize the WASM module. Called once on worker start. */
  async init(): Promise<void> {
    await ensureWasm()
  },

  /**
   * Current size of the WASM linear-memory buffer in bytes.
   * WebAssembly memory only grows, so the owner uses this to decide when
   * to terminate + respawn the worker (see `src/lib/crypto.ts`).
   * Returns 0 before init completes.
   */
  getMemoryUsage(): number {
    return wasmMemory ? wasmMemory.buffer.byteLength : 0
  },

  /** Derive a master key from a password + salt via Argon2id. */
  async deriveKeys(
    password: string,
    salt: Uint8Array,
  ): Promise<Uint8Array> {
    const wasm = await ensureWasm()
    const result = wasm.derive_master_key(password, salt)
    return result.key as Uint8Array
  },

  /** Derive a per-file key from the master key and a file ID string. */
  async deriveFileKey(
    masterKey: Uint8Array,
    fileId: string,
  ): Promise<Uint8Array> {
    const wasm = await ensureWasm()
    const encoder = new TextEncoder()
    const fileIdBytes = encoder.encode(fileId)
    return wasm.derive_file_key(masterKey, fileIdBytes)
  },

  /**
   * Task 2237b: the link unwrap key, `combine_folder_link_key(K_c, stretch)`.
   * Exactly one code path — the link module never builds this itself.
   */
  async combineFolderLinkKey(
    linkKey: Uint8Array,
    passphraseStretch: Uint8Array | null,
  ): Promise<Uint8Array> {
    const wasm = await ensureWasm()
    return wasm.combineFolderLinkKey(linkKey, passphraseStretch) as Uint8Array
  },

  /** Task 2237b: per-bucket key of a shared folder's search index. */
  async deriveSharedFolderIndexKey(
    folderKey: Uint8Array,
    bucket: number,
  ): Promise<Uint8Array> {
    const wasm = await ensureWasm()
    return wasm.deriveSharedFolderIndexKey(folderKey, bucket) as Uint8Array
  },

  /** Encrypt a plaintext chunk with AES-256-GCM. Transfers buffers (zero-copy). */
  async encryptChunk(
    fileKey: Uint8Array,
    plaintext: Uint8Array,
  ): Promise<{ nonce: Uint8Array; ciphertext: Uint8Array }> {
    const wasm = await ensureWasm()
    const result = wasm.encrypt_chunk(fileKey, plaintext)
    const nonce = result.nonce as Uint8Array
    const ciphertext = result.ciphertext as Uint8Array
    return Comlink.transfer(
      { nonce, ciphertext },
      [nonce.buffer, ciphertext.buffer],
    )
  },

  /**
   * Generic AES-256-GCM open with NO associated data: KEY UNWRAPPING only
   * (folder keys, user-to-user share keys). Never file content (that is
   * `createDecryptor` + `decryptorPushFrame`, which know the file's pin and the
   * chunk position) and never a name or note (core's readers below).
   */
  async decryptChunk(
    fileKey: Uint8Array,
    nonce: Uint8Array,
    ciphertext: Uint8Array,
  ): Promise<Uint8Array> {
    const wasm = await ensureWasm()
    return wasm.decrypt_chunk(fileKey, nonce, ciphertext)
  },

  /** Core's canonical metadata-envelope writer (W-P3-2). */
  async encodeMetadataEnvelope(nonce: Uint8Array, ciphertext: Uint8Array): Promise<string> {
    return encodeEnvelope(await ensureWasm(), nonce, ciphertext)
  },

  /** Core's tolerant metadata-envelope reader (W-P3-2). */
  async decodeMetadataEnvelope(payload: string): Promise<EnvelopeBytes> {
    return decodeEnvelope(await ensureWasm(), payload)
  },

  /** Encrypt a filename / metadata string with AES-256-GCM. */
  async encryptFilename(
    fileKey: Uint8Array,
    filename: string,
  ): Promise<{ nonce: Uint8Array; ciphertext: Uint8Array }> {
    const wasm = await ensureWasm()
    const result = wasm.encrypt_metadata(fileKey, filename)
    return {
      nonce: result.nonce as Uint8Array,
      ciphertext: result.ciphertext as Uint8Array,
    }
  },

  /**
   * Batched name decryption for the drive listing: one Comlink round trip for
   * the whole page. Each item is read by core's display reader
   * (`decrypt_name_metadata_with_key`: the name subkey first, then the legacy
   * raw key, both envelope shapes, a JSON `{name, mime_type}` or a bare legacy
   * filename inside), so names sealed after the 1908 switch open too. Errors
   * are captured per item; one bad row never fails the batch.
   */
  async decryptManyNames(
    items: Array<{
      id: string
      fileKey: Uint8Array
      nameEncrypted: string
    }>,
  ): Promise<Array<{ id: string; name?: string; mimeType?: string; error?: string }>> {
    const ops = await content()
    const results: Array<{ id: string; name?: string; mimeType?: string; error?: string }> = []
    for (const item of items) {
      try {
        const meta = ops.readNameMetadata(item.fileKey, item.nameEncrypted)
        results.push({ id: item.id, name: meta.name.trim() || meta.name, mimeType: meta.mimeType ?? undefined })
      } catch (err) {
        results.push({
          id: item.id,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
    return results
  },

  // ── File content + notes (core 1908, task 1943) ──────────────────────────
  // Thin pass-throughs to `createContentOps` (src/lib/content-crypto.ts).

  /** Core's FILE metadata reader: name, MIME and the content pin. Throws on a plaintext or unreadable name. */
  async readFileMetadata(fileKey: Uint8Array, nameEncrypted: string): Promise<PinnedMetadata> {
    return (await content()).readFileMetadata(fileKey, nameEncrypted)
  },

  /** Core's display / folder reader (a plaintext legacy name reads as itself, pin 0). */
  async readNameMetadata(fileKey: Uint8Array, nameEncrypted: string): Promise<PinnedMetadata> {
    return (await content()).readNameMetadata(fileKey, nameEncrypted)
  },

  /** A streaming content decryptor for one file; returns an opaque handle. */
  async createDecryptor(fileKey: Uint8Array, fileId: string, metadata: PinnedMetadata): Promise<number> {
    return (await content()).createDecryptor(fileKey, fileId, metadata)
  },

  /** Open the next frame in order; the plaintext buffer is transferred back (zero-copy). */
  async decryptorPushFrame(handle: number, frame: Uint8Array): Promise<Uint8Array> {
    const plaintext = (await content()).decryptorPushFrame(handle, frame)
    return Comlink.transfer(plaintext, [plaintext.buffer])
  },

  /** End-of-stream check (truncation); consumes the decryptor. */
  async decryptorFinish(handle: number): Promise<DecryptSummary> {
    return (await content()).decryptorFinish(handle)
  },

  /** Free a decryptor that will not be finished. Idempotent. */
  async decryptorDispose(handle: number): Promise<void> {
    ;(await content()).decryptorDispose(handle)
  },

  /**
   * Turn a decryptor that opened chunk 0 into a random-access reader handle.
   * The reader owns the key in the worker; the page never sees it.
   */
  async createChunkReader(decryptorHandle: number): Promise<number> {
    return (await content()).createChunkReader(decryptorHandle)
  },

  /** Open ONE frame at its own index; the plaintext buffer is transferred back. */
  async openChunkAt(handle: number, index: number, isLast: boolean, frame: Uint8Array): Promise<Uint8Array> {
    const plaintext = (await content()).openChunkAt(handle, index, isLast, frame)
    return Comlink.transfer(plaintext, [plaintext.buffer])
  },

  /** Close a reader and wipe its key. Idempotent. */
  async closeChunkReader(handle: number): Promise<void> {
    ;(await content()).closeChunkReader(handle)
  },

  // §15 request-row readers (same file-size ratchet as the owner ops).
  ...requestRowWorkerOps(content),

  /** Live decryptors: the owner never recycles this worker while one is live. */
  liveDecryptorCount(): number {
    return contentOps ? contentOps.liveDecryptorCount() : 0
  },

  /** Live random-access readers: also never recycled while one is open. */
  liveReaderCount(): number {
    return contentOps ? contentOps.liveReaderCount() : 0
  },

  /** Seal a note of an existing file under the rule of its recorded pin. */
  async encryptNoteFor(fileKey: Uint8Array, text: string, pin: ContentPin): Promise<string> {
    return (await content()).encryptNoteFor(fileKey, text, pin)
  },

  /** Open a note (note subkey, then the legacy raw key). */
  async decryptNote(fileKey: Uint8Array, noteEncrypted: string): Promise<string> {
    return (await content()).decryptNote(fileKey, noteEncrypted)
  },

  // Owner reads, id minting, the resolver and the wrap comparison live in
  // crypto-owned-item.ts (same file-size ratchet); spread in so the Comlink
  // surface is unchanged.
  ...ownedItemWorkerOps(
    ensureWasm,
    (enc) => {
      const handle = nextEncryptorHandle++
      liveEncryptors.set(handle, enc)
      return handle
    },
    async (reader) => (await content()).registerRequestReader(reader),
    (handle) => liveEncryptors.get(handle),
  ),

  /** Generate a 12-word BIP39 recovery phrase and the corresponding master key. */
  async generateRecoveryPhrase(): Promise<{
    phrase: string
    masterKey: Uint8Array
  }> {
    const wasm = await ensureWasm()
    const result = wasm.generate_recovery_phrase()
    return {
      phrase: result.phrase as string,
      masterKey: result.master_key as Uint8Array,
    }
  },

  /** Canonical 0708 share token: 20 bytes of OS randomness → 27-char
   *  url-safe-no-pad base64. Single core impl, shared with native/UniFFI. */
  async generateShareToken(): Promise<string> {
    const wasm = await ensureWasm()
    return wasm.generate_share_token() as string
  },

  /** Recover the master key from a 12-word BIP39 phrase. */
  async recoverFromPhrase(phrase: string): Promise<Uint8Array> {
    const wasm = await ensureWasm()
    return wasm.recover_from_phrase(phrase)
  },

  /** OPAQUE: start client registration. Returns { message, state }. */
  async opaqueRegistrationStart(password: string): Promise<{ message: Uint8Array; state: Uint8Array }> {
    const wasm = await ensureWasm()
    const result = wasm.opaque_registration_start(new TextEncoder().encode(password))
    return { message: result.message as Uint8Array, state: result.state as Uint8Array }
  },

  /** OPAQUE: finish client registration. Returns registration upload bytes. */
  async opaqueRegistrationFinish(
    clientState: Uint8Array,
    password: string,
    serverResponse: Uint8Array,
  ): Promise<Uint8Array> {
    const wasm = await ensureWasm()
    return wasm.opaque_registration_finish(clientState, new TextEncoder().encode(password), serverResponse) as Uint8Array
  },

  /** OPAQUE: start client login. Returns { message, state }. */
  async opaqueLoginStart(password: string): Promise<{ message: Uint8Array; state: Uint8Array }> {
    const wasm = await ensureWasm()
    const result = wasm.opaque_login_start(new TextEncoder().encode(password))
    return { message: result.message as Uint8Array, state: result.state as Uint8Array }
  },

  /**
   * OPAQUE: finish client login. Returns { message, session_key, export_key }.
   *
   * `ksfVersion` selects the KSF the account's password file was registered
   * under (0 = legacy Identity KSF, else Argon2id). It comes from the
   * login-start response and is passed through to WASM verbatim — the KSF must
   * match or the OPAQUE finish fails.
   */
  async opaqueLoginFinish(
    clientState: Uint8Array,
    password: string,
    serverResponse: Uint8Array,
    ksfVersion: number,
  ): Promise<{ message: Uint8Array; sessionKey: Uint8Array; exportKey: Uint8Array }> {
    const wasm = await ensureWasm()
    const result = wasm.opaque_login_finish(clientState, new TextEncoder().encode(password), serverResponse, ksfVersion)
    return {
      message: result.message as Uint8Array,
      sessionKey: result.session_key as Uint8Array,
      exportKey: result.export_key as Uint8Array,
    }
  },

  /** Derive X25519 public key from master key (for sharing). */
  async deriveX25519Public(masterKey: Uint8Array): Promise<Uint8Array> {
    const wasm = await ensureWasm()
    const priv = wasm.derive_x25519_private(masterKey)
    return wasm.derive_x25519_public(priv) as Uint8Array
  },

  /** Compute recovery check hash from master key. */
  async computeRecoveryCheck(masterKey: Uint8Array): Promise<Uint8Array> {
    const wasm = await ensureWasm()
    return wasm.compute_recovery_check(masterKey) as Uint8Array
  },

  /** Derive X25519 signing side from master key (for sharing). */
  async deriveX25519Private(masterKey: Uint8Array): Promise<Uint8Array> {
    const wasm = await ensureWasm()
    return wasm.derive_x25519_private(masterKey) as Uint8Array
  },

  /** Compute X25519 DH result from our keypair and their public part. */
  async x25519SharedSecret(myPrivate: Uint8Array, theirPublic: Uint8Array): Promise<Uint8Array> {
    const wasm = await ensureWasm()
    return wasm.x25519_shared_secret(myPrivate, theirPublic) as Uint8Array
  },

  /** Derive a per-file share key from a shared secret and file ID. */
  async deriveShareKey(sharedSecret: Uint8Array, fileId: Uint8Array): Promise<Uint8Array> {
    const wasm = await ensureWasm()
    return wasm.derive_share_key(sharedSecret, fileId) as Uint8Array
  },

  /** Task 2255 (L9): purpose-bound folder-invite owner copies, sealed and opened in core. */
  async wrapInviteOwnerCopy(masterKey: Uint8Array, folderId: string, folderKey: Uint8Array): Promise<Uint8Array> {
    return (await ensureWasm()).wrapInviteOwnerCopy(masterKey, folderId, folderKey)
  },

  async unwrapInviteOwnerCopy(masterKey: Uint8Array, folderId: string, wrapped: Uint8Array): Promise<Uint8Array> {
    return (await ensureWasm()).unwrapInviteOwnerCopy(masterKey, folderId, wrapped)
  },

  async openLegacyInviteOwnerCopy(
    masterKey: Uint8Array, folderId: string, legacyCopy: Uint8Array, rows: { file_id: string; encrypted_file_key: string }[],
  ): Promise<Uint8Array | null> {
    return (await ensureWasm()).openLegacyInviteOwnerCopy(masterKey, folderId, legacyCopy, rows) ?? null
  },

  /** A shared folder's key id (core `folder_key_id`, task 2133): 32 bytes, not secret. */
  async folderKeyId(folderKey: Uint8Array): Promise<Uint8Array> {
    const wasm = await ensureWasm()
    return wasm.folder_key_id(folderKey) as Uint8Array
  },

  // ── Task 2237b, decisions L6 and L7: owned-folder wraps. Thin pass-throughs;
  // every byte of the format lives in core. ──────────────────────────────────

  /** L7: a child key sealed under the folder key, bound to (root id, item id, kind). 60 bytes. */
  async wrapFolderChild(
    folderKey: Uint8Array,
    rootId: string,
    itemId: string,
    kind: number,
    childKey: Uint8Array,
  ): Promise<Uint8Array> {
    const wasm = await ensureWasm()
    return wasm.wrapFolderChild(folderKey, rootId, itemId, kind, childKey) as Uint8Array
  },

  /** L7: open a child wrap; any other root, item or kind is refused. */
  async unwrapFolderChild(
    folderKey: Uint8Array,
    rootId: string,
    itemId: string,
    kind: number,
    wrapped: Uint8Array,
  ): Promise<Uint8Array> {
    const wasm = await ensureWasm()
    return wasm.unwrapFolderChild(folderKey, rootId, itemId, kind, wrapped) as Uint8Array
  },

  /** L6: the folder key's custody record, bound to the folder id. */
  async wrapFolderCustody(masterKey: Uint8Array, folderId: string, folderKey: Uint8Array): Promise<Uint8Array> {
    const wasm = await ensureWasm()
    return wasm.wrapFolderCustody(masterKey, folderId, folderKey) as Uint8Array
  },

  async unwrapFolderCustody(masterKey: Uint8Array, folderId: string, wrapped: Uint8Array): Promise<Uint8Array> {
    const wasm = await ensureWasm()
    return wasm.unwrapFolderCustody(masterKey, folderId, wrapped) as Uint8Array
  },

  // L16 actor names and link labels live in crypto-l16.ts (same file-size
  // ratchet); spread in so the Comlink surface is unchanged.
  ...l16WorkerOps(ensureWasm),

  async wrapLinkOwnerKey(masterKey: Uint8Array, shareId: string, linkKey: Uint8Array): Promise<Uint8Array> {
    const wasm = await ensureWasm()
    return wasm.wrapLinkOwnerKey(masterKey, shareId, linkKey) as Uint8Array
  },

  async unwrapLinkOwnerKey(masterKey: Uint8Array, shareId: string, wrapped: Uint8Array): Promise<Uint8Array> {
    const wasm = await ensureWasm()
    return wasm.unwrapLinkOwnerKey(masterKey, shareId, wrapped) as Uint8Array
  },

  /** L6: a link's token, sealed to the owner and bound to the share id. */
  async wrapLinkOwnerToken(masterKey: Uint8Array, shareId: string, token: Uint8Array): Promise<Uint8Array> {
    const wasm = await ensureWasm()
    return wasm.wrapLinkOwnerToken(masterKey, shareId, token) as Uint8Array
  },

  async unwrapLinkOwnerToken(masterKey: Uint8Array, shareId: string, wrapped: Uint8Array): Promise<Uint8Array> {
    const wasm = await ensureWasm()
    return wasm.unwrapLinkOwnerToken(masterKey, shareId, wrapped) as Uint8Array
  },

  /** L8: the owner's own copy of a guest or member file key, bound to the item id. 60 bytes. */
  async wrapOwnerFileKey(masterKey: Uint8Array, itemId: string, fileKey: Uint8Array): Promise<Uint8Array> {
    const wasm = await ensureWasm()
    return wasm.wrapOwnerFileKey(masterKey, itemId, fileKey) as Uint8Array
  },

  /** L8: open only an owner file-key record for this item (a name blob or a content frame is refused). */
  async unwrapOwnerFileKey(masterKey: Uint8Array, itemId: string, wrapped: Uint8Array): Promise<Uint8Array> {
    const wasm = await ensureWasm()
    return wasm.unwrapOwnerFileKey(masterKey, itemId, wrapped) as Uint8Array
  },

  /** The link passphrase stretch (Argon2id over the NFC passphrase, token-bound salt). */
  async deriveFolderLinkPassphraseStretch(passphrase: string, token: string): Promise<Uint8Array> {
    const wasm = await ensureWasm()
    return wasm.deriveFolderLinkPassphraseStretch(passphrase, token) as Uint8Array
  },

  /** Plan chunks for a file using the core adaptive chunk-size ladder. */
  async planChunks(fileSizeBytes: number, profile: string): Promise<{ chunk_size_bytes: number; chunk_count: number }> {
    const wasm = await ensureWasm()
    return wasm.plan_chunks(BigInt(fileSizeBytes), profile) as { chunk_size_bytes: number; chunk_count: number }
  },

  // ── Streaming encryptor (handle-addressed) ────────────────────────────────
  // The whole point of these methods is that the WASM instance stays inside the
  // worker. Callers get a numeric handle and round-trip it on every op.

  /**
   * Create a push-form streaming encryptor whose chunk plan is derived from
   * `fileSize` + `profile` (the client ladder). Returns an opaque handle.
   * The per-file key is derived ONCE inside core from `masterKey` + `fileId`;
   * no key material is recombined in JS.
   */
  async createEncryptor(
    masterKey: Uint8Array,
    fileId: string,
    fileSize: number,
    profile: string,
  ): Promise<number> {
    const wasm = await ensureWasm()
    const enc = new wasm.WasmChunkEncryptor(masterKey, fileId, BigInt(fileSize), profile)
    const handle = nextEncryptorHandle++
    liveEncryptors.set(handle, enc)
    return handle
  },

  /**
   * Create a push-form streaming encryptor with an explicit, server-dictated
   * chunk size. Use when the v2 upload-init response overrode `chunk_size`, so
   * the client plan can't diverge from what the server expects.
   */
  async createEncryptorWithChunkSize(
    masterKey: Uint8Array,
    fileId: string,
    fileSize: number,
    chunkSizeBytes: number,
  ): Promise<number> {
    const wasm = await ensureWasm()
    const enc = wasm.WasmChunkEncryptor.withChunkSize(
      masterKey,
      fileId,
      BigInt(fileSize),
      BigInt(chunkSizeBytes),
    )
    const handle = nextEncryptorHandle++
    liveEncryptors.set(handle, enc)
    return handle
  },

  /**
   * Encrypt one plaintext chunk and return the full wire frame
   * (`nonce(12) || ciphertext || tag(16)`) for the main thread to PUT directly.
   * Transfers the frame buffer (zero-copy). Chunks MUST be pushed in order.
   */
  async encryptorPushChunk(handle: number, plaintext: Uint8Array): Promise<Uint8Array> {
    const enc = liveEncryptors.get(handle)
    if (!enc) throw new Error(`No live encryptor for handle ${handle}`)
    const frame = enc.pushChunk(plaintext) as Uint8Array
    return Comlink.transfer(frame, [frame.buffer])
  },

  /**
   * Replace / new version of an EXISTING file (core 1908 checklist item 4):
   * make the encryptor write the format the file's recorded pin requires,
   * before its first chunk. `pin` is read from that file's authenticated
   * metadata (`readFileMetadata`); a brand-new file id never comes here.
   * Returns the format the encryptor now writes (1 = v1, 2 = v2).
   */
  encryptorApplyRecordedPin(handle: number, pin: ContentPin): number {
    return applyRecordedPinInRegistry(liveEncryptors, handle, pin)
  },

  /** The chunk format the encryptor writes (1 = v1, 2 = v2). */
  encryptorFormat(handle: number): number {
    const enc = liveEncryptors.get(handle)
    if (!enc) throw new Error(`No live encryptor for handle ${handle}`)
    return enc.format
  },

  /** Core's resume rule for this encryptor and the stored session's format (`undefined` = not recorded). */
  encryptorResumePolicy(handle: number, storedFormat: number | undefined): 'continue' | 'restart' {
    const enc = liveEncryptors.get(handle)
    if (!enc) throw new Error(`No live encryptor for handle ${handle}`)
    const answer = enc.resumePolicy(storedFormat ?? null)
    if (answer !== 'continue' && answer !== 'restart') throw new Error(`unexpected resume policy ${answer}`)
    return answer
  },

  /**
   * Consume the encryptor, run the core integrity guard (all planned chunks
   * emitted + ciphertext total matches), return the summary, and drop it from
   * the registry. `finish()` consumes the WASM instance, so no `free()` needed.
   */
  async encryptorFinish(handle: number): Promise<ChunkEncryptorSummary> {
    const enc = liveEncryptors.get(handle)
    if (!enc) throw new Error(`No live encryptor for handle ${handle}`)
    try {
      const summary = enc.finish() as ChunkEncryptorSummary
      return summary
    } finally {
      // finish() consumes self in core; drop our reference either way.
      liveEncryptors.delete(handle)
    }
  },

  /**
   * Release an encryptor that will not be finished (aborted/errored upload).
   * Frees the WASM instance and removes the handle. Idempotent.
   */
  encryptorDispose(handle: number): void {
    const enc = liveEncryptors.get(handle)
    if (enc) {
      try {
        enc.free()
      } catch {
        // Already freed/consumed — nothing to do.
      }
      liveEncryptors.delete(handle)
    }
  },

  /**
   * How many streaming encryptors are currently live in this worker. The
   * worker owner (`crypto.ts`) reads this BEFORE recycling the memory-capped
   * worker so a restart can never orphan an in-flight encryptor.
   */
  liveEncryptorCount(): number {
    return liveEncryptors.size
  },

  // ── Search index (handle-addressed, worker-owned) ─────────────────────────
  // The WASM `WasmSearchIndex` stays inside the worker; the main thread holds an
  // opaque numeric handle and round-trips it on every op. The shard blobs that
  // cross the boundary are opaque core ciphertext. Crypto runs entirely in core.

  /** New empty index with `numShards` buckets. Returns an opaque handle. */
  async searchIndexNew(numShards: number): Promise<number> {
    const wasm = await ensureWasm()
    const idx = new wasm.WasmSearchIndex(numShards)
    const handle = nextSearchIndexHandle++
    liveSearchIndexes.set(handle, idx)
    return handle
  },

  /** Build an index from `files` (`[{fileId, name}]`). Returns an opaque handle. */
  async searchIndexBuild(
    files: Array<{ fileId: string; name: string }>,
    numShards: number,
  ): Promise<number> {
    const wasm = await ensureWasm()
    const idx = wasm.WasmSearchIndex.build(files, numShards)
    const handle = nextSearchIndexHandle++
    liveSearchIndexes.set(handle, idx)
    return handle
  },

  /**
   * Reconstruct an index from encrypted shards, decrypting each with the
   * 32-byte master key (in core). Returns an opaque handle.
   */
  async searchIndexFromShards(
    masterKey: Uint8Array,
    shards: EncryptedShardJs[],
    numShards: number,
  ): Promise<number> {
    const wasm = await ensureWasm()
    const idx = wasm.WasmSearchIndex.fromEncryptedShards(masterKey, shards, numShards)
    const handle = nextSearchIndexHandle++
    liveSearchIndexes.set(handle, idx)
    return handle
  },

  /**
   * Reconstruct an index from shards encrypted under a shared folder's key
   * (task 2237b). Same handle contract as `searchIndexFromShards`.
   */
  async searchIndexFromShardsWithFolderKey(
    folderKey: Uint8Array,
    shards: EncryptedShardJs[],
    numShards: number,
  ): Promise<number> {
    const wasm = await ensureWasm()
    const idx = wasm.WasmSearchIndex.fromEncryptedShardsWithFolderKey(folderKey, shards, numShards)
    const handle = nextSearchIndexHandle++
    liveSearchIndexes.set(handle, idx)
    return handle
  },

  /** Insert/update a file. Returns the dirty bucket set as a plain number[]. */
  searchIndexUpsert(handle: number, fileId: string, name: string): number[] {
    const idx = liveSearchIndexes.get(handle)
    if (!idx) throw new Error(`No live search index for handle ${handle}`)
    return Array.from(idx.upsert(fileId, name) as Uint32Array)
  },

  /** Remove a file. Returns the dirty bucket set as a plain number[]. */
  searchIndexRemove(handle: number, fileId: string): number[] {
    const idx = liveSearchIndexes.get(handle)
    if (!idx) throw new Error(`No live search index for handle ${handle}`)
    return Array.from(idx.remove(fileId) as Uint32Array)
  },

  /** Query the index; returns matching file_ids (`string[]`). */
  searchIndexQuery(handle: number, term: string): string[] {
    const idx = liveSearchIndexes.get(handle)
    if (!idx) throw new Error(`No live search index for handle ${handle}`)
    return idx.query(term) as string[]
  },

  /** Encrypt EVERY non-empty shard page. Returns `[{bucket, page, blob}]`. */
  searchIndexEncryptShards(handle: number, masterKey: Uint8Array): EncryptedShardJs[] {
    const idx = liveSearchIndexes.get(handle)
    if (!idx) throw new Error(`No live search index for handle ${handle}`)
    return idx.encryptShards(masterKey) as EncryptedShardJs[]
  },

  /** Encrypt ONLY the given buckets (the dirty set) for an incremental sync. */
  searchIndexEncryptBuckets(
    handle: number,
    masterKey: Uint8Array,
    buckets: number[],
  ): EncryptedShardJs[] {
    const idx = liveSearchIndexes.get(handle)
    if (!idx) throw new Error(`No live search index for handle ${handle}`)
    return idx.encryptBuckets(masterKey, Uint32Array.from(buckets)) as EncryptedShardJs[]
  },

  /** Encrypt every non-empty page under the shared folder key. */
  searchIndexEncryptShardsWithFolderKey(
    handle: number,
    folderKey: Uint8Array,
  ): EncryptedShardJs[] {
    const idx = liveSearchIndexes.get(handle)
    if (!idx) throw new Error(`No live search index for handle ${handle}`)
    return idx.encryptShardsWithFolderKey(folderKey) as EncryptedShardJs[]
  },

  /** Encrypt only the dirty buckets under the shared folder key. */
  searchIndexEncryptBucketsWithFolderKey(
    handle: number,
    folderKey: Uint8Array,
    buckets: number[],
  ): EncryptedShardJs[] {
    const idx = liveSearchIndexes.get(handle)
    if (!idx) throw new Error(`No live search index for handle ${handle}`)
    return idx.encryptBucketsWithFolderKey(folderKey, Uint32Array.from(buckets)) as EncryptedShardJs[]
  },

  /** Number of buckets this index uses. */
  searchIndexNumShards(handle: number): number {
    const idx = liveSearchIndexes.get(handle)
    if (!idx) throw new Error(`No live search index for handle ${handle}`)
    return idx.numShards
  },

  /** Number of indexed files. */
  searchIndexFileCount(handle: number): number {
    const idx = liveSearchIndexes.get(handle)
    if (!idx) throw new Error(`No live search index for handle ${handle}`)
    return idx.fileCount
  },

  /** Free a search index and drop its handle. Idempotent. */
  searchIndexDispose(handle: number): void {
    const idx = liveSearchIndexes.get(handle)
    if (idx) {
      try {
        idx.free()
      } catch {
        // Already freed — nothing to do.
      }
      liveSearchIndexes.delete(handle)
    }
  },

  // ─── Signup ceremony (task 1745; core onboarding module, 1744) ───────────
  // Thin pass-throughs. The password policy, the breach gate, the step order
  // and the OPAQUE exchange all live in beebeeb-core; nothing is re-implemented
  // here. `abandon`/`ceremonyDispose` must run on back, cancel and error exits
  // (core review M3): freeing on the JS finalizer's schedule is too late.

  /** Stateless advisory evaluation (meter, hint). Contains no part of the password. */
  async evaluatePassword(password: string, minLength: number): Promise<CeremonyResult<unknown>> {
    const wasm = await ensureWasm()
    return ceremonyResult(() => wasm.evaluate_password(password, minLength))
  },

  /**
   * Core's canonical pre-account order (master key first, then the password) as `[{ step, spec_step_id }]`.
   */
  async ceremonyStepOrder(): Promise<CeremonyResult<{ step: string; spec_step_id: string }[]>> {
    const wasm = await ensureWasm()
    return ceremonyResult(() => wasm.WasmSignupCeremony.ceremonyStepOrder() as { step: string; spec_step_id: string }[])
  },

  async ceremonyNew(
    minLength: number,
    emailVerificationRequired: boolean,
    verifyWordCount: number,
    breachCheckRequired: boolean,
    breachFailOpen: boolean,
  ): Promise<number> {
    const wasm = await ensureWasm()
    const c = new wasm.WasmSignupCeremony(
      minLength,
      emailVerificationRequired,
      verifyWordCount,
      breachCheckRequired,
      breachFailOpen,
    )
    const handle = nextCeremonyHandle++
    liveCeremonies.set(handle, c)
    return handle
  },

  ceremonyCall<K extends keyof CeremonyOps>(
    handle: number,
    op: K,
    args: CeremonyOps[K]['args'],
  ): CeremonyResult<CeremonyOps[K]['result']> {
    const c = liveCeremonies.get(handle)
    if (!c) return { ok: false, code: 'ceremony_gone', message: 'ceremony was disposed' }
    return ceremonyResult(() => {
      const a = args as unknown[]
      switch (op) {
        case 'emailVerified': c.emailVerified(); return null
        case 'emailChanged': c.emailChanged(); return null
        case 'emailTicketInvalidated': c.emailTicketInvalidated(); return null
        case 'setPassword': {
          const [password, confirmation, breachHandle] = a as [string, string, number | null]
          if (breachHandle === null) return c.setPasswordUnchecked(password, confirmation)
          const b = liveBreachChecks.get(breachHandle)
          if (!b) {
            const err = new Error('breach check was disposed') as Error & { code: string }
            err.code = 'breach_check_missing'
            throw err
          }
          return c.setPassword(password, confirmation, b)
        }
        case 'beginPhrase': c.beginPhrase(); return null
        case 'adoptPhrase': c.adoptPhrase(a[0] as string); return null
        case 'phrase': return c.phrase()
        case 'acknowledgePhraseSaved': c.acknowledgePhraseSaved(); return null
        case 'startRegistration': return c.startRegistration()
        case 'finishRegistration': return c.finishRegistration(a[0] as Uint8Array)
        case 'registrationFailed': c.registrationFailed(); return null
        case 'accountCreated': return c.accountCreated()
        case 'keyEntryDraft': {
          const [email, apiBase, userId] = a as [string, string, string]
          return c.keyEntryDraft(email, apiBase, userId, Date.now()) ?? null
        }
        case 'step': return c.step()
        case 'abandon': c.abandon(); return null
        default: {
          const err = new Error(`unknown ceremony op ${String(op)}`) as Error & { code: string }
          err.code = 'unknown_op'
          throw err
        }
      }
    }) as CeremonyResult<CeremonyOps[K]['result']>
  },

  /** Wipe, free and forget a ceremony. Idempotent; never throws. */
  ceremonyDispose(handle: number): void {
    const c = liveCeremonies.get(handle)
    if (!c) return
    try {
      c.abandon()
    } catch {
      /* already wiped */
    }
    try {
      c.free()
    } catch {
      /* already freed */
    }
    liveCeremonies.delete(handle)
  },

  /** How many ceremonies are live (parallels liveEncryptorCount). */
  liveCeremonyCount(): number {
    return liveCeremonies.size
  },

  /**
   * One key entry call, from start to end. Only sealed data goes out through `send`; the words leave
   * this worker in the answer to `reveal` and nowhere else. Throws core's error code, a string.
   */
  async keyEntry(masterKey: Uint8Array, call: KeyEntryCall, send: KeyEntrySend): Promise<KeyEntryDone> {
    const wasm = await ensureWasm()
    const flow = new wasm.KeyEntryFlow()
    try {
      let step = startKeyEntry(flow, masterKey, call) as KeyEntryDone | { done: false; request: KeyEntryRequest }
      while (!step.done) {
        const reply = await send(step.request)
        step = flow.resume(reply?.status, reply?.body ?? '')
      }
      return step
    } finally {
      masterKey.fill(0)
      flow.free()
      ;(send as unknown as Comlink.Remote<KeyEntrySend>)[Comlink.releaseProxy]()
    }
  },

  /** A breach check bound to ONE password. Returns the handle and the 5-char prefix to send. */
  async breachCheckNew(password: string): Promise<{ handle: number; prefix: string }> {
    const wasm = await ensureWasm()
    const b = new wasm.WasmBreachCheck(password)
    const handle = nextBreachHandle++
    liveBreachChecks.set(handle, b)
    return { handle, prefix: b.prefix }
  },

  /**
   * Record the endpoint's answer (`null` = request failed) and return the display verdict.
   * `requestedPrefix` is the prefix the request actually used; core throws
   * `breach_prefix_mismatch` (recording nothing) if it is not this password's.
   */
  breachCheckEvaluate(
    handle: number,
    requestedPrefix: string,
    body: string | null,
    failOpen: boolean,
  ): CeremonyResult<{ kind: string; count: number; allows_proceeding: boolean; check_failed: boolean }> {
    const b = liveBreachChecks.get(handle)
    if (!b) return { ok: false, code: 'breach_check_missing', message: 'breach check was disposed' }
    return ceremonyResult(
      () => b.evaluate(requestedPrefix, body, failOpen) as { kind: string; count: number; allows_proceeding: boolean; check_failed: boolean },
    )
  },

  breachCheckDispose(handle: number): void {
    const b = liveBreachChecks.get(handle)
    if (!b) return
    try {
      b.free()
    } catch {
      /* already freed */
    }
    liveBreachChecks.delete(handle)
  },

  /** How many search indexes are live (parallels liveEncryptorCount). */
  liveSearchIndexCount(): number {
    return liveSearchIndexes.size
  },

  /**
   * Pure manifest-diff (LWW) → `{toPut, toGet, toDelete}` shard coords.
   * `local`/`remote` are `[{bucket, page, version}]`. No crypto, no state — just
   * the core sync planner, run here only because WASM is initialized here.
   */
  async searchIndexSyncPlan(
    local: Array<{ bucket: number; page: number; version: number }>,
    remote: Array<{ bucket: number; page: number; version: number }>,
    localIsAuthoritative: boolean,
  ): Promise<{
    toPut: Array<{ bucket: number; page: number }>
    toGet: Array<{ bucket: number; page: number }>
    toDelete: Array<{ bucket: number; page: number }>
  }> {
    const wasm = await ensureWasm()
    return wasm.searchIndexSyncPlan(local, remote, localIsAuthoritative) as {
      toPut: Array<{ bucket: number; page: number }>
      toGet: Array<{ bucket: number; page: number }>
      toDelete: Array<{ bucket: number; page: number }>
    }
  },

  // ─── File requests (sealed-box / ECIES per request) ──────────────────────
  // Thin pass-throughs to the core `file_request` bindings. No crypto is
  // implemented here — the seal/open/wrap/unwrap logic all lives in
  // beebeeb-core::file_request and is byte-identical across every client.

  /** Derive the X25519 public key for a 32-byte private key (used to derive
   *  R_pub from R_priv when rebuilding a request link). */
  async deriveX25519PublicFromPrivate(privateKey: Uint8Array): Promise<Uint8Array> {
    const wasm = await ensureWasm()
    return wasm.derive_x25519_public(privateKey) as Uint8Array
  },

  /** Wrap a request's X25519 private key under the owner's master key.
   *  Returns { wrapped, nonce }. */
  async wrapRequestPrivate(
    masterKey: Uint8Array,
    requestId: Uint8Array,
    rPriv: Uint8Array,
  ): Promise<{ wrapped: Uint8Array; nonce: Uint8Array }> {
    const wasm = await ensureWasm()
    const result = wasm.wrap_request_private(masterKey, requestId, rPriv) as {
      wrapped: Uint8Array
      nonce: Uint8Array
    }
    return { wrapped: result.wrapped, nonce: result.nonce }
  },

  /** Unwrap a request's X25519 private key. Returns the 32-byte R_priv. */
  async unwrapRequestPrivate(
    masterKey: Uint8Array,
    requestId: Uint8Array,
    wrapped: Uint8Array,
    nonce: Uint8Array,
  ): Promise<Uint8Array> {
    const wasm = await ensureWasm()
    return wasm.unwrap_request_private(masterKey, requestId, wrapped, nonce) as Uint8Array
  },

  /** Seal a content key to a request public key (anonymous uploader path).
   *  Returns { e_pub, wrapped_key } — a fresh ephemeral keypair is generated
   *  internally and its private half discarded. */
  async sealToRequest(
    rPub: Uint8Array,
    fileId: Uint8Array,
    contentKey: Uint8Array,
  ): Promise<{ e_pub: Uint8Array; wrapped_key: Uint8Array }> {
    const wasm = await ensureWasm()
    return wasm.seal_to_request(rPub, fileId, contentKey) as {
      e_pub: Uint8Array
      wrapped_key: Uint8Array
    }
  },

  // ─── Constellation peer transfer ──────────────────────────────────────────
  // Ephemeral X25519 + HKDF-SHA256 + AES-256-GCM, all in core. The receiver
  // generates a keypair, performs ECDH against the sender's public key, derives
  // the AES transfer key (salted with the session id), and decrypts the blob.
  // The salt-less-vs-salted distinction lives entirely in core; web just maps
  // the named entry points 1:1.

  /** Generate a fresh ephemeral X25519 keypair for a transfer. Returns
   *  { public, private } as 32-byte Uint8Arrays. */
  async transferGenerateKeypair(): Promise<{ public: Uint8Array; private: Uint8Array }> {
    const wasm = await ensureWasm()
    const kp = wasm.transfer_generate_keypair() as { public: Uint8Array; private: Uint8Array }
    return { public: kp.public, private: kp.private }
  },

  /** Derive the 32-byte AES-256 transfer key from a shared secret + session id
   *  (HKDF-SHA256 salted with the session id). */
  async transferDeriveKey(sharedSecret: Uint8Array, sessionId: Uint8Array): Promise<Uint8Array> {
    const wasm = await ensureWasm()
    return wasm.transfer_derive_key(sharedSecret, sessionId) as Uint8Array
  },

  /** Derive the 4-byte SAS material from a shared secret + session id (the
   *  MITM check — both devices computing the same bytes authenticates the ECDH). */
  async transferDeriveSasBytes(sharedSecret: Uint8Array, sessionId: Uint8Array): Promise<Uint8Array> {
    const wasm = await ensureWasm()
    return wasm.transfer_derive_sas_bytes(sharedSecret, sessionId) as Uint8Array
  },

  /** Map 4 SAS bytes to 4 words from the canonical core wordlist. */
  async transferSasToWords(sasBytes: Uint8Array): Promise<string[]> {
    const wasm = await ensureWasm()
    return wasm.transfer_sas_to_words(sasBytes) as string[]
  },

  /** Encrypt a transfer payload under the transfer key. Returns
   *  `nonce(12) || ciphertext+tag`. */
  async transferEncrypt(key: Uint8Array, plaintext: Uint8Array): Promise<Uint8Array> {
    const wasm = await ensureWasm()
    return wasm.transfer_encrypt(key, plaintext) as Uint8Array
  },

  /** Decrypt a `nonce(12) || ciphertext` blob produced by transferEncrypt. */
  async transferDecrypt(key: Uint8Array, blob: Uint8Array): Promise<Uint8Array> {
    const wasm = await ensureWasm()
    return wasm.transfer_decrypt(key, blob) as Uint8Array
  },
}

export type CryptoWorker = typeof cryptoWorker

Comlink.expose(cryptoWorker)
