// Sign in on account.beebeeb.io (AS-01 to AS-03): password (OPAQUE) and the two-step code, a passkey,
// or another device. The API's cookie is the session; the session_token in any answer is never read.
// When the caller needs the key (to approve a sign-in), it is opened here from the password copy,
// the passkey, another device or the 12 words (key.ts), and held in memory for 10 minutes at most.
// With the server's switch off, this page is the password and two-step form of main and nothing else.
import { type FormEvent, useEffect, useRef, useState } from 'react'
import { Navigate, useNavigate, useSearchParams } from 'react-router-dom'
import { ApiError, BBButton, BBInput, Icon } from '@beebeeb/shared'
import { AuthShellFrame as AuthShell } from '../../components/auth-shell-frame'
import { TwoFactorPrompt } from '../../components/two-factor-prompt'
import { opaqueLoginStart as wasmLoginStart, opaqueLoginFinish as wasmLoginFinish, toBase64, zeroize } from '../../lib/crypto'
import { getMe, opaqueLoginFinish, opaqueLoginStart, verifyTwoStep } from '../api'
import { AccountKeyError, dropAccountKey, openAccountKey } from '../key'
import { PasskeyCancelledError, signInWithPasskey } from '../passkey'
import { IGNORED_CODE_NOTICE, clientPhrase, readReturn, useVisit, withClient, type ReturnTarget } from '../return'
import { useSession } from '../session'
import { DRIVE_URL, useSignInSwitch } from '../shell'
import { AnotherDevice } from './another-device'
import { Notice } from './card'
import { KeyStep } from './key-step'

/** Two-step challenges last a few minutes and allow a few tries; then the password step again. */
const TWO_STEP_WINDOW_MS = 5 * 60 * 1000

function signInError(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.code === 'account_deleted') return 'This account has been deleted.'
    if (err.code === 'account_suspended') return 'This account is suspended. Contact support to find out why.'
    if (err.code === 'opaque_ksf_outdated') return 'Your account needs a one-time upgrade. Sign in to Drive once, then come back here.'
    if (err.status === 429) return 'Too many attempts. Wait a minute and try again.'
    if (err.status === 0) return err.message
    if (err.status === 401) return 'That e-mail and password do not match. Check them and try again.'
  }
  return 'Could not sign in right now. Try again in a moment.'
}

type Stage = { kind: 'form' } | { kind: 'twostep'; token: string } | { kind: 'key'; accountId: string } | { kind: 'device'; back: Stage }

export interface SignInFlowProps {
  /** Open the account key too (to approve a sign-in), not only the session. */
  needKey: boolean
  /** A person already signed in without a key here: the e-mail is fixed, only the proof is asked. */
  lockedEmail?: string
  /** Called once the person is signed in (and, with needKey, the key is open). */
  onDone: () => void
  /** Called when the first attempt starts, so a page does not redirect on a focus refresh mid-flow. */
  onActive?: () => void
  /** The server's switch is off: the password and two-step form of main, with no passkey or other device. */
  legacy?: boolean
  /** Main's finishSignIn: load the session again after the cookie is set. */
  legacyRefresh?: () => Promise<unknown>
}

/** The sign-in card and everything behind its buttons. */
export function SignInFlow({ needKey, lockedEmail, onDone, onActive, legacy = false, legacyRefresh }: SignInFlowProps) {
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

  useEffect(() => () => { pendingPassword.current = '' }, [])

  const phrase = legacy ? null : clientPhrase(visit.clientId)
  const subtitle = lockedEmail
    ? 'Enter your password to open your key on this page.'
    : target
      ? `Sign in to your Beebeeb account to continue to ${target.label}.`
      : legacy
        ? 'The sign-in Drive and Station share. Manage your two-step and sessions here.'
        : phrase
          ? `Sign in to your Beebeeb account to continue to ${phrase}.`
          : 'Use your beebeeb.io account.'

  function finished() {
    pendingPassword.current = ''
    setPassword('')
    onDone()
  }

  /** The cookie is set. With needKey, open the key now; the words or a device when the copy will not. */
  async function afterCookie(pw: string) {
    if (legacy) {
      // Main's finishSignIn: load the account again and say so when the session did not stick.
      pendingPassword.current = ''
      setPassword('')
      let u: unknown
      try {
        u = await legacyRefresh?.()
      } catch {
        // The password (and code) were right and the API set the cookie; only GET /auth/me failed.
        setError('You are signed in, but we could not load your account. Reload the page.')
        return
      }
      if (!u) {
        setError('You were signed in, but the session did not stick. Allow cookies for api.beebeeb.io and try again.')
        return
      }
      finished()
      return
    }
    let accountId: string
    try {
      accountId = (await getMe()).user_id
    } catch {
      setError('You are signed in, but we could not load your account. Reload the page.')
      return
    }
    if (!needKey) return finished()
    try {
      await openAccountKey({ password: pw, accountId })
      return finished()
    } catch (err) {
      if (err instanceof AccountKeyError || err instanceof ApiError) {
        pendingPassword.current = pw
        setPassword('')
        setStage({ kind: 'key', accountId })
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
    } finally {
      setBusy(false)
    }
  }

  async function handleTwoStep(code: string) {
    if (stage.kind !== 'twostep') return
    try {
      await verifyTwoStep(stage.token, code)
    } catch (err) {
      if (Date.now() - twoStepStarted.current > TWO_STEP_WINDOW_MS || (err instanceof ApiError && err.status === 429)) {
        pendingPassword.current = ''
        setStage({ kind: 'form' })
        setPassword('')
        setError('That took too long or too many tries. Enter your password again.')
        return
      }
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
      if (!needKey || res.key) return finished()
      setStage({ kind: 'key', accountId: res.userId })
    } catch (err) {
      if (err instanceof PasskeyCancelledError) return
      setError(err instanceof ApiError && err.status !== 401 ? signInError(err) : 'That passkey did not work. Try another way to sign in.')
    } finally {
      setBusy(false)
    }
  }

  if (stage.kind === 'twostep') {
    return (
      <AuthShell title="Two-step sign-in" subtitle="Your account has two-step sign-in turned on.">
        <TwoFactorPrompt
          onVerify={handleTwoStep}
          onCancel={() => {
            pendingPassword.current = ''
            setStage({ kind: 'form' })
            setPassword('')
            setError('')
          }}
        />
      </AuthShell>
    )
  }
  if (stage.kind === 'key') {
    return (
      <KeyStep
        password={pendingPassword.current || undefined}
        accountId={stage.accountId}
        onKey={finished}
        onAnotherDevice={() => setStage({ kind: 'device', back: stage })}
        onLost={() => window.location.assign(`${DRIVE_URL}/settings/support`)}
      />
    )
  }
  if (stage.kind === 'device') {
    return (
      <AnotherDevice
        backLabel={stage.back.kind === 'key' ? 'Use my master key instead' : 'Use email and password instead'}
        onBack={() => setStage(stage.back)}
        onSignedIn={() => {
          // The key is only wanted to approve something; a plain sign-in frees it at once.
          if (!needKey) dropAccountKey()
          finished()
        }}
      />
    )
  }

  return (
    <AuthShell title={lockedEmail ? 'Confirm it is you' : 'Sign in to your account'} subtitle={subtitle}>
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
            <Icon name="shield" size={14} className="text-red shrink-0 mt-px" />
            <p className="text-xs text-red leading-relaxed">{error}</p>
          </div>
        ) : (
          <Notice tone="red" icon="shield" className="mt-3">{error}</Notice>
        ))}
        <BBButton type="submit" variant="amber" size="lg" className={`w-full ${legacy ? 'mt-3' : 'mt-4'}`} disabled={busy}>
          {busy ? (
            <span className="flex items-center gap-2">
              <span className="inline-block w-3.5 h-3.5 border-2 border-ink/20 border-t-ink rounded-full animate-spin" />
              Signing in...
            </span>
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

/** /sign-in: the card, then wherever the person was going (?return=) or their account.
 *  With the server's switch off (or while it is checked) it is main's page: password and two-step only. */
export function SignIn() {
  const legacy = useSignInSwitch() !== 'on'
  const { user, loading, refresh } = useSession()
  const navigate = useNavigate()
  const [params] = useSearchParams()
  const target = readReturn(params.get('return'))
  const [active, setActive] = useState(false)
  const [done, setDone] = useState(false)

  if (loading) {
    return (
      <div className="flex items-center justify-center min-h-screen bg-paper">
        <div className="h-6 w-6 animate-spin rounded-full border-2 border-line border-t-amber" />
      </div>
    )
  }
  // Signed in already (here or in Drive): no form.
  if (user && !active) {
    if (target) return <ReturnScreen target={target} legacy={legacy} />
    return <Navigate to="/" replace />
  }
  if (user && done && target) return <ReturnScreen target={target} legacy={legacy} />

  return (
    <SignInFlow
      legacy={legacy}
      legacyRefresh={refresh}
      needKey={false}
      onActive={() => setActive(true)}
      onDone={() => {
        setDone(true)
        if (legacy) {
          if (!target) navigate('/', { replace: true })
          return
        }
        void refresh()
          .then((u) => {
            if (u && !target) navigate('/', { replace: true })
          })
          .catch(() => setActive(false))
      }}
    />
  )
}

/** After sign-in with ?return=: send the person back to the app that sent them. */
function ReturnScreen({ target, legacy }: { target: ReturnTarget; legacy: boolean }) {
  const isStation = target.name === 'station'

  useEffect(() => {
    if (isStation) {
      // The Station page opened this tab and refreshes when it gets focus again. A browser
      // only lets a script close a tab a script opened; otherwise the screen below stays.
      const t = window.setTimeout(() => window.close(), 1200)
      return () => window.clearTimeout(t)
    }
    window.location.replace(target.url)
  }, [isStation, target.url])

  const text = isStation
    ? 'If this tab stays open, you can close it, or open Station here.'
    : `If nothing happens, open ${target.label} with the button below.`

  return (
    <AuthShell
      title="You're signed in"
      subtitle={isStation ? 'Go back to your Station tab. It picks up the sign-in on its own.' : `Taking you to ${target.label}...`}
    >
      {legacy ? (
        <div className="flex items-start gap-2.5 mb-5 px-3.5 py-3 rounded-md bg-green/5 border border-green/15">
          <Icon name="check" size={14} className="text-green shrink-0 mt-px" />
          <p className="text-xs text-ink-2 leading-relaxed">{text}</p>
        </div>
      ) : (
        <div data-testid="signin-done" className="mb-5"><Notice tone="green" icon="check">{text}</Notice></div>
      )}
      <a href={target.url} className="block">
        <BBButton type="button" variant="amber" size="lg" className="w-full">Open {target.label}</BBButton>
      </a>
      <a href={legacy ? '/' : withClient('/')} className="block w-full mt-4 text-center text-xs text-ink-3 hover:text-ink-2 transition-colors">
        Go to your account instead
      </a>
    </AuthShell>
  )
}
