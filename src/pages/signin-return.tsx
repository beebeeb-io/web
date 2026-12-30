// Drive signs in at the account page (epic account-signin, task 25; design DR-01).
// - AccountSignIn: what /login shows signed out: "Sign in" (same-tab trip to account.beebeeb.io and back) and
//   "Sign in with another device" (a QR and a code a signed-in device approves).
// - SignInReturn: the /signin route the account page sends the browser back to, with a one-time code.
// Sign-up, recovery, the 12 words and the in-app vault unlock stay in Drive.
import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { BBButton, BBLogo, Icon } from '@beebeeb/shared'
import { AuthShell } from '../components/auth-shell'
import { SignedOutInactiveNotice } from '../components/account-inactive'
import { useAuth } from '../lib/auth-context'
import { clearHeldCoupon } from '../lib/coupon'
import { DATA_EXPORT_ROUTE, consumePendingExport } from '../lib/export-intent'
import { sanitizeRedirect } from '../lib/safe-redirect'
import {
  beginAnotherDevice,
  beginRedirectSignIn,
  finishRedirectSignIn,
  type ReturnResult,
} from '../lib/account-signin'

const ENDED_COPY: Record<'denied' | 'wrong_code' | 'expired' | 'failed' | 'lost', string> = {
  denied: 'The sign-in was refused. Nothing was signed in.',
  wrong_code: 'The code did not match. Start again for a fresh one.',
  expired: 'This sign-in expired. Start again for a fresh one.',
  failed: 'That did not work. Start again.',
  lost: 'This browser lost track of that sign-in. Start again.',
}

const CARDS: Array<{ icon: 'globe' | 'lock' | 'cloud'; title: string; text: string }> = [
  { icon: 'globe', title: 'Beebeeb account', text: 'You sign in at account.beebeeb.io.' },
  { icon: 'lock', title: 'Sealed for this browser', text: 'Your key travels encrypted to Drive here.' },
  { icon: 'cloud', title: 'Beebeeb servers in the EU', text: 'They store your files. They cannot open it.' },
]

type View = { kind: 'choose' } | { kind: 'redirecting' } | { kind: 'another' } | { kind: 'problem'; why: keyof typeof ENDED_COPY }

export function AccountSignIn({ next, onSignedIn, notice }: { next: string | null; notice?: string; onSignedIn: (r: Extract<ReturnResult, { kind: 'done' }>) => void }) {
  const [view, setView] = useState<View>({ kind: 'choose' })

  const signIn = useCallback(async () => {
    setView({ kind: 'redirecting' })
    try {
      const url = await beginRedirectSignIn(next)
      window.location.assign(url)
    } catch {
      setView({ kind: 'problem', why: 'failed' })
    }
  }, [next])

  // Back from the account page: a browser may restore this page as it was, with the button still off.
  useEffect(() => {
    const onShow = (e: PageTransitionEvent) => {
      if (e.persisted) setView((v) => (v.kind === 'redirecting' ? { kind: 'choose' } : v))
    }
    window.addEventListener('pageshow', onShow)
    return () => window.removeEventListener('pageshow', onShow)
  }, [])

  return (
    <div className="auth-bg min-h-screen bg-paper flex items-center justify-center px-4 py-10">
      <div className="w-full max-w-[60rem] grid gap-10 md:grid-cols-2 items-center">
        <div className="max-w-[26rem] w-full mx-auto">
          <div className="flex items-center gap-2.5 mb-10">
            <BBLogo size={22} />
          </div>
          {view.kind === 'another' ? (
            <AnotherDevice onBack={() => setView({ kind: 'choose' })} onSignedIn={onSignedIn} />
          ) : (
            <>
              <h1 className="text-[34px] leading-tight font-semibold text-ink mb-2">Sign in</h1>
              <p className="text-[15px] text-ink-2 mb-7">Use your beebeeb.io account to open your files.</p>
              <SignedOutInactiveNotice />
              {view.kind === 'problem' && (
                <div data-testid="signin-problem" role="alert" className="mb-4 px-3.5 py-3 rounded-md bg-red/5 border border-red/15 text-xs text-red">
                  {ENDED_COPY[view.why]}
                </div>
              )}
              {notice && view.kind !== 'problem' && (
                <div data-testid="signin-notice" role="alert" className="mb-4 px-3.5 py-3 rounded-md bg-red/5 border border-red/15 text-xs text-red">
                  {notice}
                </div>
              )}
              <BBButton type="button" variant="amber" size="lg" className="w-full" data-testid="signin-redirect" disabled={view.kind === 'redirecting'} onClick={() => void signIn()}>
                {view.kind === 'redirecting' ? 'Opening account.beebeeb.io…' : 'Sign in'}
              </BBButton>
              <BBButton type="button" size="lg" className="w-full mt-3" data-testid="signin-another-device" onClick={() => setView({ kind: 'another' })}>
                <span className="flex items-center justify-center gap-2">
                  <Icon name="scan" size={14} />
                  Sign in with another device
                </span>
              </BBButton>
              <div className="text-center mt-4">
                <Link to="/signup" className="text-[13px] text-ink underline underline-offset-2">Create an account</Link>
              </div>
              <p className="text-xs text-ink-3 text-center mt-6">Sign in opens account.beebeeb.io and brings you back here.</p>
            </>
          )}
        </div>
        <div className="hidden md:flex flex-col items-stretch gap-2 max-w-[22rem] w-full mx-auto" aria-hidden="true">
          {CARDS.map((c, i) => (
            <div key={c.title} className="flex flex-col items-center gap-2">
              <div className="w-full flex items-start gap-3.5 rounded-xl border border-line bg-paper shadow-2 px-4 py-4">
                <span className="w-10 h-10 rounded-lg bg-paper-2 flex items-center justify-center text-ink-2 shrink-0">
                  <Icon name={c.icon} size={18} />
                </span>
                <div>
                  <div className="text-[15px] font-semibold text-ink">{c.title}</div>
                  <div className="text-[13px] text-ink-3 leading-snug">{c.text}</div>
                </div>
              </div>
              {i < CARDS.length - 1 && <Icon name="chevron-down" size={14} className="text-ink-3" />}
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

function AnotherDevice({ onBack, onSignedIn }: { onBack: () => void; onSignedIn: (r: Extract<ReturnResult, { kind: 'done' }>) => void }) {
  const [shown, setShown] = useState<{ qr: string; code: string; endsAt: number } | null>(null)
  const [ended, setEnded] = useState<keyof typeof ENDED_COPY | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [fresh, setFresh] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const done = useRef(onSignedIn)
  done.current = onSignedIn

  useEffect(() => {
    const ctl = new AbortController()
    setShown(null)
    setEnded(null)
    void (async () => {
      try {
        const started = await beginAnotherDevice(ctl.signal)
        const endsAt = Date.now() + started.expiresIn * 1000
        let qr = ''
        try {
          const { default: QRCode } = await import('qrcode')
          qr = await QRCode.toDataURL(started.qrText, { margin: 1, width: 240, errorCorrectionLevel: 'M' })
        } catch {
          // No picture; the code to type shows without it.
        }
        if (ctl.signal.aborted) return
        setShown({ qr, code: started.code, endsAt })
        const res = await started.wait()
        if (ctl.signal.aborted) return
        if (res.kind === 'done') return done.current(res)
        if (res.reason === 'wrong_code') { setFresh(true); return setAttempt((n) => n + 1) }
        setEnded(res.reason)
      } catch (err) {
        if (ctl.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) return
        setEnded('failed')
      }
    })()
    return () => ctl.abort()
  }, [attempt])

  useEffect(() => {
    if (!shown) return
    setNow(Date.now())
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [shown])

  const left = shown ? Math.max(0, Math.ceil((shown.endsAt - now) / 1000)) : 0

  return (
    <div data-testid="another-device">
      <h1 className="text-[28px] leading-tight font-semibold text-ink mb-2">Sign in with another device</h1>
      <p className="text-[14px] text-ink-2 mb-5">Open Beebeeb on a device that is signed in, choose Sign in a new device, and scan this code or type it.</p>
      {fresh && !ended && (
        <div data-testid="signin-fresh-code" role="alert" className="mb-4 px-3.5 py-3 rounded-md bg-red/5 border border-red/15 text-xs text-red">
          The code typed on your other device was wrong. Nothing was signed in. Use this new code.
        </div>
      )}
      {ended ? (
        <div data-testid="signin-refused" role="alert" className="mb-4 px-3.5 py-3 rounded-md bg-red/5 border border-red/15 text-xs text-red">{ENDED_COPY[ended]}</div>
      ) : shown ? (
        <div className="flex flex-col items-center gap-3 mb-5">
          {shown.qr && <img src={shown.qr} alt="QR code to scan from a signed-in device" width={240} height={240} className="rounded-lg border border-line bg-white" />}
          <div data-testid="typed-code" className="font-mono text-lg tracking-widest text-ink">{shown.code}</div>
          <div className="text-xs text-ink-3">Expires in {Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')}. Waiting for the other device…</div>
        </div>
      ) : (
        <div className="flex justify-center py-8"><span className="w-5 h-5 border-2 border-line-2 border-t-ink-3 rounded-full animate-spin" /></div>
      )}
      {ended && <BBButton type="button" variant="amber" size="lg" className="w-full mb-3" onClick={() => { setFresh(false); setAttempt((n) => n + 1) }}>Try again</BBButton>}
      <BBButton type="button" size="lg" className="w-full" onClick={onBack}>Back</BBButton>
    </div>
  )
}

// ── /signin: the account page sent the browser back ─────────────────────

let returning: Promise<ReturnResult> | null = null

export function SignInReturn() {
  const navigate = useNavigate()
  const { user, refreshUser } = useAuth()
  const [ended, setEnded] = useState<keyof typeof ENDED_COPY | null>(null)

  useEffect(() => {
    // One exchange per page load (a second render must not spend the code twice). The address is cleaned at once:
    // the one-time code never stays in the bar or the history.
    if (returning === null) {
      const url = window.location.href
      window.history.replaceState(window.history.state, '', window.location.pathname)
      returning = finishRedirectSignIn(url)
    }
    let live = true
    void returning.then(async (res) => {
      returning = null
      if (!live) return
      if (res.kind === 'ended') return setEnded(res.reason)
      // The cookie was here before this page loaded, so the page load told nobody.
      clearHeldCoupon() // an existing account, not the signup the coupon was held for (1814)
      const to = sanitizeRedirect(res.next) ?? (consumePendingExport() ? DATA_EXPORT_ROUTE : '/')
      try {
        await refreshUser({ announce: true })
      } catch {
        // Signed in; only reading the account failed. A fresh load of the page reads it again.
        return window.location.replace(to)
      }
      navigate(to, { replace: true })
    }).catch(() => { returning = null; if (live) setEnded('failed') })
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  if (ended) {
    // The account page's own sign-in stays in this browser when only the way back to Drive failed.
    const subtitle = user ? 'This browser is signed in to your account, but Drive is not open yet.' : ended === 'denied' ? 'Nothing was signed in.' : 'Drive is not open yet.'
    return (
      <AuthShell title="That did not work" subtitle={subtitle}>
        <div data-testid="signin-refused" role="alert" className="mb-5 px-3.5 py-3 rounded-md bg-red/5 border border-red/15 text-xs text-red">{user ? 'Go on to open your files, or sign out there.' : ENDED_COPY[ended]}</div>
        <Link to="/login"><BBButton type="button" variant="amber" size="lg" className="w-full">{user ? 'Go on' : 'Back to sign in'}</BBButton></Link>
      </AuthShell>
    )
  }
  return (
    <AuthShell title="One moment" subtitle="Finishing your sign-in.">
      <div className="flex justify-center py-6"><span className="w-5 h-5 border-2 border-line-2 border-t-ink-3 rounded-full animate-spin" /></div>
    </AuthShell>
  )
}
