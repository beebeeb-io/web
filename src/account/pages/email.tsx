// /email: change the email address of the signed-in account. Core's AccountFlow starts the change
// (its password step-up happens inside) and verifies the 8-digit code sent to the new address.
// The key comes from this page's own sign-in flow and stays an opaque handle in key.ts; it is
// freed on leaving, hiding and signing out.
import { type Dispatch, type FormEvent, type SetStateAction, useState } from 'react'
import { Link } from 'react-router-dom'
import { BBButton, BBInput, type AuthUser } from '@beebeeb/shared'
import { useToast } from '../../components/toast'
import {
  AccountFlowError,
  AccountKeyError,
  changeEmailWithFlow,
  heldAccountKey,
  verifyEmailWithFlow,
} from '../key'
import { useSession } from '../session'
import { AccountShell, PageHeader, Row } from '../shell'
import { Notice, TextAction } from './card'
import { useFreeKeyOnLeave } from '../use-free-key-on-leave'
import { SignInGate } from './gate'
import { SignInFlow } from './sign-in'

function emailError(err: unknown): string {
  const code = err instanceof AccountFlowError || err instanceof AccountKeyError ? err.code : ''
  switch (code) {
    case 'invalid_email':
      return 'That is not a valid email address.'
    case 'email_in_use':
      return 'This email is already in use.'
    case 'no_email_change':
      return 'That is already your email address.'
    case 'wrong_password':
      return 'Your password is incorrect.'
    case 'invalid_code':
      return 'That code did not work, or it has expired. Check it, or choose Use a different address to get a new one.'
    case 'second_factor_required':
      return 'Enter the code from your authenticator app and try again.'
    case 'confirmation_required':
      return 'Confirm it is you and try again.'
    case 'rate_limited':
      return 'Too many attempts. Wait a minute and try again.'
    case 'password_locked':
      return 'Too many tries. Wait a while and try again.'
    case 'unauthorized':
      return 'Your session ended. Sign in again to change your email.'
    case 'network':
      return 'Could not reach Beebeeb. Check your connection and try again.'
    case 'no_key':
    case 'expired':
      return 'Your key is no longer open. Enter your password to open it again.'
    default:
      return 'Could not change your email right now. Try again in a moment.'
  }
}

export function Email() {
  return <SignInGate>{(user) => <EmailFor user={user} />}</SignInGate>
}

function EmailFor({ user }: { user: AuthUser }) {
  useFreeKeyOnLeave()
  const [step, setStep] = useState<'form' | 'verify' | 'done'>('form')
  const [pendingEmail, setPendingEmail] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [, setKeyTick] = useState(0)
  if (step === 'form' && !heldAccountKey() && !busy && !error) {
    return <SignInFlow needKey lockedEmail={user.email} onDone={() => setKeyTick((n) => n + 1)} />
  }
  return <EmailPage user={user} step={step} setStep={setStep} pendingEmail={pendingEmail} setPendingEmail={setPendingEmail} busy={busy} setBusy={setBusy} error={error} setError={setError} onKeyLost={() => setKeyTick((n) => n + 1)} />
}

function EmailPage({
  user,
  onKeyLost,
  step,
  setStep,
  pendingEmail,
  setPendingEmail,
  busy,
  setBusy,
  error,
  setError,
}: {
  user: AuthUser
  onKeyLost: () => void
  step: 'form' | 'verify' | 'done'
  setStep: Dispatch<SetStateAction<'form' | 'verify' | 'done'>>
  pendingEmail: string
  setPendingEmail: Dispatch<SetStateAction<string>>
  busy: boolean
  setBusy: Dispatch<SetStateAction<boolean>>
  error: string
  setError: Dispatch<SetStateAction<string>>
}) {
  const { refresh } = useSession()
  const { showToast } = useToast()
  const [newEmail, setNewEmail] = useState('')
  const [password, setPassword] = useState('')
  const [code, setCode] = useState('')

  async function handleChange(e: FormEvent) {
    e.preventDefault()
    if (busy || !newEmail.trim() || !password) return
    setError('')
    setBusy(true)
    try {
      const result = await changeEmailWithFlow(newEmail.trim(), password)
      setPassword('')
      setPendingEmail(result.email ?? newEmail.trim())
      if (result.needsCode) {
        setCode('')
        setStep('verify')
      } else {
        setStep('done')
        void refresh().catch(() => {})
        showToast({ icon: 'check', title: 'Email changed' })
      }
    } catch (err) {
      if (err instanceof AccountKeyError && (err.code === 'no_key' || err.code === 'expired')) {
        onKeyLost()
        return
      }
      setError(emailError(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleVerify(e: FormEvent) {
    e.preventDefault()
    if (busy || code.length !== 8) return
    setError('')
    setBusy(true)
    try {
      await verifyEmailWithFlow(code)
      setCode('')
      setStep('done')
      void refresh().catch(() => {})
      showToast({ icon: 'check', title: 'Email changed' })
    } catch (err) {
      setError(emailError(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <AccountShell>
      <PageHeader title="Email" subtitle="The email address you sign in with and where account mail goes." />
      <Row
        label="Email"
        hint={`You are signed in as ${user.email}. Changing it sends a code to the new address before the change is complete. It also signs out your other devices.`}
      >
        {step === 'done' ? (
          <div className="flex flex-col gap-3 max-w-[420px]">
            <Notice tone="green" icon="check">
              Your email address is now {pendingEmail || newEmail}. Your other devices are signed out.
            </Notice>
            <div className="flex flex-wrap gap-2">
              <BBButton
                size="sm"
                variant="amber"
                onClick={() => {
                  setError('')
                  setNewEmail('')
                  setPendingEmail('')
                  setStep('form')
                }}
              >
                Change it again
              </BBButton>
              <Link to="/security" className="inline-flex">
                <BBButton size="sm" variant="ghost" type="button">
                  Back to Security
                </BBButton>
              </Link>
            </div>
          </div>
        ) : step === 'verify' ? (
          <form onSubmit={handleVerify} className="flex flex-col gap-3 max-w-[420px]">
            <Notice tone="neutral" icon="mail">
              Check your inbox. Enter the 8-digit code we sent to {pendingEmail || newEmail} to finish the change.
            </Notice>
            <BBInput
              label="8-digit code"
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 8))}
              placeholder="12345678"
              inputMode="numeric"
              autoComplete="one-time-code"
              aria-label="8-digit code"
              maxLength={8}
              autoFocus
              required
            />
            {error && (
              <Notice tone="red" icon="shield">
                {error}
              </Notice>
            )}
            <div className="flex items-center gap-2">
              <BBButton type="submit" size="sm" variant="amber" disabled={code.length !== 8 || busy}>
                {busy ? 'Checking...' : 'Verify code'}
              </BBButton>
            </div>
            <TextAction
              onClick={() => {
                setError('')
                setCode('')
                setStep('form')
              }}
            >
              Use a different address
            </TextAction>
          </form>
        ) : (
          <form onSubmit={handleChange} className="flex flex-col gap-3 max-w-[420px]">
            <BBInput
              label="New email"
              type="email"
              value={newEmail}
              onChange={(e) => setNewEmail(e.currentTarget.value)}
              placeholder="you@example.com"
              autoComplete="email"
              icon="mail"
              required
            />
            <BBInput
              label="Current password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.currentTarget.value)}
              autoComplete="current-password"
              required
            />
            {error && (
              <Notice tone="red" icon="shield">
                {error}
              </Notice>
            )}
            <div className="flex items-center gap-2">
              <BBButton type="submit" size="sm" variant="amber" disabled={busy || !newEmail.trim() || !password}>
                {busy ? 'Changing...' : 'Change email'}
              </BBButton>
            </div>
          </form>
        )}
      </Row>
    </AccountShell>
  )
}
