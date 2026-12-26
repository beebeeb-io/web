/**
 * Renaming a request upload: core's resolveRequestRow already reports the row's
 * version commitment on renameTarget, and the day a photo was taken. The adapter
 * must keep both, so the rename never has to read the (still uploader-sealed)
 * name itself.
 */
import { describe, expect, test } from 'bun:test'
import { rawRequestContentSource, resolveRequestRowWith, sealRequestRenameWith, type RequestRowWasm } from '../src/lib/request-row'

const ARGS = {
  masterKey: new Uint8Array(32),
  itemId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
  requestWrapContext: new Uint8Array(),
  wrappedRequestPrivate: new Uint8Array(48),
  wrapNonce: new Uint8Array(12),
  senderEphemeralPubkey: new Uint8Array(32),
  wrappedContentKey: new Uint8Array(48),
  nameEncrypted: '{}',
}

const wasmReturning = (raw: Record<string, unknown>) =>
  ({ resolveRequestRow: () => raw }) as unknown as RequestRowWasm

describe('resolveRequestRowWith keeps the rename target version', () => {
  test('versionId and versionCounter survive', () => {
    const row = resolveRequestRowWith(
      wasmReturning({
        content: {},
        chunkFormat: 2,
        seal: 'bound',
        renameTarget: { origin: 'derived', pin: 2, versionId: 'v-1', versionCounter: 7 },
      }),
      ARGS,
    )
    expect(row.renameTarget?.versionId).toBe('v-1')
    expect(row.renameTarget?.versionCounter).toBe(7)
  })

  test('a target without a commitment has none', () => {
    const row = resolveRequestRowWith(
      wasmReturning({ content: {}, chunkFormat: 2, seal: 'bound', renameTarget: { pin: 2 } }),
      ARGS,
    )
    expect(row.renameTarget?.versionId).toBeUndefined()
    expect(row.renameTarget?.takenMs).toBeUndefined()
    expect(rawRequestContentSource(row).takenMs).toBeNull()
  })

  test('the day of a photo survives, and its content source has it', () => {
    const row = resolveRequestRowWith(
      wasmReturning({ content: {}, chunkFormat: 2, seal: 'bound', renameTarget: { pin: 2, takenMs: 1_750_000_000_000 } }),
      ARGS,
    )
    expect(row.renameTarget?.takenMs).toBe(1_750_000_000_000)
    expect(rawRequestContentSource(row).takenMs).toBe(1_750_000_000_000)
  })

  test('a rename hands core the day, and nothing for a row without one', () => {
    const days: unknown[] = []
    const wasm = {
      sealRequestRename: (...args: unknown[]) => {
        days.push(args[5])
        return '{}'
      },
    } as unknown as RequestRowWasm
    const rename = { masterKey: ARGS.masterKey, itemId: ARGS.itemId, pin: 2, filename: 'Beach.jpg', mimeType: 'image/jpeg' }
    sealRequestRenameWith(wasm, { ...rename, takenMs: 1_750_000_000_000 })
    sealRequestRenameWith(wasm, rename)
    expect(days).toEqual([1_750_000_000_000, null])
  })
})
