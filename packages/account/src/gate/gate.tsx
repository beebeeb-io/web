// Around the whole app: the sign-in screens, and the sheets over it.
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import { BBProductLockup } from '@beebeeb/shared'
import { useAccount } from './use-account'
import { sheetsOf } from './opaque'
import { AnotherDeviceScreen } from './another-device'
import { LockedScreen, OtherAccountScreen, SignInScreen } from './sign-in'
import { ConfirmSheet } from './confirm'
import { OldMasterKeySheet } from './old-master-key'
import type { Sheet } from './sheets'
import type { AccountClient, AccountGateProps } from '../types'

/** `straightToSignIn` goes to the account page at most once per tab, for each app. */
const straightDone = new Set<string>()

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
    if (!straightToSignIn || state.kind !== 'signedOut' || notice || account.lastSignIn) return
    if (straightDone.has(account.product.id)) return
    straightDone.add(account.product.id)
    void account.signIn().catch(() => {})
  }, [account, straightToSignIn, state.kind, notice])

  let body: ReactNode = null
  if (state.kind === 'signedIn') {
    body = children
  } else if (state.kind === 'loading') {
    body = loadingShown ? (
      <div className="min-h-screen bg-paper flex items-center justify-center">
        {loading ?? <BBProductLockup product={account.product.icon} size={44} />}
      </div>
    ) : null
  } else if (state.kind === 'locked') {
    body =
      account.lastSignIn === 'other-account' ? (
        <OtherAccountScreen account={account} profile={state.profile} />
      ) : view === 'another' ? (
        <AnotherDeviceScreen account={account} onBack={() => setView('main')} onSignedIn={() => setView('main')} />
      ) : (
        <LockedScreen account={account} profile={state.profile} onAnother={() => setView('another')} />
      )
  } else if (state.notice === 'other-account') {
    body = <OtherAccountScreen account={account} />
  } else if (view === 'another') {
    body = <AnotherDeviceScreen account={account} onBack={() => setView('main')} onSignedIn={() => setView('main')} />
  } else {
    body = <SignInScreen account={account} notice={state.notice} ended={account.lastSignIn} onAnother={() => setView('another')} />
  }

  return (
    <>
      {body}
      {sheet && <SheetHost account={account} sheet={sheet} />}
    </>
  )
}
