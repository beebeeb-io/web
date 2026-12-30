// ─── Key context ────────────────────────────────────
// Holds the master key in memory. Persisted to IndexedDB vault (wrapped with password).

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { ReactNode } from 'react'
import {
  deriveKeys,
  deriveFileKey,
  initCrypto,
  zeroize,
  computeRecoveryCheck,
  toBase64,
  readOwnNamesWorker,
  releaseAllWriteTargets,
  sealRequestRenameWorker,
} from './crypto'
import {
  clearOwnerRepairReadOnly,
  rememberOwnerRepairKey,
  type OwnerRepairConvention,
} from './owner-repair'
import { ownedItem } from './owned-item'
import { clearNameCache } from './name-cache'
import { clearPendingCheckout } from './pending-checkout'
import { setOwnNameReader } from './read-names'
import { registerLogoutCallback, registerLoginBroadcastCallback } from './auth-context'
import {
  wrapAndStore,
  unwrap,
  hasVault,
  hasPasswordVault,
  clearVault,
  clearPasswordVault,
  clearPasskeyVault,
  passkeyVaultOwner,
  wrapAndStoreWithPasskey,
  unwrapWithPasskey,
  tagVaultEntry,
  tagPasskeyVaultEntry,
} from './vault'
import { remediateEmptyPasswordVault } from './vault-remediation'
import {
  initSessionVault,
  cacheVaultKey,
  getVaultKey,
  clearVaultKey,
} from './session-vault-cache'
import {
  restoreSession,
  clearSession,
  touchSession,
  initSessionExpiryWatcher,
} from './session-persist'
import { clearOfflineCaches, setOfflineCacheAccessCheck } from './offline-cache'
import { clearPhotoDays } from './photo-days-store'
import { clearSavedTree } from './sync/saved-tree'
import { clearThumbnailCache, removeStoredThumbnails } from './thumbnail'
import { forgetRecentSearches } from './recent-searches'
import { forgetUploadRecords } from './upload-dedup'
import { cacheKeyPersistent, cacheKeySessionOnly } from './key-cache'
import { ApiError, confirmAction, getFolderKeys, getSentInvites, getVaultKeyEscrow, listFolderLinks, listSharedFolderKeys, setRecoveryCheckIfAbsent } from './api'
import type { DriveFile, SyncNode } from './api'
import { sharedFoldersEnabled } from './use-feature-flag'
import { forgetSharedFolderSession, foreignRowKey, folderKeyForRoot, needsOwnership, openOwnerFile, sharedFolderCustody } from './owner-adoption'
import { createSharedFolderKeyCache } from './shared-folder-key-cache'
import { activeFolderInvites } from './folder-share-crypto'
import { isSealedName } from './sealed-name'
import { decryptLinkLabel } from './link-label'
import { useAuth } from './auth-context'
import { isImpersonationSessionActive, shouldReconcileLock } from './impersonation-context'
import { isRequestUpload, RENAME_KEY_UNAVAILABLE, type ContentKey } from './request-row'
import {
  createRequestRowResolver,
  type ResolvedRequestRow,
  type RequestRowResolver,
} from './request-row-resolver'
import { fetchOwnerFirstChunkFrames } from './owner-write-guard'
import { backfillRecoveryCheckIfAbsent } from './recovery-validation'
import { keyIsThisAccounts, storePasskeyCopy, type PasskeyProof } from './passkey-copy'
import { getAuthStamp, isCurrentAuthStamp, setExpectedUserProvider, registerAccountMismatchHandler } from '@beebeeb/shared'

/**
 * Outcome of `unlockVault` (task 1531/1534 P0 continuation, web PR #85).
 * Widened from a plain boolean so callers can tell a genuine wrong password
 * apart from a right-password-wrong-account "tag mismatch" (an UNTAGGED
 * pre-fix vault entry that failed the server-side recovery_check proof) —
 * the latter must route to device provisioning, never sit on the generic
 * "Wrong password" dead end (see login.tsx / vault-unlock.tsx).
 * `no_password_entry`: this browser holds nothing that a password of this account opens (only a passkey's
 * entry, or another account's), so nothing is said about the password.
 */
export type VaultUnlockOutcome = 'unlocked' | 'wrong_password' | 'needs_provisioning' | 'no_password_entry'

/**
 * Task 1531/1534 (P0 continuation, web PR #85, crypto-security-reviewer
 * P1): the exact boolean decision `getMasterKey`/`getFileKey`/
 * `getFileKeyForFile`'s guard is built on, factored out as a plain, pure
 * function — no ref, no React closure — so it is directly unit-testable
 * under `bun test` (this repo has no DOM/React-rendering harness; see
 * key-cache.ts / recovery-validation.ts / device-provision-logic.ts for the
 * established pattern this follows). `hasKey` is `masterKeyRef.current !==
 * null`; `residentUserId` is `residentKeyUserIdRef.current`; `targetUserId`
 * is the resolved comparison target (`expectedUserId` if the caller passed
 * one, else `user?.user_id ?? null`) — see those accessors' own doc
 * comments for why a caller may need to override the default.
 */
export function isKeyBoundToUser(
  hasKey: boolean,
  residentUserId: string | null,
  targetUserId: string | null,
): boolean {
  return hasKey && residentUserId === targetUserId
}

export interface FileKeyOptions {
  /** See `getFileKey`. */
  expectedUserId?: string
  /**
   * L12 read path: a plaintext-named owner FILE picks its key convention from
   * chunk 0, so the resolver fetches that frame and passes it to core. Only
   * reads (download, zip, preview, rename) opt in; share-link creation must
   * not, or a link would wrap a key it could not authenticate from the name.
   */
  plaintextChunk?: boolean
}

interface KeyState {
  /** True once WASM is loaded and ready. */
  cryptoReady: boolean
  /** True while WASM is loading. */
  cryptoLoading: boolean
  /** Error message if WASM failed to load. */
  cryptoError: string | null
  /** Whether the vault is unlocked (master key present). */
  isUnlocked: boolean
  /** Whether a wrapped key exists in IndexedDB. */
  vaultExists: boolean
  /** Whether the vault check has completed (prevents race conditions). */
  vaultChecked: boolean
  /** Set the master key and wrap it with password into IndexedDB vault.
   *  `userId` is the account this key was just PROVEN for (server user_id) —
   *  task 1531/1534 (P0): every key establishment is bound to an account so
   *  a stale/foreign key can never be mistaken for the wrong account's. */
  setMasterKey: (key: Uint8Array, password: string, userId: string) => Promise<void>
  /** Set the master key directly without password wrapping (passkey vault unlock). */
  setMasterKeyDirect: (key: Uint8Array, userId: string) => void
  /** Take the master key from the server's copy for a passkey and keep it in IndexedDB under that passkey.
   *  Only when the server says it is this account's key and the same sign-in is still current; otherwise it
   *  wipes the key, uses nothing and resolves false. */
  setMasterKeyFromPasskey: (key: Uint8Array, wrapKey: Uint8Array, userId: string, credentialId: string) => Promise<boolean>
  /** Keep the key of a passkey that has no copy of the master key yet, in memory only. The moment the files
   *  are open for exactly the account that passkey proved (now, or later with the password or the 12 words),
   *  the copy is made and the key is wiped. `null` wipes it at once: call that when the person leaves. */
  holdPasskeyProof: (proof: PasskeyProof | null) => void
  /** Call after a passkey was removed: deletes this browser's own passkey vault when it was that passkey's. */
  forgetRemovedPasskeyVault: () => Promise<void>
  /** Unwrap the master key from IndexedDB using password. See
   *  {@link VaultUnlockOutcome} — 'needs_provisioning' means the password
   *  was right but the entry could not be proven to belong to `userId`. */
  unlockVault: (password: string, userId: string) => Promise<VaultUnlockOutcome>
  /** Unwrap the master key from IndexedDB using a passkey-derived wrap key. Returns true if successful. */
  unlockVaultWithPasskey: (wrapKey: Uint8Array, userId: string) => Promise<boolean>
  /** Derive master key from password + salt (legacy path). */
  unlock: (password: string, salt: Uint8Array, userId: string) => Promise<void>
  /** True if a key is resident in memory AND was established/verified for
   *  EXACTLY this account (task 1531/1534, P0). Prefer this over the raw
   *  `isUnlocked` boolean whenever a caller just authenticated as a SPECIFIC
   *  account and needs to know whether it is safe to skip re-unlocking —
   *  `isUnlocked` alone does not say WHOSE key is resident. */
  isUnlockedFor: (userId: string) => boolean
  /** The account id the resident key is bound to, or null if none is
   *  resident (task 1531/1534 P0 continuation, web PR #85). Prefer this
   *  over a separately-read `useAuth().user.user_id` snapshot when
   *  re-binding/re-wrapping the SAME already-resident key across a long
   *  async flow (e.g. change-password's re-wrap) — the auth snapshot can
   *  drift mid-flow; this ref reflects the key's own already-proven owner. */
  getResidentUserId: () => string | null
  /** Derive a per-file key from the master key (async — runs in worker).
   *  `expectedUserId` (task 1531/1534 P0 continuation) is optional — omit it
   *  to require the key bound to whoever is CURRENTLY signed in (the normal
   *  case); pass it when the caller already holds a just-proven,
   *  authoritative account id (see the accessor's own doc comment). Either
   *  way, throws if the resident key is not bound to the resolved target. */
  getFileKey: (fileId: string, expectedUserId?: string) => Promise<Uint8Array>
  /** Resolve the decryption key for a DriveFile. Files received through a file
   *  request carry a sealed content key (file_request_id + sender_ephemeral_pubkey
   *  + wrapped_content_key) and must be opened via the request-key path; all other
   *  files use the normal derive_file_key(master, id) path. Prefer this over
   *  getFileKey wherever the full file object is available (naming, preview,
   *  download). `expectedUserId` — see `getFileKey`. */
  getFileKeyForFile: (file: DriveFile | SyncNode, options?: FileKeyOptions) => Promise<ContentKey>
  /** 2275 §15: a request row, resolved by core: the name core decrypted, the
   *  seal it opened, and a decrypt-only content source (never a key). Every
   *  other row is not a request row and must use `getFileKeyForFile`. */
  getRequestRow: (file: DriveFile, expectedUserId?: string) => Promise<ResolvedRequestRow>
  /** §15: the ONLY request-row rename path — the new name sealed under the
   *  string-convention key, never under C. Refuses a read-only row. */
  sealRequestRename: (file: DriveFile, newName: string) => Promise<string>
  /** Task 2237b: the key for a file the owner did not upload (a guest- or
   *  member-added row in a shared folder). Resolves the owner wrap or the
   *  folder key's copy of the file key, adopting the file on first sight.
   *  Returns null when neither opens, so the caller can show the origin
   *  ("Can't open this file (added via …)") instead of a generic failure. */
  getFileKeyForSharedFile: (file: DriveFile, folderId: string) => Promise<Uint8Array | null>
  /** Task 2237b: the link label a shared file came through, for the
   *  "Can't open this file (added via …)" card. Null when unknown. */
  getSharedFileOrigin: (file: DriveFile, folderId: string) => Promise<string | null>
  /** Get the raw master key (for X25519 key exchange in sharing).
   *  `expectedUserId` — see `getFileKey`; throws if the resident key is not
   *  bound to the resolved target (task 1531/1534 P0 continuation). */
  getMasterKey: (expectedUserId?: string) => Uint8Array
  /** Task 1810 (P0): the server just PROVED the account password (OPAQUE) and
   *  `unlockVault` could not open this device's password vault with it, so that
   *  copy of the master key is sealed under a password the account no longer
   *  has. Zero any resident key, clear the tab/persisted key caches and DELETE
   *  the password vault entry (a passkey-wrapped vault is left alone), so no key
   *  from before the password change is ever used again. The caller then routes
   *  to the recovery-phrase screen, which re-seals the key under the new
   *  password. NEVER call this on an unproven password (a typo) — the entry
   *  would be destroyed for nothing. Only an entry that belongs to `userId`
   *  (or is untagged) is removed; resolves true if one was. */
  discardStalePasswordVault: (userId: string) => Promise<boolean>
  /** Zero in-memory key. Vault stays in IndexedDB for re-unlock. */
  lock: () => void
  /** Full logout: zero in-memory key AND clear IndexedDB vault. */
  fullLogout: () => Promise<void>
}

const KeyContext = createContext<KeyState | null>(null)

export function KeyProvider({ children }: { children: ReactNode }) {
  const [cryptoReady, setCryptoReady] = useState(false)
  const [cryptoLoading, setCryptoLoading] = useState(true)
  const [cryptoError, setCryptoError] = useState<string | null>(null)
  // Task 1531/1534 (P0 continuation, web PR #85, crypto-security-reviewer
  // P1): renamed from `isUnlocked` — this is now only the INTERNAL "is a key
  // resident in memory at all" signal (a state, not a ref, so it triggers a
  // re-render whenever a key is set/cleared). It says nothing about WHICH
  // account that key is bound to. The PUBLIC `isUnlocked` exposed on this
  // context (below, derived at render time) additionally requires the
  // resident key's tag to match the CURRENTLY authenticated account — so
  // children (search-index-context, ProtectedRoute, …) that gate on
  // `isUnlocked` never see a truthy value for a key that is not (yet, or no
  // longer) provably theirs.
  const [keyPresent, setKeyPresent] = useState(false)
  const [vaultExists, setVaultExists] = useState(false)
  const [vaultChecked, setVaultChecked] = useState(false)

  // Task 1531/1534 (P0): which account's session the resident master key
  // (masterKeyRef below) has actually been established/proven for. Every
  // setter that legitimately establishes a key (password unlock, passkey
  // escrow, signup, master key, …) is REQUIRED to pass the account's
  // server `user_id`, obtained from the SAME auth response that proved
  // identity — never inferred from a possibly-stale `useAuth().user` render
  // snapshot. `null` = no key resident, or its owner is no longer trusted
  // (see the verification effect below `lock`).
  const residentKeyUserIdRef = useRef<string | null>(null)
  // `authLoading`: the watchdog effect below must not treat `user === null`
  // as "nobody is authenticated" while AuthProvider's OWN boot() is still
  // waiting on its getMe() round trip — that races the (local, fast)
  // vault-restore below and would `lock()` a key the instant it restores,
  // long before auth had a chance to resolve and CONFIRM the match.
  const { user, loading: authLoading } = useAuth()

  const masterKeyRef = useRef<Uint8Array | null>(null)

  // Task 1531/1534 (P0 continuation, web PR #85, crypto-security-reviewer
  // P1): the PUBLIC `isUnlocked` this context exposes — derived fresh on
  // EVERY render from `keyPresent` (triggers the re-render) AND a synchronous
  // comparison of the two refs above against the CURRENTLY known auth user.
  // Not a separately-tracked state: a stored boolean can only be as fresh as
  // the last place that remembered to update it, and the whole point here is
  // that NO consumer (search-index-context, ProtectedRoute, …) that gates on
  // `isUnlocked` should ever see `true` for a key that is not — yet, or any
  // more — provably bound to `user`. During the boot window where
  // `authLoading` is still true, `user` is `null`; a resident key from a
  // FASTER local vault-restore reads as `untagged (false)` here until auth
  // catches up and confirms the match, at which point this flips true on
  // its own (no extra plumbing needed — `user` changing is what re-renders
  // this component). The watchdog effect below still exists ALONGSIDE this:
  // it actually zeroes the memory on a confirmed mismatch, which this
  // derived flag alone does not do (defense in depth, not either/or).
  const isUnlocked = isKeyBoundToUser(keyPresent, residentKeyUserIdRef.current, user?.user_id ?? null)

  useEffect(() => {
    setOfflineCacheAccessCheck(() => masterKeyRef.current !== null &&
      residentKeyUserIdRef.current === getAuthStamp().userId)
    return () => setOfflineCacheAccessCheck(() => false)
  }, [])

  // Wrap the master key with the tab's non-extractable session key and persist
  // to IndexedDB. Failures are swallowed — caching is an enhancement; the live
  // masterKeyRef is the source of truth within the tab. Delegates to
  // key-cache.ts (unit-testable — see its doc comments) rather than calling
  // cacheVaultKey/persistSession directly. `userId` is stamped alongside the
  // cached blob (task 1531/1534) so a later restore on a DIFFERENT account's
  // session can tell it does not belong there.
  const cacheKey = useCallback(async (key: Uint8Array, userId: string) => {
    await cacheKeyPersistent(key, userId)
  }, [])

  // Returns the cached key AND the account id it was stamped for. Task
  // 1531/1534 (P0 continuation, web PR #85): session-vault-cache.ts /
  // session-persist.ts now DELETE an untagged (pre-1531/1534) entry on read
  // instead of handing it back — so `userId` here is always a real,
  // already-tagged account id, never null; there is no "trust it once, heal
  // it later" path left at this layer for a cached/persisted key.
  const restoreCachedKey = useCallback(async (): Promise<{ key: Uint8Array; userId: string } | null> => {
    // Try in-tab session cache first (fastest, same-tab only)
    try {
      const tabEntry = await getVaultKey()
      if (tabEntry) return tabEntry
    } catch { /* fall through */ }
    // Try persistent session (survives refresh, TTL-bounded)
    try {
      const persisted = await restoreSession()
      if (persisted) {
        // Re-cache in the tab session for faster subsequent access
        try { await cacheVaultKey(persisted.key, persisted.userId) } catch { /* ok */ }
        return persisted
      }
    } catch { /* fall through */ }
    return null
  }, [])

  const clearCachedKey = useCallback(() => {
    void clearVaultKey()
    void clearSession()
  }, [])

  // Initialize WASM on mount + check if vault exists + restore cached key.
  //
  // useEffect (not useState) — side effects must not run during render.
  // The previous useState(() => { async }) pattern ran twice in React StrictMode
  // (both renders call the initializer) and initiated WASM loading during
  // render phase, which is incorrect. useEffect runs once after first commit.
  //
  // Order matters: masterKeyRef.current is set BEFORE setKeyPresent(true) and
  // setVaultChecked(true) are batched into a single re-render (React 18).
  // By the time ProtectedRoute re-renders, the ref holds the key AND both
  // flags are true, eliminating the race window between them.
  //
  // The vault check needs WebCrypto and IndexedDB only, so it runs beside the
  // start of the worker: the unlock screen does not wait for the wasm.
  useEffect(() => {
    let stopped = false
    const fail = (err: unknown) => {
      if (stopped) return
      stopped = true
      setCryptoError(
        err instanceof Error ? err.message : 'Failed to load encryption module',
      )
      setCryptoLoading(false)
      // No key is used without the engine: every route shows the error.
      setVaultChecked(false)
    }
    const checkVault = async () => {
      // Generate the tab's non-extractable session key. Idempotent if dev-auth
      // already initialised it earlier in the boot sequence.
      await initSessionVault()
      if (stopped) return
      let exists = await hasVault()
      if (stopped) return
      // Task 1529 remediation: a pre-fix device may carry a password
      // vault wrapped under an empty-string secret (passkey-login
      // provisioning bug). Detect + clear it — AND the cached copies of
      // that same key (Codex P1, web #73 continuation item 2: the
      // pre-fix setMasterKey call that created the vault also cached the
      // key via cacheKey, so clearing only the vault entry left
      // restoreCachedKey below able to unlock from the surviving
      // session-persist copy) — before anything reads isUnlocked/
      // vaultExists, and strictly before restoreCachedKey. Best-effort,
      // never blocks boot. Only the 'master' entry is touched; a
      // co-existing PRF-wrapped passkey vault survives, so re-check
      // hasVault() afterward rather than assuming false.
      //
      // The expensive PBKDF2 probe this runs is checked-flag-gated
      // (vault.ts) to at most once per vault entry, so this no longer
      // costs anything on repeat boots for a legitimate password vault
      // (item 7).
      if (exists) {
        try {
          const cleared = await remediateEmptyPasswordVault()
          if (stopped) return
          if (cleared) exists = await hasVault()
        } catch { /* best effort remediation; never block boot */ }
        if (stopped) return
      }
      setVaultExists(exists)
      // Restore the session-encrypted key BEFORE setting vaultChecked=true.
      // ProtectedRoute guards on vaultChecked; if we set it before the
      // restore completes, there's a window where vaultChecked=true but
      // isUnlocked=false → ProtectedRoute sends users to /login even though
      // their cached key is about to be found. Setting vaultChecked last
      // ensures ProtectedRoute only renders once both states are stable.
      const cached = await restoreCachedKey()
      if (stopped) {
        if (cached) zeroize(cached.key)
        return
      }
      if (cached) {
        // Task 1531/1534 (P0): stamp the account id this cached key claims
        // to belong to (possibly `null`, for an entry written before this
        // fix shipped — treated as untrusted below, never auto-matched).
        // Committed here immediately (matching the ORIGINAL timing this
        // effect was carefully sequenced for — see the comment above) so
        // there is no artificial flash to /login for the overwhelmingly
        // common case where this IS the right account; the verification
        // effect declared after `lock` below reconciles it against
        // whichever account auth resolves to, and clears it back out
        // (isUnlocked → false) the moment a mismatch is detected.
        masterKeyRef.current = cached.key
        residentKeyUserIdRef.current = cached.userId
        setKeyPresent(true)
      }
      setVaultChecked(true)
    }
    initCrypto().then(() => {
      if (stopped) return
      setCryptoReady(true)
      setCryptoLoading(false)
    }).catch(fail)
    checkVault().catch(fail)
    return () => { stopped = true }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []) // intentionally empty — runs once on mount only

  // Expose crypto readiness as a body data attribute so e2e tests / browser
  // automation can wait for the WASM worker before interacting with auth forms.
  useEffect(() => {
    document.body.dataset.cryptoReady = cryptoReady ? 'true' : 'false'
  }, [cryptoReady])

  // Task 1532: install the eager-deletion watcher for the persisted session
  // (re-armed timer + visibilitychange/pagehide — see session-persist.ts).
  // Idempotent; safe to call once on mount regardless of lock state.
  useEffect(() => {
    initSessionExpiryWatcher()
  }, [])

  // Task 1532: user activity while unlocked slides the persisted session's
  // expiry window forward (Guus ruling, 2026-09-25: sliding 60-minute
  // inactivity timeout). Throttled to at most once per 30s so a burst of
  // clicks/keystrokes doesn't hammer IndexedDB with writes.
  useEffect(() => {
    if (!isUnlocked) return
    const TOUCH_THROTTLE_MS = 30_000
    let lastTouchAt = 0
    const onActivity = () => {
      const now = Date.now()
      if (now - lastTouchAt < TOUCH_THROTTLE_MS) return
      lastTouchAt = now
      void touchSession()
    }
    window.addEventListener('pointerdown', onActivity)
    window.addEventListener('keydown', onActivity)
    return () => {
      window.removeEventListener('pointerdown', onActivity)
      window.removeEventListener('keydown', onActivity)
    }
  }, [isUnlocked])

  // Backfill the account's server-stored `recovery_check` on a PROVEN-correct-key
  // unlock (task 0875). A handful of legacy accounts predate the signup-time
  // check; task 0874 made device-provision REJECT a master key whose
  // recovery_check doesn't match the stored one, so a NULL-stored account would
  // be wrongly locked out of recovery-phrase provisioning. The server sets it
  // ONLY if currently NULL (never overwrites), so this is safe + idempotent.
  //
  // CRITICAL: call this ONLY with a key already proven to be the account's —
  // i.e. local-vault keyCheck (unlockVault), passkey-escrow AEAD-decrypt
  // (unlockVaultWithPasskey / setMasterKeyDirect), a
  // freshly-generated signup key, a password-change re-wrap of the live key, or
  // the 0874-validated recovery-phrase path (all funnel through setMasterKey).
  // It MUST NOT be wired into the legacy `unlock(password, salt)` path, which
  // derives a key WITHOUT proving it correct — backfilling from there could
  // set a WRONG recovery_check into the empty slot.
  //
  // Best-effort: an unlock never waits for it, and the helper swallows all
  // failures. Only a passkey's copy waits: the server proves the key with it.
  const backfillRecoveryCheck = useCallback((key: Uint8Array, password?: string) => {
    return backfillRecoveryCheckIfAbsent(key, {
      computeRecoveryCheckB64: async (k) => toBase64(await computeRecoveryCheck(k)),
      setRecoveryCheckIfAbsent,
      // Task 2512: a first fill needs a password proof; only password paths have one.
      ...(password
        ? { confirmWithPassword: async () => (await confirmAction(password)).confirmation_token }
        : {}),
    })
  }, [])

  const heldProofRef = useRef<PasskeyProof | null>(null)

  // Called by every setter below that opens the files with a proven key, in the same step in which the key
  // becomes resident: the sign-in page can be gone a moment later. In the background; a failure is tried
  // again at the next sign-in with that passkey. A proof of another account is wiped, never used.
  const copyForHeldPasskey = useCallback((key: Uint8Array, userId: string, ready?: Promise<unknown>) => {
    const proof = heldProofRef.current
    if (!proof) return
    heldProofRef.current = null
    if (proof.userId === userId && getAuthStamp().userId === userId) {
      void storePasskeyCopy(proof.credentialId, proof.wrapKey, key, ready)
    }
    zeroize(proof.wrapKey) // storePasskeyCopy took its own
  }, [])

  const holdPasskeyProof = useCallback((proof: PasskeyProof | null) => {
    if (heldProofRef.current) zeroize(heldProofRef.current.wrapKey)
    heldProofRef.current = proof && { ...proof, wrapKey: new Uint8Array(proof.wrapKey) }
    if (proof && masterKeyRef.current && residentKeyUserIdRef.current === proof.userId) {
      copyForHeldPasskey(masterKeyRef.current, proof.userId)
    }
  }, [copyForHeldPasskey])

  const unlock = useCallback(async (password: string, salt: Uint8Array, userId: string) => {
    const { masterKey } = await deriveKeys(password, salt)
    masterKeyRef.current = masterKey
    residentKeyUserIdRef.current = userId
    setKeyPresent(true)
    cacheKey(masterKey, userId)
  }, [cacheKey])

  // Task 1529 continuation (web #73, P2): masterKeyRef is set ONLY after
  // wrapAndStore succeeds — if it threw first (e.g. the empty/whitespace
  // secret guard), the live in-memory key must not silently become "the
  // key that failed to persist" while the rest of the app already thinks
  // isUnlocked. On throw, zero the caller's key material (it's not going
  // anywhere) and rethrow so the caller's own catch/finally still runs.
  const setMasterKey = useCallback(async (key: Uint8Array, password: string, userId: string) => {
    try {
      await wrapAndStore(key, password, userId)
    } catch (err) {
      zeroize(key)
      throw err
    }
    masterKeyRef.current = key
    residentKeyUserIdRef.current = userId
    setVaultExists(true)
    setKeyPresent(true)
    cacheKey(key, userId)
    copyForHeldPasskey(key, userId, backfillRecoveryCheck(key, password))
  }, [cacheKey, backfillRecoveryCheck, copyForHeldPasskey])

  // Set the master key directly without password wrapping.
  // Used by passkey vault unlock where the key comes from server escrow,
  // not from a password-derived local vault, AND by the passkey session-only
  // path (task 1529). The key is cached in the tab session vault so it
  // survives soft-navigations within the tab, but — unlike every other
  // setter here — via cacheKeySessionOnly, NOT cacheKey: no persistent
  // IndexedDB/localStorage copy is written (Guus's ruling, 2026-09-25:
  // "keep the keys in memory for this session only... NOTHING stored").
  const setMasterKeyDirect = useCallback((key: Uint8Array, userId: string) => {
    masterKeyRef.current = key
    residentKeyUserIdRef.current = userId
    setKeyPresent(true)
    void cacheKeySessionOnly(key, userId)
    copyForHeldPasskey(key, userId, backfillRecoveryCheck(key))
  }, [backfillRecoveryCheck, copyForHeldPasskey])

  // Task 1531/1534 (P0 continuation, web PR #85, crypto-security-reviewer):
  // the SERVER-SIDE proof an UNTAGGED local unwrap (password/keyCheck, or
  // passkey PRF/escrow AEAD) must pass before it is trusted. Delegates to
  // `keyIsThisAccounts` (passkey-copy.ts, over recovery-validation.ts — already
  // unit-tested there, already used for the recovery-phrase provisioning
  // gate) rather than re-implementing the same check: `verifyRecoveryCheck`
  // resolves `true` on a genuine match, resolves `false` ONLY on a
  // server-confirmed 400 (mismatch OR no recovery_check stored — both must
  // refuse per the security review, since an unmatched key is unmatched
  // either way), and re-throws on anything else (network/server failure).
  // That re-throw is caught HERE and treated as "not verified" — an
  // unreachable verifier must never be read as "fine, proceed" (same
  // fail-closed rule `recoveredKeyMatchesAccount`'s own doc comment states).
  const verifyUntaggedKey = keyIsThisAccounts

  // A copy from the server is only bytes until the server has confirmed the key inside it. The login stamp
  // is taken before the first wait and looked at after each one: a sign-out or another sign-in in between
  // (this tab or another) means the key is not for whoever is signed in now.
  const setMasterKeyFromPasskey = useCallback(async (
    key: Uint8Array,
    wrapKey: Uint8Array,
    userId: string,
    credentialId: string,
  ): Promise<boolean> => {
    const stamp = getAuthStamp()
    let kept = false
    try {
      if (stamp.userId !== userId || !(await verifyUntaggedKey(key)) || !isCurrentAuthStamp(stamp)) return false
      await wrapAndStoreWithPasskey(key, wrapKey, userId, credentialId)
      if (!isCurrentAuthStamp(stamp)) {
        await clearPasskeyVault()
        return false
      }
      masterKeyRef.current = key
      residentKeyUserIdRef.current = userId
      kept = true
    } finally {
      if (!kept) zeroize(key)
    }
    setVaultExists(true)
    setKeyPresent(true)
    cacheKey(key, userId)
    return true
  }, [cacheKey, verifyUntaggedKey])

  const unlockVaultWithPasskey = useCallback(async (wrapKey: Uint8Array, userId: string): Promise<boolean> => {
    const stamp = getAuthStamp()
    if (stamp.userId !== userId) return false
    const result = await unwrapWithPasskey(wrapKey, userId)
    if (!result) return false
    if (result.untagged) {
      const verified = await verifyUntaggedKey(result.key)
      if (!verified) {
        zeroize(result.key)
        return false
      }
      await tagPasskeyVaultEntry(userId)
    }
    if (!isCurrentAuthStamp(stamp)) {
      zeroize(result.key)
      return false
    }
    masterKeyRef.current = result.key
    residentKeyUserIdRef.current = userId
    setKeyPresent(true)
    cacheKey(result.key, userId)
    void backfillRecoveryCheck(result.key)
    return true
  }, [cacheKey, backfillRecoveryCheck, verifyUntaggedKey])

  const unlockVault = useCallback(async (password: string, userId: string): Promise<VaultUnlockOutcome> => {
    if (!(await hasPasswordVault(userId))) return 'no_password_entry'
    const result = await unwrap(password, userId)
    if (!result) return 'wrong_password'
    if (result.untagged) {
      // Password + keyCheck proved SOME account's key — but this entry
      // predates account binding, so that alone does not prove it is
      // `userId`'s (task 1531/1534 P0: two accounts sharing a password on
      // the same device would otherwise let the wrong one adopt it). Ask
      // the server.
      const verified = await verifyUntaggedKey(result.key)
      if (!verified) {
        zeroize(result.key)
        // NO backfill, NO autoUpgrade with this key, nothing cached, nothing
        // re-tagged — the caller must route to device provisioning (recovery
        // phrase) instead of the generic "wrong password" dead end.
        return 'needs_provisioning'
      }
      await tagVaultEntry(userId)
    }
    masterKeyRef.current = result.key
    residentKeyUserIdRef.current = userId
    setKeyPresent(true)
    cacheKey(result.key, userId)
    copyForHeldPasskey(result.key, userId, backfillRecoveryCheck(result.key, password))
    return 'unlocked'
  }, [cacheKey, backfillRecoveryCheck, verifyUntaggedKey, copyForHeldPasskey])

  // Task 1531/1534 (P0 continuation, web PR #85, crypto-security-reviewer
  // P1): every key accessor below refuses an UNBOUND key. `expectedUserId`
  // is OPTIONAL and defaults to `user?.user_id` (the normal case — "give me
  // whichever key is bound to whoever is CURRENTLY signed in", which is what
  // the overwhelming majority of call sites, e.g. search-index-context.tsx's
  // boot effect, share-dialog, drive uploads, actually want). A caller that
  // just proved a SPECIFIC account's identity itself — e.g. login.tsx,
  // holding `loginResult.user_id` from the very OPAQUE/passkey response that
  // proved it, immediately after its own `unlockVault(password, that_id)`
  // call — may pass it explicitly instead. This mirrors `isUnlockedFor`'s
  // existing rationale one level down: `user` is a React state snapshot that
  // is not guaranteed to have re-rendered yet in the SAME microtask
  // continuation a caller resumes in right after an awaited `setUser` (e.g.
  // login.tsx's `void autoUpgradeToV1(password, getMasterKey())` fires
  // immediately after `unlockVault` resolves) — comparing against the
  // caller's own already-authoritative id sidesteps that race entirely
  // rather than gambling on React's scheduler having flushed by then.
  //
  // Before this fix, `isUnlocked` alone was the only gate most callers
  // checked (or none at all, deep inside a helper) — a caller could race
  // ahead of the watchdog effect and pull a key that has not yet been, or no
  // longer is, confirmed to belong to the signed-in account. Concretely:
  // search-index-context.tsx's boot effect used to call `getMasterKey()` the
  // instant `isUnlocked` first read true, which could be BEFORE `authLoading`
  // settles; these accessors now close that window regardless of what (if
  // anything) the caller checked first.
  //
  // Made anew for another account only: `user` is a new object after every
  // refresh, and everything below (and what waits for it on the pages) follows.
  const signedInUserId = user?.user_id ?? null
  const isBoundTo = useCallback((expectedUserId?: string): boolean => {
    const target = expectedUserId ?? signedInUserId
    return isKeyBoundToUser(masterKeyRef.current !== null, residentKeyUserIdRef.current, target)
  }, [signedInUserId])

  const getFileKey = useCallback(async (fileId: string, expectedUserId?: string): Promise<Uint8Array> => {
    if (!isBoundTo(expectedUserId)) {
      throw new Error('Vault is locked — unlock first')
    }
    return deriveFileKey(masterKeyRef.current as Uint8Array, fileId)
  }, [isBoundTo])

  // Lazily-created resolver for files received through a file request. Caches the
  // request list + unwrapped R_priv per request for the drive session.
  const requestResolverRef = useRef<RequestRowResolver | null>(null)

  /** Folders whose key list came from their invites (the older format): read again once the folder has its record. */
  const olderIndexesRef = useRef(new Set<string>())

  // Successful key indexes are reused; misses refresh once, rejected fetches are evicted.
  const sharedFolderCacheRef = useRef(createSharedFolderKeyCache(async (folderId) => {
    const map = new Map<string, string>()
    try {
      // rv-web198c P2-1: the custody keys route exists only with the flag on.
      if (!(await sharedFoldersEnabled())) throw new ApiError('shared folders are off', 404)
      let cursor: string | null = null
      do {
        const page = await listSharedFolderKeys(folderId, { limit: 500, cursor })
        for (const row of page.keys) map.set(row.file_id, row.encrypted_file_key)
        cursor = page.next_cursor
      } while (cursor)
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 404) throw error
      olderIndexesRef.current.add(folderId)
      const invites = activeFolderInvites(await getSentInvites(), folderId)
      for (const invite of invites) {
        for (const row of await getFolderKeys(invite.id)) {
          if (!map.has(row.file_id)) map.set(row.file_id, row.encrypted_file_key)
        }
      }
    }
    return map
  }))

  // Link labels per shared folder ("added via Family WhatsApp"), decrypted once
  // per folder and refreshed when a row names a link this index has not seen.
  const sharedFolderLabelsRef = useRef(createSharedFolderKeyCache<string | null>(async (folderId) => {
    const labels = new Map<string, string | null>()
    const links = await listFolderLinks(folderId)
    const key = await folderKeyForRoot(masterKeyRef.current as Uint8Array, folderId)
    try {
      for (const link of links) {
        // L16: a label opens under the OWNER's master key, bound to the share id.
        labels.set(
          link.id,
          await decryptLinkLabel(masterKeyRef.current as Uint8Array, link.id, link.label_encrypted),
        )
      }
    } finally {
      if (key) zeroize(key)
    }
    return labels
  }))

  const sharedKeyIndex = useCallback(async (folderId: string, fileId: string): Promise<Map<string, string>> => {
    // `delete` answers true once: of all rows that wait for the record together, one clears the index.
    if (
      olderIndexesRef.current.has(folderId)
      && (await sharedFolderCustody(folderId))
      && olderIndexesRef.current.delete(folderId)
    ) sharedFolderCacheRef.current.clear()
    return sharedFolderCacheRef.current.forFile(folderId, fileId)
  }, [])

  const getFileKeyForFile = useCallback(async (row: DriveFile | SyncNode, options: FileKeyOptions = {}): Promise<ContentKey> => {
    const file = row as DriveFile
    if (!isBoundTo(options.expectedUserId)) {
      throw new Error('Vault is locked — unlock first')
    }
    const key = masterKeyRef.current as Uint8Array
    return fileKeyForFileWith({
      file,
      requestContent: async () => {
        // §15: only core holds the row's content key, and the reader is the way
        // to it. An id-derived key would never open the row's name or content.
        if (!requestResolverRef.current) requestResolverRef.current = createRequestRowResolver()
        return (await requestResolverRef.current.resolveRow(file, key)).content
      },
      ownerKey: async () => {
        // Task 2237b: a row a link guest or another member added to a shared
        // folder is not sealed under a key we derive. Every caller (download,
        // zip, rename, versions, thumbnails), not only the listing, must take
        // the shared-folder path for it. SF-0002 review: a foreign row the
        // shared path cannot open is UNAVAILABLE — it never falls through to an
        // owner key. Only with the flag on (rv-web198d R1): off, this asks
        // nothing.
        const shared = await foreignRowKey({
          masterKey: key,
          file,
          viewerId: residentKeyUserIdRef.current,
          keyIndexFor: sharedKeyIndex,
        })
        if (options.plaintextChunk) {
          return resolveOwnerKeyForRead(key, file, residentKeyUserIdRef.current, shared)
        }
        return resolveOwnerKeyForFile(key, file, residentKeyUserIdRef.current, shared)
      },
    })
  }, [isBoundTo, sharedKeyIndex])

  // The names of the account's own rows are read many at a time (read-names.ts). A row that `getFileKeyForFile`
  // would open another way is not sent along. Before the effects of the pages, which ask for names.
  useLayoutEffect(() => {
    setOwnNameReader(async (rows) => {
      if (!isBoundTo()) return []
      const own = rows.filter((row) => !needsOwnership(row as DriveFile, residentKeyUserIdRef.current))
      return readOwnNamesWorker(
        masterKeyRef.current as Uint8Array,
        own.map((row) => ({ id: row.id, kind: row.is_folder ? 2 : 1, nameEncrypted: row.name_encrypted })),
      )
    })
    return () => setOwnNameReader(null)
  }, [isBoundTo])

  /**
   * 2275 §15 — a request row as core resolved it: name, seal, rename target and
   * a decrypt-only content source. Never a key: only core holds the row's
   * content key and the reader is the way to it.
   */
  const getRequestRow = useCallback(async (file: DriveFile, expectedUserId?: string): Promise<ResolvedRequestRow> => {
    if (!isBoundTo(expectedUserId)) {
      throw new Error('Vault is locked — unlock first')
    }
    if (!isRequestUpload(file)) throw new Error('getRequestRow called on a non-request file')
    if (!requestResolverRef.current) requestResolverRef.current = createRequestRowResolver()
    return requestResolverRef.current.resolveRow(file, masterKeyRef.current as Uint8Array)
  }, [isBoundTo])

  const sealRequestRename = useCallback(async (file: DriveFile, newName: string): Promise<string> => {
    if (!isBoundTo()) throw new Error('Vault is locked — unlock first')
    const masterKey = masterKeyRef.current as Uint8Array
    if (!requestResolverRef.current) requestResolverRef.current = createRequestRowResolver()
    const resolver = requestResolverRef.current
    // The row's name may still be sealed under the uploader's key C, which the owner resolver cannot open,
    // so the version commitment comes from core's own row resolution (renameTarget), never from the name.
    const row = await resolver.resolveRow(file, masterKey)
    if (!row.renameTarget) throw new Error(RENAME_KEY_UNAVAILABLE)
    const { versionId, versionCounter } = row.renameTarget
    const sealed = await sealRequestRenameWorker(
      masterKey,
      file.id,
      row.renameTarget.pin,
      newName,
      row.mimeType,
      versionId !== undefined && versionCounter !== undefined ? { versionId, versionCounter } : null,
      row.renameTarget.takenMs ?? null,
    )
    // The cached row's name is now stale: drop it and its decrypt-only reader.
    resolver.clear()
    return sealed
  }, [isBoundTo])

  const getSharedFileOrigin = useCallback(async (file: DriveFile, folderId: string): Promise<string | null> => {
    if (!isBoundTo()) throw new Error('Vault is locked — unlock first')
    const shareId = file.acted_via_share_id
    if (!shareId) return null
    try {
      return (await sharedFolderLabelsRef.current.forFile(folderId, shareId)).get(shareId) ?? null
    } catch {
      // Labels are decoration; the row still opens or reports without one.
      return null
    }
  }, [isBoundTo])

  const getFileKeyForSharedFile = useCallback(async (file: DriveFile, folderId: string): Promise<Uint8Array | null> => {
    if (!isBoundTo()) throw new Error('Vault is locked — unlock first')
    const masterKey = masterKeyRef.current as Uint8Array
    const result = await openOwnerFile({
      masterKey, folderId, file,
      keyIndexPromise: sharedKeyIndex(folderId, file.id),
      labelFor: async () => getSharedFileOrigin(file, folderId),
    })
    if (result.kind === 'ok') return result.fileKey
    // Added while another folder above it was the shared one: its key is in that folder's list.
    return foreignRowKey({ masterKey, file, viewerId: residentKeyUserIdRef.current, keyIndexFor: sharedKeyIndex }).catch(() => null)
  }, [isBoundTo, getSharedFileOrigin, sharedKeyIndex])

  const getMasterKey = useCallback((expectedUserId?: string): Uint8Array => {
    if (!isBoundTo(expectedUserId)) {
      throw new Error('Vault is locked — unlock first')
    }
    // Task 1531/1534 (P0 continuation, web PR #85, crypto-security-reviewer
    // P2): a COPY, never the shared `masterKeyRef.current` array itself.
    // `lock()` (below) zeroes that array IN PLACE — a caller that captured
    // this return value and then `await`s something before actually using
    // the bytes (e.g. search-index-context.tsx's `pushBuckets`, an X25519
    // derivation mid-upload) would otherwise silently keep running against
    // an all-zero key the instant a concurrent `lock()` fires (a cross-tab
    // account-mismatch reload, a 409 account_mismatch, the watchdog effect),
    // rather than failing loudly the next time it actually needs the key.
    // A 32-byte copy per call is negligible; the ORIGINAL array is still the
    // one `lock()`/`fullLogout()` zero, so the security property (key
    // material doesn't outlive its lock) is unchanged — only WHICH array a
    // caller holds a reference to.
    return new Uint8Array(masterKeyRef.current as Uint8Array)
  }, [isBoundTo])

  // Task 1531/1534 (P0 continuation, web PR #85): the account id the
  // resident key is bound to, straight from the ref — never a `useAuth()`
  // snapshot. See the KeyState doc comment for why a caller re-wrapping the
  // SAME already-resident key across a long async flow (change-password)
  // must prefer this over `user.user_id`.
  const getResidentUserId = useCallback((): string | null => residentKeyUserIdRef.current, [])

  // Task 1531/1534 (P0). See residentKeyUserIdRef's own doc comment above —
  // this is how a caller that just proved a SPECIFIC account's identity
  // (e.g. login.tsx's handlePasskeyLogin, holding `startRes.user_id` from
  // the very same auth response) checks whether it is safe to treat an
  // already-resident key as that account's, WITHOUT trusting a `useAuth().
  // user` React-state snapshot that may not have re-rendered yet relative
  // to this same synchronous handler (the actual race that made the old
  // `if (isUnlocked)` shortcut exploitable: `isUnlocked` could already be
  // true from a DIFFERENT, PRIOR account's session in this same tab).
  const isUnlockedFor = useCallback((userId: string): boolean => {
    return masterKeyRef.current !== null && residentKeyUserIdRef.current === userId
  }, [])

  const lock = useCallback(() => {
    if (masterKeyRef.current) {
      zeroize(masterKeyRef.current)
      masterKeyRef.current = null
    }
    residentKeyUserIdRef.current = null
    requestResolverRef.current?.clear()
    requestResolverRef.current = null
    sharedFolderCacheRef.current.clear()
    sharedFolderLabelsRef.current.clear()
    // The session's lookups and the per-user flag (rv-web198c P3), never the
    // custody memory: that belongs to the device (L7d).
    forgetSharedFolderSession()
    clearCachedKey()
    clearOwnerRepairReadOnly()
    clearNameCache()
    // Per-file keys held by the worker must not outlive the master key.
    void releaseAllWriteTargets().catch(() => {})
    forgetUploadRecords()
    void clearOfflineCaches()
    void clearThumbnailCache()
    setKeyPresent(false)
  }, [clearCachedKey])

  const discardStalePasswordVault = useCallback(async (userId: string): Promise<boolean> => {
    lock()
    try {
      // Scoped to `userId` (task 1810 round 2, P2-1): the slot may hold
      // another account's key, which is never this account's stale copy.
      return await clearPasswordVault(userId)
    } finally {
      // A passkey vault may still exist; re-read rather than assume.
      try { setVaultExists(await hasVault()) } catch { setVaultExists(false) }
    }
  }, [lock])

  // The list of passkeys names no credential ids, so the server's copy says which passkey is gone: it is
  // removed together with the passkey. Without a clear answer the entry goes too; that loses nothing, the
  // server's copy or the password opens the files as well. Another account's entry is left alone.
  const forgetRemovedPasskeyVault = useCallback(async (): Promise<void> => {
    try {
      const owner = await passkeyVaultOwner()
      if (!owner || (owner.userId !== undefined && owner.userId !== signedInUserId)) return
      if (owner.credentialId && (await getVaultKeyEscrow(owner.credentialId).catch(() => null))) return
      await clearPasskeyVault()
      setVaultExists(await hasVault())
    } catch { /* IndexedDB unavailable: there is no entry to use either */ }
  }, [signedInUserId])

  // Task 1531/1534 (P0): cross-account master-key confusion. The cached/
  // persisted key stores (session-vault-cache, session-persist, the
  // password/passkey vault in IndexedDB) are single, per-ORIGIN slots — not
  // namespaced by account — and `masterKeyRef`/`isUnlocked` live for the
  // lifetime of this tab's React tree, independent of which account the
  // session cookie currently authenticates as. Nothing previously verified
  // that a key already resident in memory (from a boot-time cache restore,
  // or a PRIOR account's session in this same tab that was never explicitly
  // logged out of) actually belongs to whichever account is CURRENTLY
  // authenticated — so a passkey/password sign-in as a DIFFERENT account
  // could silently keep operating under the wrong account's key
  // (login.tsx's handlePasskeyLogin `if (isUnlocked)` shortcut was the most
  // direct instance — separately hardened via isUnlockedFor above — but
  // GuestRoute/ProtectedRoute's own `isUnlocked` reads were equally
  // exploitable via a same-tab account switch, e.g. a FAILED unlock attempt
  // for the new account that never clears the OLD account's still-resident
  // key, or GuestRoute's own redirect racing ahead of an in-progress
  // password unlock).
  //
  // This is a purely LOCAL comparison — residentKeyUserIdRef against
  // useAuth().user.user_id — never a network round trip. It deliberately
  // does NOT call the server's verify-recovery-check endpoint here: that
  // endpoint cannot distinguish "wrong account" from "this (possibly
  // legacy) account has no recovery_check on file yet" (both return the
  // same 400), which would make this effect wrongly lock out every legacy
  // account with no recovery_check on EVERY normal page refresh (the boot
  // race between this effect and the auth-boot's own getMe() means `user`
  // routinely transitions null→resolved while the boot-restored key is
  // already resident). residentKeyUserIdRef instead reflects the id every
  // legitimate setter (unlockVault/setMasterKey/setMasterKeyFromPasskey/…)
  // OR the boot-restore's own stored tag actually recorded at the moment
  // the key became resident — a local bookkeeping comparison, not a
  // cryptographic proof (the proof already happened, via password/escrow/
  // phrase, whenever residentKeyUserIdRef was set).
  useEffect(() => {
    // Wait for BOTH boot signals to settle before judging anything:
    //   - vaultChecked: the LOCAL crypto/vault-restore side (fast, no
    //     network) has finished its own restore attempt.
    //   - !authLoading: AuthProvider's getMe() round trip has resolved
    //     (to a real user OR to null — either is a settled answer).
    // The vault-restore commits isUnlocked=true (see the boot effect above)
    // well before a dev-auto-login getMe() call typically resolves — acting
    // on `user` here before authLoading flips false would read a `null`
    // that is merely "not back yet", not "genuinely unauthenticated", and
    // would lock() a key that is about to be confirmed correct a moment
    // later (this is not hypothetical: it reproduced on every dev-auto-
    // login e2e boot before this guard was added).
    //
    // Task 1693 (Part A, ruling D-2026-10-02): under an impersonation
    // (support view) session the TARGET account's id resolves here while the
    // ADMIN's own key is still resident — a mismatch by design. Locking it
    // destroyed the admin's unlock the moment the impersonated session
    // landed (the "impersonation werkt niet" end state). While this tab is
    // impersonating, the resident key belongs to the admin's OWN account on
    // this same origin, so the cross-account confusion this watchdog exists
    // for cannot arise from the impersonation itself: skip the lock. Every
    // non-impersonated identity change keeps locking exactly as before.
    // Decision factored into shouldReconcileLock() (impersonation-context.tsx)
    // so it is unit-testable without a React harness.
    const impersonating = isImpersonationSessionActive()
    const currentUserId = user?.user_id ?? null
    if (
      !shouldReconcileLock({
        vaultChecked,
        authLoading,
        hasResidentKey: masterKeyRef.current !== null,
        residentUserId: residentKeyUserIdRef.current,
        currentUserId,
        impersonating,
      })
    ) {
      return
    }
    // A key IS resident, bound to a DIFFERENT (or no) account than the one
    // now authenticated — cross-account confusion. Clear it; the normal
    // escrow/PRF/password/phrase unlock path takes over and loads the
    // REAL key for currentUserId. The custody memory stays (L7d).
    lock()
  }, [user, authLoading, vaultChecked, lock])

  useEffect(() => { void clearThumbnailCache() }, [])

  const fullLogout = useCallback(async () => {
    holdPasskeyProof(null)
    if (masterKeyRef.current) {
      zeroize(masterKeyRef.current)
      masterKeyRef.current = null
    }
    residentKeyUserIdRef.current = null
    requestResolverRef.current?.clear()
    requestResolverRef.current = null
    sharedFolderCacheRef.current.clear()
    sharedFolderLabelsRef.current.clear()
    // L7d: sign-out never clears the custody memory; it belongs to the device,
    // and a server-forced sign-out must not be a way to empty it.
    forgetSharedFolderSession()
    clearCachedKey()
    clearOwnerRepairReadOnly()
    clearNameCache()
    // Per-file keys held by the worker must not outlive the master key.
    void releaseAllWriteTargets().catch(() => {})
    forgetRecentSearches()
    try { clearPendingCheckout() } catch { /* no storage in this browser */ }
    forgetUploadRecords()
    await Promise.all([clearOfflineCaches(), clearPhotoDays(), clearSavedTree(), removeStoredThumbnails(), clearVault()])
    setVaultExists(false)
    setKeyPresent(false)
  }, [clearCachedKey, holdPasskeyProof])

  // Full clear on explicit logout — wipe in-memory key AND IndexedDB vault.
  // The user chose to log out, so the device should not retain wrapped keys.
  useEffect(() => {
    registerLogoutCallback(fullLogout)
    return () => registerLogoutCallback(() => {})
  }, [fullLogout])

  // Task 1531 (web #85 round 2): defence-in-depth header. The shared
  // `request()` client reads this provider on every mutating call and — once
  // server task 1554 ships — the server 409s if it doesn't match the
  // session's real user. A FUNCTION, not a snapshot: `request()` calls it at
  // send-time, so it always reads the ref's CURRENT value, never a stale one
  // from whenever this effect happened to run.
  useEffect(() => {
    setExpectedUserProvider(() => residentKeyUserIdRef.current)
    return () => setExpectedUserProvider(null)
  }, [])

  // Task 1531 (web #85 round 2): the server's 409 `account_mismatch`
  // response (once task 1554 ships) means the resident key's bound id did
  // not match the session's actual user — never trust it further. Lock it
  // and force a fresh boot via login, mirroring how a cross-tab logout
  // already does a hard navigation for the same "guarantee no stale
  // in-memory state survives" reason.
  useEffect(() => {
    registerAccountMismatchHandler(() => {
      lock()
      if (typeof window !== 'undefined') window.location.href = '/login'
    })
    return () => registerAccountMismatchHandler(() => {})
  }, [lock])

  // Task 1531/1534 (P0 continuation, web PR #85, crypto-security-reviewer
  // P1): auth-context.tsx's BroadcastChannel used to carry ONLY 'logout' —
  // a login in another tab (as a DIFFERENT account than whatever key is
  // resident HERE) had no cross-tab signal at all, so this tab could keep
  // operating on the OLD account's key indefinitely, in the background,
  // even though the shared cookie jar now authenticates the new account.
  // On a 'login' broadcast for an account that does NOT match whatever is
  // resident here, lock it and reload — the fresh boot re-establishes
  // (or correctly refuses to establish) a key for whoever this tab's OWN
  // next getMe() resolves to. A login for the SAME account, or arriving
  // while nothing is resident, is a no-op (nothing to protect against).
  useEffect(() => {
    registerLoginBroadcastCallback((incomingUserId) => {
      if (heldProofRef.current?.userId !== incomingUserId) holdPasskeyProof(null)
      if (residentKeyUserIdRef.current && residentKeyUserIdRef.current !== incomingUserId) {
        lock()
        if (typeof window !== 'undefined') window.location.reload()
      }
    })
    return () => registerLoginBroadcastCallback(() => {})
  }, [lock, holdPasskeyProof])

  const value = useMemo<KeyState>(
    () => ({
      cryptoReady,
      cryptoLoading,
      cryptoError,
      isUnlocked,
      vaultExists,
      vaultChecked,
      setMasterKey,
      setMasterKeyDirect,
      setMasterKeyFromPasskey,
      holdPasskeyProof,
      forgetRemovedPasskeyVault,
      unlockVault,
      unlockVaultWithPasskey,
      unlock,
      isUnlockedFor,
      getResidentUserId,
      getFileKey,
      getFileKeyForFile,
      getRequestRow,
      sealRequestRename,
      getFileKeyForSharedFile,
      getSharedFileOrigin,
      getMasterKey,
      discardStalePasswordVault,
      lock,
      fullLogout,
    }),
    [cryptoReady, cryptoLoading, cryptoError, isUnlocked, vaultExists, vaultChecked, setMasterKey, setMasterKeyDirect, setMasterKeyFromPasskey, holdPasskeyProof, forgetRemovedPasskeyVault, unlockVault, unlockVaultWithPasskey, unlock, isUnlockedFor, getResidentUserId, getFileKey, getFileKeyForFile, getRequestRow, sealRequestRename, getFileKeyForSharedFile, getSharedFileOrigin, getMasterKey, discardStalePasswordVault, lock, fullLogout],
  )

  return <KeyContext.Provider value={value}>{children}</KeyContext.Provider>
}


/**
 * 2275 §15 / 2326 review P3-3 — where ONE row's file key comes from.
 *
 * A row received through a file request has no key to hand out: core's resolver
 * returns a decrypt-only content source, and an id-derived key would never open
 * its name or content (an F-class row is refused outright). Every other row
 * takes the owner / shared-folder path. The fork lives here so the refusal is
 * testable without a React tree — download, zip, share links, the preview and
 * the list all reach it through `getFileKeyForFile`.
 */
export function fileKeyForFileWith(deps: {
  file: DriveFile
  /** Core's decrypt-only content source for a request row. */
  requestContent: () => Promise<ContentKey>
  /** Owner / shared-folder key. Never taken for a request row. */
  ownerKey: () => Promise<Uint8Array>
}): Promise<ContentKey> {
  return isRequestUpload(deps.file) ? deps.requestContent() : deps.ownerKey()
}


/**
 * SF-0002 review: the key an OWNER row is read and written under.
 *
 * - a key the shared-folder path resolved wins (the row is not ours to re-key);
 * - with the shared-folders flag ON, a FOREIGN row the shared path could not
 *   open is unavailable: it never falls through to the owner's derived or
 *   repair key;
 * - with the flag OFF there is no shared-folder path at all, so a foreign row
 *   gets the derived key exactly as on main (rv-web198d R1: "with it off this
 *   asks nothing") and fails its own integrity check honestly; it is never
 *   offered the owner repair key;
 * - otherwise core's `resolveOwnedKey` decides the key: it tries the string
 *   derivation, then the binary one, then the read-only upper repair, and
 *   returns a key only when the served name authenticates under it. A
 *   plaintext name authenticates nothing for a FILE (core needs chunk 0 to
 *   pick the convention), so such a row is unavailable — never a guessed
 *   derivation handed to a share link. Core also marks an upper-repair row
 *   read-only, which this function records.
 *
 * `sharedFoldersOn` is read only for a foreign row (injected by tests).
 */
export async function resolveOwnerKeyForFile(
  masterKey: Uint8Array,
  file: DriveFile,
  viewerId: string | null,
  sharedKey: Uint8Array | null,
  sharedFoldersOn: () => Promise<boolean> = sharedFoldersEnabled,
  firstChunkFrame?: Uint8Array | null,
): Promise<Uint8Array> {
  if (sharedKey) return sharedKey
  if (needsOwnership(file, viewerId)) {
    // SF-0002 round 2 (W3): the refusal is the flag-on rule only.
    if (await sharedFoldersOn()) throw new Error("Can't open this file")
    return deriveFileKey(masterKey, file.id)
  }
  let resolved
  try {
    resolved = await ownedItem.resolve({
      masterKey,
      itemId: file.id,
      kind: file.is_folder ? 2 : 1,
      nameEncrypted: file.name_encrypted,
      firstChunkFrame,
    })
  } catch {
    // Core could not authenticate the served name under any key it may use.
    // Unavailable, never a key the client guessed for the link to wrap.
    throw new Error("Can't open this file")
  }
  // Core's origin names the convention; a repair key is remembered so the
  // content fallback knows which key this row's name resolved to (and an
  // upper-repair row is marked read-only).
  const convention: OwnerRepairConvention | null =
    resolved.origin === 'derived_binary'
      ? 'binary'
      : resolved.origin === 'derived_upper_repair'
        ? 'upper_repair'
        : null
  if (convention) rememberOwnerRepairKey(file.id, { fileKey: resolved.key, convention })
  return resolved.key
}

/**
 * L12 read path (review-2 N3): an owner FILE with a plaintext name has no
 * authenticated name, so core picks its key convention from the content's
 * first chunk and refuses to resolve the row without that frame. The read
 * paths fetch chunk 0 and try each candidate length; the first that core
 * authenticates is the row's key. Folders, shared-folder rows, request uploads
 * and rows needing ownership take the ordinary path unchanged, and a failed
 * fetch or no authenticating frame stays unavailable — never a guessed key.
 */
export async function resolveOwnerKeyForRead(
  masterKey: Uint8Array,
  file: DriveFile,
  viewerId: string | null,
  sharedKey: Uint8Array | null,
  deps: {
    sharedFoldersOn?: () => Promise<boolean>
    fetchFrames?: (file: DriveFile) => Promise<Uint8Array[]>
  } = {},
): Promise<Uint8Array> {
  const plaintextName = !isSealedName(file.name_encrypted)
  if (sharedKey || file.is_folder || !plaintextName || needsOwnership(file, viewerId)) {
    return resolveOwnerKeyForFile(masterKey, file, viewerId, sharedKey, deps.sharedFoldersOn)
  }
  let frames: Uint8Array[] = []
  try {
    frames = await (deps.fetchFrames ?? fetchOwnerFirstChunkFrames)(file)
  } catch {
    frames = []
  }
  for (const frame of frames) {
    try {
      return await resolveOwnerKeyForFile(
        masterKey,
        file,
        viewerId,
        sharedKey,
        deps.sharedFoldersOn,
        frame,
      )
    } catch {
      // This length was not frame 0's; the next candidate may be.
    }
  }
  // Nothing authenticated: the ordinary resolver reports the row unavailable
  // (or opens it through a wrap that needs no content frame).
  return resolveOwnerKeyForFile(masterKey, file, viewerId, sharedKey, deps.sharedFoldersOn)
}

export function useKeys(): KeyState {
  const ctx = useContext(KeyContext)
  if (!ctx) {
    throw new Error('useKeys must be used within a KeyProvider')
  }
  return ctx
}
