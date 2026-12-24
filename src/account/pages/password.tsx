// /password: change the password of the signed-in account. Core's AccountFlow does the two
// step-ups, OPAQUE registration, the policy and the breach gate; this page only shows the fields
// and the result. The key comes from this page's own sign-in flow and stays an opaque handle in
// key.ts; it is freed on leaving, hiding and signing out. After the change the password copy is
// stored again for this browser.
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Link } from 'react-router-dom'
import { BBButton, BBInput, type AuthUser } from '@beebeeb/shared'
import { useToast } from '../../components/toast'
import {
  AccountFlowError,
  AccountKeyError,
  changePasswordWithFlow,
  dropAccountKey,
  heldAccountKey,
  type ChangePasswordResult,
} from '../key'
import { useSession } from '../session'
import { AccountShell, PageHeader, Row } from '../shell'
import { Notice } from './card'
import { SignInGate } from './gate'
import { SignInFlow } from './sign-in'

function passwordError(err: unknown): string {
  const code = err instanceof AccountFlowError || err instanceof AccountKeyError ? err.code : ''
  switch (code) {
    case 'wrong_password':
      return 'Your current password is incorrect.'
    case 'weak_password':
      return 'Choose a stronger new password.'
    case 'same_password':
      return 'Choose a password that differs from your current one.'
    case 'password_breached':
      return 'This password has appeared in known data breaches. Choose a different one.'
    case 'breach_check_missing':
    case 'breach_check_blocked':
      return 'We could not check your new password against known data breaches. Try again.'
    case 'policy_unavailable':
      return 'We could not load the password rules. Try again in a moment.'
    case 'rate_limited':
      return 'Too many attempts. Wait a minute and try again.'
    case 'password_locked':
      return 'Too many tries. Wait a while and try again.'
    case 'unauthorized':
      return 'Your session ended. Sign in again to change your password.'
    case 'network':
      return 'Could not reach Beebeeb. Check your connection and try again.'
    case 'no_key':
    case 'expired':
      return 'Your key is no longer open. Enter your password to open it again.'
    default:
      return 'Could not change your password right now. Try again in a moment.'
  }
}

function useFreeKeyOnLeave() {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    if (timer.current !== null) {
      clearTimeout(timer.current)
      timer.current = null
    }
    return () => {
      // StrictMode runs setup-cleanup-setup in development: only a real unmount frees the key.
      timer.current = setTimeout(() => {
        timer.current = null
        dropAccountKey()
      }, 0)
    }
  }, [])
}

export function Password() {
  return <SignInGate>{(user) => <PasswordFor user={user} />}</SignInGate>
}

function PasswordFor({ user }: { user: AuthUser }) {
  useFreeKeyOnLeave()
  const [, setKeyTick] = useState(0)
  if (!heldAccountKey()) {
    return <SignInFlow needKey lockedEmail={user.email} onDone={() => setKeyTick((n) => n + 1)} />
  }
  return <PasswordPage user={user} onKeyLost={() => setKeyTick((n) => n + 1)} />
}

function PasswordPage({ user, onKeyLost }: { user: AuthUser; onKeyLost: () => void }) {
  const { refresh } = useSession()
  const { showToast } = useToast()
  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState<ChangePasswordResult | null>(null)

  const mismatch = confirmPassword.length > 0 && newPassword !== confirmPassword
  const canSubmit = currentPassword.length > 0 && newPassword.length > 0 && newPassword === confirmPassword && !busy

  async function handleSubmit(e: FormEvent) {
    e.preventDefault()
    if (!canSubmit) return
    setError('')
    setBusy(true)
    try {
      const result = await changePasswordWithFlow({
        currentPassword,
        newPassword,
        accountId: user.user_id,
      })
      setCurrentPassword('')
      setNewPassword('')
      setConfirmPassword('')
      setDone(result)
      void refresh().catch(() => {})
      showToast({ icon: 'check', title: 'Password changed' })
    } catch (err) {
      setError(passwordError(err))
      if (err instanceof AccountKeyError && (err.code === 'no_key' || err.code === 'expired')) onKeyLost()
    } finally {
      setBusy(false)
    }
  }

  return (
    <AccountShell>
      <PageHeader title="Password" subtitle="Change the password you sign in to Drive and Pass with." />
      <Row
        label="Password"
        hint="Your password also unlocks your encryption keys. Changing it signs you out on your other devices."
      >
        {done ? (
          <div className="flex flex-col gap-3 max-w-[420px]">
            <Notice tone="green" icon="check">
              Your password was changed.{' '}
              {done.othersEnded === false
                ? 'Your other sessions stayed signed in.'
                : 'All other sessions have been signed out.'}
            </Notice>
            {!done.passwordCopyStored && (
              <Notice tone="amber" icon="info">
                This browser could not store a new password copy. Sign in again on this device to refresh it.
              </Notice>
            )}
            <div className="flex flex-wrap gap-2">
              <BBButton size="sm" variant="amber" onClick={() => setDone(null)}>
                Change it again
              </BBButton>
              <Link to="/security" className="inline-flex">
                <BBButton size="sm" variant="ghost" type="button">
                  Back to Security
                </BBButton>
              </Link>
            </div>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="flex flex-col gap-3 max-w-[420px]">
            <BBInput
              label="Current password"
              type="password"
              value={currentPassword}
              onChange={(e) => setCurrentPassword(e.currentTarget.value)}
              autoComplete="current-password"
              required
            />
            <BBInput
              label="New password"
              type="password"
              value={newPassword}
              onChange={(e) => setNewPassword(e.currentTarget.value)}
              autoComplete="new-password"
              required
            />
            <BBInput
              label="Confirm new password"
              type="password"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.currentTarget.value)}
              autoComplete="new-password"
              error={mismatch ? 'Passwords do not match' : undefined}
              required
            />
            {error && (
              <Notice tone="red" icon="shield">
                {error}
              </Notice>
            )}
            <div className="flex items-center gap-2">
              <BBButton type="submit" size="sm" variant="amber" disabled={!canSubmit}>
                {busy ? 'Changing...' : 'Change password'}
              </BBButton>
            </div>
          </form>
        )}
      </Row>
    </AccountShell>
  )
}
