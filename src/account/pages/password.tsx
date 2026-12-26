// /password: change the password of the signed-in account. Core's AccountFlow does the two
// step-ups, OPAQUE registration, the policy and the breach gate; this page only shows the fields
// and the result. The key comes from this page's own sign-in flow and stays an opaque handle in
// key.ts; it is freed on leaving, hiding and signing out. After the change the password copy is
// stored again for this browser.
import { type Dispatch, type FormEvent, type SetStateAction, useState } from 'react'
import { Link } from 'react-router-dom'
import { BBButton, BBInput, type AuthUser } from '@beebeeb/shared'
import { useToast } from '../../components/toast'
import {
  AccountFlowError,
  AccountKeyError,
  changePasswordWithFlow,
  heldAccountKey,
  type ChangePasswordResult,
} from '../key'
import { useSession } from '../session'
import { AccountShell, PageHeader, Row } from '../shell'
import { Notice } from './card'
import { useFreeKeyOnLeave } from '../use-free-key-on-leave'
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
    case 'maybe_changed':
      return 'The connection dropped. Your password may have changed already. Try the new one first, then the old one.'
    case 'no_key':
    case 'expired':
      return 'Your key is no longer open. Enter your password to open it again.'
    default:
      return 'Could not change your password right now. Try again in a moment.'
  }
}

export function Password() {
  return <SignInGate>{(user) => <PasswordFor user={user} />}</SignInGate>
}

function PasswordFor({ user }: { user: AuthUser }) {
  useFreeKeyOnLeave()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [done, setDone] = useState<ChangePasswordResult | null>(null)
  // The key goes when the page is hidden; the form stays. The sign-in is asked again on the press, not on coming back.
  const [askKey, setAskKey] = useState(() => !heldAccountKey())
  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  if (askKey) {
    return <SignInFlow needKey lockedEmail={user.email} onDone={() => setAskKey(false)} />
  }
  return (
    <PasswordPage
      user={user}
      busy={busy}
      setBusy={setBusy}
      error={error}
      setError={setError}
      done={done}
      setDone={setDone}
      currentPassword={currentPassword}
      setCurrentPassword={setCurrentPassword}
      newPassword={newPassword}
      setNewPassword={setNewPassword}
      confirmPassword={confirmPassword}
      setConfirmPassword={setConfirmPassword}
      onKeyLost={() => setAskKey(true)}
    />
  )
}

function PasswordPage({
  user,
  onKeyLost,
  busy,
  setBusy,
  error,
  setError,
  done,
  setDone,
  currentPassword,
  setCurrentPassword,
  newPassword,
  setNewPassword,
  confirmPassword,
  setConfirmPassword,
}: {
  user: AuthUser
  onKeyLost: () => void
  busy: boolean
  setBusy: Dispatch<SetStateAction<boolean>>
  error: string
  setError: Dispatch<SetStateAction<string>>
  done: ChangePasswordResult | null
  setDone: Dispatch<SetStateAction<ChangePasswordResult | null>>
  currentPassword: string
  setCurrentPassword: Dispatch<SetStateAction<string>>
  newPassword: string
  setNewPassword: Dispatch<SetStateAction<string>>
  confirmPassword: string
  setConfirmPassword: Dispatch<SetStateAction<string>>
}) {
  const { refresh } = useSession()
  const { showToast } = useToast()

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
      if (err instanceof AccountKeyError && (err.code === 'no_key' || err.code === 'expired')) {
        onKeyLost()
        return
      }
      setError(passwordError(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <AccountShell>
      <PageHeader title="Password" subtitle="Change the password you sign in to Drive and Pass with." />
      <Row
        label="Password"
        hint="Your password also unlocks your encryption keys."
      >
        {done ? (
          <div className="flex flex-col gap-3 max-w-[420px]">
            <Notice tone="green" icon="check">
              Your password was changed.{' '}
              {done.othersEnded === true
                ? 'All your other devices are signed out.'
                : done.othersEnded === false
                  ? 'Some of your other devices may still be signed in. Open Devices to check.'
                  : 'Open Devices to see where you are still signed in.'}
            </Notice>
            {!done.passwordCopyStored && (
              <Notice tone="amber" icon="info">
                Next time, this page asks for your 12 words once. After that your password is enough again.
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
