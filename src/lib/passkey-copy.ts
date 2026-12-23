// The copy of the master key that a passkey opens: make it and put it on the server.
import { ApiError, getAuthStamp, isCurrentAuthStamp } from '@beebeeb/shared'
import { storeVaultKeyEscrow, verifyRecoveryCheck } from './api'
import { computeRecoveryCheck, toBase64 } from './crypto'
import { encryptVaultBlob, getVaultWrapKey, isPrfSupported, prfExtensionInputs } from './passkey-vault'
import { recoveredKeyMatchesAccount } from './recovery-validation'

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
 * has a copy afterwards, also when it had one already.
 *
 * Both keys are copied before the first wait, so a lock or a sign-out that wipes the originals cannot turn
 * the copy into one of an empty key. The key is proven to be the signed-in account's first, and the server
 * takes a copy only for a passkey of that same account; a sign-in or sign-out in between stops it.
 */
export async function storePasskeyCopy(
  credentialId: string,
  wrapKey: Uint8Array,
  masterKey: Uint8Array,
): Promise<boolean> {
  const stamp = getAuthStamp()
  const wrap = new Uint8Array(wrapKey)
  const key = new Uint8Array(masterKey)
  try {
    if (!(await keyIsThisAccounts(key))) return false
    const blob = await encryptVaultBlob(wrap, key)
    if (!isCurrentAuthStamp(stamp)) return false
    await storeVaultKeyEscrow(credentialId, toBase64(blob))
    return true
  } catch (err) {
    return err instanceof ApiError && err.status === 409 && err.code !== 'account_mismatch'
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
