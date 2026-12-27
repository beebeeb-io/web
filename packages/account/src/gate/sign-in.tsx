// The screens of the gate: the sign-in screen, the locked one, and the one for another account that is signed in.
import { useCallback, useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import { ApiError, BBButton, BBProductLockup, Icon } from '@beebeeb/shared'
import type { IconName } from '@beebeeb/shared'
import { BBAuthFrame } from '@beebeeb/shared/design'
import { Note, WorkButton } from '../pages/parts'
import { SheetFrame } from './confirm'
import type { KeptHere, ProductFact } from '../product'
import type { AccountClient, AccountProfile, SignedOutNotice, SignInEnd } from '../types'

/** The words on the right of the sign-in screen, in the order of the cards of Drive. */
const FACT_ICONS: IconName[] = ['globe', 'lock', 'cloud']

function hostOf(account: AccountClient): string {
  try {
    return new URL(account.server.accountOrigin).host
  } catch {
    return account.server.accountOrigin
  }
}

/** What stands on the screen for each way a sign-in ended. */
export function endedText(reason: SignInEnd, productName: string): string {
  switch (reason) {
    case 'denied':
      return 'The sign-in was refused on the other device. Nothing was signed in.'
    case 'wrong-code':
      return 'The code did not match. Start again for a fresh one.'
    case 'product-off':
      return `${productName} isn't turned on for this account. Nothing was signed in.`
    case 'expired':
      return 'This sign-in expired. Start again for a fresh one.'
    case 'failed':
      return 'Something went wrong. Nothing was signed in.'
    case 'lost':
      return 'This browser lost track of that sign-in. Start again.'
    case 'other-account':
      return 'Another account is signed in to this browser. Sign out first to sign in with yours.'
    case 'offline':
      return 'Connect to sign in. Nothing was sent.'
  }
}

/** The sentence over the sign-in screen for why nobody is signed in. */
export function noticeText(notice: SignedOutNotice, productName: string): string {
  switch (notice) {
    case 'session-ended':
      return `Your session ended. Nothing in your account was lost. Sign in again to open ${productName}.`
    case 'signed-out-elsewhere':
      return "This browser was signed out from another device that is signed in to your account. Nothing in your account was lost. If it wasn't you, change your password."
    case 'other-account':
      return 'Another account is signed in to this browser. Sign out first to sign in with yours.'
    case 'account-suspended':
      return 'This account is suspended. Nothing was deleted. For questions, write to support@beebeeb.io.'
    case 'account-deleted':
      return "This account has been deleted. We can't recover it."
  }
}

/** The card of the sign-in screens under the mark of the app, with the app's facts beside it when it has them. */
export function AuthLayout({ account, children }: { account: AccountClient; children: ReactNode }) {
  const facts = account.product.facts ?? []
  return (
    <BBAuthFrame
      header={<BBProductLockup product={account.product.icon} size={28} />}
      aside={facts.length > 0 ? <Facts facts={facts} /> : undefined}
    >
      {children}
    </BBAuthFrame>
  )
}

function Facts({ facts }: { facts: readonly ProductFact[] }) {
  return (
    <div className="flex flex-col items-stretch gap-2 max-w-[22rem] w-full mx-auto" aria-hidden="true">
      {facts.map((fact, i) => (
        <div key={fact.title} className="flex flex-col items-center gap-2">
          <div className="w-full flex items-start gap-3.5 rounded-xl border border-line bg-paper shadow-2 px-4 py-4">
            <span className="w-10 h-10 rounded-lg bg-paper-2 flex items-center justify-center text-ink-2 shrink-0">
              <Icon name={FACT_ICONS[i % FACT_ICONS.length]} size={18} />
            </span>
            <div>
              <div className="text-[15px] font-semibold text-ink">{fact.title}</div>
              {fact.text && <div className="text-[13px] text-ink-3 leading-snug">{fact.text}</div>}
            </div>
          </div>
          {i < facts.length - 1 && <Icon name="chevron-down" size={14} className="text-ink-3" />}
        </div>
      ))}
    </div>
  )
}

/** Shown when the product's afterSignIn threw: the sign-in stands, the app did not open, and "Try again" runs it again. */
export function AfterSignInFailedScreen({ account, onRetry }: { account: AccountClient; onRetry: () => Promise<void> }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const retry = async () => {
    if (busy) return
    setBusy(true); setError(null)
    try {
      await onRetry()
    } catch {
      setError('Still could not open. Check your connection and try again.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <AuthLayout account={account}>
      <h1 className="text-[24px] leading-tight font-semibold tracking-tight text-ink mb-2">Something went wrong</h1>
      <p className="text-[14.5px] leading-relaxed text-ink-2 mb-6">
        Your account is signed in, but {account.product.name} could not open yet. Try again.
      </p>
      {error && (
        <div className="mb-4">
          <Note kind="error">{error}</Note>
        </div>
      )}
      <BBButton type="button" variant="amber" size="lg" className="w-full" disabled={busy} aria-busy={busy} onClick={() => void retry()}>
        {busy ? 'Trying again…' : 'Try again'}
      </BBButton>
    </AuthLayout>
  )
}

/** "Sign in" goes to the account page in this tab and comes back here. */
function useRedirect(account: AccountClient) {
  const [redirecting, setRedirecting] = useState(false)
  const [failed, setFailed] = useState<SignInEnd | null>(null)
  const go = useCallback(async () => {
    if (redirecting) return
    setRedirecting(true)
    setFailed(null)
    try {
      await account.signIn()
    } catch (e) {
      setFailed(e instanceof ApiError && e.status === 0 ? 'offline' : 'failed')
    } finally {
      setRedirecting(false)
    }
  }, [account, redirecting])
  return { redirecting, failed, go }
}

function ScanButton({ onClick }: { onClick: () => void }) {
  return (
    <BBButton type="button" size="lg" className="w-full mt-3" onClick={onClick}>
      <span className="flex items-center justify-center gap-2">
        <Icon name="scan" size={14} />
        Sign in with another device
      </span>
    </BBButton>
  )
}

/** What the app kept in this browser, and its text button. The question stands in the sheet of the other questions. */
function KeptHereNote({ kept, onRemoved }: { kept: KeptHere; onRemoved: () => void }) {
  const [asking, setAsking] = useState(false)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)

  const close = () => {
    if (busy) return
    setAsking(false)
    setFailed(false)
  }
  const remove = async () => {
    if (busy) return
    setBusy(true)
    setFailed(false)
    try {
      await kept.remove()
      setAsking(false)
      onRemoved()
    } catch {
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="mb-4">
      <Note>{kept.text}</Note>
      <button
        type="button"
        onClick={() => setAsking(true)}
        className="mt-2 text-[13px] text-ink underline underline-offset-2 cursor-pointer rounded-sm focus-visible:ring-2 focus-visible:ring-amber-deep"
      >
        {kept.button}
      </button>
      {asking && (
        <SheetFrame title={kept.question.title} icon="lock" onClose={close}>
          <p className="text-[12.5px] text-ink-2 leading-relaxed">{kept.question.text}</p>
          {failed && (
            <div className="mt-3">
              <Note kind="error">That did not work. Close the other tabs of this app and try again.</Note>
            </div>
          )}
          <div className="flex justify-end gap-2 mt-4">
            <BBButton type="button" disabled={busy} onClick={close}>
              Cancel
            </BBButton>
            <WorkButton variant="danger" busy={busy} busyText="Removing…" onClick={() => void remove()}>
              {kept.question.button}
            </WorkButton>
          </div>
        </SheetFrame>
      )}
    </div>
  )
}

/** Draws again when another tab changed `localStorage`: it may have kept or removed something meanwhile. */
function useDrawAgain(): () => void {
  const [, setTimes] = useState(0)
  const again = useCallback(() => setTimes((n) => n + 1), [])
  useEffect(() => {
    window.addEventListener('storage', again)
    return () => window.removeEventListener('storage', again)
  }, [again])
  return again
}

export function SignInScreen({
  account,
  notice,
  ended,
  onAnother,
}: {
  account: AccountClient
  notice?: SignedOutNotice
  ended?: SignInEnd | null
  onAnother: () => void
}) {
  const { redirecting, failed, go } = useRedirect(account)
  const host = hostOf(account)
  const { product } = account
  const sentence = notice && notice !== 'other-account' ? noticeText(notice, product.name) : null
  const drawAgain = useDrawAgain()
  const waiting = product.signedOutNote?.() ?? null
  const keptHere = product.keptHere?.() ?? null
  const reason = failed ?? ended
  const reasonSentence = reason ? endedText(reason, product.name) : null

  return (
    <AuthLayout account={account}>
      <h1 className="text-[24px] leading-tight font-semibold tracking-tight text-ink mb-2">Sign in</h1>
      <p className="text-[14.5px] leading-relaxed text-ink-2 mb-6">{product.welcomeText}</p>
      {sentence && (
        <div className="mb-4">
          <Note>{sentence}</Note>
        </div>
      )}
      {waiting && (
        <div className="mb-4">
          <Note>{waiting}</Note>
        </div>
      )}
      {keptHere && <KeptHereNote kept={keptHere} onRemoved={drawAgain} />}
      {reasonSentence && (
        <div className="mb-4">
          <Note kind="error">{reasonSentence}</Note>
        </div>
      )}
      <BBButton type="button" variant="amber" size="lg" className="w-full" disabled={redirecting} aria-busy={redirecting} onClick={() => void go()}>
        {redirecting ? `Opening ${host}…` : 'Sign in'}
      </BBButton>
      <ScanButton onClick={onAnother} />
      <div className="text-center mt-4">
        <a href={account.server.signUpUrl} className="text-[13px] text-ink underline underline-offset-2">
          Create an account
        </a>
      </div>
      <p className="text-xs text-ink-3 text-center mt-6">Sign in opens {host} and brings you back here.</p>
    </AuthLayout>
  )
}

/** Signed in, but the keys are not in this browser. */
export function LockedScreen({
  account,
  profile,
  ended,
  onAnother,
}: {
  account: AccountClient
  profile: AccountProfile
  ended?: SignInEnd | null
  onAnother: () => void
}) {
  const { redirecting, failed, go } = useRedirect(account)
  const host = hostOf(account)
  const reason = failed ?? ended
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const leave = async () => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await account.signOut()
    } catch (e) {
      setError(e instanceof ApiError && e.status === 0 ? 'Connect to sign out. Nothing was changed.' : 'Could not sign out. Try again.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <AuthLayout account={account}>
      <h1 className="text-[24px] leading-tight font-semibold tracking-tight text-ink mb-2 break-words">You are signed in as {profile.label}</h1>
      <p className="text-[14.5px] leading-relaxed text-ink-2 mb-6">Sign in again to open {account.product.name} in this browser.</p>
      {reason && (
        <div className="mb-4">
          <Note kind="error">{endedText(reason, account.product.name)}</Note>
        </div>
      )}
      {error && (
        <div className="mb-4">
          <Note kind="error">{error}</Note>
        </div>
      )}
      <BBButton type="button" variant="amber" size="lg" className="w-full" disabled={redirecting} aria-busy={redirecting} onClick={() => void go()}>
        {redirecting ? `Opening ${host}…` : 'Continue'}
      </BBButton>
      <ScanButton onClick={onAnother} />
      <BBButton type="button" size="lg" className="w-full mt-3" disabled={busy} aria-busy={busy} onClick={() => void leave()}>
        {busy ? 'Signing out…' : 'Sign out'}
      </BBButton>
    </AuthLayout>
  )
}

interface Me {
  email?: string
  user?: { email?: string }
}

/** A sign-in brought another account than the one of this browser: who is signed in, and "Sign out first". */
export function OtherAccountScreen({ account, profile }: { account: AccountClient; profile?: AccountProfile }) {
  const [who, setWho] = useState<string | null>(profile?.label ?? null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (profile) return
    let live = true
    void account
      .json<Me>('/api/v1/auth/me')
      .then((me) => {
        if (!live) return
        const email = me.email ?? me.user?.email
        if (email) setWho(email)
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [account, profile])

  const leave = async () => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await account.signOut()
    } catch (e) {
      setError(e instanceof ApiError && e.status === 0 ? 'Connect to sign out. Nothing was changed.' : 'Could not sign out. Try again.')
    } finally {
      setBusy(false)
    }
  }

  const whoText = who ? `You are signed in as ${who}.` : 'Another account is signed in to this browser.'

  return (
    <AuthLayout account={account}>
      <h1 className="text-[24px] leading-tight font-semibold tracking-tight text-ink mb-2">Another account is signed in</h1>
      <p className="text-[14.5px] leading-relaxed text-ink-2 mb-6 break-words">
        {whoText} Sign out first to open {account.product.name} with your own account.
      </p>
      {error && (
        <div className="mb-4">
          <Note kind="error">{error}</Note>
        </div>
      )}
      <BBButton type="button" variant="amber" size="lg" className="w-full" disabled={busy} aria-busy={busy} onClick={() => void leave()}>
        {busy ? 'Signing out…' : 'Sign out first'}
      </BBButton>
    </AuthLayout>
  )
}
