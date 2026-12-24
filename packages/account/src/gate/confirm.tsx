// The sheet that asks the password again: the handshake of the account page, with the keys it yields wiped at once.
import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import {
  ApiError,
  BBButton,
  BBInput,
  Icon,
  IncorrectPasswordError,
  SessionTooOldForConfirmationError,
} from '@beebeeb/shared'
import type { IconName } from '@beebeeb/shared'
import { Note } from '../pages/parts'
import { confirmPassword, cycleTab, useFocusTrap } from './opaque'
import type { AccountClient, ConfirmQuestion } from '../types'

/** The frame both sheets stand in: the focus stays inside, and the X, a click beside it and Escape all close. */
export function SheetFrame({
  title,
  icon,
  onClose,
  children,
}: {
  title: string
  icon: IconName
  onClose: () => void
  children: ReactNode
}) {
  const ref = useFocusTrap<HTMLDivElement>()
  const pressedBeside = useRef(false)
  const close = useRef(onClose)
  close.current = onClose
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        close.current()
      } else if (e.key === 'Tab') {
        cycleTab(ref.current, e)
      }
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [ref])
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      onMouseDown={(e) => {
        pressedBeside.current = !ref.current?.contains(e.target as Node)
      }}
      onClick={() => {
        if (pressedBeside.current) onClose()
      }}
    >
      <div className="absolute inset-0 bg-ink/20" aria-hidden="true" />
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
        className="relative w-full max-w-[440px] bg-paper border border-line-2 rounded-xl shadow-3 overflow-hidden outline-none"
      >
        <div className="px-xl py-lg border-b border-line">
          <div className="flex items-center gap-2.5">
            <Icon name={icon} size={16} className="text-ink-3" />
            <h2 className="text-[16px] font-semibold text-ink">{title}</h2>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close"
              className="ml-auto text-ink-3 hover:text-ink transition-colors cursor-pointer rounded-sm focus-visible:ring-2 focus-visible:ring-amber-deep"
            >
              <Icon name="x" size={14} />
            </button>
          </div>
        </div>
        <div className="p-xl">{children}</div>

      </div>
    </div>
  )
}

export function ConfirmSheet({
  account,
  question,
  onDone,
}: {
  account: AccountClient
  question: ConfirmQuestion
  onDone: (token: string | null) => void
}) {
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [tooOld, setTooOld] = useState(false)
  const cancelled = useRef(false)
  const running = useRef<AbortController | null>(null)

  const cancel = () => {
    cancelled.current = true
    running.current?.abort()
    setPassword('')
    setError(null)
    setTooOld(false)
    onDone(null)
  }

  const submit = async () => {
    if (!password || busy) return
    cancelled.current = false
    setBusy(true)
    setError(null)
    const ctl = new AbortController()
    running.current = ctl
    let late = false
    const timer = setTimeout(() => {
      late = true
      ctl.abort()
    }, 60_000)
    try {
      const token = await confirmPassword(account, password, ctl.signal)
      if (cancelled.current) return
      setPassword('')
      onDone(token)
    } catch (e) {
      if (cancelled.current) return
      if (late) {
        setError("Connect to confirm it's you. Nothing was changed.")
      } else if (e instanceof SessionTooOldForConfirmationError) {
        setPassword('')
        setTooOld(true)
      } else if (e instanceof IncorrectPasswordError) {
        setError("That password isn't right. Nothing was changed.")
      } else if ((e instanceof ApiError && e.status === 0) || e instanceof TypeError) {
        setError("Connect to confirm it's you. Nothing was changed.")
      } else if (e instanceof ApiError && e.status === 429) {
        const secs = Number(e.details?.retry_after)
        const mins = Number.isFinite(secs) && secs > 0 ? Math.ceil(secs / 60) : null
        const wait = mins === null ? 'a moment' : mins < 120 ? `${mins} ${mins === 1 ? 'minute' : 'minutes'}` : `${Math.ceil(mins / 60)} hours`
        setError(`Too many attempts. Wait ${wait} and try again.`)
      } else {
        setError('Could not confirm your identity. Try again.')
      }
      if (!(e instanceof SessionTooOldForConfirmationError)) document.getElementById('bb-confirm-password')?.focus()
    } finally {
      clearTimeout(timer)
      running.current = null
      setBusy(false)
    }
  }

  const signInAgain = () => {
    void account.signIn().catch(() => {})
    cancel()
  }

  return (
    <SheetFrame title={question.title} icon="lock" onClose={cancel}>
      {question.text && <p className="text-[12.5px] text-ink-2 leading-relaxed mb-3">{question.text}</p>}
      {tooOld ? (
        <>
          <Note kind="error">For security, sign out and sign in again first.</Note>
          <div className="flex justify-end gap-2 mt-4">
            <BBButton type="button" onClick={cancel}>
              Cancel
            </BBButton>
            <BBButton type="button" variant="amber" onClick={signInAgain}>
              Sign in again
            </BBButton>
          </div>
        </>
      ) : (
        <>
          <p className="text-[12.5px] text-ink-2 leading-relaxed mb-3">
            Enter the password of your Beebeeb account to confirm it's you.
          </p>
          <BBInput
            id="bb-confirm-password"
            label="Password"
            type="password"
            placeholder="Your password"
            autoComplete="current-password"
            autoFocus
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                void submit()
              }
            }}
            error={error ?? undefined}
          />
          <div className="flex justify-end gap-2 mt-4">
            <BBButton type="button" onClick={cancel}>
              Cancel
            </BBButton>
            <BBButton
              type="button"
              variant={question.danger ? 'danger' : 'amber'}
              disabled={!password || busy}
              aria-busy={busy}
              onClick={() => void submit()}
            >
              {busy ? 'Checking…' : (question.action ?? 'Confirm')}
            </BBButton>
          </div>
        </>
      )}
    </SheetFrame>
  )
}
