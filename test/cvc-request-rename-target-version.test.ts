/**
 * Renaming a request upload: core's resolveRequestRow already reports the row's
 * version commitment on renameTarget. The adapter must keep it, so the rename
 * never has to read the (still uploader-sealed) name itself.
 */
import { describe, expect, test } from 'bun:test'
import { resolveRequestRowWith, type RequestRowWasm } from '../src/lib/request-row'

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
  })
})
