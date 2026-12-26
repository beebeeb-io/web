// Password-only step-up for account.beebeeb.io. Drive's StepUpAuth also offers a passkey, but
// passkeys are bound to Drive's origin, so that path cannot work here.
import { useEffect, useRef, useState } from 'react'
import { ApiError, BBButton, BBInput, Icon, IncorrectPasswordError, SessionTooOldForConfirmationError } from '@beebeeb/shared'
import { useFocusTrap } from '../hooks/use-focus-trap'
import { useSignInSwitch } from '../lib/sign-in-switch'
import { confirmPassword } from './confirm'

interface Props {
  open: boolean
  onConfirmed: (token: string) => void
  onClose: () => void
  description: string
  submitLabel: string
}

export function PasswordStepUp({ open, onConfirmed, onClose, description, submitLabel }: Props) {
  const [password, setPassword] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const focusTrapRef = useFocusTrap<HTMLDivElement>(open)
  /** Goes up when the dialog closes: a check that was still running then ends in nothing. */
  const opening = useRef(0)
  const switchOn = useSignInSwitch() === 'on'

  useEffect(() => {
    if (!open) return
    setPassword('')
    setError(null)
    setLoading(false)
    return () => { opening.current++ }
  }, [open])

  if (!open) return null

  const submit = async () => {
    if (!password || loading) return
    const mine = opening.current
    setLoading(true)
    setError(null)
    try {
      const { confirmation_token } = await confirmPassword(password)
      if (mine !== opening.current) return
      setPassword('')
      onConfirmed(confirmation_token)
    } catch (err) {
      if (mine !== opening.current) return
      if (err instanceof SessionTooOldForConfirmationError) {
        setError('For security, sign out and sign in again first.')
      } else if (err instanceof IncorrectPasswordError) {
        setError('Incorrect password')
      } else if (switchOn && err instanceof ApiError && err.status === 429) {
        setError('Too many attempts. Wait a minute and try again.')
      } else {
        setError('Could not confirm your identity. Try again.')
      }
    } finally {
      if (mine === opening.current) setLoading(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center" onClick={onClose}>
      <div className="absolute inset-0 bg-ink/20" />
      <div
        ref={focusTrapRef}
        role="dialog"
        aria-modal="true"
        aria-label="Confirm your identity"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          // Enter submits from the password field only: on a button it does what the button says.
          if (e.key === 'Enter' && e.target instanceof HTMLInputElement) { e.preventDefault(); void submit() }
          else if (e.key === 'Escape') { e.preventDefault(); onClose() }
        }}
        className="relative w-full max-w-[420px] bg-paper border border-line-2 rounded-xl shadow-3 overflow-hidden"
      >
        <div className="px-xl py-lg border-b border-line">
          <div className="flex items-center gap-2.5">
            <Icon name="lock" size={14} className="text-ink" />
            <span className="text-sm font-semibold text-ink">Confirm your identity</span>
            <button onClick={onClose} aria-label="Close" className="ml-auto text-ink-3 hover:text-ink transition-colors cursor-pointer">
              <Icon name="x" size={14} />
            </button>
          </div>
        </div>
        <div className="p-xl">
          <p className="text-[12.5px] text-ink-2 leading-relaxed mb-md">{description}</p>
          <BBInput
            label="Password"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="Your password"
            autoComplete="current-password"
            autoFocus
            error={error ?? undefined}
            className="mb-lg"
          />
          <div className="flex justify-end gap-2">
            <BBButton size="md" onClick={onClose} disabled={loading}>Cancel</BBButton>
            <BBButton size="md" variant="amber" onClick={() => void submit()} disabled={!password || loading}>
              {loading ? 'Confirming...' : submitLabel}
            </BBButton>
          </div>
        </div>
      </div>
    </div>
  )
}
