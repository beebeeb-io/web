// /authorize: an app on THIS device sent the person here to sign in (AS-04, AS-05). The proof that
// the request is real is the QR text after #, kept in memory (return.ts) and handed to core. The
// page always approves with `redirect` and goes only to the address the server returns.
import { useEffect, useRef } from 'react'
import { useSearchParams } from 'react-router-dom'
import { WasmApproval } from 'beebeeb-wasm-account'
import { BBButton, BBChip, type AuthUser } from '@beebeeb/shared'
import { AuthShellFrame as AuthShell } from '../../components/auth-shell-frame'
import { clientPhrase, safeRedirect, useVisit, visitFragment } from '../return'
import { useSession } from '../session'
import { useApprover } from './approver'
import { Notice } from './card'
import { SignInGate } from './gate'
import { SignInFlow } from './sign-in'

export function Authorize() {
  const [params] = useSearchParams()
  const visit = useVisit()
  // A reload loses the part after # on purpose (it is memory only): the app has to start again.
  if (!params.get('request') || visit.fragment === null) {
    return (
      <AuthShell title="This link is not complete" subtitle="Go back to the app and choose Sign in again.">
        <Notice tone="neutral" icon="info" className="mb-5">The sign-in request lives only on the page the app opened.</Notice>
        <a href="/"><BBButton type="button" variant="amber" size="lg" className="w-full">Go to your account</BBButton></a>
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
    const app = f.client_label.split(' ')[0] ?? f.client_label
    return (
      <AuthShell title={`Continue to ${app}?`} subtitle={`${clientPhrase(f.client_id) ?? app} wants to sign in with your account.`}>
        <div className="border border-line rounded-md divide-y divide-line mb-5">
          <div className="flex items-center justify-between gap-3 px-3.5 py-3">
            <div className="min-w-0">
              <div className="text-[14px] font-medium text-ink">{f.client_label}</div>
              <div className="text-[13px] text-ink-3 truncate">{f.device_name}</div>
            </div>
            <BBChip>This device</BBChip>
          </div>
          <div className="px-3.5 py-3">
            <div className="text-[14px] font-medium text-ink break-all">{user.email}</div>
            <div className="text-[13px] text-ink-3">Signed in to your account</div>
          </div>
        </div>
        {s.error && <Notice tone="red" icon="shield" className="mb-3">{s.error}</Notice>}
        <BBButton type="button" variant="amber" size="lg" className="w-full" onClick={() => void ap.approve(user.user_id)}>
          Continue
        </BBButton>
        <BBButton type="button" size="lg" className="w-full mt-3" onClick={() => void signOut()}>
          Not me
        </BBButton>
        {visit.ios && <p className="text-[13px] text-ink-3 text-center mt-4">Only continue if you just opened {app} yourself.</p>}
      </AuthShell>
    )
  }
  if (s.kind === 'approved') {
    const label = s.facts?.client_label.split(' ')[0] ?? 'the app'
    return (
      <AuthShell title="You're signed in" subtitle={`Taking you to ${label}...`}>
        <Notice tone="green" icon="check" className="mb-5">
          Signed in as {user.email}. If nothing happens, open {label} with the button below.
        </Notice>
        {done ? (
          <a href={done} className="block"><BBButton type="button" variant="amber" size="lg" className="w-full">Open {label}</BBButton></a>
        ) : (
          <a href="/sessions" className="block"><BBButton type="button" variant="amber" size="lg" className="w-full">See your devices</BBButton></a>
        )}
        <a href="/" className="block w-full mt-4 text-center text-[13px] text-ink-3 hover:text-ink-2 transition-colors">Go to your account instead</a>
      </AuthShell>
    )
  }
  if (s.kind === 'ended' || s.kind === 'failed') {
    const expired = s.kind === 'ended' && s.reason === 'expired'
    return (
      <AuthShell title={expired ? 'This request expired' : 'That did not work'} subtitle="Nothing was signed in.">
        <Notice tone={expired ? 'neutral' : 'red'} icon={expired ? 'clock' : 'shield'} className="mb-5">
          Go back to the app and choose Sign in again.
        </Notice>
        <a href="/"><BBButton type="button" variant="amber" size="lg" className="w-full">Go to your account</BBButton></a>
      </AuthShell>
    )
  }
  return (
    <AuthShell title="One moment" subtitle="Checking the request.">
      <div className="flex justify-center py-6"><span className="w-5 h-5 border-2 border-line-2 border-t-ink-3 rounded-full animate-spin" /></div>
    </AuthShell>
  )
}
