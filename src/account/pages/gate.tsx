// The sign-in in front of /authorize and /device. A visitor who arrives signed out signs in here
// (and the key opens with that password); one who arrives already signed in goes straight on.
// A focus refresh in the middle of a sign-in must not let the page through early, so only
// SignInFlow's own "done" does.
import { type ReactNode, useRef, useState } from 'react'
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

  if (loading) return <FullPageSpinner />
  if (startedSignedOut.current === null) startedSignedOut.current = !user
  if (user && (passed || !startedSignedOut.current)) return <>{children(user)}</>
  return (
    <SignInFlow
      needKey
      onDone={() => {
        void refresh().then(() => setPassed(true))
      }}
    />
  )
}
