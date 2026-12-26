// The /sign-in page around the sign-in card (sign-in.tsx).
import { useState } from 'react'
import { Navigate, useNavigate, useSearchParams } from 'react-router-dom'
import { readReturn } from '../return'
import { useSession } from '../session'
import { useSignInSwitch } from '../shell'
import { ReturnScreen } from './return-screen'
import { SignInFlow } from './sign-in'

/** /sign-in: the card, then wherever the person was going (?return=) or their account.
 *  With the server's switch off (or while it is checked) it is main's page: password and two-step only. */
export function SignIn() {
  const legacy = useSignInSwitch() !== 'on'
  const { user, loading, refresh } = useSession()
  const navigate = useNavigate()
  const [params] = useSearchParams()
  const target = readReturn(params.get('return'))
  const [active, setActive] = useState(false)
  const [done, setDone] = useState(false)

  if (loading) {
    return (
      <div className="flex items-center justify-center min-h-screen bg-paper">
        <div className="h-6 w-6 animate-spin rounded-full border-2 border-line border-t-amber" />
      </div>
    )
  }
  // Signed in already (here or in Drive): no form.
  if (user && !active) {
    if (target) return <ReturnScreen target={target} legacy={legacy} />
    return <Navigate to="/" replace />
  }
  if (user && done && target) return <ReturnScreen target={target} legacy={legacy} />

  return (
    <SignInFlow
      legacy={legacy}
      legacyRefresh={refresh}
      needKey={false}
      onActive={() => setActive(true)}
      onIdle={() => setActive(false)}
      onDone={() => {
        setDone(true)
        if (legacy) {
          if (!target) navigate('/', { replace: true })
          return
        }
        return refresh().then((u) => {
          if (u && !target) navigate('/', { replace: true })
          return u
        })
      }}
    />
  )
}
