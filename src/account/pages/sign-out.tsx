// /sign-out: ends the session on the API. The cookie is shared, so Drive in this browser goes too.
import { useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { BBButton, Icon } from '@beebeeb/shared'
import { AuthShellFrame as AuthShell } from '../../components/auth-shell-frame'
import { useSession } from '../session'
import { useSignInSwitch } from '../shell'

export function SignOut() {
  const { user, loading, noAnswer, signOut } = useSession()
  const switchOn = useSignInSwitch() === 'on'
  const navigate = useNavigate()
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState(false)
  const [error, setError] = useState('')

  if (loading) return null

  // Without an answer nobody knows: offer the sign-out instead of saying it is done.
  if (done || (!user && !noAnswer)) {
    return (
      <AuthShell title="You're signed out" subtitle="This browser is signed out of Drive and Station. Pass signs in and out on its own.">
        <BBButton type="button" variant="amber" size="lg" className="w-full" onClick={() => navigate('/sign-in')}>
          Sign in again
        </BBButton>
      </AuthShell>
    )
  }

  const handleSignOut = async () => {
    setBusy(true)
    setError('')
    try {
      await signOut()
      setDone(true)
    } catch {
      setError('Could not sign out. Try again.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <AuthShell title="Sign out" subtitle={user ? `You are signed in as ${user.email}.` : undefined}>
      <div className="flex items-start gap-2.5 mb-5 px-3.5 py-3 rounded-md bg-amber-bg border border-amber/20">
        <Icon name="info" size={14} className="text-amber-deep shrink-0 mt-px" />
        <p className="text-xs text-ink-2 leading-relaxed">
          Drive and Station share this sign-in, so this signs this browser out of both. Pass signs in and out on its own. Other devices stay signed in;
          end them on the <Link to="/sessions" className="text-amber-deep hover:underline">{switchOn ? 'Devices' : 'Sessions'}</Link> page.
        </p>
      </div>
      {error && <p role="alert" className="text-xs text-red-text mb-3">{error}</p>}
      <BBButton type="button" variant="amber" size="lg" className="w-full" onClick={() => void handleSignOut()} disabled={busy}>
        {busy ? 'Signing out...' : 'Sign out here'}
      </BBButton>
      <Link to="/" className="block w-full mt-4 text-center text-xs text-ink-3 hover:text-ink-2 transition-colors">
        Stay signed in
      </Link>
    </AuthShell>
  )
}
