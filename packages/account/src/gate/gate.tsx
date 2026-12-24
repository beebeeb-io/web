// Around the whole app: the sign-in screens, and the sheets over it.
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import { BBProductLockup } from '@beebeeb/shared'
import { useAccount } from './use-account'
import { afterSignInFailedOf, retryAfterSignInOf, sheetsOf } from './opaque'
import { AnotherDeviceScreen } from './another-device'
import { AfterSignInFailedScreen, LockedScreen, OtherAccountScreen, SignInScreen } from './sign-in'
import { ConfirmSheet } from './confirm'
import { OldMasterKeySheet } from './old-master-key'
import type { Sheet } from './sheets'
import type { AccountClient, AccountGateProps } from '../types'

/** `straightToSignIn` goes to the account page at most once per tab, for each app. */
const straightDone = new Set<string>()
const straightKey = (id: string) => `bb-account-${id}-straight`
/** Without `sessionStorage` there is no trip either: the person sees the screen then, with "another device". */
function wentStraight(id: string): boolean {
  if (straightDone.has(id)) return true
  try { return sessionStorage.getItem(straightKey(id)) === '1' } catch { return true }
}
function markStraight(id: string): void {
  straightDone.add(id)
  try { sessionStorage.setItem(straightKey(id), '1') } catch { /* this load only */ }
}

/** One sheet at a time, over whatever the gate shows. */
function SheetHost({ account, sheet }: { account: AccountClient; sheet: Sheet }) {
  const seq = useRef(0)
  const seen = useRef<Sheet | null>(null)
  if (seen.current !== sheet) {
    seen.current = sheet
    seq.current += 1
  }
  return sheet.kind === 'confirm' ? (
    <ConfirmSheet key={seq.current} account={account} question={sheet.question} onDone={sheet.done} />
  ) : (
    <OldMasterKeySheet key={seq.current} account={account} question={sheet.question} onDone={sheet.done} />
  )
}

export function AccountGate({ account, children, loading, straightToSignIn }: AccountGateProps) {
  const state = useAccount(account)
  const afterSignInFailed = useSyncExternalStore(
    (listener) => account.subscribe(listener),
    () => afterSignInFailedOf(account),
  )
  const lastSignIn = useSyncExternalStore(
    (listener) => account.subscribe(listener),
    () => account.lastSignIn,
  )
  const sheets = sheetsOf(account)
  const sheet = useSyncExternalStore(
    (listener) => sheets.subscribe(listener),
    () => sheets.current,
  )
  useEffect(() => sheets.mounted(), [sheets])

  const [view, setView] = useState<'main' | 'another'>('main')
  const [loadingShown, setLoadingShown] = useState(false)

  useEffect(() => {
    setView('main')
  }, [state.kind])

  useEffect(() => {
    if (state.kind !== 'loading') {
      setLoadingShown(false)
      return
    }
    const timer = setTimeout(() => setLoadingShown(true), 300)
    return () => clearTimeout(timer)
  }, [state.kind])

  const notice = state.kind === 'signedOut' ? state.notice : undefined
  useEffect(() => {
    if (!straightToSignIn || state.kind !== 'signedOut' || notice || lastSignIn) return
    if (wentStraight(account.product.id)) return
    markStraight(account.product.id)
    void account.signIn().catch(() => {})
  }, [account, straightToSignIn, state.kind, notice, lastSignIn])

  let body: ReactNode = null
  if (state.kind === 'signedIn') {
    body = lastSignIn === 'other-account'
      ? <OtherAccountScreen account={account} profile={state.profile} />
      : children
  } else if (state.kind === 'loading') {
    body = afterSignInFailed ? (
      <AfterSignInFailedScreen account={account} onRetry={() => retryAfterSignInOf(account)} />
    ) : loadingShown ? (
      <div className="min-h-screen bg-paper flex items-center justify-center">
        {loading ?? <BBProductLockup product={account.product.icon} size={44} />}
      </div>
    ) : null
  } else if (state.kind === 'locked') {
    body =
      lastSignIn === 'other-account' ? (
        <OtherAccountScreen account={account} profile={state.profile} />
      ) : view === 'another' ? (
        <AnotherDeviceScreen account={account} onBack={() => setView('main')} onSignedIn={() => setView('main')} />
      ) : (
        <LockedScreen account={account} profile={state.profile} ended={lastSignIn} onAnother={() => setView('another')} />
      )
  } else if (lastSignIn === 'other-account' || state.notice === 'other-account') {
    body = <OtherAccountScreen account={account} />
  } else if (view === 'another') {
    body = <AnotherDeviceScreen account={account} onBack={() => setView('main')} onSignedIn={() => setView('main')} />
  } else {
    body = <SignInScreen account={account} notice={state.notice} ended={lastSignIn} onAnother={() => setView('another')} />
  }

  return (
    <>
      {body}
      {sheet && <SheetHost account={account} sheet={sheet} />}
    </>
  )
}
