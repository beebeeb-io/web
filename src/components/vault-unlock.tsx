// The vault-unlock screen: password or master key.
import { type FormEvent, useState, useCallback, useEffect, useRef } from 'react'
import { AuthShell } from './auth-shell'
import { BBButton } from '@beebeeb/shared'
import { Icon } from '@beebeeb/shared'
import { useKeys } from '../lib/key-context'
import { useAuth } from '../lib/auth-context'
import { maySignOut } from '../hooks/use-leave-warning'
import {
  listPasskeys,
  startPasskeyLogin,
  finishPasskeyLogin,
  serverOptsToGetOptions,
  credentialToAuthenticationJSON,
  getEmail,
  clearLegacyBearer,
} from '../lib/api'
import {
  prfExtensionInputs,
  getVaultWrapKey,
} from '../lib/passkey-vault'
import { openFilesWithPasskey } from '../lib/passkey-copy'
import {
  NO_PASSWORD_HERE,
  NO_PASSWORD_HERE_PASSKEY,
  PASSKEY_CANNOT_OPEN,
  PASSKEY_CANNOT_OPEN_NO_PASSWORD,
  PASSKEY_COPY_PASSWORD,
  passkeyLoginErrorMessage,
} from '../lib/passkey-errors'
import { hasPasswordVault } from '../lib/vault'

export function VaultUnlock() {
  const { unlockVault, unlockVaultWithPasskey, vaultExists, setMasterKeyFromPasskey, holdPasskeyProof } = useKeys()
  const { user, logout, refreshUser } = useAuth()
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [showPassword, setShowPassword] = useState(false)
  const [passkeyLoading, setPasskeyLoading] = useState(false)
  // The passkey gave its key but has no copy of the master key yet: the password makes one.
  const [passkeyCopy, setPasskeyCopy] = useState(false)
  // This browser holds nothing that this account's password opens, so the password is not asked for.
  const [noPassword, setNoPassword] = useState(false)
  const userId = user?.user_id
  useEffect(() => {
    if (!userId) return
    let current = true
    hasPasswordVault(userId)
      .then((has) => { if (current) setNoPassword(!has) })
      .catch(() => { /* the store cannot be read: the password form says so when it is used */ })
    return () => { current = false }
  }, [userId])
  // Leaving this screen wipes the key a passkey gave, also when its answer comes after that.
  const here = useRef(true)
  useEffect(() => {
    here.current = true
    return () => {
      here.current = false
      holdPasskeyProof(null)
    }
  }, [holdPasskeyProof])

  // Check if passkeys are available (browser supports WebAuthn)
  const canUsePasskey = typeof window !== 'undefined' && !!window.PublicKeyCredential
  /** The passkey check asked as soon as the screen opens: the unlock waits for it, Safari closes the window otherwise. */
  const passkeyListRef = useRef<Promise<{ length: number } | null> | null>(null)
  useEffect(() => {
    if (!canUsePasskey) return
    passkeyListRef.current = listPasskeys().catch(() => null)
  }, [canUsePasskey])

  async function handleSubmit(e: FormEvent) {
    e.preventDefault()
    setError('')
    setSubmitting(true)

    try {
      // ProtectedRoute only renders VaultUnlock once `user` is already
      // truthy (it gates on `user && !isUnlocked`) — reliable here.
      if (!user) {
        setError('Session expired. Please sign in again.')
        return
      }
      const outcome = await unlockVault(password, user.user_id)
      if (outcome === 'needs_provisioning') {
        // P0 continuation (task 1531/1534, web PR #85): password was RIGHT,
        // but this device's saved vault entry could not be proven
        // server-side to belong to this account — never silently trust it
        // (see key-context.tsx's unlockVault doc comment). VaultUnlock has
        // no in-place provisioning flow of its own; route the user through
        // logout → login, which does (login.tsx's needsProvision screen).
        setError('This device’s saved vault doesn’t match your account. Sign out and sign in again to set it up.')
      } else if (outcome === 'no_password_entry') {
        setNoPassword(true)
      } else if (outcome !== 'unlocked') {
        setError('Wrong password. Try again.')
      }
    } catch {
      setError('Failed to unlock vault.')
    } finally {
      setSubmitting(false)
    }
  }

  const handlePasskeyUnlock = useCallback(async () => {
    setError('')
    setPasskeyCopy(false)
    holdPasskeyProof(null)
    setPasskeyLoading(true)
    let wrapKey: Uint8Array | null = null

    try {
      const email = user?.email ?? getEmail()
      if (!email) {
        setError('Could not determine account email for passkey lookup.')
        return
      }

      // Step 1: Check if user has passkeys registered
      let hasPasskeys = false
      try {
        const keys = await (passkeyListRef.current ?? listPasskeys())
        hasPasskeys = keys === null ? true : keys.length > 0
      } catch {
        // If listing fails, still try — the user might have passkeys
        hasPasskeys = true
      }

      if (!hasPasskeys) {
        setError(noPassword ? 'No passkeys registered.' : 'No passkeys registered. Use your password to unlock.')
        return
      }

      // Step 2: Start passkey authentication
      const startRes = await startPasskeyLogin(email)
      const getOptions = serverOptsToGetOptions(startRes.publicKey)

      // Step 3: Call WebAuthn API with PRF extension
      const prfExt = prfExtensionInputs()
      const credential = await navigator.credentials.get({
        publicKey: {
          ...getOptions,
          extensions: {
            ...getOptions.extensions,
            ...prfExt,
          },
        },
      }) as PublicKeyCredential | null

      if (!credential) {
        setError('Passkey authentication was cancelled.')
        return
      }

      wrapKey = await getVaultWrapKey(credential)

      // Step 4: Complete server-side authentication
      const credentialData = credentialToAuthenticationJSON(credential)
      const finishResult = await finishPasskeyLogin(credentialData, startRes.auth_state, startRes.user_id)
      // Task 1553 — this passkey step-up already rotated the bb_session
      // cookie server-side (finishPasskeyLogin's internal setToken() call
      // wrote the same value to localStorage). Drop the localStorage copy
      // immediately, same as login.tsx's passkey/password paths, so it
      // can't outlive the cookie and silently re-authenticate later.
      //
      // clearLegacyBearer(), NOT clearToken(): that one also forgets the
      // email of the signed-in account, and this is an unlock, not a
      // sign-out.
      clearLegacyBearer()

      // Task 1531/1534 (P0 continuation, web PR #85, crypto-security-
      // reviewer P2): bind to `finishResult.user_id` — the response that
      // actually verified the WebAuthn assertion — not `startRes.user_id`,
      // which only echoes the email the form was given, before any
      // signature was checked. Same rationale as login.tsx's identical fix.
      if (!finishResult.user_id) {
        setError('Could not confirm account identity. Try again.')
        return
      }
      const authedUserId = finishResult.user_id
      if (user && authedUserId !== user.user_id) {
        setError('This passkey belongs to another account. Sign out and sign in again.')
        return
      }
      await refreshUser()

      // Step 5: open the files with the key this passkey gives. Without a copy to open, keep the key
      // until the password has opened them: that makes the copy.
      const proof = wrapKey && { credentialId: credential.id, userId: authedUserId, wrapKey }
      const opened = proof
        ? await openFilesWithPasskey(proof, { unlockVaultWithPasskey, setMasterKeyFromPasskey })
        : 'closed'
      if (proof && opened === 'no_copy' && !noPassword && here.current) {
        holdPasskeyProof(proof)
        setPasskeyCopy(true)
      } else if (opened !== 'opened') {
        setError(noPassword ? PASSKEY_CANNOT_OPEN_NO_PASSWORD : PASSKEY_CANNOT_OPEN)
      }
    } catch (err) {
      setError(passkeyLoginErrorMessage(err))
    } finally {
      wrapKey?.fill(0)
      setPasskeyLoading(false)
    }
  }, [user, noPassword, unlockVaultWithPasskey, setMasterKeyFromPasskey, holdPasskeyProof, refreshUser])

  if (!vaultExists) return null

  return (
    <AuthShell
      title="Vault locked"
      subtitle={
        !noPassword
          ? 'Enter your password to unlock your encrypted files.'
          : canUsePasskey ? NO_PASSWORD_HERE_PASSKEY : NO_PASSWORD_HERE
      }
    >
      <form onSubmit={handleSubmit}>
        {!noPassword && (
          <div className="mb-3.5">
            <label htmlFor="vault-unlock-password" className="text-xs font-medium text-ink-2 mb-1.5 block">Password</label>
            <div className="flex items-center gap-2 border border-line rounded-md bg-paper px-3 py-2 transition-all focus-within:ring-2 focus-within:ring-amber/30 focus-within:border-amber-deep">
              <Icon name="lock" size={16} className="text-ink-4 shrink-0" />
              <input
                id="vault-unlock-password"
                type={showPassword ? 'text' : 'password'}
                placeholder="Your password"
                value={password}
                onChange={(e) => setPassword(e.currentTarget.value)}
                className="flex-1 bg-transparent text-sm text-ink outline-none placeholder:text-ink-4"
                autoFocus
                required
              />
              <button
                type="button"
                className="text-ink-3 hover:text-ink-2 transition-colors"
                onClick={() => setShowPassword(!showPassword)}
                aria-label={showPassword ? 'Hide password' : 'Show password'}
              >
                <Icon name={showPassword ? 'eye-off' : 'eye'} size={16} />
              </button>
            </div>
          </div>
        )}

        {passkeyCopy && !noPassword && <p role="status" className="text-xs text-ink-2 mb-3">{PASSKEY_COPY_PASSWORD}</p>}
        {error && <p className="text-xs text-red-text mb-3">{error}</p>}

        {!noPassword && (
          <BBButton
            type="submit"
            variant="amber"
            size="lg"
            className="w-full"
            disabled={submitting || !password}
          >
            {submitting ? 'Unlocking...' : 'Unlock vault'}
          </BBButton>
        )}

        {canUsePasskey && (
          <>
            {!noPassword && (
              <div className="flex items-center gap-3 my-4 text-[11px] text-ink-4 select-none">
                <div className="flex-1 h-px bg-line" />
                <span className="tracking-wider uppercase">or</span>
                <div className="flex-1 h-px bg-line" />
              </div>
            )}

            <button
              type="button"
              className="w-full flex items-center justify-center gap-2.5 px-4 py-2.5 text-sm font-medium text-ink border border-line-2 rounded-lg bg-paper hover:bg-paper-2 active:bg-paper-3 transition-all cursor-pointer disabled:opacity-50"
              onClick={handlePasskeyUnlock}
              disabled={passkeyLoading}
            >
              <span className="flex items-center justify-center w-6 h-6 rounded-md bg-amber-bg">
                <Icon name="key" size={13} className="text-amber-deep" />
              </span>
              {passkeyLoading ? 'Waiting for device...' : 'Unlock with passkey'}
            </button>
          </>
        )}

        <button
          type="button"
          onClick={() => { if (maySignOut()) logout() }}
          className="w-full mt-3 text-xs text-ink-3 hover:text-ink-2 transition-colors"
        >
          {noPassword ? 'Sign out' : 'Sign out and use a different account'}
        </button>
      </form>
    </AuthShell>
  )
}
