// Changing the sign-in address: the password, the new address, the code that went there.
// The address counts as changed only after the server has the code.
import { type FormEvent, useCallback, useEffect, useRef, useState } from 'react'
import { BBButton, BBInput, Icon } from '@beebeeb/shared'
import { Notice, TextAction } from '../../account/pages/card'
import { useFocusTrap } from '../../hooks/use-focus-trap'
import { IncorrectPasswordError } from '../../lib/api'
import { useAuth } from '../../lib/auth-context'
import {
  emailChangeError,
  finishEmailChange,
  requestEmailChange,
  sameEmail,
  waitingEmailChange,
} from '../../lib/email-change'
import { useKeys } from '../../lib/key-context'
import { EMAIL_CODE_LENGTH, sanitizeCode } from '../../lib/signup-email-code'
import { ConfirmPasswordModal } from '../confirm-password-modal'
import { useToast } from '../toast'

/** A confirmation from the server works for five minutes; an older one is not sent. */
const CONFIRMATION_MS = 4 * 60_000

/** A long address goes on the next line on a phone; the dialog would cut it off. */
const ADDRESS_FITS = '[overflow-wrap:anywhere]'

interface Typed {
  address: string
  code: string
}

interface Props {
  open: boolean
  onClose: () => void
}

/** What was typed stays here while the page is open: closing by accident loses neither the address nor the code. */
export function ChangeEmailDialog({ open, onClose }: Props) {
  const [typed, setTyped] = useState<Typed>({ address: '', code: '' })
  if (!open) return null
  return <Steps typed={typed} setTyped={setTyped} onClose={onClose} />
}

function Steps({ typed, setTyped, onClose }: { typed: Typed; setTyped: (change: (t: Typed) => Typed) => void; onClose: () => void }) {
  const { user, refreshUser } = useAuth()
  const { getMasterKey } = useKeys()
  const { showToast } = useToast()
  // A code that is still on its way is asked for first.
  const [sentTo, setSentTo] = useState(waitingEmailChange)
  const [step, setStep] = useState<'password' | 'address' | 'code' | 'done'>(sentTo ? 'code' : 'password')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // The confirmed password and its token go with the dialog.
  const [password, setPassword] = useState('')
  const confirmation = useRef<{ token: string; at: number } | null>(null)
  const { address, code } = typed

  // Not while a request runs: how it ended has to be seen.
  const close = useCallback(() => {
    if (busy) return
    const waiting = waitingEmailChange() !== null
    if (step === 'code' || waiting) {
      showToast({
        icon: 'mail',
        title: 'Your email address has not changed yet',
        description: waiting ? 'Choose Change email again to enter the code. It works for 15 minutes after it was sent.' : undefined,
      })
    }
    onClose()
  }, [busy, step, showToast, onClose])
  const dialogRef = useFocusTrap<HTMLDivElement>(step !== 'password', close)
  // Every step starts in its field, and an answer that asks for something else goes back to it.
  useEffect(() => {
    if (busy) return
    const raf = requestAnimationFrame(() => {
      dialogRef.current?.querySelector<HTMLElement>('input, [data-done]')?.focus()
    })
    return () => cancelAnimationFrame(raf)
  }, [step, busy, dialogRef])

  async function submitAddress(e: FormEvent) {
    e.preventDefault()
    const newEmail = address.trim()
    if (!newEmail || busy) return
    if (user && sameEmail(newEmail, user.email)) {
      setError('That is already your email address.')
      return
    }
    setBusy(true)
    setError(null)
    const held = confirmation.current
    confirmation.current = null
    try {
      const token = held && Date.now() - held.at < CONFIRMATION_MS ? held.token : null
      setSentTo(await requestEmailChange(newEmail, password, token, getMasterKey))
      setPassword('')
      setTyped((t) => ({ ...t, code: '' }))
      setStep('code')
    } catch (err) {
      setError(emailChangeError(err))
      if (err instanceof IncorrectPasswordError) {
        setPassword('')
        setStep('password')
      }
    } finally {
      setBusy(false)
    }
  }

  async function submitCode(e: FormEvent) {
    e.preventDefault()
    if (!sentTo || code.length !== EMAIL_CODE_LENGTH || busy) return
    setBusy(true)
    setError(null)
    try {
      setSentTo(await finishEmailChange(code, sentTo))
      // The change is in; only the address shown on the page can still be the old one.
      await refreshUser().catch(() => {})
      setTyped(() => ({ address: '', code: '' }))
      setStep('done')
    } catch (err) {
      setError(emailChangeError(err))
    } finally {
      setBusy(false)
    }
  }

  if (step === 'password') {
    return (
      <div ref={dialogRef} className="contents">
        <ConfirmPasswordModal
          open
          title="Confirm it's you"
          description={error ?? 'Re-enter your password to start the email change process.'}
          confirmLabel="Continue"
          onConfirmed={(token, confirmed) => {
            confirmation.current = { token, at: Date.now() }
            setPassword(confirmed)
            setError(null)
            setStep('address')
          }}
          onCancel={close}
        />
      </div>
    )
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-ink/20"
      onClick={(e) => { if (e.target === e.currentTarget) close() }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Change email address"
        className="w-full max-w-[440px] bg-paper border border-line-2 rounded-xl shadow-3 overflow-hidden mx-4"
      >
        <div className="px-5 py-4 border-b border-line flex items-center gap-2.5">
          <Icon name="lock" size={14} className="text-ink" />
          <span className="text-sm font-semibold text-ink">Change email address</span>
          <button
            type="button"
            className="ml-auto text-ink-3 hover:text-ink transition-colors cursor-pointer disabled:opacity-40"
            onClick={close}
            disabled={busy}
            aria-label="Close"
          >
            <Icon name="x" size={14} />
          </button>
        </div>

        {step === 'address' && (
          <form className="px-5 py-4" onSubmit={submitAddress} noValidate>
            <p className="text-[12.5px] text-ink-2 leading-relaxed mb-4">
              Enter your new email address. Changing it sends a code to the new address before the change is complete.
              It also signs out your other devices.
            </p>
            <BBInput
              label="New email address"
              type="email"
              value={address}
              onChange={(e) => { const v = e.target.value; setTyped((t) => ({ ...t, address: v })); setError(null) }}
              placeholder="new@example.com"
              autoComplete="email"
              error={error ?? undefined}
              className="mb-4"
              disabled={busy}
            />
            <div className="flex gap-2 justify-end">
              <BBButton type="button" size="md" onClick={close} disabled={busy}>
                Cancel
              </BBButton>
              <BBButton type="submit" size="md" variant="amber" disabled={!address.trim() || busy}>
                {busy ? 'Updating…' : 'Change email'}
              </BBButton>
            </div>
          </form>
        )}

        {step === 'code' && (
          <form className="px-5 py-4 flex flex-col gap-3" onSubmit={submitCode}>
            <Notice tone="neutral" icon="mail" className={ADDRESS_FITS}>
              Check your inbox. Enter the 8-digit code we sent to {sentTo} to finish the change.
            </Notice>
            <BBInput
              label="8-digit code"
              value={code}
              onChange={(e) => { const v = sanitizeCode(e.target.value); setTyped((t) => ({ ...t, code: v })) }}
              placeholder="12345678"
              inputMode="numeric"
              autoComplete="one-time-code"
            />
            {error && (
              <Notice tone="red" icon="shield">
                {error}
              </Notice>
            )}
            <div className="flex justify-end">
              <BBButton type="submit" size="md" variant="amber" disabled={code.length !== EMAIL_CODE_LENGTH || busy}>
                {busy ? 'Checking...' : 'Verify code'}
              </BBButton>
            </div>
            <TextAction
              onClick={() => {
                if (busy) return
                setError(null)
                setTyped((t) => ({ address: t.address || (sentTo ?? ''), code: '' }))
                setStep('password')
              }}
            >
              Use a different address
            </TextAction>
          </form>
        )}

        {step === 'done' && (
          <div className="px-5 py-4 flex flex-col gap-3">
            <Notice tone="green" icon="check" className={ADDRESS_FITS}>
              Your email address is now {sentTo}. Your other devices are signed out.
            </Notice>
            <div className="flex justify-end">
              <BBButton type="button" size="md" variant="amber" onClick={close} data-done="">
                Done
              </BBButton>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
