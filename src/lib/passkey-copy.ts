// The copy of the master key that a passkey opens: make it, put it on the server, open the files with it.
import { ApiError, getAuthStamp, isCurrentAuthStamp } from '@beebeeb/shared'
import { canStoreKeyCopy, getVaultKeyEscrow, storeVaultKeyEscrow, verifyRecoveryCheck } from './api'
import { computeRecoveryCheck, fromBase64, toBase64 } from './crypto'
import { decryptVaultBlob, encryptVaultBlob, getVaultWrapKey, isPrfSupported, prfExtensionInputs } from './passkey-vault'
import { recoveredKeyMatchesAccount } from './recovery-validation'

/** A passkey that has just signed `userId` in, with the wrap key it gave. */
export interface PasskeyProof {
  credentialId: string
  userId: string
  wrapKey: Uint8Array
}

/**
 * Does the server know `key` as the master key of the account that is signed in now? False too when it
 * cannot say (no connection, an account without a stored check): a key that is not proven is not used.
 */
export async function keyIsThisAccounts(key: Uint8Array): Promise<boolean> {
  try {
    return await recoveredKeyMatchesAccount(key, {
      computeRecoveryCheckB64: async (k) => toBase64(await computeRecoveryCheck(k)),
      verifyRecoveryCheck,
    })
  } catch {
    return false
  }
}

/**
 * Lock the master key with a passkey's wrap key and store that copy under the passkey. True when the server
 * has a copy afterwards, also when it had one already. A 409 alone does not say that: the server also answers it
 * when the account can't have a copy yet, so the copy itself is looked up.
 *
 * Both keys are copied before the first wait, so a lock or a sign-out that wipes the originals cannot turn
 * the copy into one of an empty key. The key is proven to be the signed-in account's first, and the server
 * takes a copy only for a passkey of that same account; a sign-in or sign-out in between stops it.
 *
 * `ready`: what must be done before the server can prove the key (an old account's first recovery check).
 */
export async function storePasskeyCopy(
  credentialId: string,
  wrapKey: Uint8Array,
  masterKey: Uint8Array,
  ready?: Promise<unknown>,
): Promise<boolean> {
  const stamp = getAuthStamp()
  const wrap = new Uint8Array(wrapKey)
  const key = new Uint8Array(masterKey)
  try {
    await ready
    if (!(await keyIsThisAccounts(key))) return false
    const blob = await encryptVaultBlob(wrap, key)
    if (!isCurrentAuthStamp(stamp)) return false
    await storeVaultKeyEscrow(credentialId, toBase64(blob))
    return true
  } catch (err) {
    if (!(err instanceof ApiError) || err.status !== 409) return false
    return (await getVaultKeyEscrow(credentialId).catch(() => null)) !== null
  } finally {
    wrap.fill(0)
    key.fill(0)
  }
}

/**
 * The wrap key of a passkey that was just made, or null. Many devices only say at creation that they can give
 * a PRF result, so this asks that one passkey once more. The answer is read here and never sent; a person who
 * refuses it keeps the passkey, without a copy.
 */
export async function newPasskeyWrapKey(
  created: PublicKeyCredential,
  rpId: string | undefined,
): Promise<Uint8Array | null> {
  const atCreation = await getVaultWrapKey(created)
  if (atCreation) return atCreation
  if (!isPrfSupported(created.getClientExtensionResults())) return null
  try {
    const answer = (await navigator.credentials.get({
      publicKey: {
        challenge: crypto.getRandomValues(new Uint8Array(32)),
        rpId,
        allowCredentials: [
          {
            type: 'public-key',
            id: created.rawId,
            transports: (created.response as AuthenticatorAttestationResponse).getTransports?.() as
              | AuthenticatorTransport[]
              | undefined,
          },
        ],
        userVerification: 'required',
        timeout: 60_000,
        extensions: prfExtensionInputs(),
      },
    })) as PublicKeyCredential | null
    return answer?.id === created.id ? await getVaultWrapKey(answer) : null
  } catch {
    return null
  }
}

/** The two setters of the key context that open the files; both refuse a key of another account. */
interface PasskeyUnlock {
  unlockVaultWithPasskey: (wrapKey: Uint8Array, userId: string) => Promise<boolean>
  setMasterKeyFromPasskey: (key: Uint8Array, wrapKey: Uint8Array, userId: string, credentialId: string) => Promise<boolean>
}

/**
 * Open the files with a passkey that has just signed the account in: this browser's own passkey vault first,
 * then the server's copy. `no_copy`: the server has none for this passkey and will store one, so the caller may
 * ask for the password or the 12 words to make it. `closed`: there can be none now, or there is one that did not
 * open or could not be proven to be this account's key.
 */
export async function openFilesWithPasskey(
  { credentialId, userId, wrapKey }: PasskeyProof,
  keys: PasskeyUnlock,
): Promise<'opened' | 'no_copy' | 'closed'> {
  const stamp = getAuthStamp()
  if (await keys.unlockVaultWithPasskey(wrapKey, userId)) return 'opened'
  const blob = await getVaultKeyEscrow(credentialId)
  if (!blob) return (await canStoreKeyCopy()) ? 'no_copy' : 'closed'
  const key = await decryptVaultBlob(wrapKey, fromBase64(blob))
  if (!key) return 'closed'
  if (!isCurrentAuthStamp(stamp)) {
    key.fill(0)
    return 'closed'
  }
  return (await keys.setMasterKeyFromPasskey(key, wrapKey, userId, credentialId)) ? 'opened' : 'closed'
}
