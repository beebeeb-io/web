// The /login route: password, passkey, and provisioning branches.
import { type FormEvent, useState, useCallback, useEffect, useRef } from 'react'
import { Link, Navigate, useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import { AuthShell } from '../components/auth-shell'
import { BBButton } from '@beebeeb/shared'
import { BBInput } from '@beebeeb/shared'
import { Icon } from '@beebeeb/shared'
import { ApiError, getAuthStamp, isCurrentAuthStamp } from '@beebeeb/shared'
import type { LoginResult } from '@beebeeb/shared'
import { TwoFactorPrompt } from '../components/two-factor-prompt'
import { WasmGuard } from '../components/wasm-guard'
import { LoginProvisionBranch } from '../components/login-provision-branch'
import { RESET_DONE_NOTICE, resolveSignInUnlock } from '../lib/sign-in-unlock'
import type { ProvisionAuthMethod } from '../lib/device-provision-logic'
import { forgetProvision, provisionKind, rememberProvision } from '../lib/provision-resume'
import { useAuth } from '../lib/auth-context'
import { useKeys } from '../lib/key-context'
import { devAutoAuth } from '../lib/dev-auth'
import { startPasskeyLogin, finishPasskeyLogin, setToken, clearLegacyBearer, opaqueLoginStart as apiOpaqueLoginStart, opaqueLoginFinish as apiOpaqueLoginFinish, serverOptsToGetOptions, credentialToAuthenticationJSON } from '../lib/api'
import { opaqueLoginStart, opaqueLoginFinish, toBase64 } from '../lib/crypto'
import { autoUpgradeToV1 } from '../lib/auto-upgrade'
import { PASSKEY_COPY_PASSWORD, passkeyLoginErrorMessage } from '../lib/passkey-errors'
import { prfExtensionInputs, getVaultWrapKey } from '../lib/passkey-vault'
import { clearHeldCoupon } from '../lib/coupon'
import { hasVault } from '../lib/vault'
import { openFilesWithPasskey } from '../lib/passkey-copy'
import { sanitizeRedirect } from '../lib/safe-redirect'
import { consumePendingExport, DATA_EXPORT_ROUTE } from '../lib/export-intent'
import { accountDeletedMessage } from '../lib/user-friendly-error'
import { consumeAccountDeletedNotice } from '../lib/account-deleted-notice'
import { classifyTwoFactorFailure } from '../lib/two-factor-login'
import { signInErrorMessage } from '../lib/sign-in-errors'
import { legacyLoginEnabled } from '../lib/account-signin'
import { AccountSignIn } from './signin-return'
import { useSignInSwitch } from '../lib/sign-in-switch'

export { useSignInSwitch, type SignInSwitch } from '../lib/sign-in-switch'

// Task 1713 FIX B / task 1810: the needs-provision branch lives in
// components/login-provision-branch.tsx (also used by /set-password); re-exported
// so existing imports and the routing pin keep working.
export { LoginProvisionBranch }

export function Login() {
  const navigate = useNavigate()
  const location = useLocation()
  const [searchParams] = useSearchParams()
  const { user, refreshUser, verify2fa, logout } = useAuth()
  const { unlockVault, unlockVaultWithPasskey, vaultExists, vaultChecked, cryptoReady, cryptoError, isUnlocked, isUnlockedFor, getResidentUserId, setMasterKeyFromPasskey, holdPasskeyProof, getMasterKey, discardStalePasswordVault, lock } = useKeys()
  // The account-page sign-in is used only while the server's switch is on; off or checking is today's form.
  const switchOn = useSignInSwitch() === 'on'

  // Task 1525: the "you already have an account" signup-exists email links
  // here with ?email=<address> so a user who mistakenly tries to sign up
  // again doesn't have to retype it.
  const [email, setEmail] = useState(() => searchParams.get('email') ?? '')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  // Task 1404 — an already-authenticated tab can land here via ProtectedRoute
  // after its own getMe() 403s with account_deleted (auth-context.tsx boot()
  // stashes the formatted copy before that redirect). Pick it up once on
  // mount so the exact same message shows here as on a fresh failed login.
  const [error, setError] = useState(() => consumeAccountDeletedNotice() ?? '')
  const [submitting, setSubmitting] = useState(false)
  // The old form was already in use when the switch answered: let the person finish there.
  const [oldFormInUse, setOldFormInUse] = useState(false)

  // 2FA state
  const [partialToken, setPartialToken] = useState<string | null>(null)
  // When the partial token was issued and how many codes were sent against it.
  // The server answers every 2FA rejection with the same 401 (no enumeration),
  // so these are the only way to tell "timed out" / "too many" from "wrong code".
  const twoFactorIssuedAt = useRef(0)
  const twoFactorAttempts = useRef(0)
  // Stash the account's KSF version across the 2FA round-trip. handleSubmit
  // returns early (before unlock) when 2FA is required, so the v0 auto-upgrade
  // can't fire there — handle2faVerify reads this after it unlocks the vault.
  const [pendingKsfVersion, setPendingKsfVersion] = useState<number | null>(null)
  const [passkeyLoading, setPasskeyLoading] = useState(false)
  const [passkeyMode, setPasskeyMode] = useState(false)
  const [devLoading, setDevLoading] = useState(false)
  const showPasskeyLogin = typeof window !== 'undefined' && !!window.PublicKeyCredential

  // After auth completes, return to the `?next=` destination if it is a safe,
  // allowlisted same-origin path (e.g. the CLI device-auth round-trip to
  // /cli-auth?code=…). sanitizeRedirect rejects open-redirect attempts; any
  // non-allowlisted or malformed value falls back to the drive ("/").
  const navigateAfterLogin = useCallback(() => {
    // 1. Explicit ?next= redirect (e.g. CLI device-auth) — allowlisted.
    const fromQuery = sanitizeRedirect(searchParams.get('next'))
    if (fromQuery) return navigate(fromQuery, { replace: true })
    // 2. Resume a data-export captured when the session expired mid-export
    //    (GDPR Art. 20 resume, task 0720) — routed through the same allowlist.
    if (consumePendingExport()) return navigate(sanitizeRedirect(DATA_EXPORT_ROUTE) ?? '/', { replace: true })
    // 3. Default home.
    navigate('/', { replace: true })
  }, [navigate, searchParams])

  const finishProvision = useCallback(() => {
    forgetProvision()
    navigateAfterLogin()
  }, [navigateAfterLogin])

  const handleDevSkip = useCallback(async () => {
    if (!import.meta.env.DEV) return
    setDevLoading(true)
    const ok = await devAutoAuth()
    if (ok) {
      navigateAfterLogin()
    } else {
      setDevLoading(false)
    }
  }, [navigateAfterLogin])

  // Device provisioning state — shown when OPAQUE auth succeeds but no vault exists on this device
  const [needsProvision, setNeedsProvision] = useState(false)
  // Task 1529 continuation (web #73, crypto-security-reviewer P1): which of
  // this screen's flows actually proved identity before landing on
  // DeviceProvision — set explicitly at every site that flips
  // needsProvision, never inferred from `password`'s truthiness (a failed
  // OPAQUE attempt can leave `password` holding a stale, unproven value —
  // see shouldWrapWithPassword's doc comment in device-provision-logic.ts).
  const [provisionAuthMethod, setProvisionAuthMethod] = useState<ProvisionAuthMethod>('opaque')
  // Task 1810: the sign-in just discarded a vault sealed under the previous password.
  const [provisionStaleVault, setProvisionStaleVault] = useState(false)
  // The page was loaded again while this account was at the 12 words (a phone
  // closes a page in the background). GuestRoute mounts this page only once the
  // session is known, so the first render can tell. The kind picks the line above the words.
  const [resumeKind, setResumeKind] = useState(() => provisionKind(user?.user_id))
  // Start over at the 12 words asks who signs in, also while this browser is still signed in.
  const [startedOver, setStartedOver] = useState(() => (location.state as { startOver?: boolean } | null)?.startOver === true)
  // Signed out here: the next account to sign in on this page starts its own way.
  useEffect(() => {
    if (!user) setResumeKind(null)
  }, [user])
  const provisioningUserId = needsProvision && provisionAuthMethod === 'opaque' ? user?.user_id : undefined
  useEffect(() => {
    if (provisioningUserId) rememberProvision(provisioningUserId, provisionStaleVault ? 'stale' : 'new')
  }, [provisioningUserId, provisionStaleVault])

  // OPAQUE KSF migration prompt (task 0548) — the server returned
  // `opaque_ksf_outdated`, meaning this account's password file was written
  // by the old Identity-KSF build and cannot complete an OPAQUE handshake
  // with the current client. The only escape hatch is recover-with-phrase.
  const [needsKsfMigration, setNeedsKsfMigration] = useState(false)

  // Passkey vault fallback — passkey auth succeeded but vault couldn't auto-unlock
  // (no PRF result, no copy on the server, or a copy it could not use).
  // User needs to enter their password so we can unlock or provision the vault.
  const [passkeyNeedsPassword, setPasskeyNeedsPassword] = useState(false)
  // The account that passkey proved.
  const passkeyUserId = useRef('')
  // The passkey gave its key but has no copy of the master key yet: the password or the 12 words make one,
  // and the screen that asks for them says so. The key itself waits in the key context.
  const [passkeyCopy, setPasskeyCopy] = useState(false)
  // Leaving this page wipes that key, also when a passkey's answer comes after that.
  const here = useRef(true)
  useEffect(() => {
    here.current = true
    return () => {
      here.current = false
      holdPasskeyProof(null)
    }
  }, [holdPasskeyProof])
  const [passkeyFallbackPassword, setPasskeyFallbackPassword] = useState('')
  const [passkeyFallbackShowPw, setPasskeyFallbackShowPw] = useState(false)
  const [passkeyFallbackSubmitting, setPasskeyFallbackSubmitting] = useState(false)
  const [passkeyFallbackError, setPasskeyFallbackError] = useState('')

  /**
   * Task 1810 (P0): unlock this device's local vault with a password the SERVER
   * has just proven (OPAQUE finished). Nothing resident from before is carried
   * over: any key in memory or in the tab/persisted caches is cleared first, so
   * the only key used after this sign-in is the one this password opens. If it
   * cannot open the local vault, that vault was sealed under a password the
   * account no longer has (a reset or change made elsewhere): it is deleted and
   * the person re-enters the master key instead of hitting a dead end.
   */
  async function unlockProvenVault(
    proven: string,
    userId: string,
  ): Promise<'unlocked' | 'provision' | 'provision_stale'> {
    lock()
    const step = resolveSignInUnlock(await unlockVault(proven, userId))
    if (step === 'proceed') return 'unlocked'
    if (step === 'discard_then_provision') {
      // true only if an entry of THIS account was actually removed (task 1810
      // round 2, P2-1): another account's entry is left alone, and the "we
      // removed your old vault" notice is shown only when that is what happened.
      const removed = await discardStalePasswordVault(userId)
      return removed ? 'provision_stale' : 'provision'
    }
    return 'provision'
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault()
    setError('')
    setOldFormInUse(true)

    if (!cryptoReady) {
      setError(cryptoError ?? 'Encryption module is not loaded yet. Please wait.')
      return
    }

    setSubmitting(true)

    // OPAQUE is mandatory — no fallback path.
    // Only the two steps that check the password can say that it is wrong.
    let wrongPassword = false
    try {
      const loginStart = await opaqueLoginStart(password)
      const serverResp = await apiOpaqueLoginStart(email, toBase64(loginStart.message))
      const serverMsg = Uint8Array.from(atob(serverResp.server_message), c => c.charCodeAt(0))
      // Account's OPAQUE KSF version (0 = legacy Identity KSF, else Argon2id),
      // forwarded by /opaque/login-start. Threaded into the WASM finish so it
      // stretches with the matching KSF, and used below to trigger the silent
      // V1 upgrade for legacy (v0) accounts.
      const ksfVersion = serverResp.ksf_version
      const loginFinish = await opaqueLoginFinish(loginStart.state, password, serverMsg, ksfVersion)
        .catch((err: unknown) => {
          wrongPassword = true
          throw err
        })
      const loginResult = await apiOpaqueLoginFinish(email, toBase64(loginFinish.message), serverResp.server_state)
        .catch((err: unknown) => {
          wrongPassword = err instanceof ApiError && err.status === 401
          throw err
        })

      // Check if 2FA is required before completing login
      if (loginResult.requires_2fa && loginResult.partial_token) {
        // Carry ksfVersion to handle2faVerify so a v0 account still auto-upgrades
        // after it clears 2FA (the unlock + dispatch happen there, not here).
        setPendingKsfVersion(ksfVersion)
        twoFactorIssuedAt.current = Date.now()
        twoFactorAttempts.current = 0
        setPartialToken(loginResult.partial_token)
        setSubmitting(false)
        return
      }

      // OPAQUE auth succeeded — server set bb_session cookie. Drop any
      // stale localStorage token from previous sessions so it doesn't get
      // sent as a bearer header that shadows the fresh cookie (server
      // 401s on stale bearer → client treats as session-expired → user
      // gets logged out immediately after logging in).
      //
      // clearLegacyBearer(), NOT clearToken() (PR #109 review round 2,
      // Codex P2): opaqueLoginFinish (above) just called its own internal
      // setEmail(email) — the user is logging IN, not out. clearToken()
      // also fires the registered onTokenCleared callback (src/lib/api.ts
      // → clearEmail()), which would wipe that same bb_email it was just
      // given, breaking a LATER VaultUnlock.handlePasskeyUnlock() call (it
      // reads bb_email via getEmail()).
      clearLegacyBearer()

      // OPAQUE auth succeeded — refresh user session
      await refreshUser()

      // Now unlock the local vault
      if (vaultExists) {
        // loginResult.user_id (from the SAME OPAQUE finish response that
        // just proved `password` correct) — task 1531/1534 (P0) binds the
        // unlocked key to it explicitly rather than trusting whatever key
        // may already be resident from a prior account in this same tab.
        const outcome = await unlockProvenVault(password, loginResult.user_id)
        if (outcome !== 'unlocked') {
          // 'provision': password was RIGHT (OPAQUE proved it) but this device's
          // saved vault entry could not be proven to be this account's (P0
          // continuation, web #85). 'provision_stale' (task 1810): the entry was
          // sealed under a previous password and has been deleted. Either way
          // the phrase screen re-seals the key under this password — never the
          // generic wrong-password dead end.
          setProvisionStaleVault(outcome === 'provision_stale')
          setProvisionAuthMethod('opaque')
          setNeedsProvision(true)
          setSubmitting(false)
          return
        }
        // Legacy (ksf v0) account just completed a fresh login on the current
        // client — silently re-register its OPAQUE credential at V1 so it
        // converges onto the current standard. Fire-and-forget + best-effort
        // (never throws), so it can't block navigation. Runs only now that the
        // vault is unlocked: uses the in-memory master key, never the password.
        // getMasterKey(loginResult.user_id) — the authoritative id this
        // unlock just proved, not a `useAuth().user` snapshot that may not
        // have re-rendered into this closure yet (task 1531/1534 P0
        // continuation; see getMasterKey's own doc comment).
        if (ksfVersion === 0) void autoUpgradeToV1(password, getMasterKey(loginResult.user_id))
        navigateAfterLogin()
      } else {
        // No vault on this device — needs mnemonic provisioning. OPAQUE
        // just proved `password` correct, above.
        setProvisionAuthMethod('opaque')
        setNeedsProvision(true)
        setSubmitting(false)
      }
    } catch (opaqueErr) {
      // OPAQUE is mandatory — never fall back to password auth.
      if (import.meta.env.DEV) console.warn('[login] OPAQUE failed:', opaqueErr)
      // task 0548 — detect the V0 KSF outdated remediation hint from the
      // server. Switch the form to the migration prompt instead of showing
      // the generic "Authentication failed" message.
      if (opaqueErr instanceof ApiError && opaqueErr.code === 'opaque_ksf_outdated') {
        setNeedsKsfMigration(true)
        setSubmitting(false)
        return
      }
      // task 1404 — soft-deleted account (task 1403's account_deleted 403).
      // Credentials were correct; the account itself is gone. Say so plainly
      // instead of the generic "Authentication failed."
      const deletedMsg = accountDeletedMessage(opaqueErr)
      if (deletedMsg) {
        setError(deletedMsg)
        setSubmitting(false)
        return
      }
      setError(signInErrorMessage(opaqueErr, wrongPassword))
    } finally {
      setSubmitting(false)
    }
  }

  async function handle2faVerify(code: string) {
    if (!partialToken) return
    twoFactorAttempts.current += 1
    // Declared outside the first try so the account id it proves (task
    // 1531/1534, P0) is still in scope for the unlock below — assigned on
    // every path that doesn't return/throw in the catch beneath it.
    let verifyResult: LoginResult
    try {
      verifyResult = await verify2fa(partialToken, code)
    } catch (err) {
      // TwoFactorPrompt renders what we THROW (and clears the field); the
      // page-level `error` is not rendered on the 2FA step, so setting it
      // here alone would swallow the failure — which is exactly the bug this
      // replaced (a wrong code left the digits on screen with no message).
      const deletedMsg = accountDeletedMessage(err)
      if (deletedMsg) {
        setPartialToken(null)
        setError(deletedMsg)
        return
      }
      const failure = classifyTwoFactorFailure(err, {
        issuedAt: twoFactorIssuedAt.current,
        attempts: twoFactorAttempts.current,
      })
      if (failure.kind === 'restart') {
        // The challenge is spent — back to the password step, where `error`
        // IS rendered. The password is cleared on purpose: the message asks
        // for it again, and the old one only lived in memory for this step.
        setPartialToken(null)
        setPassword('')
        setError(failure.message)
        return
      }
      throw new Error(failure.message)
    }
    try {
      // Same reason as handleSubmit: server has set the fresh bb_session
      // cookie, drop any stale localStorage bearer that would shadow it.
      //
      // clearLegacyBearer(), NOT clearToken() (PR #109 review round 2,
      // Codex P2, same reasoning as handleSubmit above): 2FA verification
      // just succeeded — the user is logging in, not out — so clearing
      // bb_email here (clearToken()'s onTokenCleared side effect) would
      // break a LATER VaultUnlock.handlePasskeyUnlock() call.
      clearLegacyBearer()

      if (!verifyResult.user_id) {
        setError('Could not confirm account identity. Try signing in again.')
        setPartialToken(null)
        return
      }

      // 2FA verified — now unlock the vault with the password from the first step
      if (vaultExists) {
        const outcome = await unlockProvenVault(password, verifyResult.user_id)
        if (outcome !== 'unlocked') {
          // See handleSubmit's identical branch.
          setProvisionStaleVault(outcome === 'provision_stale')
          setProvisionAuthMethod('opaque')
          setNeedsProvision(true)
          setPartialToken(null)
          return
        }
        // v0 account that just cleared 2FA — fire the same silent V1 upgrade as
        // the non-2FA path. Best-effort, fire-and-forget; in-memory master key
        // only, never derived from the password.
        if (pendingKsfVersion === 0) void autoUpgradeToV1(password, getMasterKey(verifyResult.user_id))
      } else {
        // handleSubmit's OPAQUE handshake already proved `password` correct
        // before 2FA was ever requested — this is still the opaque path.
        setProvisionAuthMethod('opaque')
        setNeedsProvision(true)
        setPartialToken(null)
        return
      }
      navigateAfterLogin()
    } catch {
      // The code WAS accepted; what failed is the local unlock afterwards.
      // Back to the password step (where `error` is rendered) rather than
      // blaming the code.
      setPartialToken(null)
      setError('Could not unlock vault. Try signing in again.')
    }
  }

  async function handlePasskeyFallback(e: FormEvent) {
    e.preventDefault()
    setPasskeyFallbackError('')

    if (!cryptoReady) {
      setPasskeyFallbackError(cryptoError ?? 'Encryption module is not loaded yet. Please wait.')
      return
    }

    setPasskeyFallbackSubmitting(true)
    // Only the two steps that check the password can say that it is wrong.
    let wrongPassword = false

    try {
      // Run OPAQUE to validate the password (also refreshes the session)
      const loginStart = await opaqueLoginStart(passkeyFallbackPassword)
      const serverResp = await apiOpaqueLoginStart(email, toBase64(loginStart.message))
      const serverMsg = Uint8Array.from(atob(serverResp.server_message), c => c.charCodeAt(0))
      const ksfVersion = serverResp.ksf_version
      const loginFinish = await opaqueLoginFinish(loginStart.state, passkeyFallbackPassword, serverMsg, ksfVersion)
        .catch((err: unknown) => {
          wrongPassword = true
          throw err
        })
      const fallbackLoginResult = await apiOpaqueLoginFinish(email, toBase64(loginFinish.message), serverResp.server_state)
        .catch((err: unknown) => {
          wrongPassword = err instanceof ApiError && err.status === 401
          throw err
        })
      // Drop any stale localStorage bearer so the fresh bb_session cookie
      // is the only auth carried on subsequent requests.
      //
      // clearLegacyBearer(), NOT clearToken() (PR #109 review round 2,
      // Codex P2, same reasoning as handleSubmit above): apiOpaqueLoginFinish
      // just called its own internal setEmail(email) — this password
      // fallback just authenticated the user, it did not log them out.
      clearLegacyBearer()
      await refreshUser()
      // With two-step sign-in on, the answer to the right password names no account: it asks for a code. The
      // session is the passkey's then, and the account is the one the passkey proved. The same address was
      // used for both; an answer that names another account is refused.
      const userId = fallbackLoginResult.user_id || passkeyUserId.current
      if (userId !== passkeyUserId.current) {
        setPasskeyFallbackError('Could not confirm account identity. Try signing in again.')
        return
      }

      // Try unlocking the local vault with this password
      // (asked of the store, as in `handlePasskeyLogin`).
      if (await hasVault().catch(() => vaultExists)) {
        // task 1531/1534 (P0): bind to the account this OPAQUE finish
        // response just proved, not whatever key may already be resident.
        const outcome = await unlockProvenVault(passkeyFallbackPassword, userId)
        if (outcome !== 'unlocked') {
          // See handleSubmit's identical branch.
          setPassword(passkeyFallbackPassword)
          setProvisionStaleVault(outcome === 'provision_stale')
          setProvisionAuthMethod('opaque')
          setPasskeyNeedsPassword(false)
          setNeedsProvision(true)
          setPasskeyFallbackSubmitting(false)
          return
        }
        // Mirror of handleSubmit: silently upgrade a legacy (v0) account to V1
        // now that it's authenticated + unlocked. Best-effort, fire-and-forget.
        if (ksfVersion === 0) void autoUpgradeToV1(passkeyFallbackPassword, getMasterKey(userId))
        navigateAfterLogin()
      } else {
        // No local vault — hand off to device provisioning (master key).
        // OPAQUE just proved `passkeyFallbackPassword` correct, above.
        setPassword(passkeyFallbackPassword)
        setProvisionAuthMethod('opaque')
        setPasskeyNeedsPassword(false)
        setNeedsProvision(true)
        setPasskeyFallbackSubmitting(false)
      }
    } catch (passkeyFallbackErr) {
      // task 0548 — the password-fallback after passkey identity uses the
      // same OPAQUE handshake. A V0 record returns `opaque_ksf_outdated`
      // and must be routed through phrase recovery.
      if (passkeyFallbackErr instanceof ApiError && passkeyFallbackErr.code === 'opaque_ksf_outdated') {
        setPasskeyNeedsPassword(false)
        setNeedsKsfMigration(true)
        setPasskeyFallbackSubmitting(false)
        return
      }
      // task 1404 — soft-deleted account, same as the main password path.
      const fallbackDeletedMsg = accountDeletedMessage(passkeyFallbackErr)
      if (fallbackDeletedMsg) {
        setPasskeyFallbackError(fallbackDeletedMsg)
        setPasskeyFallbackSubmitting(false)
        return
      }
      setPasskeyFallbackError(wrongPassword ? 'Wrong password. Please try again.' : signInErrorMessage(passkeyFallbackErr, false))
    } finally {
      setPasskeyFallbackSubmitting(false)
    }
  }

  async function handlePasskeyLogin() {
    setOldFormInUse(true)
    setError('')

    if (!email) {
      document.getElementById('login-email')?.focus()
      return
    }
    setError('')
    setPasskeyCopy(false)
    holdPasskeyProof(null)

    setPasskeyLoading(true)
    let wrapKey: Uint8Array | null = null
    try {
      // Step 1: Get challenge from server (binary fields are base64url strings)
      const startRes = await startPasskeyLogin(email)

      // Step 2: Convert server options to browser-compatible format
      const getOptions = serverOptsToGetOptions(startRes.publicKey)

      // Step 3: Call WebAuthn API with PRF extension for vault key derivation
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
        setError('Passkey authentication was cancelled')
        setPasskeyLoading(false)
        return
      }

      // The key this passkey gives, or null. In memory only, wiped below.
      wrapKey = await getVaultWrapKey(credential)

      // Step 4: Convert credential response to JSON for webauthn-rs
      const credentialData = credentialToAuthenticationJSON(credential)

      const result = await finishPasskeyLogin(
        credentialData,
        startRes.auth_state,
        startRes.user_id,
      )

      if (result.session_token) {
        // Task 1531/1534 (P0 continuation, web PR #85, crypto-security-
        // reviewer P2): bind to `result.user_id` — from `finishPasskeyLogin`,
        // the response that actually verified the WebAuthn assertion — not
        // `startRes.user_id`, which is merely the id `startPasskeyLogin`
        // echoed back for the EMAIL the form was given, before any signature
        // was checked. `result` is the authoritative "this credential proved
        // THIS account" answer; `startRes.user_id` never proved anything on
        // its own. Refuse rather than silently falling back if it is somehow
        // missing on a token-bearing response (should not happen — defensive).
        if (!result.user_id) {
          setError('Could not confirm account identity. Try signing in again.')
          setPasskeyLoading(false)
          return
        }
        const authedUserId = result.user_id
        setToken(result.session_token)
        // Task 1553 — same reason as handleSubmit/handle2faVerify above:
        // server already set the fresh bb_session cookie in the
        // passkey-login-finish response, so drop the localStorage bearer
        // finishPasskeyLogin just wrote before it can shadow the cookie or
        // silently re-authenticate this account later via
        // POST /auth/upgrade-session after the cookie is gone.
        //
        // clearLegacyBearer(), NOT clearToken() (PR #109 review round 2,
        // Codex P2): this passkey login just authenticated the user — it
        // is not a logout. clearToken() also fires the registered
        // onTokenCleared callback (src/lib/api.ts → clearEmail()), which
        // would wipe bb_email (set on a prior login/signup on this device)
        // even though the user remains fully signed in, breaking a LATER
        // VaultUnlock.handlePasskeyUnlock() call (it reads bb_email via
        // getEmail()).
        clearLegacyBearer()
        await refreshUser()

        // Task 1531/1534 (P0, cross-account master-key confusion). This used
        // to be `if (isUnlocked) { navigateAfterLogin(); return }` — but
        // `isUnlocked` is a snapshot from THIS render, and by the point
        // `refreshUser()` above resolves, it may not yet reflect that
        // KeyProvider has caught up (React hasn't necessarily re-rendered
        // yet). A key can ALREADY be resident here from a DIFFERENT
        // account's session in this same tab (persisted-key cache restored
        // at boot, or a prior account that was never explicitly logged out
        // of) — trusting `isUnlocked` alone let that stale key silently
        // carry over into this account's session. isUnlockedFor reads
        // the LIVE ref and compares it against `authedUserId` — the
        // account THIS passkey ceremony just proved, from the very same
        // auth response, not a React state snapshot.
        const proof = wrapKey && { credentialId: credential.id, userId: authedUserId, wrapKey }
        if (isUnlockedFor(authedUserId)) {
          // The files are open already: make this passkey's copy if it has none.
          if (proof) holdPasskeyProof(proof)
          navigateAfterLogin()
          return
        }
        // Any key that is still resident is ANOTHER account's — never let it
        // leak into this account's session. Clear it; the escrow/PRF unlock
        // below loads `authedUserId`'s REAL key.
        if (getResidentUserId()) lock()

        // Step 5: Attempt passkey vault unlock via escrow.
        // Wrapped in try-catch so any failure in the PRF/escrow/decrypt
        // path gracefully falls through to the password prompt instead
        // of showing a generic "Passkey authentication failed" error.
        const stamp = getAuthStamp()
        try {
          const opened = proof && await openFilesWithPasskey(proof, { unlockVaultWithPasskey, setMasterKeyFromPasskey })
          if (opened === 'opened') {
            navigateAfterLogin()
            return
          }
          if (!here.current) return
          if (!isCurrentAuthStamp(stamp)) {
            // Somebody signed in or out meanwhile, here or in another tab: start again.
            setError(passkeyLoginErrorMessage(null))
            return
          }
          if (proof && opened === 'no_copy') {
            holdPasskeyProof(proof)
            setPasskeyCopy(true)
          }
        } catch (vaultErr) {
          if (import.meta.env.DEV) {
            console.warn('[passkey-login] Vault auto-unlock failed, falling back to password:', vaultErr)
          }
        }

        passkeyUserId.current = authedUserId
        // `vaultExists` is from the render of the click, when the check may not have been done.
        if (await hasVault().catch(() => vaultExists)) {
          setPasskeyNeedsPassword(true)
        } else {
          // Pure passkey auth, no vault, no PRF/escrow unlock — `password`
          // was never populated on this path. Explicit 'passkey', not
          // inferred: even if a stale unproven value were sitting in
          // `password` from an earlier failed attempt, this flag alone
          // decides — see shouldWrapWithPassword's doc comment.
          setProvisionAuthMethod('passkey')
          setNeedsProvision(true)
        }
      }
    } catch (err) {
      // task 1404 — soft-deleted account on the passkey path.
      const deletedMsg = accountDeletedMessage(err)
      setError(deletedMsg ?? passkeyLoginErrorMessage(err))
    } finally {
      wrapKey?.fill(0)
      setPasskeyLoading(false)
    }
  }

  // Epic account-signin (task 25): Drive signs in at the account page while the server's switch is on.
  // With it off (or VITE_LEGACY_LOGIN=1) the old form below is shown as it was before the switch.
  // A page that was loaded again at the 12 words goes on there (`resumeKind`, further down).
  if (!legacyLoginEnabled() && switchOn && !oldFormInUse && !(resumeKind && user)) {
    const next = sanitizeRedirect(searchParams.get('next'))
    if (user && !isUnlocked && !startedOver) {
      if (!vaultChecked) return cryptoError ? <WasmGuard>{null}</WasmGuard> : null
      // Signed in at the account page, the vault still closed: open it in the app (the password for a vault this
      // browser already has; the password and the 12 words for a new one, which make its vault). Both stay in Drive.
      if (vaultExists) return <Navigate to={next ?? '/'} replace />
      // A support view has no words to type: it gets the sign-in choices, like the form below.
      if (!user.is_impersonation) return <LoginProvisionBranch password="" authMethod="opaque" email={user.email} onProvisioned={finishProvision} resumed={{ onStartOver: () => void logout() }} />
    }
    return (
      <AccountSignIn
        next={next}
        notice={error || undefined}
        onSignedIn={() => {
          clearHeldCoupon() // an existing account, not the signup the coupon was held for (1814)
          void refreshUser().then(navigateAfterLogin).catch(() => window.location.reload())
        }}
      />
    )
  }

  // Show 2FA prompt when login returned requires_2fa
  if (partialToken) {
    return (
      <AuthShell
        title="Two-factor authentication"
        subtitle="Your account is protected with two-factor authentication."
      >
        <TwoFactorPrompt
          onVerify={handle2faVerify}
          onCancel={() => {
            setPartialToken(null)
            setError('')
          }}
        />
      </AuthShell>
    )
  }

  // Passkey auth succeeded but vault couldn't auto-unlock — ask for password
  if (passkeyNeedsPassword) {
    return (
      <AuthShell
        title="Unlock your vault"
        subtitle={passkeyCopy ? PASSKEY_COPY_PASSWORD : 'Passkey verified. Enter your password to decrypt your files on this device.'}
      >
        <form onSubmit={handlePasskeyFallback}>
          {/* Success indicator */}
          <div className="flex items-start gap-2.5 mb-5 px-3.5 py-3 rounded-md bg-green/5 border border-green/15">
            <Icon name="check" size={14} className="text-green-text shrink-0 mt-px" />
            <p className="text-xs text-ink-2 leading-relaxed">
              Identity confirmed via passkey. Your vault still needs your password to unlock.
            </p>
          </div>

          <div className="mb-3.5">
            <label htmlFor="passkey-fallback-password" className="text-xs font-medium text-ink-2 mb-1.5 block">Password</label>
            <div className="flex items-center gap-2 border border-line rounded-md bg-paper px-3 py-2 transition-all focus-within:ring-2 focus-within:ring-amber/30 focus-within:border-amber-deep">
              <Icon name="lock" size={16} className="text-ink-4 shrink-0" />
              <input
                id="passkey-fallback-password"
                type={passkeyFallbackShowPw ? 'text' : 'password'}
                placeholder="Your password"
                value={passkeyFallbackPassword}
                onChange={(e) => setPasskeyFallbackPassword(e.currentTarget.value)}
                className="flex-1 bg-transparent text-sm text-ink outline-none placeholder:text-ink-4"
                autoComplete="current-password"
                autoFocus
                required
              />
              <button
                type="button"
                className="text-ink-3 hover:text-ink-2 p-0.5 rounded-sm transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-deep"
                onClick={() => setPasskeyFallbackShowPw(!passkeyFallbackShowPw)}
                aria-label={passkeyFallbackShowPw ? 'Hide password' : 'Show password'}
              >
                <Icon name={passkeyFallbackShowPw ? 'eye-off' : 'eye'} size={15} />
              </button>
            </div>
          </div>

          {passkeyFallbackError && (
            <div className="flex items-start gap-2 mb-3 px-3 py-2.5 rounded-md bg-red/5 border border-red/15">
              <Icon name="shield" size={14} className="text-red-text shrink-0 mt-px" />
              <p className="text-xs text-red-text leading-relaxed">{passkeyFallbackError}</p>
            </div>
          )}

          <BBButton
            type="submit"
            variant="amber"
            size="lg"
            className="w-full"
            disabled={passkeyFallbackSubmitting || !passkeyFallbackPassword}
          >
            {passkeyFallbackSubmitting ? (
              <span className="flex items-center gap-2">
                <span className="inline-block w-3.5 h-3.5 border-2 border-on-amber/20 border-t-on-amber rounded-full animate-spin" />
                Unlocking vault...
              </span>
            ) : (
              'Unlock vault'
            )}
          </BBButton>
        </form>
      </AuthShell>
    )
  }

  // OPAQUE KSF migration prompt (task 0548) — this account was registered
  // before the Argon2idKsf swap, so the stored password file is unusable
  // with the current client. Recovery via phrase is the only safe escape
  // hatch (preserves the master key + the existing vault).
  if (needsKsfMigration) {
    return (
      <AuthShell
        title="One-time security upgrade"
        subtitle="Your account uses an older authentication format."
      >
        <div className="flex items-start gap-2.5 mb-5 px-3.5 py-3 rounded-md bg-amber-bg border border-amber/20">
          <Icon name="shield" size={14} className="text-amber-deep shrink-0 mt-px" />
          <p className="text-xs text-ink-2 leading-relaxed">
            Your account uses an older authentication format. Please verify
            your identity by entering your master key to migrate. Your
            files stay safe — this only re-enrols how we verify your password.
          </p>
        </div>

        <Link to="/recover-with-phrase" className="block">
          <BBButton
            type="button"
            variant="amber"
            size="lg"
            className="w-full"
          >
            <span className="flex items-center gap-2">
              <Icon name="key" size={14} />
              Continue with master key
            </span>
          </BBButton>
        </Link>

        <button
          type="button"
          className="w-full mt-4 text-xs text-ink-3 hover:text-ink-2 transition-colors cursor-pointer"
          onClick={() => { setNeedsKsfMigration(false); setPasskeyCopy(false); holdPasskeyProof(null); setError('') }}
        >
          Back to sign in
        </button>
      </AuthShell>
    )
  }

  // Show device provisioning when OPAQUE auth succeeded but no vault on this device.
  // Task 1713 FIX B — with the /set-password completion marker stamped, the
  // post-reset locked surface takes priority over the bare device-setup screen.
  if (needsProvision) {
    return (
      <LoginProvisionBranch
        password={password}
        authMethod={provisionAuthMethod}
        email={email}
        onProvisioned={finishProvision}
        staleVault={provisionStaleVault}
        passkeyCopy={passkeyCopy}
      />
    )
  }

  if (resumeKind && user) {
    return (
      <LoginProvisionBranch
        password=""
        authMethod="opaque"
        onProvisioned={finishProvision}
        staleVault={resumeKind === 'stale'}
        notice={resumeKind === 'reset' ? RESET_DONE_NOTICE : undefined}
        resumed={{
          onStartOver: () => {
            forgetProvision()
            setResumeKind(null)
            setStartedOver(true)
          },
        }}
      />
    )
  }

  return (
    <AuthShell
      title="Welcome back"
      subtitle="Sign in to unlock your encrypted vault."
    >
      <form onSubmit={passkeyMode ? (e) => { e.preventDefault(); handlePasskeyLogin() } : handleSubmit} onKeyDown={(e) => { if (e.isTrusted) setOldFormInUse(true) }} onPaste={() => setOldFormInUse(true)} data-crypto-ready={cryptoReady ? 'true' : 'false'}>
        <BBInput
          id="login-email"
          label="Email"
          type="email"
          placeholder="you@example.com"
          value={email}
          onChange={(e) => setEmail(e.currentTarget.value)}
          icon="mail"
          className="mb-3.5"
          autoComplete="email"
          autoFocus={passkeyMode}
          required
        />

        {!passkeyMode && (
          <>
            {/* Password field with show/hide toggle and Forgot link */}
            <div className="mb-1.5">
              <div className="flex items-baseline mb-1.5">
                <label htmlFor="login-password" className="text-xs font-medium text-ink-2">Password</label>
                <Link
                  to="/forgot-password"
                  className="ml-auto text-[11px] text-amber-deep hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-deep rounded"
                >
                  Forgot?
                </Link>
              </div>
              <BBInput
                id="login-password"
                type={showPassword ? 'text' : 'password'}
                placeholder="Your password"
                value={password}
                onChange={(e) => setPassword(e.currentTarget.value)}
                autoComplete="current-password"
                required
                trailing={
                  <button
                    type="button"
                    className="password-toggle text-ink-3 hover:text-ink-2 p-0.5 rounded-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-deep"
                    onClick={() => setShowPassword(!showPassword)}
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                  >
                    <Icon name={showPassword ? 'eye-off' : 'eye'} size={15} />
                  </button>
                }
              />
            </div>
          </>
        )}

        {/* Error message */}
        {error && (
          <div role="alert" className="flex items-start gap-2 mt-3 mb-3 px-3 py-2.5 rounded-md bg-red/5 border border-red/15">
            <Icon name="shield" size={14} className="text-red-text shrink-0 mt-px" />
            <p className="text-xs text-red-text leading-relaxed">{error}</p>
          </div>
        )}

        {passkeyMode ? (
          <>
            <BBButton
              type="submit"
              variant="amber"
              size="lg"
              className="w-full mt-3"
              disabled={passkeyLoading || !email}
            >
              {passkeyLoading ? (
                <span className="flex items-center gap-2">
                  <span className="inline-block w-3.5 h-3.5 border-2 border-on-amber/20 border-t-on-amber rounded-full animate-spin" />
                  Waiting for device...
                </span>
              ) : (
                <span className="flex items-center gap-2">
                  <Icon name="key" size={14} />
                  Continue with passkey
                </span>
              )}
            </BBButton>

            <button
              type="button"
              className="w-full mt-4 text-xs text-ink-3 hover:text-ink-2 transition-colors cursor-pointer"
              onClick={() => { setPasskeyMode(false); setError('') }}
            >
              Sign in with password instead
            </button>
          </>
        ) : (
          <>
            <BBButton
              type="submit"
              variant="amber"
              size="lg"
              className="w-full mt-3"
              disabled={submitting}
            >
              {submitting ? (
                <span className="flex items-center gap-2">
                  <span className="inline-block w-3.5 h-3.5 border-2 border-on-amber/20 border-t-on-amber rounded-full animate-spin" />
                  Unlocking vault...
                </span>
              ) : (
                'Sign in'
              )}
            </BBButton>

            {showPasskeyLogin && (
              <>
                <div className="flex items-center gap-3 my-5 text-[11px] text-ink-4 select-none">
                  <div className="flex-1 h-px bg-line" />
                  <span className="tracking-wider uppercase">or</span>
                  <div className="flex-1 h-px bg-line" />
                </div>

                <button
                  type="button"
                  className="w-full flex items-center justify-center gap-2.5 px-lg py-2.5 text-sm font-medium text-ink border border-line-2 rounded-lg bg-paper hover:bg-paper-2 active:bg-paper-3 transition-all cursor-pointer"
                  onClick={() => {
                    setPasskeyMode(true)
                    setError('')
                    // Task 1529 continuation (web #73, item 3): a failed
                    // password attempt leaves this state holding the WRONG
                    // password (handleSubmit's catch never clears it).
                    // provisionAuthMethod is the actual guard against
                    // wrapping the vault under it, but clear it here too —
                    // defense in depth, and it should be empty on this path
                    // regardless.
                    setPassword('')
                  }}
                >
                  <span className="flex items-center justify-center w-6 h-6 rounded-md bg-amber-bg">
                    <Icon name="key" size={13} className="text-amber-deep" />
                  </span>
                  Sign in with passkey
                </button>
              </>
            )}
          </>
        )}

        {/* Dev-mode bypass — only rendered when Vite DEV flag is true (tree-shaken in prod) */}
        {import.meta.env.DEV && (
          <button
            type="button"
            onClick={handleDevSkip}
            disabled={devLoading}
            className="w-full mt-3 flex items-center justify-center gap-1.5 py-2 text-xs font-mono text-ink-3 hover:text-ink-2 border border-dashed border-line rounded-lg transition-colors disabled:opacity-50"
          >
            {devLoading ? (
              <><span className="inline-block w-3 h-3 border-2 border-current border-t-transparent rounded-full animate-spin" /> authenticating…</>
            ) : (
              <>⚡ Skip to app (dev auto-login)</>
            )}
          </button>
        )}

        <p className="text-xs text-ink-3 text-center mt-5">
          New to Beebeeb?{' '}
          <Link
            to="/signup"
            className="text-amber-deep font-medium hover:underline"
          >
            Create an account
          </Link>
        </p>
      </form>
    </AuthShell>
  )
}
