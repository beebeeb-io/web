// Turning two-factor authentication on and off, setting it up again, and new backup codes.
// The flow follows Drive's settings (pages/settings/security.tsx TotpSection): setup -> enable with a code;
// off with a code; set up again with a code or a password step-up. The codes are shown once.
import { useCallback, useEffect, useState } from 'react'
import QRCode from 'qrcode'
import { ApiError, BBButton, BBChip, BBInput } from '@beebeeb/shared'
import type { AccountPageName } from '../types'
import { getTwoFactorStatus } from '../api/account'
import { disableTwoFactor, enableTwoFactor, regenerateBackupCodes, setupTwoFactor } from '../api/security'
import { PageHead, Row, useLoaded, NotReady, errorText } from './parts'
import { BackupCodes } from './backup-codes'
import type { PageProps } from './account-page'

function CodeInput({ value, onChange, label }: { value: string; onChange: (v: string) => void; label: string }) {
  return (
    <BBInput
      label={label}
      value={value}
      onChange={(e) => onChange(e.target.value.replace(/\D/g, '').slice(0, 6))}
      placeholder="6-digit code"
      inputMode="numeric"
      autoComplete="one-time-code"
      className="max-w-[200px] font-mono"
      maxLength={6}
    />
  )
}

type Shown = { codes: string[]; saved: boolean; after: 'on' | 'new' }

function codeError(e: unknown): string {
  if (e instanceof ApiError && e.code === 'invalid_totp_code') return 'That code did not work. Try the newest code in your app.'
  if (e instanceof ApiError && e.code === 'confirmation_required') return 'A current code is needed for this. Try again.'
  return errorText(e)
}

export function TwoFactorPage({ account, onPage }: PageProps) {
  const status = useLoaded(() => getTwoFactorStatus(account))
  const enabled = status.state.kind === 'ready' ? status.state.value.enabled : false
  const [step, setStep] = useState<'idle' | 'setup'>('idle')
  const [qr, setQr] = useState('')
  const [secret, setSecret] = useState('')
  const [pendingCodes, setPendingCodes] = useState<string[]>([])
  const [code, setCode] = useState('')
  const [panel, setPanel] = useState<'none' | 'off' | 'again' | 'new'>('none')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [shown, setShown] = useState<Shown | null>(null)
  const [pendingPage, setPendingPage] = useState<AccountPageName | null>(null)

  const unsaved = shown !== null && !shown.saved

  // Closing or reloading the tab with codes that were not saved asks first.
  useEffect(() => {
    if (!unsaved) return
    const stop = (e: BeforeUnloadEvent) => {
      e.preventDefault()
      e.returnValue = ''
    }
    window.addEventListener('beforeunload', stop)
    return () => window.removeEventListener('beforeunload', stop)
  }, [unsaved])

  const leave = useCallback(
    (page: AccountPageName) => {
      if (unsaved) {
        setPendingPage(page)
        return
      }
      onPage(page)
    },
    [unsaved, onPage],
  )

  const endSetup = async (ended: boolean) => {
    const wasOn = enabled
    setStep('idle')
    setCode('')
    setError('')
    setPendingCodes([])
    const now = await getTwoFactorStatus(account).catch(() => null)
    if (now) status.set(now)
    if (!wasOn && now?.enabled) {
      setPanel('new')
      setError('Two-factor authentication is on, but its backup codes were not shown. Make new ones now.')
    } else if (ended) {
      setPanel(wasOn ? 'again' : 'none')
      setError('This set-up has ended. Start again.')
    }
  }

  const resetPanel = () => {
    setPanel('none')
    setCode('')
    setError('')
  }

  const runSetup = useCallback(async (opts?: { code?: string; confirmToken?: string }) => {
    const data = await setupTwoFactor(account, opts)
    setSecret(data.secret)
    setPendingCodes(data.backup_codes)
    setQr(await QRCode.toDataURL(data.qr_uri, { width: 180, margin: 1 }))
    setCode('')
    setError('')
    setShown(null)
    setStep('setup')
  }, [account])

  const start = async () => {
    setError('')
    setBusy(true)
    try {
      await runSetup()
    } catch (e) {
      if (e instanceof ApiError && e.code === 'confirmation_required') {
        // Turned on somewhere else a moment ago: ask for a code or the password first.
        setPanel('again')
        await status.again()
      } else {
        setError(errorText(e))
      }
    } finally {
      setBusy(false)
    }
  }

  const againWithCode = async () => {
    setError('')
    setBusy(true)
    try {
      await runSetup({ code })
      resetPanel()
      await status.again()
    } catch (e) {
      setError(codeError(e))
    } finally {
      setBusy(false)
    }
  }

  const againWithPassword = async () => {
    setError('')
    let token: string | null
    try {
      token = await account.confirm({
        title: 'Set up two-factor authentication again?',
        text: 'Confirm your password to replace the secret and the backup codes.',
        action: 'Continue',
      })
    } catch (e) {
      setError(errorText(e))
      return
    }
    if (token === null) return
    setBusy(true)
    try {
      await runSetup({ confirmToken: token })
      resetPanel()
      await status.again()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  const enable = async () => {
    setError('')
    setBusy(true)
    try {
      await enableTwoFactor(account, code)
      setShown({ codes: pendingCodes, saved: false, after: 'on' })
      setStep('idle')
      await status.again()
    } catch (e) {
      if (e instanceof ApiError && e.status === 400 && e.code !== 'invalid_totp_code') await endSetup(true)
      else setError(codeError(e))
    } finally {
      setBusy(false)
    }
  }

  const disable = async () => {
    setError('')
    setBusy(true)
    try {
      await disableTwoFactor(account, code)
      resetPanel()
      setShown(null)
      await status.again()
    } catch (e) {
      setError(codeError(e))
    } finally {
      setBusy(false)
    }
  }

  const makeNewCodes = async () => {
    setError('')
    setBusy(true)
    try {
      const codes = await regenerateBackupCodes(account, code)
      resetPanel()
      setShown({ codes, saved: false, after: 'new' })
      await status.again()
    } catch (e) {
      setError(codeError(e))
    } finally {
      setBusy(false)
    }
  }

  const togglePanel = (next: 'off' | 'again' | 'new') => {
    setPanel((now) => (now === next ? 'none' : next))
    setCode('')
    setError('')
  }

  return (
    <>
      <PageHead title="Two-factor authentication" back="sign-in-and-security" onPage={leave} />
      {pendingPage !== null && (
        <div className="px-4 md:px-7 py-4">
          <div className="flex flex-col gap-2 max-w-[460px] p-3 rounded-md border border-red/30 bg-red/5">
            <p className="text-[12.5px] text-ink-2">These backup codes were not saved. Once you leave, they can't be shown again.</p>
            <div className="flex gap-2">
              <BBButton type="button" size="sm" variant="danger" onClick={() => onPage(pendingPage)}>Leave anyway</BBButton>
              <BBButton type="button" size="sm" variant="ghost" onClick={() => setPendingPage(null)}>Stay</BBButton>
            </div>
          </div>
        </div>
      )}

      {shown !== null && (
        <Row label={shown.after === 'on' ? 'Backup codes' : 'New backup codes'} hint="Shown once. Save them before you leave this page.">
          <BackupCodes
            codes={shown.codes}
            onSaved={() => {
              setPendingPage(null)
              setShown((now) => (now ? { ...now, saved: true } : now))
            }}
            onDone={() => {
              setPendingPage(null)
              setShown(null)
            }}
          />
        </Row>
      )}

      {step === 'setup' ? (
        <Row label="Two-factor authentication" hint="Scan the code with your authenticator app, then type the 6 digits it shows.">
          <div className="flex flex-col gap-4 max-w-[460px]">
            {qr && (
              <div className="flex gap-4 items-start">
                <div className="rounded-md border border-line p-1.5 bg-white shrink-0">
                  <img src={qr} alt="QR code for your authenticator app" width={120} height={120} />
                </div>
                <div className="flex-1 min-w-0">
                  <div className="text-[11px] text-ink-3 mb-1">Can't scan? Type this key into the app:</div>
                  <code className="text-[12px] font-mono text-ink-2 break-all">{secret}</code>
                </div>
              </div>
            )}
            <div className="flex flex-col gap-2">
              <CodeInput value={code} onChange={setCode} label="6-digit code" />
              {error && <p role="alert" className="text-xs text-red-text">{error}</p>}
            </div>
            <div className="flex gap-2">
              <BBButton type="button" size="sm" variant="amber" onClick={() => void enable()} disabled={code.length < 6 || busy}>
                {busy ? 'Turning on…' : 'Turn on'}
              </BBButton>
              <BBButton type="button" size="sm" variant="ghost" onClick={() => void endSetup(false)} disabled={busy}>
                Cancel
              </BBButton>
            </div>
          </div>
        </Row>
      ) : status.state.kind !== 'ready' ? (
        <NotReady state={status.state} again={status.again} />
      ) : enabled ? (
        <Row label="Two-factor authentication" hint="After your password, also ask for a code from an authenticator app.">
          <div className="flex flex-col gap-2 max-w-[460px]">
            <div className="flex flex-wrap items-center gap-2">
              <BBChip variant="green">On</BBChip>
              <BBButton type="button" size="sm" variant="ghost" disabled={unsaved} onClick={() => togglePanel('off')}>Turn off</BBButton>
              <BBButton type="button" size="sm" variant="ghost" disabled={unsaved} onClick={() => togglePanel('again')}>Set up again</BBButton>
              <BBButton type="button" size="sm" variant="ghost" disabled={unsaved} onClick={() => togglePanel('new')}>New backup codes</BBButton>
            </div>
            {status.state.value.backup_codes_left !== null && (
              <p className="text-[12px] text-ink-3">
                {status.state.value.backup_codes_left} of {status.state.value.backup_codes_total ?? 8} backup codes left.
              </p>
            )}
            {panel === 'off' && (
              <div className="flex flex-col gap-2 p-3 bg-paper-2 border border-line rounded-md">
                <p className="text-[12.5px] text-ink-2">Type the current code from your authenticator app to turn two-factor authentication off.</p>
                <CodeInput value={code} onChange={setCode} label="6-digit code" />
                {error && <p role="alert" className="text-xs text-red-text">{error}</p>}
                <div className="flex gap-2">
                  <BBButton type="button" size="sm" variant="danger" onClick={() => void disable()} disabled={code.length < 6 || busy}>
                    {busy ? 'Turning off…' : 'Turn off two-factor'}
                  </BBButton>
                  <BBButton type="button" size="sm" variant="ghost" onClick={resetPanel} disabled={busy}>Cancel</BBButton>
                </div>
              </div>
            )}
            {panel === 'again' && (
              <div className="flex flex-col gap-2 p-3 bg-paper-2 border border-line rounded-md">
                <p className="text-[12.5px] text-ink-2">
                  Type the current code from your app to set it up again. This replaces your secret and backup codes. Confirm your password instead if you can't use the app.
                </p>
                <CodeInput value={code} onChange={setCode} label="6-digit code" />
                {error && <p role="alert" className="text-xs text-red-text">{error}</p>}
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <button
                    type="button"
                    onClick={() => { setError(''); void againWithPassword() }}
                    disabled={busy}
                    className="text-[12px] text-ink-3 hover:text-ink transition-colors cursor-pointer rounded-sm focus-visible:ring-2 focus-visible:ring-amber-deep"
                  >
                    Use your password instead
                  </button>
                  <div className="flex gap-2">
                    <BBButton type="button" size="sm" variant="ghost" onClick={resetPanel} disabled={busy}>Cancel</BBButton>
                    <BBButton type="button" size="sm" variant="amber" onClick={() => void againWithCode()} disabled={code.length < 6 || busy}>
                      {busy ? 'Working…' : 'Continue'}
                    </BBButton>
                  </div>
                </div>
              </div>
            )}
            {panel === 'new' && (
              <div className="flex flex-col gap-2 p-3 bg-paper-2 border border-line rounded-md">
                <p className="text-[12.5px] text-ink-2">Type the current code from your app to make 8 new backup codes. The old ones stop working.</p>
                <CodeInput value={code} onChange={setCode} label="6-digit code" />
                {error && <p role="alert" className="text-xs text-red-text">{error}</p>}
                <div className="flex gap-2">
                  <BBButton type="button" size="sm" variant="amber" onClick={() => void makeNewCodes()} disabled={code.length < 6 || busy}>
                    {busy ? 'Working…' : 'Make new codes'}
                  </BBButton>
                  <BBButton type="button" size="sm" variant="ghost" onClick={resetPanel} disabled={busy}>Cancel</BBButton>
                </div>
              </div>
            )}
          </div>
        </Row>
      ) : (
        <Row label="Two-factor authentication" hint="Add a second layer with an authenticator app.">
          <div className="flex flex-col items-start gap-2">
            <div className="flex items-center gap-2">
              <BBChip>Off</BBChip>
              <BBButton type="button" size="sm" variant="amber" onClick={() => void start()} disabled={busy}>
                {busy ? 'Starting…' : 'Turn on'}
              </BBButton>
            </div>
            {error && <p role="alert" className="text-xs text-red-text">{error}</p>}
          </div>
        </Row>
      )}
    </>
  )
}
