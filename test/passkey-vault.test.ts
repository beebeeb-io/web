import { afterEach, describe, expect, test } from 'bun:test'
import { credentialToAuthenticationJSON } from '../src/lib/api-passkeys'
import {
  decryptVaultBlob,
  encryptVaultBlob,
  getVaultWrapKey,
  removeStoredWrapKeys,
} from '../src/lib/passkey-vault'

function credentialWith(first: unknown): PublicKeyCredential {
  return {
    id: 'cred',
    rawId: new Uint8Array([1, 2, 3]).buffer,
    type: 'public-key',
    response: {
      authenticatorData: new ArrayBuffer(1),
      clientDataJSON: new ArrayBuffer(1),
      signature: new ArrayBuffer(1),
      userHandle: null,
    },
    getClientExtensionResults: () => (first === undefined ? {} : { prf: { results: { first } } }),
  } as unknown as PublicKeyCredential
}

describe('the wrap key comes from the PRF result only', () => {
  test('the same PRF result gives the same key, and the copy opens with it', async () => {
    const wrap = await getVaultWrapKey(credentialWith(new Uint8Array(32).fill(7).buffer))
    const again = await getVaultWrapKey(credentialWith(new Uint8Array(32).fill(7).buffer))
    expect(wrap).toEqual(again)
    const key = crypto.getRandomValues(new Uint8Array(32))
    const blob = await encryptVaultBlob(wrap!, key)
    expect(blob.length).toBe(60)
    expect(await decryptVaultBlob(again!, blob)).toEqual(key)
  })

  test('no PRF result, or one that is not 32 bytes, gives no key', async () => {
    expect(await getVaultWrapKey(credentialWith(undefined))).toBeNull()
    expect(await getVaultWrapKey(credentialWith(new ArrayBuffer(0)))).toBeNull()
    expect(await getVaultWrapKey(credentialWith('AAAA'))).toBeNull()
  })

  test('the PRF result is wiped after use', async () => {
    const first = new Uint8Array(32).fill(7)
    await getVaultWrapKey(credentialWith(first.buffer))
    expect(first).toEqual(new Uint8Array(32))
  })

  test('only the bytes of a key inside a larger buffer are locked', async () => {
    const wrap = crypto.getRandomValues(new Uint8Array(32))
    const large = crypto.getRandomValues(new Uint8Array(64))
    const key = large.subarray(16, 48)
    expect(await decryptVaultBlob(wrap, await encryptVaultBlob(wrap, key))).toEqual(new Uint8Array(key))
  })
})

test('the sign-in answer for the server carries no PRF result', () => {
  const json = JSON.stringify(credentialToAuthenticationJSON(credentialWith(new Uint8Array(32).fill(7))))
  expect(json).not.toContain('prf')
})

describe('removeStoredWrapKeys', () => {
  const g = globalThis as { localStorage?: unknown }
  const saved = g.localStorage
  afterEach(() => {
    g.localStorage = saved
  })

  test('removes every bb_vwk_ entry and nothing else', () => {
    const store: Record<string, unknown> = { bb_vwk_a: 'x', bb_vwk_b: 'y', bb_email: 'me@beebeeb.io' }
    Object.defineProperty(store, 'removeItem', { value: (k: string) => void delete store[k] })
    g.localStorage = store
    removeStoredWrapKeys()
    expect(Object.keys(store)).toEqual(['bb_email'])
  })
})
