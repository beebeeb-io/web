/**
 * Owner-side core calls of the crypto worker (contract 2275 L12/L13/L14 and
 * SF-0002's read-repair). Extracted from crypto.worker.ts to keep that file
 * under the size ratchet; every method is still a thin pass-through to core.
 *
 * The worker spreads `ownedItemWorkerOps(...)` into its Comlink surface, so the
 * call shapes on the main thread (`src/lib/crypto.ts`) are unchanged.
 */
import type * as WasmTypes from 'beebeeb-wasm'
import { createContentOps } from '../lib/content-crypto'
import {
  resolveRequestRowWith,
  sealRequestRenameWith,
  type RequestRenameTarget,
  type RequestSeal,
} from '../lib/request-row'

export interface OwnedItemWorkerOps {
  ownerRepairNameKey(
    masterKey: Uint8Array,
    fileId: string,
    nameEncrypted: string,
  ): Promise<{ key: Uint8Array; convention: string }>
  ownerRepairContentKey(
    masterKey: Uint8Array,
    fileId: string,
    firstChunkFrame: Uint8Array,
  ): Promise<{ key: Uint8Array; convention: string }>
  mintItemId(masterKey: Uint8Array, foreign: boolean): Promise<{ idText: string; tag: Uint8Array }>
  resumeItemId(masterKey: Uint8Array, itemId: string, tag: Uint8Array): Promise<{ idText: string; tag: Uint8Array }>
  isForeignItemId(itemId: string): Promise<boolean>
  resolveOwnedItem(args: {
    masterKey: Uint8Array
    itemId: string
    kind: number
    ownerWrap?: Uint8Array | null
    nameEncrypted: string
    sharedFolderId?: string | null
    folderKey?: Uint8Array | null
    folderWrap?: Uint8Array | null
    firstChunkFrame?: Uint8Array | null
  }): Promise<{
    key: Uint8Array
    contentKey: Uint8Array | null
    origin: string
    name: { name?: string; mimeType?: string | null; plaintext?: string; chunkFormat: number } | null
    writeTarget: { itemId: string; pin: number } | null
  }>
  childWrapMatches(
    folderKey: Uint8Array,
    sharedFolderId: string,
    itemId: string,
    kind: number,
    wrapped: Uint8Array,
    expectedKey: Uint8Array,
  ): Promise<boolean>
  /** Rename of an owned item through its worker-held write target (resolveOwnedItem put it there). */
  sealRenameName(itemId: string, currentNameEncrypted: string, newName: string, mime?: string): Promise<string>
  /** Rename by item key alone (member and request rows): core opens the current name and carries its commitment. */
  sealRenameNameWithKey(
    fileKey: Uint8Array,
    currentNameEncrypted: string,
    newName: string,
    mime?: string,
  ): Promise<string>
  /** Replace / restore: seal the new version id under the given counter. `versionId` is 24 hex chars. */
  sealVersionName(
    itemId: string,
    currentNameEncrypted: string,
    newName: string,
    mime: string | undefined,
    versionId: string,
    versionCounter: number,
  ): Promise<string>
  readVersionCommitment(
    itemId: string,
    nameEncrypted: string,
  ): Promise<{ pin: number; versionId: string; versionCounter: number } | null>
  /** Free the write target held for an item. Idempotent. */
  releaseWriteTarget(itemId: string): Promise<void>
  /** Free every held write target (lock / logout). */
  releaseAllWriteTargets(): Promise<void>
  /** The commitment of this encryptor's upload (call after frame 0); `versionId` is 24 hex chars. */
  encryptorVersionCommitment(
    handle: number,
    previousCounter: number | null,
  ): Promise<{ versionId: string; versionCounter: number }>
  /** A push-form encryptor for a REPLACE of an owned item, from its held write target. */
  createEncryptorForTarget(itemId: string, fileSize: number, profile: string): Promise<number>
  resolveRequestRow(
    masterKey: Uint8Array,
    itemId: string,
    requestWrapContext: Uint8Array,
    wrappedRequestPrivate: Uint8Array,
    wrapNonce: Uint8Array,
    senderEphemeralPubkey: Uint8Array,
    wrappedContentKey: Uint8Array,
    nameEncrypted: string,
  ): Promise<{
    /** Worker handle of the decrypt-only `WasmRequestContentReader`. */
    handle: number
    fileId: string
    chunkFormat: number
    nameOrigin: string
    name: string | null
    mimeType: string | null
    seal: RequestSeal
    renameTarget: RequestRenameTarget | null
  }>
  /** §15: the only request-row rename path (string convention, never C). */
  sealRequestRename(
    masterKey: Uint8Array,
    itemId: string,
    pin: number,
    filename: string,
    mimeType: string | null,
    version?: { versionId: string; versionCounter: number } | null,
  ): Promise<string>
  /** L12: mint a guest (F-class) item id from core. */
  mintGuestItemId(): Promise<string>
  createEncryptorForNewItem(
    masterKey: Uint8Array,
    itemId: string,
    tag: Uint8Array,
    fileSize: number,
    profile: string,
  ): Promise<number>
}

type Wasm = typeof WasmTypes

/** The error name the main thread maps back to `VersionUnreadableError` (Comlink keeps name and message only). */
export const VERSION_UNREADABLE_NAME = 'VersionUnreadableError'

function unreadable(why: string): Error {
  const err = new Error(`The current name of this item cannot be read (${why}); nothing was written.`)
  err.name = VERSION_UNREADABLE_NAME
  return err
}

/** A write target the worker keeps from `resolveOwnedKey`, with the item key and the name it was resolved from. */
interface HeldTarget {
  target: WasmTypes.WasmWriteTarget
  key: Uint8Array
  nameEncrypted: string
}

function hexToBytes(hex: string): Uint8Array {
  if (!/^[0-9a-f]{24}$/.test(hex)) throw new Error('version id must be 24 lowercase hex characters')
  return Uint8Array.from(hex.match(/../g) as string[], (h) => parseInt(h, 16))
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

function freeHeld(held: HeldTarget): void {
  held.key.fill(0)
  try {
    held.target.free()
  } catch {
    // already freed
  }
}

/** `register` puts a worker-owned encryptor in the registry and returns its handle. */
/** `registerRequestReader` does the same for a §15 request content reader. */
export function ownedItemWorkerOps(
  ensureWasm: () => Promise<Wasm>,
  register: (enc: WasmTypes.WasmChunkEncryptor) => number,
  registerRequestReader: (reader: WasmTypes.WasmRequestContentReader) => number | Promise<number>,
  lookupEncryptor: (handle: number) => WasmTypes.WasmChunkEncryptor | undefined = () => undefined,
): OwnedItemWorkerOps {
  const heldTargets = new Map<string, HeldTarget>()

  /** The held target for `itemId`, only when it was resolved from exactly this current name. */
  function heldFor(itemId: string, currentNameEncrypted: string): HeldTarget {
    const held = heldTargets.get(itemId)
    if (!held) throw unreadable('no write target for this item')
    if (held.nameEncrypted !== currentNameEncrypted) throw unreadable('the name changed since it was resolved')
    return held
  }

  /** Open the current name with the held key; a name that does not open is refused, never re-sealed plain. */
  function openCurrent(wasm: Wasm, key: Uint8Array, nameEncrypted: string) {
    try {
      return createContentOps(wasm).readNameMetadata(key, nameEncrypted)
    } catch (e) {
      throw unreadable(e instanceof Error ? e.message : String(e))
    }
  }

  return {
    // ── SF-0002 owner read-repair ──────────────────────────────────────────
    async ownerRepairNameKey(masterKey, fileId, nameEncrypted) {
      const wasm = await ensureWasm()
      const result = wasm.ownerFileKeyForName(masterKey, fileId, nameEncrypted)
      return { key: result.key as Uint8Array, convention: result.convention as string }
    },

    async ownerRepairContentKey(masterKey, fileId, firstChunkFrame) {
      const wasm = await ensureWasm()
      const result = wasm.ownerFileKeyForContent(masterKey, fileId, firstChunkFrame)
      return { key: result.key as Uint8Array, convention: result.convention as string }
    },

    // ── 2275 L12/L13: the id class, id minting, the resolver ───────────────
    async mintItemId(masterKey, foreign) {
      const wasm = await ensureWasm()
      const minted = foreign ? wasm.newForeignItemId(masterKey) : wasm.newOwnerItemId(masterKey)
      return { idText: minted.idText, tag: Uint8Array.from(minted.tag) }
    },

    async resumeItemId(masterKey, itemId, tag) {
      const wasm = await ensureWasm()
      const resumed = wasm.resumeNewItemId(masterKey, itemId, tag)
      return { idText: resumed.idText, tag: Uint8Array.from(resumed.tag) }
    },

    async isForeignItemId(itemId) {
      return (await ensureWasm()).isForeignItemId(itemId)
    },

    async resolveOwnedItem(args) {
      const wasm = await ensureWasm()
      const resolved = wasm.resolveOwnedKey(
        args.masterKey,
        args.itemId,
        args.kind,
        args.ownerWrap ?? null,
        args.nameEncrypted,
        args.sharedFolderId ?? null,
        args.folderKey ?? null,
        args.folderWrap ?? null,
        args.firstChunkFrame ?? null,
      ) as {
        key: Uint8Array
        contentKey?: Uint8Array | null
        origin: string
        name?: { name?: string; mimeType?: string | null; plaintext?: string; chunkFormat: number }
        writeTarget?: { itemId: string; pin: number } | null
      }
      const target = resolved.writeTarget as unknown as WasmTypes.WasmWriteTarget | null | undefined
      if (target) {
        // Keep the target in the worker; the page gets its id and pin only.
        const old = heldTargets.get(args.itemId)
        if (old) freeHeld(old)
        heldTargets.set(args.itemId, {
          target,
          key: Uint8Array.from(resolved.key),
          nameEncrypted: args.nameEncrypted,
        })
      }
      return {
        key: resolved.key,
        contentKey: resolved.contentKey ?? null,
        origin: resolved.origin,
        name: resolved.name ?? null,
        writeTarget: target ? { itemId: target.itemId, pin: target.pin } : null,
      }
    },

    async sealRenameName(itemId, currentNameEncrypted, newName, mime) {
      const wasm = await ensureWasm()
      const held = heldFor(itemId, currentNameEncrypted)
      openCurrent(wasm, held.key, currentNameEncrypted)
      return wasm.encryptNameForTarget(held.target, newName, mime ?? null)
    },

    async sealRenameNameWithKey(fileKey, currentNameEncrypted, newName, mime) {
      const wasm = await ensureWasm()
      openCurrent(wasm, fileKey, currentNameEncrypted)
      return wasm.encryptNameCarryingVersion(fileKey, newName, mime ?? null, currentNameEncrypted)
    },

    async sealVersionName(itemId, currentNameEncrypted, newName, mime, versionId, versionCounter) {
      const wasm = await ensureWasm()
      const held = heldFor(itemId, currentNameEncrypted)
      openCurrent(wasm, held.key, currentNameEncrypted)
      return wasm.encryptNameForTargetVersion(held.target, newName, mime ?? null, hexToBytes(versionId), versionCounter)
    },

    async readVersionCommitment(itemId, nameEncrypted) {
      const wasm = await ensureWasm()
      const held = heldTargets.get(itemId)
      if (!held) throw unreadable('no write target for this item')
      const meta = openCurrent(wasm, held.key, nameEncrypted)
      if (meta.versionId === null || meta.versionCounter === null) return null
      return { pin: meta.pin, versionId: meta.versionId, versionCounter: meta.versionCounter }
    },

    async releaseWriteTarget(itemId) {
      const held = heldTargets.get(itemId)
      if (!held) return
      heldTargets.delete(itemId)
      freeHeld(held)
    },

    async releaseAllWriteTargets() {
      for (const held of heldTargets.values()) freeHeld(held)
      heldTargets.clear()
    },

    async encryptorVersionCommitment(handle, previousCounter) {
      const enc = lookupEncryptor(handle)
      if (!enc) throw new Error(`No live encryptor for handle ${handle}`)
      const vc = enc.versionCommitment(previousCounter) as { versionId: Uint8Array; versionCounter: number }
      return { versionId: bytesToHex(vc.versionId), versionCounter: vc.versionCounter }
    },

    async createEncryptorForTarget(itemId, fileSize, profile) {
      const wasm = await ensureWasm()
      const held = heldTargets.get(itemId)
      if (!held) throw unreadable('no write target for this item')
      return register(wasm.WasmChunkEncryptor.forTarget(held.target, BigInt(fileSize), profile))
    },

    /** L14: does this wrap open to exactly the expected key? */
    async childWrapMatches(folderKey, sharedFolderId, itemId, kind, wrapped, expectedKey) {
      return (await ensureWasm()).childWrapMatches(folderKey, sharedFolderId, itemId, kind, wrapped, expectedKey)
    },

    /**
     * §15 (2326 = A): one resolver for both seals. Core opens the bound seal
     * or the shipped empty-id seal, names the one it opened, and returns a
     * decrypt-only reader. No content key reaches this side, so a rename can
     * never be sealed under C (`sealRequestRename` is the only path).
     */
    async resolveRequestRow(
      masterKey,
      itemId,
      requestWrapContext,
      wrappedRequestPrivate,
      wrapNonce,
      senderEphemeralPubkey,
      wrappedContentKey,
      nameEncrypted,
    ) {
      const wasm = await ensureWasm()
      const row = resolveRequestRowWith(wasm, {
        masterKey,
        itemId,
        requestWrapContext,
        wrappedRequestPrivate,
        wrapNonce,
        senderEphemeralPubkey,
        wrappedContentKey,
        nameEncrypted,
      })
      return {
        handle: await registerRequestReader(row.content),
        fileId: row.content.fileId,
        chunkFormat: row.content.chunkFormat,
        nameOrigin: row.nameOrigin,
        name: row.name,
        mimeType: row.mimeType,
        seal: row.seal,
        renameTarget: row.renameTarget,
      }
    },

    async sealRequestRename(masterKey, itemId, pin, filename, mimeType, version) {
      const wasm = await ensureWasm()
      if (version) {
        return wasm.sealRequestRenameWithVersion(
          masterKey,
          itemId,
          pin,
          hexToBytes(version.versionId),
          version.versionCounter,
          filename,
          mimeType,
        )
      }
      return sealRequestRenameWith(wasm, { masterKey, itemId, pin, filename, mimeType })
    },

    async mintGuestItemId() {
      return (await ensureWasm()).mintGuestItemId()
    },

    /**
     * A push-form encryptor for a NEW row, sealed under the `NewItemId` this
     * client minted (L13). Core re-checks the tag, so an id substituted after
     * minting cannot be sealed under.
     */
    async createEncryptorForNewItem(masterKey, itemId, tag, fileSize, profile) {
      const wasm = await ensureWasm()
      const handle = wasm.resumeNewItemId(masterKey, itemId, tag)
      return register(wasm.WasmChunkEncryptor.forNewItem(handle, BigInt(fileSize), profile))
    },
  }
}
