// The two-factor code prompt used during login and step-up.
import { type FormEvent, useCallback, useEffect, useRef, useState } from 'react'
import { BBButton } from '@beebeeb/shared'
import { Icon } from '@beebeeb/shared'

interface TwoFactorPromptProps {
  onVerify: (code: string) => Promise<void>
  onCancel?: () => void
  error?: string
}

export function TwoFactorPrompt({
  onVerify,
  onCancel,
  error: externalError,
}: TwoFactorPromptProps) {
  const [code, setCode] = useState('')
  const [useBackup, setUseBackup] = useState(false)
  const [backupCode, setBackupCode] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')
  const hiddenRef = useRef<HTMLInputElement>(null)
  const submitted = useRef(false)
  // A code works once, and autofill reaches both the field and the poll below:
  // nothing is sent while a code is on its way, and an accepted code never again.
  const sending = useRef(false)
  const accepted = useRef('')

  useEffect(() => {
    if (externalError) setError(externalError)
  }, [externalError])

  useEffect(() => {
    hiddenRef.current?.focus()
  }, [])

  // Poll the hidden input for password manager autofill (they write to DOM
  // without triggering React onChange). Check every 100ms.
  useEffect(() => {
    const interval = setInterval(() => {
      const el = hiddenRef.current
      if (!el) return
      const val = el.value.replace(/\D/g, '').slice(0, 6)
      if (val.length > 0 && val !== code) {
        setCode(val)
        setError('')
        if (val.length === 6 && !submitted.current) {
          submitted.current = true
          void doSubmit(val)
        }
      }
    }, 100)
    return () => clearInterval(interval)
  }, [code])

  const handleChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const digits = e.target.value.replace(/\D/g, '').slice(0, 6)
    setCode(digits)
    setError('')
    submitted.current = false
    if (digits.length === 6) {
      submitted.current = true
      void doSubmit(digits)
    }
  }, [])

  async function doSubmit(c: string) {
    if (sending.current || c === accepted.current) return
    sending.current = true
    setSubmitting(true)
    setError('')
    try {
      await onVerify(c)
      accepted.current = c
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Invalid code')
      setCode('')
      submitted.current = false
      hiddenRef.current?.focus()
    } finally {
      sending.current = false
      setSubmitting(false)
    }
  }

  async function handleBackupSubmit(e: FormEvent) {
    e.preventDefault()
    if (!backupCode.trim()) return
    setSubmitting(true)
    setError('')
    try {
      await onVerify(backupCode.trim())
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Invalid backup code')
    } finally {
      setSubmitting(false)
    }
  }

  if (useBackup) {
    return (
      <div>
        <div className="flex items-center gap-2 mb-4">
          <button
            type="button"
            aria-label="Back"
            className="text-ink-3 hover:text-ink transition-colors cursor-pointer"
            onClick={() => {
              setUseBackup(false)
              setError('')
            }}
          >
            <Icon name="chevron-right" size={16} className="rotate-180" />
          </button>
          <h3 className="text-base font-semibold text-ink">
            Enter backup code
          </h3>
        </div>
        <p className="text-[13px] text-ink-3 leading-relaxed mb-4">
          Enter one of the 8-digit backup codes you saved when turning on two-factor authentication.
        </p>
        <form onSubmit={handleBackupSubmit}>
          <div className="flex items-center gap-2 border border-line rounded-md bg-paper px-3 py-2 mb-3 focus-within:ring-2 focus-within:ring-amber/30 focus-within:border-amber-deep">
            <input
              type="text"
              aria-label="Backup code"
              value={backupCode}
              onChange={(e) => {
                setBackupCode(e.target.value)
                setError('')
              }}
              placeholder="12345678"
              className="flex-1 bg-transparent font-mono text-sm text-ink outline-none placeholder:text-ink-4 tracking-widest"
              autoFocus
            />
          </div>
          {error && <p className="text-xs text-red-text mb-3">{error}</p>}
          <BBButton
            type="submit"
            variant="amber"
            size="lg"
            className="w-full"
            disabled={submitting || !backupCode.trim()}
          >
            {submitting ? 'Verifying...' : 'Verify backup code'}
          </BBButton>
        </form>
      </div>
    )
  }

  const digits = code.padEnd(6, ' ').split('')

  return (
    <div>
      <p className="text-[13px] text-ink-3 leading-relaxed mb-5">
        Enter the 6-digit code from your authenticator app.
      </p>

      {/* Hidden input catches password manager autofill + keyboard input */}
      <div className="relative">
        <input
          ref={hiddenRef}
          type="text"
          inputMode="numeric"
          pattern="[0-9]*"
          autoComplete="one-time-code"
          name="totp-code"
          id="totp-code"
          data-testid="totp-input"
          value={code}
          onChange={handleChange}
          onKeyDown={(e) => { if (e.key === 'Enter' && code.length === 6) void doSubmit(code) }}
          maxLength={6}
          disabled={submitting}
          className="absolute inset-0 w-full h-full opacity-0 z-10 cursor-text"
          aria-label="6-digit verification code"
        />

        {/* 6 visual digit boxes */}
        <div className="flex gap-2 justify-center mb-3.5" aria-hidden="true">
          {digits.map((d, i) => (
            <div
              key={i}
              className={`w-11 h-[52px] flex items-center justify-center font-mono text-2xl font-semibold border rounded-md bg-paper transition-all select-none ${
                d.trim()
                  ? 'border-line-2 text-ink'
                  : i === code.length
                    ? 'border-amber-deep ring-2 ring-amber/30 text-ink-4'
                    : 'border-line text-ink-4'
              }`}
            >
              {d.trim() || ''}
            </div>
          ))}
        </div>
      </div>

      {error && <p className="text-xs text-red-text mb-3 text-center">{error}</p>}

      {submitting && (
        <p className="text-xs text-ink-3 text-center mb-3">Verifying...</p>
      )}

      <div className="flex items-center justify-between mt-5">
        {onCancel && (
          <button
            type="button"
            className="text-xs text-ink-3 hover:text-ink cursor-pointer transition-colors disabled:opacity-45 disabled:cursor-default disabled:hover:text-ink-3"
            onClick={onCancel}
            // A code that is on its way can still sign in: there is nothing to cancel until the answer is in.
            disabled={submitting}
          >
            Cancel
          </button>
        )}
        <button
          type="button"
          className="text-xs text-amber-deep font-medium hover:underline cursor-pointer ml-auto"
          onClick={() => {
            setUseBackup(true)
            setError('')
          }}
        >
          Use backup code
        </button>
      </div>
    </div>
  )
}
