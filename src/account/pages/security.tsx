// /security: two-step sign-in on and off, passkeys (list and remove), recent sign-ins.
// The two-step flow follows Drive's settings (pages/settings/security.tsx TotpSection): setup ->
// enable with a code; off with a code; "set up again" with a code or a password step-up.
// With the server's switch on, password and email are changed on this account's own pages and
// the app names are "Drive and Pass"; with it off, the page is as it was.
import { useCallback, useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import QRCode from 'qrcode'
import { ApiError, BBButton, BBChip, BBInput, Icon, type MySignIn, type PasskeyInfo } from '@beebeeb/shared'
import { useToast } from '../../components/toast'
import { PASSKEY_SIGNS_IN_ONLY } from '../../lib/passkey-errors'
import { deletePasskey, disableTwoStep, enableTwoStep, getMySignIns, listPasskeys, setupTwoStep } from '../api'
import { PasswordStepUp } from '../password-step-up'
import { useSession } from '../session'
import { AccountShell, DRIVE_URL, PageHeader, Row, Spinner, useSignInSwitch } from '../shell'
import { SIGN_INS_HINT, SIGN_INS_OFF } from '../../lib/activity-words'
import { formatDateTime, formatDocumentDate } from '../../lib/dates'
import { userFriendlyError } from '../../lib/user-friendly-error'
import { needsConfirmation, passkeyRemovalMessage } from '../../lib/account-signin-changes'

/* ── Two-step sign-in ─────────────────────────────────────────────── */

type Step = 'idle' | 'setup' | 'backup'

function TwoStepRow() {
  const switchOn = useSignInSwitch() === 'on'
  const { showToast } = useToast()
  const { user, refresh } = useSession()
  const enabled = !!user?.totp_enabled
  const [step, setStep] = useState<Step>('idle')
  const [qr, setQr] = useState('')
  const [secret, setSecret] = useState('')
  const [backupCodes, setBackupCodes] = useState<string[]>([])
  const [code, setCode] = useState('')
  const [panel, setPanel] = useState<'none' | 'off' | 'again'>('none')
  const [stepUpOpen, setStepUpOpen] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  // When this set-up was shown, and whether an earlier code try's answer was lost: the server
  // keeps a set-up open for 15 minutes, so a second try within 14 minutes of a lost answer may
  // find it already enabled by that first try.
  const setupAt = useRef(0)
  const answerLost = useRef(false)
  const freshSetup = useRef(false)

  const reset = () => {
    setPanel('none')
    setCode('')
    setError('')
  }

  const runSetup = useCallback(async (opts?: { code?: string; confirmToken?: string }) => {
    const data = await setupTwoStep(opts)
    setSecret(data.secret)
    setBackupCodes(data.backup_codes)
    setQr(await QRCode.toDataURL(data.qr_uri, { width: 180, margin: 1 }))
    setCode('')
    freshSetup.current = !opts
    setupAt.current = Date.now()
    answerLost.current = false
    setStep('setup')
  }, [])

  const handleStart = async () => {
    setError('')
    setBusy(true)
    try {
      await runSetup()
    } catch (err) {
      if (err instanceof ApiError && err.code === 'confirmation_required') {
        // Turned on somewhere else a moment ago: ask for a code first.
        void refresh().catch(() => {})
        setPanel('again')
      } else {
        showToast({ icon: 'x', title: 'Could not start two-factor setup. Try again.', danger: true })
      }
    } finally {
      setBusy(false)
    }
  }

  const handleAgainWithCode = async () => {
    setError('')
    setBusy(true)
    try {
      await runSetup({ code })
      setPanel('none')
    } catch (err) {
      setError(err instanceof ApiError && err.code === 'invalid_totp_code'
        ? 'That code did not work. Try the newest code in your app.'
        : 'Could not check that code. Try again, or use your password instead.')
    } finally {
      setBusy(false)
    }
  }

  const handleStepUp = async (confirmToken: string) => {
    setStepUpOpen(false)
    setError('')
    try {
      await runSetup({ confirmToken })
      setPanel('none')
    } catch {
      showToast({ icon: 'x', title: 'Could not start two-factor setup. Try again.', danger: true })
    }
  }

  const handleEnable = async () => {
    setError('')
    setBusy(true)
    let ranOut = false
    try {
      await enableTwoStep(code).catch((err) => {
        if (err instanceof ApiError && (err.status === 0 || err.status >= 500)) {
          answerLost.current = true
          throw err
        }
        if (!freshSetup.current && err instanceof ApiError && err.status === 400 && err.message.includes('already enabled')) {
          if (answerLost.current && Date.now() - setupAt.current < 14 * 60_000) return
          ranOut = true
          return
        }
        throw err
      })
      if (ranOut) {
        setError('This set-up ran out. Press Cancel and start again.')
        return
      }
      setStep('backup')
      void refresh().catch(() => {})
    } catch (err) {
      setError(err instanceof ApiError && err.code === 'invalid_totp_code'
        ? 'That code did not work. Try the newest code in your app.'
        : userFriendlyError(err))
    } finally {
      setBusy(false)
    }
  }

  const handleDisable = async () => {
    setError('')
    setBusy(true)
    try {
      await disableTwoStep(code)
      reset()
      showToast({ icon: 'check', title: 'Two-factor authentication turned off' })
      void refresh().catch(() => {})
    } catch (err) {
      setError(err instanceof ApiError && err.code === 'invalid_totp_code'
        ? 'That code did not work. Try the newest code in your app.'
        : userFriendlyError(err))
    } finally {
      setBusy(false)
    }
  }

  const copyBackupCodes = async () => {
    const text = backupCodes.map((c, i) => `${String(i + 1).padStart(2, '0')}. ${c}`).join('\n')
    try {
      await navigator.clipboard.writeText(`Beebeeb backup codes\n\n${text}\n\nEach code works once.`)
    } catch {
      showToast({ icon: 'x', title: 'Could not copy the codes', description: 'Write them down, or select and copy them yourself.', danger: true })
      return
    }
    setTimeout(() => { navigator.clipboard.writeText('').catch(() => {}) }, 60000)
    showToast({ icon: 'check', title: 'Backup codes copied' })
  }

  const stepUp = (
    <PasswordStepUp
      open={stepUpOpen}
      onConfirmed={(t) => void handleStepUp(t)}
      onClose={() => setStepUpOpen(false)}
      description="Enter your password to set up two-factor authentication again."
      submitLabel="Continue"
    />
  )

  const codeInput = (
    <BBInput
      value={code}
      onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
      placeholder="6-digit code"
      inputMode="numeric"
      autoComplete="one-time-code"
      aria-label="6-digit code"
      className="max-w-[200px] font-mono"
      maxLength={6}
    />
  )

  if (step === 'setup') {
    return (
      <Row label="Two-factor authentication" hint="Scan the code with your authenticator app, then type the 6 digits it shows.">
        <div className="flex flex-col gap-4 max-w-[420px]">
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
            {codeInput}
            {error && <div className="text-xs text-red-text">{error}</div>}
          </div>
          <div className="flex gap-2">
            <BBButton size="sm" variant="amber" onClick={handleEnable} disabled={code.length < 6 || busy}>
              Turn on two-factor
            </BBButton>
            <BBButton size="sm" variant="ghost" onClick={() => { setStep('idle'); reset() }}>
              Cancel
            </BBButton>
          </div>
        </div>
        {stepUp}
      </Row>
    )
  }

  if (step === 'backup') {
    return (
      <Row label="Two-factor authentication" hint="Save these backup codes now. They are shown only once.">
        <div className="flex flex-col gap-3 max-w-[420px]">
          <div className="p-4 bg-paper-2 border border-line rounded-lg">
            <div className="grid grid-cols-2 gap-x-6 gap-y-2">
              {backupCodes.map((c, i) => (
                <div key={c} className="flex items-baseline gap-2">
                  <span className="font-mono text-[10px] text-ink-4 w-4 text-right select-none">{i + 1}.</span>
                  <span className="font-mono text-[14px] font-medium text-ink tracking-wide">{c}</span>
                </div>
              ))}
            </div>
            <div className="mt-3 pt-3 border-t border-line">
              <BBButton size="sm" variant="ghost" onClick={() => void copyBackupCodes()} className="gap-1.5">
                <Icon name="copy" size={11} />
                Copy all codes
              </BBButton>
            </div>
          </div>
          <p className="text-[11px] text-ink-3 leading-relaxed">
            Keep them in a password manager or on paper. If you lose your phone, each code signs you in once.
          </p>
          <BBButton
            size="sm"
            variant="amber"
            onClick={() => {
              setStep('idle')
              reset()
              setQr('')
              setBackupCodes([])
              showToast({ icon: 'check', title: 'Two-factor authentication turned on' })
            }}
          >
            I've saved these codes
          </BBButton>
        </div>
        {stepUp}
      </Row>
    )
  }

  return (
    <Row
      label="Two-factor authentication"
      hint={
        switchOn
          ? 'After your password, also ask for a code from an authenticator app. Asked whenever you sign in to Drive and Pass with your password.'
          : 'After your password, also ask for a code from an authenticator app. Asked whenever you sign in to Drive or Station with your password.'
      }
    >
      {enabled ? (
        <div className="flex flex-col gap-2 max-w-[420px]">
          <div className="flex flex-wrap items-center gap-2">
            <BBChip variant="green">On</BBChip>
            <BBButton size="sm" variant="ghost" onClick={() => { const next = panel === 'off' ? 'none' : 'off'; reset(); setPanel(next) }}>
              Turn off
            </BBButton>
            <BBButton size="sm" variant="ghost" onClick={() => { const next = panel === 'again' ? 'none' : 'again'; reset(); setPanel(next) }}>
              Set up again
            </BBButton>
          </div>
          {panel === 'off' && (
            <div className="flex flex-col gap-2 p-3 bg-paper-2 border border-line rounded-md">
              <p className="text-[12.5px] text-ink-2">Type the current code from your authenticator app to turn two-factor authentication off.</p>
              {codeInput}
              {error && <div className="text-xs text-red-text">{error}</div>}
              <div className="flex gap-2">
                <BBButton size="sm" variant="danger" onClick={handleDisable} disabled={code.length < 6 || busy}>
                  Turn off two-factor
                </BBButton>
                <BBButton size="sm" variant="ghost" onClick={reset}>Cancel</BBButton>
              </div>
            </div>
          )}
          {panel === 'again' && (
            <div className="flex flex-col gap-2 p-3 bg-paper-2 border border-line rounded-md">
              <p className="text-[12.5px] text-ink-2">
                Type the current code from your app to set it up again. This replaces your key and backup codes.
              </p>
              {codeInput}
              {error && <div className="text-xs text-red-text">{error}</div>}
              <div className="flex flex-wrap items-center justify-between gap-3">
                <button
                  type="button"
                  onClick={() => { setError(''); setStepUpOpen(true) }}
                  className="text-[12px] text-ink-3 hover:text-ink transition-colors cursor-pointer"
                >
                  Use your password instead
                </button>
                <div className="flex gap-2">
                  <BBButton size="sm" variant="ghost" onClick={reset}>Cancel</BBButton>
                  <BBButton size="sm" variant="amber" onClick={handleAgainWithCode} disabled={code.length < 6 || busy}>
                    Continue
                  </BBButton>
                </div>
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="flex flex-col items-start gap-2">
          <div className="flex items-center gap-2">
            <BBChip>Off</BBChip>
            <BBButton size="sm" onClick={handleStart} disabled={busy}>Turn on</BBButton>
          </div>
        </div>
      )}
      {stepUp}
    </Row>
  )
}

/* ── Passkeys ─────────────────────────────────────────────────────── */

function PasskeysRow() {
  const switchOn = useSignInSwitch() === 'on'
  const { showToast } = useToast()
  const [passkeys, setPasskeys] = useState<PasskeyInfo[] | null | 'error'>(null)
  const [removing, setRemoving] = useState<string | null>(null)
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null)

  useEffect(() => {
    listPasskeys().then(setPasskeys).catch(() => setPasskeys('error'))
  }, [])

  const handleRemove = async (id: string, confirmToken?: string) => {
    try {
      await deletePasskey(id, confirmToken)
      setPasskeys((prev) => (Array.isArray(prev) ? prev.filter((p) => p.id !== id) : prev))
      setRemoving(null)
      showToast({ icon: 'check', title: 'Passkey removed' })
    } catch (err) {
      if (!confirmToken && needsConfirmation(err)) {
        setConfirmRemove(id)
        return
      }
      showToast({ icon: 'x', title: 'Could not remove the passkey', description: passkeyRemovalMessage(err), danger: true })
    }
  }

  return (
    <Row
      label="Passkeys"
      hint={
        switchOn ? (
          <>
            Sign in to Drive and Pass with your device's fingerprint or face instead of a password. Add or remove
            them on the <Link to="/passkeys" className="text-amber-deep hover:underline">passkeys page</Link>.
          </>
        ) : (
          <>Sign in to Drive with your device's fingerprint or face instead of a password. Add new ones <a href={`${DRIVE_URL}/settings/security`} className="text-amber-deep hover:underline">in Drive</a>.</>
        )
      }
    >
      {passkeys === null ? (
        <Spinner />
      ) : passkeys === 'error' ? (
        <p className="text-[12.5px] text-ink-3 py-1.5">Could not load your passkeys. Reload to try again.</p>
      ) : passkeys.length === 0 ? (
        <p className="text-[12.5px] text-ink-3 py-1.5">No passkeys yet.</p>
      ) : (
        <ul className="flex flex-col gap-2 max-w-[480px]">
          {passkeys.map((pk) => (
            <li key={pk.id} className="flex flex-col gap-1">
              <div className="flex items-center gap-2 px-3 py-2 bg-paper-2 border border-line rounded-md">
                <Icon name="key" size={13} className="text-amber-deep shrink-0" />
                <div className="flex-1 min-w-0">
                  <div className="text-[13px] font-medium text-ink truncate">{pk.name || 'Passkey'}</div>
                  <div className="text-[11px] font-mono text-ink-3">
                    Added {pk.created_at ? formatDocumentDate(pk.created_at) : '—'}
                  </div>
                  {pk.prf === false && (
                    <div className="text-[11px] text-ink-3 mt-0.5">{PASSKEY_SIGNS_IN_ONLY}</div>
                  )}
                </div>
                <BBButton size="sm" variant="ghost" onClick={() => setRemoving(pk.id)}>Remove</BBButton>
              </div>
              {removing === pk.id && (
                <div className="flex flex-wrap items-center gap-2 px-3 py-2 rounded-md border border-red/30 bg-red/5">
                  <span className="text-xs text-ink-2 flex-1">This passkey will no longer sign you in.</span>
                  <BBButton size="sm" variant="danger" onClick={() => void handleRemove(pk.id)}>Remove passkey</BBButton>
                  <BBButton size="sm" variant="ghost" onClick={() => setRemoving(null)}>Cancel</BBButton>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      <PasswordStepUp
        open={confirmRemove !== null}
        onConfirmed={(t) => {
          const id = confirmRemove
          setConfirmRemove(null)
          if (id) void handleRemove(id, t)
        }}
        onClose={() => setConfirmRemove(null)}
        description="Enter your password to remove this passkey."
        submitLabel="Remove passkey"
      />
    </Row>
  )
}

/* ── Recent sign-ins ──────────────────────────────────────────────── */

function deviceLabel(ua: string | null): string {
  if (!ua) return 'Unknown device'
  const m = ua.match(/(Edg|Chrome|Firefox|Safari|Opera)\/[\d.]+/i)
  const browser = m ? (m[1] === 'Edg' ? 'Edge' : m[1]) : 'Browser'
  if (/iphone|ipad|ios/i.test(ua)) return `${browser} on iOS`
  if (/android/i.test(ua)) return `${browser} on Android`
  if (/mac os|macintosh/i.test(ua)) return `${browser} on macOS`
  if (/windows/i.test(ua)) return `${browser} on Windows`
  if (/linux/i.test(ua)) return `${browser} on Linux`
  return browser
}

function SignInsRow() {
  const [state, setState] = useState<{ optedIn: boolean; list: MySignIn[] } | 'loading' | 'error'>('loading')

  useEffect(() => {
    getMySignIns()
      .then((r) => setState({ optedIn: r.opted_in, list: r.sign_ins }))
      .catch(() => setState('error'))
  }, [])

  return (
    <Row label="Recent sign-ins" hint={SIGN_INS_HINT}>
      <div className="max-w-[640px] w-full">
        {state === 'loading' ? (
          <Spinner />
        ) : state === 'error' ? (
          <p className="text-[12.5px] text-ink-3">Could not load your sign-ins. Reload the page to try again.</p>
        ) : !state.optedIn ? (
          <div className="flex items-start gap-2.5 p-3 rounded-md bg-paper-2 border border-line">
            <Icon name="eye-off" size={13} className="text-ink-3 shrink-0 mt-0.5" />
            <p className="text-[12.5px] text-ink-2 leading-relaxed">
              {SIGN_INS_OFF}{' '}
              <a href={`${DRIVE_URL}/settings/privacy`} className="text-amber-deep hover:underline">Drive's privacy settings</a>.
            </p>
          </div>
        ) : state.list.length === 0 ? (
          <p className="text-[12.5px] text-ink-3">No sign-ins recorded yet.</p>
        ) : (
          <ul className="border border-line rounded-md overflow-hidden">
            {state.list.map((s, i) => (
              <li key={i} className="flex items-center gap-3 px-3 py-2 border-b border-line last:border-b-0 text-[12.5px]">
                <span className="flex-1 min-w-0">
                  <span className="block text-ink-2 truncate">{deviceLabel(s.user_agent)}</span>
                  <span className="block font-mono text-[11px] text-ink-3">
                    {formatDateTime(s.at)}
                    {s.country_code && <> · {s.country_code}</>}
                  </span>
                </span>
                {s.success ? (
                  <BBChip variant="green">Signed in</BBChip>
                ) : (
                  <span className="inline-flex items-center px-sm py-xs text-xs font-medium rounded-sm bg-red/10 text-red-text">Failed</span>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </Row>
  )
}

export function Security() {
  const switchOn = useSignInSwitch() === 'on'
  return (
    <AccountShell>
      <PageHeader title="Security" subtitle="How you sign in to Beebeeb, and the sign-ins we have seen." />
      <TwoStepRow />
      <PasskeysRow />
      <SignInsRow />
      {switchOn ? (
        <>
          <Row label="Password" hint="Your password also unlocks your encryption keys. Change it here for your whole account.">
            <Link to="/password" className="inline-flex">
              <BBButton size="sm" type="button">Change password</BBButton>
            </Link>
          </Row>
          <Row label="Email" hint="The address you sign in with and where account mail goes.">
            <Link to="/email" className="inline-flex">
              <BBButton size="sm" type="button">Change email</BBButton>
            </Link>
          </Row>
        </>
      ) : (
        <Row label="Password" hint="Your password also unlocks your encryption keys, so you change it in Drive.">
          <a href={`${DRIVE_URL}/settings/security`} className="inline-flex">
            <BBButton size="sm" type="button">Change password in Drive</BBButton>
          </a>
        </Row>
      )}
    </AccountShell>
  )
}
