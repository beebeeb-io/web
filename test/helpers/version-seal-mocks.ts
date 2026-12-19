/**
 * Stubs for the version-commitment seals an upload now calls (resolveWriteTarget, createTargetEncryptor,
 * readVersionCommitment, sealVersionName, sealNewItemVersionName), for suites that replace
 * `src/lib/crypto` with a fake encryptor. A replace keeps the current name as its sealed name, so the
 * suites that read the name back still see the row's own name; a new file seals the same JSON the
 * suites' `encryptFilename` fake produces.
 */
let lastItem: string | undefined
export const FAKE_VERSION_ID = 'ab'.repeat(12)

/** Adds `versionCommitment` to a fake encryptor. */
export function withCommitment<T extends object>(enc: T): T & {
  versionCommitment: (previous: number | null) => Promise<{ versionId: string; versionCounter: number }>
} {
  return {
    ...enc,
    versionCommitment: async (previous: number | null) => ({ versionId: FAKE_VERSION_ID, versionCounter: (previous ?? 0) + 1 }),
  }
}

/**
 * `makeEnc(itemId)` builds the suite's fake encryptor. A target encryptor keeps the row's recorded
 * pin itself (core's forTarget), so the fake applies `getPin()` (the pin of the last name the suite's
 * `readFileMetadata` read) the same way.
 */
export function versionSealMocks(makeEnc: (itemId?: string) => any, getPin: () => number = () => 0) {
  return {
    resolveWriteTarget: async (args: { itemId: string }) => (lastItem = args.itemId, {
      handle: 1, itemId: args.itemId, pin: 0, versionId: null, versionCounter: null, name: null, mime: null,
    }),
    releaseWriteTarget: async () => {},
    readVersionCommitment: async () => null,
    createTargetEncryptor: async (_handle: number) => {
      const enc = makeEnc(lastItem)
      await enc.applyRecordedPin?.(getPin())
      return withCommitment(enc)
    },
    startEncryptedStreamForNewItem: async (_mk: unknown, id: { idText: string }) => withCommitment(makeEnc(id.idText)),
    sealVersionName: async (_id: string, current: string) => current,
    sealNewItemVersionName: async (_mk: unknown, _id: unknown, name: string, mime: string | undefined) =>
      JSON.stringify({
        nonce: [1],
        ciphertext: Array.from(new TextEncoder().encode(JSON.stringify({ name, mime_type: mime ?? null }))),
      }),
  }
}
