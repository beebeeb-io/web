// ─── Passkey master key wrapping ───────────────────
// A passkey opens the files through its PRF result: WebAuthn's PRF extension
// gives 32 bytes that only this passkey can give, the same on every device that
// holds it. HKDF turns them into the wrap key, and the wrap key locks the copy
// of the master key that the server keeps (the escrow API). The server cannot
// open that copy. No PRF result means no wrap key and no copy.
//
// The PRF result and the wrap key live in memory only: never stored, never sent.

const NONCE_BYTES = 12
const PRF_BYTES = 32

// ─── PRF support detection ─────────────────────────

/**
 * Build the PRF extension inputs for WebAuthn create/get calls.
 * Returns undefined if the browser doesn't support PRF.
 */
export function prfExtensionInputs(): { prf: { eval: { first: BufferSource } } } | undefined {
  // The PRF extension uses a static salt to derive a deterministic output.
  // We use a fixed application-specific salt so the same passkey always
  // produces the same PRF output for Beebeeb vault operations.
  const salt = new TextEncoder().encode('beebeeb.io/vault-wrap-key/v1')
  // Pad or hash to exactly 32 bytes (WebAuthn PRF salt must be >= 32 bytes)
  const paddedSalt = new Uint8Array(32)
  paddedSalt.set(salt.slice(0, 32))

  return {
    prf: {
      eval: {
        first: paddedSalt,
      },
    },
  }
}

/**
 * Check if the browser and authenticator support the PRF extension.
 * This must be called after a WebAuthn operation to check the extension results.
 */
export function isPrfSupported(extensionResults: AuthenticationExtensionsClientOutputs): boolean {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const prf = (extensionResults as any)?.prf
  return prf?.enabled === true || prf?.results?.first != null
}

/**
 * Extract the PRF output from WebAuthn extension results.
 * Returns null if PRF was not available. Anything but 32 bytes counts as not
 * available: a key derived from less would not be secret.
 */
export function extractPrfOutput(extensionResults: AuthenticationExtensionsClientOutputs): Uint8Array | null {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const prf = (extensionResults as any)?.prf
  if (prf?.results?.first?.byteLength !== PRF_BYTES) return null
  return new Uint8Array(prf.results.first as ArrayBuffer)
}

// ─── Vault wrap key ────────────────────────────────

/**
 * The wrap key a passkey gives in the ceremony that made `credential`, or null
 * when the device gave no PRF result. The PRF output is wiped after use; the
 * caller wipes the wrap key.
 */
export async function getVaultWrapKey(credential: PublicKeyCredential): Promise<Uint8Array | null> {
  const prfOutput = extractPrfOutput(credential.getClientExtensionResults())
  if (!prfOutput) return null
  try {
    return await deriveWrapKeyFromPrf(prfOutput)
  } catch {
    return null
  } finally {
    prfOutput.fill(0)
  }
}

/**
 * Remove the wrap keys an earlier version kept in localStorage (`bb_vwk_…`).
 * Nothing reads them. Runs at start.
 */
export function removeStoredWrapKeys(): void {
  try {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith('bb_vwk_')) localStorage.removeItem(key)
    }
  } catch { /* localStorage unavailable */ }
}

// ─── AES-256-GCM vault blob encryption ────────────

/**
 * Encrypt the master key with the vault wrap key.
 * Returns nonce(12) || ciphertext (AES-256-GCM with 128-bit tag).
 */
export async function encryptVaultBlob(
  vaultWrapKey: Uint8Array,
  masterKey: Uint8Array,
): Promise<Uint8Array> {
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES))

  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    vaultWrapKey as unknown as BufferSource,
    { name: 'AES-GCM' },
    false,
    ['encrypt'],
  )

  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce, tagLength: 128 },
    cryptoKey,
    masterKey as unknown as BufferSource,
  )

  // Wire format: nonce(12) || ciphertext(32 + 16 tag = 48)
  const result = new Uint8Array(NONCE_BYTES + ciphertext.byteLength)
  result.set(nonce, 0)
  result.set(new Uint8Array(ciphertext), NONCE_BYTES)
  return result
}

/**
 * Decrypt the vault blob with the vault wrap key.
 * Input format: nonce(12) || ciphertext.
 * Returns the 32-byte master key, or null if decryption fails.
 */
export async function decryptVaultBlob(
  vaultWrapKey: Uint8Array,
  blob: Uint8Array,
): Promise<Uint8Array | null> {
  if (blob.length < NONCE_BYTES + 1) return null

  const nonce = blob.slice(0, NONCE_BYTES)
  const ciphertext = blob.slice(NONCE_BYTES)

  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    vaultWrapKey as unknown as BufferSource,
    { name: 'AES-GCM' },
    false,
    ['decrypt'],
  )

  try {
    const plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: nonce, tagLength: 128 },
      cryptoKey,
      ciphertext.buffer as ArrayBuffer,
    )
    return new Uint8Array(plaintext)
  } catch {
    // Decryption failure — wrong key or corrupted blob
    return null
  }
}

// ─── HKDF derivation from PRF output ──────────────

async function deriveWrapKeyFromPrf(prfOutput: Uint8Array): Promise<Uint8Array> {
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    prfOutput as unknown as BufferSource,
    'HKDF',
    false,
    ['deriveBits'],
  )

  const info = new TextEncoder().encode('beebeeb.io/vault-wrap/v1')
  const salt = new Uint8Array(0) // HKDF salt can be empty when input is already random

  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt, info },
    keyMaterial,
    256,
  )

  return new Uint8Array(bits)
}
