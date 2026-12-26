// /sign-in: e-mail and password (OPAQUE), then the two-step code, then GET /auth/me and stop.
// No vault, no recovery phrase and no key upgrade here: those happen in Drive. The OPAQUE
// export and session keys are wiped as soon as the handshake is done, and the session_token in
// the answers is never read: the API's cookie is the session.
import { type FormEvent, useEffect, useRef, useState } from 'react'
import { Navigate, useNavigate, useSearchParams } from 'react-router-dom'
import { ApiError, BBButton, BBInput, Icon } from '@beebeeb/shared'
import { AuthShellFrame as AuthShell } from '../../components/auth-shell-frame'
import { SignedOutInactiveNotice } from '../../components/account-inactive'
import { TwoFactorPrompt } from '../../components/two-factor-prompt'
import { opaqueLoginStart as wasmLoginStart, opaqueLoginFinish as wasmLoginFinish, toBase64, zeroize } from '../../lib/crypto'
import { DEVICE_REVOKED_ACCOUNT_NOTICE } from '../../lib/device-revoked'
import { opaqueLoginFinish, opaqueLoginStart, verifyTwoStep } from '../api'
import { readReturn, type ReturnTarget } from '../return'
import { useSession } from '../session'
import { DRIVE_URL } from '../shell'

/** Two-step challenges last a few minutes and allow a few tries; then the password step again. */
const TWO_STEP_WINDOW_MS = 5 * 60 * 1000

function signInError(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.code === 'account_deleted') return 'This account has been deleted.'
    if (err.code === 'account_suspended') return 'This account is suspended. Contact support to find out why.'
    if (err.code === 'opaque_ksf_outdated') {
      return 'Your account needs a one-time upgrade. Sign in to Drive once, then come back here.'
    }
    if (err.status === 429) return 'Too many attempts. Wait a minute and try again.'
    if (err.status === 0) return err.message
    if (err.status === 401) return 'That email and password do not match. Check them and try again.'
  }
  return 'Could not sign in right now. Try again in a moment.'
}

export function SignIn() {
  const { user, loading, refresh } = useSession()
  const navigate = useNavigate()
  const [params] = useSearchParams()
  const target = readReturn(params.get('return'))

  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [error, setError] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [partialToken, setPartialToken] = useState<string | null>(null)
  const twoStepStarted = useRef(0)
  const [done, setDone] = useState(false)

  // Signed in already (here or in Drive): no form.
  if (!loading && user && !partialToken) {
    if (target) return <ReturnScreen target={target} />
    if (!done) return <Navigate to="/" replace />
  }

  async function finishSignIn() {
    setPassword('')
    setPartialToken(null)
    let u
    try {
      u = await refresh()
    } catch {
      // The password (and code) were right and the API set the cookie; only GET /auth/me failed.
      setError('You are signed in, but we could not load your account. Reload the page.')
      return
    }
    if (!u) {
      setError('You were signed in, but the session did not stick. Allow cookies for api.beebeeb.io and try again.')
      return
    }
    setDone(true)
    if (!target) navigate('/', { replace: true })
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault()
    setError('')
    setSubmitting(true)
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
      if (result.requires_2fa && result.partialToken) {
        twoStepStarted.current = Date.now()
        setPartialToken(result.partialToken)
        return
      }
      await finishSignIn()
    } catch (err) {
      setError(signInError(err))
    } finally {
      setSubmitting(false)
    }
  }

  async function handleTwoStep(code: string) {
    if (!partialToken) return
    try {
      await verifyTwoStep(partialToken, code)
    } catch (err) {
      if (Date.now() - twoStepStarted.current > TWO_STEP_WINDOW_MS || (err instanceof ApiError && err.status === 429)) {
        setPartialToken(null)
        setPassword('')
        setError('That took too long or too many tries. Enter your password again.')
        return
      }
      throw new Error('That code did not work. Check your authenticator app and try again.')
    }
    await finishSignIn()
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center min-h-screen bg-paper">
        <div className="h-6 w-6 animate-spin rounded-full border-2 border-line border-t-amber" />
      </div>
    )
  }

  if (partialToken) {
    return (
      <AuthShell
        title="Two-factor authentication"
        subtitle="Your account has two-factor authentication turned on."
      >
        <TwoFactorPrompt
          onVerify={handleTwoStep}
          onCancel={() => {
            setPartialToken(null)
            setPassword('')
            setError('')
          }}
        />
      </AuthShell>
    )
  }

  return (
    <AuthShell
      title="Sign in to your account"
      subtitle={
        target
          ? `Sign in to your Beebeeb account to continue to ${target.label}.`
          : 'The sign-in Drive and Station share. Manage your two-factor authentication and sessions here.'
      }
    >
      <SignedOutInactiveNotice deviceRevokedCopy={DEVICE_REVOKED_ACCOUNT_NOTICE} />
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
          autoFocus
          required
        />
        <div className="mb-1.5">
          <div className="flex items-baseline mb-1.5">
            <label htmlFor="sign-in-password" className="text-xs font-medium text-ink-2">Password</label>
            <a
              href={`${DRIVE_URL}/forgot-password`}
              className="ml-auto text-[11px] text-amber-deep hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-deep rounded"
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

        {error && (
          <div role="alert" className="flex items-start gap-2 mt-3 mb-3 px-3 py-2.5 rounded-md bg-red/5 border border-red/15">
            <Icon name="shield" size={14} className="text-red-text shrink-0 mt-px" />
            <p className="text-xs text-red-text leading-relaxed">{error}</p>
          </div>
        )}

        <BBButton type="submit" variant="amber" size="lg" className="w-full mt-3" disabled={submitting}>
          {submitting ? (
            <span className="flex items-center gap-2">
              <span className="inline-block w-3.5 h-3.5 border-2 border-on-amber/20 border-t-on-amber rounded-full animate-spin" />
              Signing in...
            </span>
          ) : (
            'Sign in'
          )}
        </BBButton>

        <p className="text-[11px] text-ink-3 leading-relaxed mt-4">
          This page never sees your files or your master key. To open your files, sign in to Drive.
        </p>

        <p className="text-xs text-ink-3 text-center mt-5">
          New to Beebeeb?{' '}
          <a href={`${DRIVE_URL}/signup`} className="text-amber-deep font-medium hover:underline">
            Create an account
          </a>
        </p>
      </form>
    </AuthShell>
  )
}

/** After sign-in with ?return=: send the person back to the app that sent them. */
function ReturnScreen({ target }: { target: ReturnTarget }) {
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

  return (
    <AuthShell
      title="You're signed in"
      subtitle={
        isStation
          ? 'Go back to your Station tab. It picks up the sign-in on its own.'
          : `Taking you to ${target.label}...`
      }
    >
      <div className="flex items-start gap-2.5 mb-5 px-3.5 py-3 rounded-md bg-green/5 border border-green/15">
        <Icon name="check" size={14} className="text-green-text shrink-0 mt-px" />
        <p className="text-xs text-ink-2 leading-relaxed">
          {isStation
            ? 'If this tab stays open, you can close it, or open Station here.'
            : `If nothing happens, open ${target.label} with the button below.`}
        </p>
      </div>
      <a href={target.url} className="block">
        <BBButton type="button" variant="amber" size="lg" className="w-full">
          Open {target.label}
        </BBButton>
      </a>
      <a href="/" className="block w-full mt-4 text-center text-xs text-ink-3 hover:text-ink-2 transition-colors">
        Go to your account instead
      </a>
    </AuthShell>
  )
}
