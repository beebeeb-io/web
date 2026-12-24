import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { ApiError, bumpAuthGeneration, setAuthIdentity } from '@beebeeb/shared'
import { fromBase64, toBase64 } from '../src/lib/crypto'
import { decryptVaultBlob, encryptVaultBlob } from '../src/lib/passkey-vault'
import { mockModuleScoped } from './helpers/scoped-module-mock'

/** The copy of the master key under a passkey: whose key it may hold, and when it is not made. */

const stored: Array<{ id: string; blob: string }> = []
let verify: () => Promise<boolean> = async () => true
let store: () => Promise<void> = async () => {}
let copy: string | null = null
let canStore = true

await mockModuleScoped('../src/lib/crypto.ts', import.meta.dir, {
  computeRecoveryCheck: async () => new Uint8Array(32),
})
await mockModuleScoped('../src/lib/api.ts', import.meta.dir, {
  verifyRecoveryCheck: () => verify(),
  getVaultKeyEscrow: async () => copy,
  canStoreKeyCopy: async () => canStore,
  storeVaultKeyEscrow: async (id: string, blob: string) => {
    await store()
    stored.push({ id, blob })
  },
})
const { newPasskeyWrapKey, openFilesWithPasskey, storePasskeyCopy } = await import('../src/lib/passkey-copy')

const wrapKey = () => new Uint8Array(32).fill(3)
const masterKey = () => new Uint8Array(32).fill(9)

beforeEach(() => {
  stored.length = 0
  verify = async () => true
  store = async () => {}
  copy = null
  canStore = true
  setAuthIdentity('user-a')
})
afterEach(() => setAuthIdentity(null))

describe('storePasskeyCopy', () => {
  test('stores a copy that the wrap key opens', async () => {
    expect(await storePasskeyCopy('cred', wrapKey(), masterKey())).toBe(true)
    expect(stored[0].id).toBe('cred')
    expect(await decryptVaultBlob(wrapKey(), fromBase64(stored[0].blob))).toEqual(masterKey())
  })

  test('a key the server does not know as this account’s is not stored', async () => {
    verify = async () => {
      throw new ApiError('invalid_recovery_phrase', 400)
    }
    expect(await storePasskeyCopy('cred', wrapKey(), masterKey())).toBe(false)
    verify = async () => {
      throw new ApiError('no connection', 0)
    }
    expect(await storePasskeyCopy('cred', wrapKey(), masterKey())).toBe(false)
    expect(stored).toEqual([])
  })

  test('originals wiped while it waits do not change the copy', async () => {
    const key = masterKey()
    const wrap = wrapKey()
    const done = storePasskeyCopy('cred', wrap, key)
    key.fill(0)
    wrap.fill(0)
    expect(await done).toBe(true)
    expect(await decryptVaultBlob(wrapKey(), fromBase64(stored[0].blob))).toEqual(masterKey())
  })

  test('the key is proven only after what must come first is done', async () => {
    let checkStored = false
    verify = async () => checkStored
    const ready = Promise.resolve().then(() => {
      checkStored = true
    })
    expect(await storePasskeyCopy('cred', wrapKey(), masterKey(), ready)).toBe(true)
  })

  test('a sign-out or another sign-in while it waits stops it', async () => {
    verify = async () => {
      bumpAuthGeneration()
      return true
    }
    expect(await storePasskeyCopy('cred', wrapKey(), masterKey())).toBe(false)
    expect(stored).toEqual([])
  })

  test('a 409 counts only when the server has a copy', async () => {
    store = async () => {
      throw new ApiError('vault key already exists for this credential', 409)
    }
    copy = 'there already'
    expect(await storePasskeyCopy('cred', wrapKey(), masterKey())).toBe(true)
    copy = null
    store = async () => {
      throw new ApiError('The copy was not stored.', 409, 'password_wrap_not_yet')
    }
    expect(await storePasskeyCopy('cred', wrapKey(), masterKey())).toBe(false)
  })
})

describe('openFilesWithPasskey', () => {
  const proof = () => ({ credentialId: 'cred', userId: 'user-a', wrapKey: wrapKey() })
  const keys = (local: boolean, accepted: boolean) => {
    const taken: Uint8Array[] = []
    return {
      taken,
      unlockVaultWithPasskey: async () => local,
      setMasterKeyFromPasskey: async (key: Uint8Array) => (taken.push(key), accepted),
    }
  }

  test('says apart: no copy, a copy that opens, a copy it may not use', async () => {
    copy = null
    expect(await openFilesWithPasskey(proof(), keys(false, true))).toBe('no_copy')
    expect(await openFilesWithPasskey(proof(), keys(true, true))).toBe('opened')
    copy = toBase64(await encryptVaultBlob(wrapKey(), masterKey()))
    const accepts = keys(false, true)
    expect(await openFilesWithPasskey(proof(), accepts)).toBe('opened')
    expect(accepts.taken).toEqual([masterKey()])
    expect(await openFilesWithPasskey(proof(), keys(false, false))).toBe('closed')
  })

  test('no copy and none can be stored now: nobody is asked to make one', async () => {
    canStore = false
    expect(await openFilesWithPasskey(proof(), keys(false, true))).toBe('closed')
  })

  test('a copy locked with another key is not handed on', async () => {
    copy = toBase64(await encryptVaultBlob(new Uint8Array(32).fill(4), masterKey()))
    const k = keys(false, true)
    expect(await openFilesWithPasskey(proof(), k)).toBe('closed')
    expect(k.taken).toEqual([])
  })

  test('a sign-out before the copy arrives: the key is not handed on', async () => {
    copy = toBase64(await encryptVaultBlob(wrapKey(), masterKey()))
    const k = keys(false, true)
    k.unlockVaultWithPasskey = async () => {
      bumpAuthGeneration()
      return false
    }
    expect(await openFilesWithPasskey(proof(), k)).toBe('closed')
    expect(k.taken).toEqual([])
  })
})

describe('newPasskeyWrapKey', () => {
  const g = globalThis as { navigator?: unknown }
  const navigatorBefore = g.navigator
  afterEach(() => {
    Object.defineProperty(g, 'navigator', { value: navigatorBefore, configurable: true, writable: true })
  })

  const created = (prf: unknown) =>
    ({
      id: 'cred',
      rawId: new Uint8Array([1]).buffer,
      response: {},
      getClientExtensionResults: () => ({ prf }),
    }) as unknown as PublicKeyCredential
  const result = () => ({ results: { first: new Uint8Array(32).fill(5).buffer } })

  function answers(get: (options: CredentialRequestOptions) => Promise<unknown>) {
    const asked: CredentialRequestOptions[] = []
    Object.defineProperty(g, 'navigator', {
      value: { credentials: { get: (o: CredentialRequestOptions) => (asked.push(o), get(o)) } },
      configurable: true,
      writable: true,
    })
    return asked
  }

  test('a result at creation: no second question', async () => {
    const asked = answers(async () => null)
    expect(await newPasskeyWrapKey(created(result()), 'beebeeb.io')).not.toBeNull()
    expect(asked).toEqual([])
  })

  test('no PRF at all: no second question and no key', async () => {
    const asked = answers(async () => null)
    expect(await newPasskeyWrapKey(created(undefined), 'beebeeb.io')).toBeNull()
    expect(asked).toEqual([])
  })

  test('only "enabled": asks just this passkey once, with user verification', async () => {
    const asked = answers(async () => created(result()))
    expect(await newPasskeyWrapKey(created({ enabled: true }), 'beebeeb.io')).toEqual(
      await newPasskeyWrapKey(created(result()), 'beebeeb.io'),
    )
    expect(asked).toHaveLength(1)
    expect(asked[0].publicKey?.allowCredentials).toHaveLength(1)
    expect(asked[0].publicKey?.userVerification).toBe('required')
    expect(asked[0].publicKey?.rpId).toBe('beebeeb.io')
  })

  test('the person refuses: no key, no error', async () => {
    answers(async () => {
      throw new DOMException('cancelled', 'NotAllowedError')
    })
    expect(await newPasskeyWrapKey(created({ enabled: true }), 'beebeeb.io')).toBeNull()
  })
})
