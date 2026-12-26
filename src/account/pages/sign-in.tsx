// Sign in on account.beebeeb.io (AS-01 to AS-03): password (OPAQUE) and the two-step code, a passkey,
// or another device. The API's cookie is the session; the session_token in any answer is never read.
// When the caller needs the key (to approve a sign-in), it is opened here from the password copy,
// the passkey, another device or the 12 words (key.ts), and held in memory for 10 minutes at most.
// With the server's switch off, this page is the password and two-step form of main and nothing else.
import { type FormEvent, useEffect, useRef, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { ApiError, BBButton, BBInput, Icon } from '@beebeeb/shared'
import { AuthShellFrame as AuthShell } from '../../components/auth-shell-frame'
import { SignedOutInactiveNotice } from '../../components/account-inactive'
import { TwoFactorPrompt } from '../../components/two-factor-prompt'
import { opaqueLoginStart as wasmLoginStart, opaqueLoginFinish as wasmLoginFinish, toBase64, zeroize } from '../../lib/crypto'
import { DEVICE_REVOKED_ACCOUNT_NOTICE } from '../../lib/device-revoked'
import { PASSKEY_LOGIN_NEUTRAL } from '../../lib/passkey-errors'
import { getMe, opaqueLoginFinish, opaqueLoginStart, signOut as endThisSession, verifyTwoStep } from '../api'
import { AccountKeyError, dropAccountKey, openAccountKey } from '../key'
import { PasskeyCancelledError, signInWithPasskey } from '../passkey'
import { IGNORED_CODE_NOTICE, clientPhrase, readReturn, useVisit } from '../return'
import { DRIVE_URL } from '../shell'
import { AnotherDevice } from './another-device'
import { Notice } from './card'
import { KeyStep } from './key-step'

/** Two-step challenges last a few minutes and allow a few tries; then the password step again. */
const TWO_STEP_WINDOW_MS = 5 * 60 * 1000

const NOT_LOADED = 'You are signed in, but we could not load your account. Reload the page.'
/** On a page that waits for the key a reload would lose the request; signing in once more works. */
const ONCE_MORE = 'We could not load your account. Sign in once more.'
const NOT_STUCK = 'You were signed in, but the session did not stick. Allow cookies for api.beebeeb.io and try again.'

function signInError(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.code === 'account_deleted') return 'This account has been deleted.'
    if (err.code === 'account_suspended') return 'This account is suspended. Contact support to find out why.'
    if (err.code === 'opaque_ksf_outdated') return 'Your account needs a one-time upgrade. Sign in to Drive once, then come back here.'
    if (err.status === 429) return 'Too many attempts. Wait a minute and try again.'
    if (err.status === 0) return err.message
    if (err.status === 401) return 'That email and password do not match. Check them and try again.'
  }
  return 'Could not sign in right now. Try again in a moment.'
}

type Stage = { kind: 'form' } | { kind: 'twostep'; token: string } | { kind: 'key'; accountId: string; keepsCopy: boolean } | { kind: 'device'; back: Stage }

export interface SignInFlowProps {
  /** Open the account key too (to approve a sign-in), not only the session. */
  needKey: boolean
  /** A person already signed in without a key here: the e-mail is fixed, only the proof is asked. */
  lockedEmail?: string
  /** Called once the person is signed in (and, with needKey, the key is open). A page that loads the account
   *  again gives that answer back: null (the session did not stick) or an error is told on the form. */
  onDone: () => unknown
  /** Called when the first attempt starts, so a page does not redirect on a focus refresh mid-flow. */
  onActive?: () => void
  /** An attempt ended without a session: the page may follow a sign-in made elsewhere again. */
  onIdle?: () => void
  /** The server's switch is off: the password and two-step form of main, with no passkey or other device. */
  legacy?: boolean
  /** Main's finishSignIn: load the session again after the cookie is set. */
  legacyRefresh?: () => Promise<unknown>
}

/** The sign-in card and everything behind its buttons. */
export function SignInFlow({ needKey, lockedEmail, onDone, onActive, onIdle, legacy = false, legacyRefresh }: SignInFlowProps) {
  const visit = useVisit()
  const [params] = useSearchParams()
  const target = readReturn(params.get('return'))
  // Main's form has no passkey, no other device and no ignored-code notice: read as it was.
  const legacyVisit = legacy ? { ios: false } : visit
  const [stage, setStage] = useState<Stage>({ kind: 'form' })
  const [email, setEmail] = useState(lockedEmail ?? '')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  // Held only until the key is open (and a password copy stored after the words), then blanked.
  const pendingPassword = useRef('')
  const twoStepStarted = useRef(0)

  // Left while signing in: a key that opens after that is freed at once.
  const left = useRef(false)

  useEffect(() => {
    left.current = false
    return () => {
      left.current = true
      pendingPassword.current = ''
    }
  }, [])

  const phrase = legacy ? null : clientPhrase(visit.clientId)
  const subtitle = lockedEmail
    ? 'Enter your password to open your key on this page.'
    : target
      ? `Sign in to your Beebeeb account to continue to ${target.label}.`
      : legacy
        ? 'The sign-in Drive and Station share. Manage your two-factor authentication and sessions here.'
        : phrase
          ? `Sign in to your Beebeeb account to continue to ${phrase}.`
          : 'Use your beebeeb.io account.'

  async function finished() {
    pendingPassword.current = ''
    setPassword('')
    let problem = ''
    try {
      if ((await onDone()) === null) problem = NOT_STUCK
    } catch {
      problem = needKey ? ONCE_MORE : NOT_LOADED
    }
    if (!problem) return
    dropAccountKey()
    setStage({ kind: 'form' })
    setError(problem)
    onIdle?.()
  }

  /** The cookie is set. With needKey, open the key now; the words or a device when the copy will not. */
  async function afterCookie(pw: string) {
    if (legacy) {
      // Main's finishSignIn: load the account again and say so when the session did not stick.
      pendingPassword.current = ''
      setPassword('')
      setStage({ kind: 'form' })
      let u: unknown
      try {
        u = await legacyRefresh?.()
      } catch {
        // The password (and code) were right and the API set the cookie; only GET /auth/me failed.
        setError(NOT_LOADED)
        onIdle?.()
        return
      }
      if (!u) {
        setError(NOT_STUCK)
        onIdle?.()
        return
      }
      await finished()
      return
    }
    let accountId: string
    try {
      accountId = (await getMe()).user_id
    } catch (err) {
      setStage({ kind: 'form' })
      setError(err instanceof ApiError && err.status === 401 ? NOT_STUCK : needKey ? ONCE_MORE : NOT_LOADED)
      onIdle?.()
      return
    }
    if (!needKey) return finished()
    try {
      await openAccountKey({ password: pw, accountId })
      if (left.current) return dropAccountKey()
      return await finished()
    } catch (err) {
      // No answer about the copy: the password may well be enough, so ask it once more instead of the words.
      if (err instanceof ApiError && (err.status === 0 || err.status === 429 || err.status >= 500)) {
        pendingPassword.current = ''
        setPassword('')
        setStage({ kind: 'form' })
        setError(ONCE_MORE)
        onIdle?.()
        return
      }
      if (err instanceof AccountKeyError || err instanceof ApiError) {
        pendingPassword.current = pw
        setPassword('')
        // These answers come after the server told about the copy; it answers 404 when it keeps none for this account.
        const keepsCopy = err instanceof AccountKeyError && ['no_copy', 'copy_not_fresh', 'wrong_password'].includes(err.code)
        setStage({ kind: 'key', accountId, keepsCopy })
        return
      }
      throw err
    }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault()
    setError('')
    setBusy(true)
    onActive?.()
    try {
      const start = await wasmLoginStart(password)
      const server = await opaqueLoginStart(email, toBase64(start.message))
      const serverMsg = Uint8Array.from(atob(server.server_message), (c) => c.charCodeAt(0))
      let finish
      try {
        finish = await wasmLoginFinish(start.state, password, serverMsg, server.ksf_version)
      } catch {
        // A wrong password fails here, on this device, before anything else is sent.
        throw new ApiError('wrong password', 401)
      }
      // The keys this handshake produced are Drive's business, not ours.
      zeroize(finish.exportKey)
      zeroize(finish.sessionKey)
      const result = await opaqueLoginFinish(email, toBase64(finish.message), server.server_state)
      pendingPassword.current = password
      if (result.requires_2fa && result.partialToken) {
        twoStepStarted.current = Date.now()
        setStage({ kind: 'twostep', token: result.partialToken })
        return
      }
      await afterCookie(password)
    } catch (err) {
      setError(signInError(err))
      onIdle?.()
    } finally {
      setBusy(false)
    }
  }

  async function handleTwoStep(code: string) {
    if (stage.kind !== 'twostep') return
    try {
      await verifyTwoStep(stage.token, code)
    } catch (err) {
      // second_factor_expired: this sign-in is over or already used (an answer that was lost), so no code can work any more.
      const spent = err instanceof ApiError && (err.status === 429 || err.code === 'second_factor_expired')
      if (spent || Date.now() - twoStepStarted.current > TWO_STEP_WINDOW_MS) {
        pendingPassword.current = ''
        setStage({ kind: 'form' })
        setPassword('')
        setError('That took too long or too many tries. Enter your password again.')
        onIdle?.()
        return
      }
      // No connection or a fault on the server says nothing about the code.
      if (err instanceof ApiError && err.status !== 401) throw new Error(signInError(err))
      throw new Error('That code did not work. Check your authenticator app and try again.')
    }
    await afterCookie(pendingPassword.current)
  }

  async function handlePasskey() {
    setError('')
    if (!email.trim()) {
      setError('Enter your e-mail first, then use your passkey.')
      return
    }
    setBusy(true)
    onActive?.()
    try {
      const res = await signInWithPasskey(email.trim())
      // A plain sign-in needs no key: free it at once, as after another device.
      if (!needKey || left.current) dropAccountKey()
      if (left.current) return
      if (!needKey || res.key) return await finished()
      setStage({ kind: 'key', accountId: res.userId, keepsCopy: false })
    } catch (err) {
      onIdle?.()
      if (err instanceof PasskeyCancelledError) return setError(PASSKEY_LOGIN_NEUTRAL)
      setError(err instanceof ApiError && err.status !== 401 ? signInError(err) : 'That passkey did not work. Try another way to sign in.')
    } finally {
      setBusy(false)
    }
  }

  if (stage.kind === 'twostep') {
    return (
      <AuthShell
        title="Two-factor authentication"
        subtitle="Your account has two-factor authentication turned on."
      >
        <TwoFactorPrompt
          onVerify={handleTwoStep}
          onCancel={() => {
            pendingPassword.current = ''
            setStage({ kind: 'form' })
            setPassword('')
            setError('')
            onIdle?.()
          }}
        />
      </AuthShell>
    )
  }
  if (stage.kind === 'key') {
    return (
      <KeyStep
        password={pendingPassword.current || undefined}
        keepsCopy={stage.keepsCopy}
        accountId={stage.accountId}
        onKey={() => void finished()}
        onAnotherDevice={() => setStage({ kind: 'device', back: stage })}
      />
    )
  }
  if (stage.kind === 'device') {
    return (
      <AnotherDevice
        backLabel={stage.back.kind === 'key' ? 'Use my master key instead' : 'Use email and password instead'}
        onBack={() => setStage(stage.back)}
        onSignedIn={(who) => {
          // At the key step a password or a passkey already said which account this is: only that one may answer.
          const asked = stage.back.kind === 'key' ? stage.back.accountId : null
          if (
            (lockedEmail && who.email.toLowerCase() !== lockedEmail.toLowerCase()) ||
            (asked && who.accountId.toLowerCase() !== asked.toLowerCase())
          ) {
            // Another account answered: its session and its key do not belong on this page.
            pendingPassword.current = ''
            setStage({ kind: 'form' })
            setPassword('')
            setError(`That device is signed in with another account. Sign in with ${lockedEmail ?? email.trim()}.`)
            setBusy(true)
            void endThisSession().catch(() => setError('Could not sign that account out. Reload the page and sign out.')).finally(() => setBusy(false))
            return
          }
          // The key is only wanted to approve something; a plain sign-in frees it at once.
          if (!needKey) dropAccountKey()
          void finished()
        }}
      />
    )
  }

  return (
    <AuthShell title={lockedEmail ? 'Confirm it is you' : 'Sign in to your account'} subtitle={subtitle}>
      <SignedOutInactiveNotice deviceRevokedCopy={DEVICE_REVOKED_ACCOUNT_NOTICE} />
      {!legacy && visit.ignoredCode && <Notice tone="amber" icon="info" className="mb-4">{IGNORED_CODE_NOTICE}</Notice>}
      <form onSubmit={handleSubmit}>
        <BBInput
          id="sign-in-email"
          label="Email"
          type="email"
          placeholder="you@example.com"
          value={email}
          onChange={(e) => setEmail(e.currentTarget.value)}
          icon="mail"
          className="mb-3.5"
          autoComplete="username"
          autoFocus={legacy ? true : !lockedEmail}
          readOnly={lockedEmail !== undefined}
          required
        />
        <div className="mb-1.5">
          <div className="flex items-baseline mb-1.5">
            <label htmlFor="sign-in-password" className="text-xs font-medium text-ink-2">Password</label>
            <a
              href={`${DRIVE_URL}/forgot-password`}
              className={`ml-auto ${legacy ? 'text-[11px]' : 'text-[12px]'} text-amber-deep hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-deep rounded`}
            >
              Forgot?
            </a>
          </div>
          <BBInput
            id="sign-in-password"
            type={showPassword ? 'text' : 'password'}
            placeholder="Your password"
            value={password}
            onChange={(e) => setPassword(e.currentTarget.value)}
            autoComplete="current-password"
            autoFocus={lockedEmail !== undefined}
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
        {error && (legacy ? (
          <div role="alert" className="flex items-start gap-2 mt-3 mb-3 px-3 py-2.5 rounded-md bg-red/5 border border-red/15">
            <Icon name="shield" size={14} className="text-red-text shrink-0 mt-px" />
            <p className="text-xs text-red-text leading-relaxed">{error}</p>
          </div>
        ) : (
          <Notice tone="red" icon="shield" className="mt-3">{error}</Notice>
        ))}
        <BBButton type="submit" variant="amber" size="lg" className={`w-full ${legacy ? 'mt-3' : 'mt-4'}`} disabled={busy}>
          {busy ? (
            <span className="flex items-center gap-2">
              <span className="inline-block w-3.5 h-3.5 border-2 border-on-amber/20 border-t-on-amber rounded-full animate-spin" />
              {lockedEmail ? 'One moment...' : 'Signing in...'}
            </span>
          ) : lockedEmail ? (
            'Continue'
          ) : (
            'Sign in'
          )}
        </BBButton>
        {!legacy && (
          <>
            <BBButton type="button" size="lg" className="w-full mt-2" onClick={() => void handlePasskey()} disabled={busy}>
              <Icon name="key" size={16} className="mr-2" />
              Use a passkey
            </BBButton>
            <BBButton type="button" size="lg" className="w-full mt-2" onClick={() => setStage({ kind: 'device', back: stage })} disabled={busy}>
              <Icon name="scan" size={16} className="mr-2" />
              Sign in with another device
            </BBButton>
          </>
        )}
        {legacy && (
          <p className="text-[11px] text-ink-3 leading-relaxed mt-4">
            This page never sees your files or your master key. To open your files, sign in to Drive.
          </p>
        )}
        {(legacy || (!legacyVisit.ios && !lockedEmail)) && (
          <p className={`text-ink-3 text-center mt-5 ${legacy ? 'text-xs' : 'text-[13px]'}`}>
            New to Beebeeb?{' '}
            <a href={`${DRIVE_URL}/signup`} className="text-amber-deep font-medium hover:underline">
              Create an account
            </a>
          </p>
        )}
      </form>
    </AuthShell>
  )
}
