// The start of Drive when the server has not yet said who is signed in here.
import { useEffect, useRef, useState } from 'react'
import { BBButton } from '@beebeeb/shared'
import { AuthShellFrame } from './auth-shell-frame'
import { useAuth } from '../lib/auth-context'

const COPY: Record<'offline' | 'server', string> = {
  offline: 'Check your internet connection. We try again by ourselves, and as soon as you are back online your files open.',
  server: 'Beebeeb is having trouble at the moment. We try again by ourselves. Nothing on this browser has changed.',
}

/** A line and a button in the frame of the sign-in pages: no picture. Trying again asks before the next wait ends. */
export function StartUnreachable() {
  const { startProblem, retryStart } = useAuth()
  const [trying, setTrying] = useState(false)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current)
    },
    [],
  )

  if (startProblem !== 'offline' && startProblem !== 'server') return null

  return (
    <AuthShellFrame title="Can't reach Beebeeb" hideTrust>
      <div data-testid="start-unreachable" className="flex flex-col gap-4">
        <p role="status" className="text-[13px] text-ink-2 leading-relaxed">
          {COPY[startProblem]}
        </p>
        <BBButton
          variant="default"
          size="lg"
          className="w-full justify-center"
          disabled={trying}
          onClick={() => {
            retryStart()
            setTrying(true)
            if (timerRef.current) clearTimeout(timerRef.current)
            timerRef.current = setTimeout(() => setTrying(false), 2_000)
          }}
        >
          {trying ? 'Trying...' : 'Try again'}
        </BBButton>
      </div>
    </AuthShellFrame>
  )
}
