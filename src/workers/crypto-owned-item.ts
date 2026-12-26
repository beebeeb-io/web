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
  /** The id class of each of these ids, in their order; null for a text that is not a canonical id. */
  areForeignItemIds(itemIds: string[]): Promise<Array<boolean | null>>
  /**
   * The names of many rows of the account itself (`kind`: 1 file, 2 folder). Left out: a row that is not
   * the account's own by its id, one core reads under a repair key, and one it cannot read.
   */
  readOwnNames(
    masterKey: Uint8Array,
    rows: Array<{ id: string; kind: number; nameEncrypted: string }>,
  ): Promise<Array<{ id: string; name: string; mimeType: string | null; takenMs: number | null }>>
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
  /**
   * Replace / restore: seal the new version id under the given counter. `versionId` is 24 hex chars.
   * `takenMs` is the day of the new content: the name takes it only when the file has no day of its own.
   */
  sealVersionName(
    itemId: string,
    currentNameEncrypted: string,
    newName: string,
    mime: string | undefined,
    versionId: string,
    versionCounter: number,
    takenMs?: number | null,
  ): Promise<string>
  /** Put the day a photo or video was taken into a sealed name that has none; any other name comes back as it was. */
  addNameDay(fileKey: Uint8Array, nameEncrypted: string, takenMs: number): Promise<string>
  /** The day in the first 262,144 bytes of a photo, else in its name. `moov`: a video, ask `takenDayFromMoov`. */
  takenDayFromHead(head: Uint8Array, name: string, nowMs: number): Promise<WasmTypes.TakenDayFound | undefined>
  /** The day in the `moov` box of a video, given from the box's own header on. */
  takenDayFromMoov(moov: Uint8Array, nowMs: number): Promise<WasmTypes.TakenDayFound | undefined>
  readVersionCommitment(
    itemId: string,
    nameEncrypted: string,
  ): Promise<{ pin: number; versionId: string; versionCounter: number } | null>
  /** Resolve an owned row and keep its write target under a handle (never leaves the worker). */
  resolveWriteTarget(args: Parameters<OwnedItemWorkerOps['resolveOwnedItem']>[0]): Promise<WorkerWriteTarget>
  /** Name for a NEW item's first version (upload): the minted id, its tag, pin, and this upload's commitment. */
  sealNewItemVersionName(
    masterKey: Uint8Array,
    itemId: string,
    tag: Uint8Array,
    newName: string,
    mime: string | undefined,
    pin: number,
    versionId: string,
    versionCounter: number,
  ): Promise<string>
  /** Restore: the name to publish, or undefined when nothing is protected (a plain restore). */
  sealRestoreName(
    targetHandle: number,
    newName: string,
    mime: string | undefined,
    restoredMetadataEncrypted: string | undefined,
    listedMetadataEncrypted: string[],
  ): Promise<string | undefined>
  /** A push-form encryptor for a replace, from a target handle. */
  createTargetEncryptor(targetHandle: number, fileSize: number, profile: string): Promise<number>
  /** Free a held write target, by handle or (older callers) by item id. Idempotent. */
  releaseWriteTarget(handleOrItemId: number | string): Promise<void>
  /** Free every held write target (lock / logout). */
  releaseAllWriteTargets(): Promise<void>
  /** How many write targets (and file-key copies) the worker holds; a recycle must wait for 0. */
  liveWriteTargetCount(): number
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
    /** The row's day (`renameTarget.takenMs`); without it the new name has none. */
    takenMs?: number | null,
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

/** What `resolveWriteTarget` returns: the handle names the worker-held target. `versionId` is 24 hex chars. */
export interface WorkerWriteTarget {
  handle: number
  itemId: string
  pin: number
  versionId: string | null
  versionCounter: number | null
  name: string | null
  mime: string | null
}

/** The error name the main thread maps back to `VersionUnreadableError` (Comlink keeps name and message only). */
export const VERSION_UNREADABLE_NAME = 'VersionUnreadableError'

function unreadable(why: string): Error {
  const err = new Error(`The current name of this item cannot be read (${why}); nothing was written.`)
  err.name = VERSION_UNREADABLE_NAME
  return err
}

/** A write target the worker keeps from `resolveOwnedKey`, with the item key and the name it was resolved from. */
interface HeldTarget {
  handle: number
  itemId: string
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

/** `sealed` with this day in it. As it was when there is none, it has one, or it can't be added: a day never stops a write. */
function withDay(wasm: Wasm, key: Uint8Array, sealed: string, takenMs: number | null | undefined): string {
  if (takenMs === null || takenMs === undefined) return sealed
  try {
    return wasm.addNameDay(key, sealed, takenMs)
  } catch {
    return sealed
  }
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
  const heldByHandle = new Map<number, HeldTarget>()
  /** The newest handle per item id, for the item-id keyed seals. */
  const handleByItem = new Map<string, number>()
  let nextTargetHandle = 1

  function itemTarget(itemId: string): HeldTarget | undefined {
    const h = handleByItem.get(itemId)
    return h === undefined ? undefined : heldByHandle.get(h)
  }

  function handleTarget(handle: number): HeldTarget {
    const held = heldByHandle.get(handle)
    if (!held) throw unreadable('no write target for this handle')
    return held
  }

  function release(held: HeldTarget): void {
    heldByHandle.delete(held.handle)
    if (handleByItem.get(held.itemId) === held.handle) handleByItem.delete(held.itemId)
    freeHeld(held)
  }

  /** Never evicts another handle: a held target belongs to the caller that got its handle, until it releases it. */
  function hold(target: WasmTypes.WasmWriteTarget, key: Uint8Array, nameEncrypted: string, itemId: string): HeldTarget {
    const held = { handle: nextTargetHandle++, itemId, target, key: Uint8Array.from(key), nameEncrypted }
    heldByHandle.set(held.handle, held)
    handleByItem.set(itemId, held.handle)
    return held
  }

  async function resolveCore(args: Parameters<OwnedItemWorkerOps['resolveOwnedItem']>[0], holdTarget: boolean) {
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
      writeTarget?: unknown
    }
    const target = (resolved.writeTarget ?? null) as WasmTypes.WasmWriteTarget | null
    const held = target && holdTarget ? hold(target, resolved.key, args.nameEncrypted, args.itemId) : null
    return { resolved, target, held }
  }

  /** The held target for `itemId`, only when it was resolved from exactly this current name. */
  function heldFor(itemId: string, currentNameEncrypted: string): HeldTarget {
    const held = itemTarget(itemId)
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

    async areForeignItemIds(itemIds) {
      const wasm = await ensureWasm()
      return itemIds.map((itemId) => {
        try {
          return wasm.isForeignItemId(itemId)
        } catch {
          return null
        }
      })
    },

    async readOwnNames(masterKey, rows) {
      const wasm = await ensureWasm()
      const ops = createContentOps(wasm)
      const read: Array<{ id: string; name: string; mimeType: string | null; takenMs: number | null }> = []
      for (const { id, kind, nameEncrypted } of rows) {
        try {
          if (wasm.isForeignItemId(id)) continue
          const { resolved, target } = await resolveCore({ masterKey, itemId: id, kind, nameEncrypted }, false)
          target?.free()
          try {
            if (resolved.origin !== 'derived') continue
            const meta = ops.readNameMetadata(resolved.key, nameEncrypted)
            read.push({ id, name: meta.name.trim() || meta.name, mimeType: meta.mimeType ?? null, takenMs: meta.takenMs ?? null })
          } finally {
            resolved.key.fill(0)
          }
        } catch {
          // The caller asks for this row by itself and learns why.
        }
      }
      return read
    },

    async resolveOwnedItem(args) {
      const { resolved, target } = await resolveCore(args, false)
      // A read resolve holds nothing: free the target now (a held one would be swept by the next resolve or never freed).
      const writeTarget = target ? { itemId: target.itemId, pin: target.pin } : null
      try {
        target?.free()
      } catch {
        // already freed
      }
      return {
        key: resolved.key,
        contentKey: resolved.contentKey ?? null,
        origin: resolved.origin,
        name: resolved.name ?? null,
        writeTarget,
      }
    },

    async resolveWriteTarget(args) {
      const { resolved, target, held } = await resolveCore(args, true)
      if (!target || !held) throw unreadable('this item is not writable here')
      return {
        handle: held.handle,
        itemId: target.itemId,
        pin: target.pin,
        versionId: target.versionId ? bytesToHex(target.versionId) : null,
        versionCounter: target.versionCounter ?? null,
        name: resolved.name?.name ?? null,
        mime: resolved.name?.mimeType ?? null,
      }
    },

    async sealNewItemVersionName(masterKey, itemId, tag, newName, mime, pin, versionId, versionCounter) {
      const wasm = await ensureWasm()
      const newItem = wasm.resumeNewItemId(masterKey, itemId, tag)
      try {
        return wasm.encryptNameForNewItemVersion(newItem, newName, mime ?? null, pin, hexToBytes(versionId), versionCounter)
      } finally {
        newItem.free()
      }
    },

    async sealRestoreName(targetHandle, newName, mime, restoredMetadataEncrypted, listedMetadataEncrypted) {
      const wasm = await ensureWasm()
      const held = handleTarget(targetHandle)
      if (restoredMetadataEncrypted === undefined || restoredMetadataEncrypted === null) {
        // The restored version has no metadata: a plain restore, unless the row or a listed version is protected.
        const protectedHere =
          held.target.versionCounter !== undefined ||
          listedMetadataEncrypted.some((n) => openCurrent(wasm, held.key, n).versionId !== null)
        if (protectedHere) throw unreadable('the restored version has no metadata but the file is protected')
        return undefined
      }
      openCurrent(wasm, held.key, restoredMetadataEncrypted)
      return wasm.encryptNameForRestore(held.target, newName, mime ?? null, restoredMetadataEncrypted, listedMetadataEncrypted)
    },

    async createTargetEncryptor(targetHandle, fileSize, profile) {
      const wasm = await ensureWasm()
      return register(wasm.WasmChunkEncryptor.forTarget(handleTarget(targetHandle).target, BigInt(fileSize), profile))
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

    async sealVersionName(itemId, currentNameEncrypted, newName, mime, versionId, versionCounter, takenMs) {
      const wasm = await ensureWasm()
      const held = heldFor(itemId, currentNameEncrypted)
      openCurrent(wasm, held.key, currentNameEncrypted)
      const sealed = wasm.encryptNameForTargetVersion(held.target, newName, mime ?? null, hexToBytes(versionId), versionCounter)
      // Core carries the file's own day along; a file without one takes the day of this content.
      return withDay(wasm, held.key, sealed, takenMs)
    },

    async addNameDay(fileKey, nameEncrypted, takenMs) {
      return withDay(await ensureWasm(), fileKey, nameEncrypted, takenMs)
    },

    async takenDayFromHead(head, name, nowMs) {
      return (await ensureWasm()).takenDayFromHead(head, name, nowMs)
    },

    async takenDayFromMoov(moov, nowMs) {
      return (await ensureWasm()).takenDayFromMoov(moov, nowMs)
    },

    async readVersionCommitment(itemId, nameEncrypted) {
      const wasm = await ensureWasm()
      const held = itemTarget(itemId)
      if (!held) throw unreadable('no write target for this item')
      const meta = openCurrent(wasm, held.key, nameEncrypted)
      if (meta.versionId === null || meta.versionCounter === null) return null
      return { pin: meta.pin, versionId: meta.versionId, versionCounter: meta.versionCounter }
    },

    async releaseWriteTarget(handleOrItemId) {
      const held = typeof handleOrItemId === 'number' ? heldByHandle.get(handleOrItemId) : itemTarget(handleOrItemId)
      if (held) release(held)
    },

    liveWriteTargetCount() {
      return heldByHandle.size
    },

    async releaseAllWriteTargets() {
      for (const held of [...heldByHandle.values()]) release(held)
    },

    async encryptorVersionCommitment(handle, previousCounter) {
      const enc = lookupEncryptor(handle)
      if (!enc) throw new Error(`No live encryptor for handle ${handle}`)
      const vc = enc.versionCommitment(previousCounter) as { versionId: Uint8Array; versionCounter: number }
      return { versionId: bytesToHex(vc.versionId), versionCounter: vc.versionCounter }
    },

    async createEncryptorForTarget(itemId, fileSize, profile) {
      const wasm = await ensureWasm()
      const held = itemTarget(itemId)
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

    async sealRequestRename(masterKey, itemId, pin, filename, mimeType, version, takenMs) {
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
          takenMs ?? null,
        )
      }
      return sealRequestRenameWith(wasm, { masterKey, itemId, pin, filename, mimeType, takenMs })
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
