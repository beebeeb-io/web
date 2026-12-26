// After sign-in with ?return=: send the person back to the app that sent them.
import { useEffect } from 'react'
import { BBButton, Icon } from '@beebeeb/shared'
import { AuthShellFrame as AuthShell } from '../../components/auth-shell-frame'
import { withClient, type ReturnTarget } from '../return'
import { Notice } from './card'

export function ReturnScreen({ target, legacy }: { target: ReturnTarget; legacy: boolean }) {
  const isStation = target.name === 'station'

  useEffect(() => {
    if (isStation) {
      // The Station page opened this tab and refreshes when it gets focus again. A browser
      // only lets a script close a tab a script opened; otherwise the screen below stays.
      const t = window.setTimeout(() => window.close(), 1200)
      return () => window.clearTimeout(t)
    }
    window.location.replace(target.url)
  }, [isStation, target.url])

  const text = isStation
    ? 'If this tab stays open, you can close it, or open Station here.'
    : `If nothing happens, open ${target.label} with the button below.`

  return (
    <AuthShell
      title="You're signed in"
      subtitle={isStation ? 'Go back to your Station tab. It picks up the sign-in on its own.' : `Taking you to ${target.label}...`}
    >
      {legacy ? (
        <div className="flex items-start gap-2.5 mb-5 px-3.5 py-3 rounded-md bg-green/5 border border-green/15">
          <Icon name="check" size={14} className="text-green-text shrink-0 mt-px" />
          <p className="text-xs text-ink-2 leading-relaxed">{text}</p>
        </div>
      ) : (
        <div data-testid="signin-done" className="mb-5"><Notice tone="green" icon="check">{text}</Notice></div>
      )}
      <a href={target.url} className="block">
        <BBButton type="button" variant="amber" size="lg" className="w-full">Open {target.label}</BBButton>
      </a>
      <a href={legacy ? '/' : withClient('/')} className="block w-full mt-4 text-center text-xs text-ink-3 hover:text-ink-2 transition-colors">
        Go to your account instead
      </a>
    </AuthShell>
  )
}
