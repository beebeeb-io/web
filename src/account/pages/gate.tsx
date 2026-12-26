// The sign-in in front of /authorize and /device. A visitor who arrives signed out signs in here
// (and the key opens with that password); one who arrives already signed in goes straight on.
// A focus refresh in the middle of a sign-in must not let the page through early, so only
// SignInFlow's own "done" does.
import { Fragment, type ReactNode, useEffect, useRef, useState } from 'react'
import type { AuthUser } from '@beebeeb/shared'
import { useSession } from '../session'
import { SignInFlow } from './sign-in'

export function FullPageSpinner() {
  return (
    <div className="flex items-center justify-center min-h-screen bg-paper">
      <div className="h-6 w-6 animate-spin rounded-full border-2 border-line border-t-amber" />
    </div>
  )
}

export function SignInGate({ children }: { children: (user: AuthUser) => ReactNode }) {
  const { user, loading, refresh } = useSession()
  const startedSignedOut = useRef<boolean | null>(null)
  const [passed, setPassed] = useState(false)

  // The session ended while the page was open: the sign-in that follows is guarded like a first one.
  useEffect(() => {
    if (!loading && !user) setPassed(false)
  }, [loading, user])

  if (loading) return <FullPageSpinner />
  if (!user) startedSignedOut.current = true
  else if (startedSignedOut.current === null) startedSignedOut.current = false
  // Another account (signed in from another tab) starts the page from the beginning: nothing of the first stays.
  if (user && (passed || !startedSignedOut.current)) return <Fragment key={user.user_id}>{children(user)}</Fragment>
  return (
    <SignInFlow
      needKey
      onDone={async () => {
        const u = await refresh()
        if (u) setPassed(true)
        return u
      }}
    />
  )
}
