// /authorize: an app on THIS device sent the person here to sign in (AS-04, AS-05). The proof that
// the request is real is the QR text after #, kept in memory (return.ts) and handed to core. The
// page always approves with `redirect` and goes only to the address the server returns.
import { useEffect, useRef } from 'react'
import { useSearchParams } from 'react-router-dom'
import { WasmApproval } from 'beebeeb-wasm-account'
import { BBButton, BBChip, type AuthUser } from '@beebeeb/shared'
import { AuthShellFrame as AuthShell } from '../../components/auth-shell-frame'
import { clientPhrase, safeRedirect, useVisit, visitFragment, withClient } from '../return'
import { useSession } from '../session'
import { useApprover } from './approver'
import { Notice } from './card'
import { SignInGate } from './gate'
import { SignInFlow } from './sign-in'
import { accountName, clientLabel, clientName, firstName } from './flow'

export function Authorize() {
  const [params] = useSearchParams()
  const visit = useVisit()
  // The part after # is kept in memory through sign-in, the key step and approve, and forgotten when the
  // request ends. Only a visit that never had it is incomplete (a reload loses it on purpose).
  if (!params.get('request') || !visit.requestSeen) {
    return (
      <AuthShell title="This link is not complete" subtitle="Go back to the app and choose Sign in again.">
        <Notice tone="neutral" icon="info" className="mb-5">The sign-in request lives only on the page the app opened.</Notice>
        <a href={withClient('/')}><BBButton type="button" variant="amber" size="lg" className="w-full">Go to your account</BBButton></a>
      </AuthShell>
    )
  }
  return <SignInGate>{(user) => <AuthorizeFlow user={user} />}</SignInGate>
}

function AuthorizeFlow({ user }: { user: AuthUser }) {
  const ap = useApprover()
  const { signOut } = useSession()
  const visit = useVisit()
  const started = useRef(false)

  useEffect(() => {
    if (started.current) return
    started.current = true
    const fragment = visitFragment()
    if (fragment === null) return
    void ap.begin(() => WasmApproval.fromAuthorizeUrl(`${window.location.origin}/authorize${window.location.search}#${fragment}`))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const s = ap.state
  const done = s.kind === 'approved' ? safeRedirect(s.redirectTo ?? '') : null
  useEffect(() => {
    if (!done) return
    const t = window.setTimeout(() => window.location.replace(done), 400)
    return () => window.clearTimeout(t)
  }, [done])

  if (s.kind === 'need-key') {
    return <SignInFlow needKey lockedEmail={user.email} onDone={() => void ap.keyReady(user.user_id)} />
  }
  if (s.kind === 'review') {
    const f = s.facts
    const app = clientName(f.client_label)
    const full = accountName(user)
    const who = full ?? user.email
    return (
      <AuthShell title={`Continue to ${app}?`} subtitle={`${clientPhrase(f.client_id) ?? app} wants to sign in with your account.`}>
        <div className="border border-line rounded-md divide-y divide-line mb-5">
          <div className="flex items-center justify-between gap-3 px-3.5 py-3">
            <div className="min-w-0">
              <div className="text-[13px] font-medium text-ink">{clientLabel(f.client_label)}</div>
              <div className="text-xs text-ink-3 truncate">{f.device_name}</div>
            </div>
            <BBChip>This device</BBChip>
          </div>
          <div className="px-3.5 py-3">
            <div className="text-[13px] font-medium text-ink break-all">{who}</div>
            {full && <div className="text-xs text-ink-3 break-all">{user.email}</div>}
          </div>
        </div>
        {s.error && <Notice tone="red" icon="shield" className="mb-3">{s.error}</Notice>}
        <BBButton type="button" variant="amber" size="lg" className="w-full" onClick={() => void ap.approve(user.user_id)}>
          {full ? `Continue as ${firstName(full)}` : `Continue as ${user.email}`}
        </BBButton>
        <BBButton type="button" size="lg" className="w-full mt-3" onClick={() => void signOut().then(() => ap.reset())}>
          Not me
        </BBButton>
        {visit.ios && <p className="text-[11px] text-ink-3 text-center mt-4 leading-relaxed">Only continue if you just opened {app} yourself.</p>}
      </AuthShell>
    )
  }
  if (s.kind === 'approved') {
    const label = s.facts ? clientName(s.facts.client_label) : 'the app'
    return (
      <AuthShell title="You're signed in" subtitle={`Taking you to ${label}...`}>
        <div data-testid="signin-done" className="mb-5">
          <Notice tone="green" icon="check">
            Signed in as {user.email}. If nothing happens, open {label} with the button below.
          </Notice>
        </div>
        {done ? (
          <a href={done} className="block"><BBButton type="button" variant="amber" size="lg" className="w-full">Open {label}</BBButton></a>
        ) : (
          <a href={withClient('/sessions')} className="block"><BBButton type="button" variant="amber" size="lg" className="w-full">See your devices</BBButton></a>
        )}
        <a href={withClient('/')} className="block w-full mt-4 text-center text-xs text-ink-3 hover:text-ink-2 transition-colors">Go to your account instead</a>
      </AuthShell>
    )
  }
  if (s.kind === 'ended' || s.kind === 'failed') {
    const expired = s.kind === 'ended' && s.reason === 'expired'
    return (
      <AuthShell title={expired ? 'This request expired' : 'That did not work'} subtitle="Nothing was signed in.">
        <div data-testid="signin-refused" className="mb-5">
          <Notice tone={expired ? 'neutral' : 'red'} icon={expired ? 'clock' : 'shield'}>
            Go back to the app and choose Sign in again.
          </Notice>
        </div>
        <a href={withClient('/')}><BBButton type="button" variant="amber" size="lg" className="w-full">Go to your account</BBButton></a>
      </AuthShell>
    )
  }
  return (
    <AuthShell title="One moment" subtitle="Checking the request.">
      <div className="flex justify-center py-6"><span className="w-5 h-5 border-2 border-line-2 border-t-ink-3 rounded-full animate-spin" /></div>
    </AuthShell>
  )
}
