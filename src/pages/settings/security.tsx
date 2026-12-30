// The settings security page: password, 2FA, and passkeys.
import { useState, useCallback, useRef } from 'react'
import { Link } from 'react-router-dom'
import { SettingsShell, SettingsHeader, SettingsRow } from '../../components/settings-shell'
import { BBButton } from '@beebeeb/shared'
import { BBChip } from '@beebeeb/shared'
import { BBInput } from '@beebeeb/shared'
import { Icon } from '@beebeeb/shared'
import { useToast } from '../../components/toast'
import { useKeys } from '../../lib/key-context'
import { useAuth } from '../../lib/auth-context'
import { known, knownEpoch, readKnown, remember, useKnown } from '../../lib/account-known'
import { userFriendlyError } from '../../lib/user-friendly-error'
import { ChangePasswordDialog } from '../../components/change-password-dialog'
import { StepUpAuth } from '../../components/step-up-auth'
import {
  getAccountSessions, revokeAccountSession,
  listPasskeys,
  setup2fa, enable2fa, disable2fa,
  ApiError,
  getMe,
  getMySignIns,
  type AccountSession, type PasskeyInfo,
} from '../../lib/api'
import { getVaultTTL, setVaultTTL, TTL_OPTIONS } from '../../lib/session-persist'
import { PasskeyCopyNotice } from '../../components/passkey-copy-notice'
import { useAddPasskeyFlow } from '../../hooks/use-add-passkey-flow'
import { PASSKEY_SIGNS_IN_ONLY, passkeyAddedMessage } from '../../lib/passkey-errors'
import QRCode from 'qrcode'
import { formatDateTime, formatDocumentDate } from '../../lib/dates'
import { accountPageUrl } from '../../lib/account-signin'
import { useSignInSwitch } from '../login'
import { needsConfirmation, passkeyRemovalMessage, removePasskey, signOutEverywhereElse } from '../../lib/account-signin-changes'

const SESSIONS_KEY = 'account-sessions'

/* ── Master key ────────────────────────────── */

function RecoveryPhraseSection() {
  return (
    <SettingsRow
      label="Master key"
      hint="Your master key (12 words) is the only way to recover your account if you lose your password."
    >
      <div className="flex flex-col gap-3 max-w-[460px]">
        <div className="flex items-center gap-2">
          <Icon name="check" size={14} className="text-green-text" />
          <span className="text-[14px] text-ink">Master key saved during account setup</span>
        </div>
        <p className="text-[12px] text-ink-3 mt-1">
          If you need your master key, check your password manager or printed copy.
        </p>
        <div className="flex items-start gap-2.5 rounded-md border border-line bg-paper-2 px-3 py-2.5">
          <Icon name="file-text" size={13} className="text-ink-3 shrink-0 mt-0.5" />
          <p className="text-[12px] text-ink-2 leading-relaxed">
            Your master key was shown once during onboarding. If you downloaded it then, keep it safe. It cannot be shown again.
          </p>
        </div>
        <p className="text-[11px] text-ink-3 leading-relaxed">
          We cannot retrieve, reset, or regenerate your master key.
          This is by design — zero-knowledge means only you have access.
        </p>
      </div>
    </SettingsRow>
  )
}

/* ── Recent sign-ins ─────────────────────────────── */

function deviceLabel(ua: string | null): string {
  if (!ua) return 'Unknown device'
  // Compact UA → "Browser on OS"
  const m = ua.match(/(Chrome|Firefox|Safari|Edge|Opera)\/[\d.]+/i)
  const browser = m ? m[1] : 'Browser'
  if (/iphone|ios/i.test(ua)) return `${browser} on iOS`
  if (/android/i.test(ua)) return `${browser} on Android`
  if (/mac os|macintosh/i.test(ua)) return `${browser} on macOS`
  if (/windows/i.test(ua)) return `${browser} on Windows`
  if (/linux/i.test(ua)) return `${browser} on Linux`
  return browser
}

function RecentSignInsSection() {
  const { value, loading } = useKnown('sign-ins', getMySignIns)
  const optedIn = value?.opted_in ?? false
  const signIns = value?.sign_ins ?? []
  const error = value === undefined ? 'Could not load sign-in history.' : null

  return (
    <SettingsRow
      label="Recent sign-ins"
      hint="The last 10 sign-ins on your account. Available when activity tracking is enabled."
    >
      <div className="max-w-[640px] w-full">
        {loading ? (
          <div className="h-8 flex items-center">
            <span className="w-3.5 h-3.5 border-2 border-line-2 border-t-ink-3 rounded-full animate-spin" />
          </div>
        ) : error ? (
          <span className="text-[12.5px] text-ink-3">{error}</span>
        ) : !optedIn ? (
          <div className="flex items-start gap-2.5 p-3 rounded-md bg-paper-2 border border-line">
            <Icon name="eye-off" size={13} className="text-ink-3 shrink-0 mt-0.5" />
            <p className="text-[12.5px] text-ink-2 leading-relaxed">
              Enable activity tracking in <Link to="/settings/privacy" className="text-amber-deep hover:underline">Privacy &amp; data</Link> to see sign-in history.
            </p>
          </div>
        ) : signIns.length === 0 ? (
          <p className="text-[12.5px] text-ink-3">No sign-ins recorded yet.</p>
        ) : (
          <div className="border border-line rounded-md overflow-hidden">
            <table className="w-full text-[12.5px]">
              <thead className="bg-paper-2 border-b border-line">
                <tr className="text-left text-[11px] text-ink-3 uppercase tracking-wider">
                  <th className="px-3 py-2 font-medium">Time</th>
                  <th className="px-3 py-2 font-medium">Device</th>
                  <th className="px-3 py-2 font-medium">Country</th>
                  <th className="px-3 py-2 font-medium">Status</th>
                </tr>
              </thead>
              <tbody>
                {signIns.map((s, i) => (
                  <tr key={i} className="border-b border-line last:border-b-0">
                    <td className="px-3 py-2 font-mono text-[11.5px] text-ink-2">{formatDateTime(s.at)}</td>
                    <td className="px-3 py-2 text-ink-2">{deviceLabel(s.user_agent)}</td>
                    <td className="px-3 py-2 font-mono text-ink-3">{s.country_code ?? '—'}</td>
                    <td className="px-3 py-2">
                      {s.success ? (
                        <BBChip variant="green">Success</BBChip>
                      ) : (
                        <span className="inline-flex items-center px-sm py-xs text-xs font-medium rounded-sm bg-red/10 text-red-text">
                          Failed
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </SettingsRow>
  )
}

/* ── Master password ─────────────────────────────── */

function MasterPasswordSection() {
  const [open, setOpen] = useState(false)
  const { showToast } = useToast()

  return (
    <>
      <SettingsRow
        label="Master password"
        hint="Used to decrypt your key bundle. Argon2id — memory-hard on your device."
      >
        <div className="flex items-center gap-3">
          <span className="font-mono text-xs text-ink-3" style={{ letterSpacing: '0.15em' }}>
            ••••••••••••••••••••••••
          </span>
          <BBButton size="sm" onClick={() => setOpen(true)}>Change password</BBButton>
        </div>
      </SettingsRow>
      <ChangePasswordDialog
        open={open}
        onClose={() => setOpen(false)}
        onSuccess={() => {
          showToast({ icon: 'check', title: 'Password changed', description: 'All other sessions have been signed out' })
          readKnown(SESSIONS_KEY, getAccountSessions, 0).catch(() => {})
        }}
      />
    </>
  )
}

/* ── Vault timeout ──────────────────────────────── */

function VaultTimeoutSection() {
  const [ttl, setTtl] = useState(() => getVaultTTL())
  const { showToast } = useToast()

  const handleChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
    const val = parseInt(e.target.value, 10)
    setTtl(val)
    setVaultTTL(val)
    showToast({
      icon: 'check',
      title: 'Stay unlocked updated',
      description: val === 0 ? 'Password required on every refresh' : `Stay unlocked for up to ${TTL_OPTIONS.find(o => o.value === val)?.label ?? 'custom duration'} of inactivity on this browser`,
    })
  }

  return (
    <SettingsRow
      label="Stay unlocked"
      hint="How long you can stay idle before this browser asks you to unlock again. Any activity resets the clock — up to 60 minutes."
    >
      <select
        aria-label="Stay unlocked"
        value={ttl}
        onChange={handleChange}
        className="rounded-md border border-line bg-paper px-3 py-2 text-[13px] text-ink font-sans cursor-pointer"
      >
        {TTL_OPTIONS.map(opt => (
          <option key={opt.value} value={opt.value}>{opt.label}</option>
        ))}
      </select>
    </SettingsRow>
  )
}

/* ── Passkeys ────────────────────────────────────── */

function PasskeysSection() {
  const { showToast } = useToast()
  const { getMasterKey, isUnlocked, forgetRemovedPasskeyVault } = useKeys()
  const { value: stored, loading, error: loadError, reload } = useKnown('passkeys', listPasskeys)
  const passkeys = stored ?? []
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [confirmFor, setConfirmFor] = useState<string | null>(null)
  const [removing, setRemoving] = useState(false)

  // Task 1493: adding a passkey now requires a fresh step-up (password, or
  // a passkey assertion for passkey-only accounts) before the server will
  // issue a registration challenge. `useAddPasskeyFlow` owns the step-up
  // modal + the WebAuthn create ceremony + the master key copy —
  // shared with passkey-setup.tsx and security.tsx.
  const { stepUpOpen, copyNotice, adding, requestAddPasskey, closeStepUp, handleStepUpConfirmed } = useAddPasskeyFlow({
    isUnlocked,
    getMasterKey,
    onAdded: (info, opensFiles) => {
      const list = known<PasskeyInfo[]>('passkeys')
      if (list) remember(knownEpoch(), 'passkeys', [...list, info])
      else void reload()
      showToast({ icon: 'check', title: passkeyAddedMessage(opensFiles) })
    },
    onError: (message) => {
      showToast({ icon: 'x', title: message, danger: true })
    },
  })

  const handleAdd = useCallback(() => {
    requestAddPasskey()
  }, [requestAddPasskey])

  const handleDelete = useCallback(async (id: string, confirmToken?: string) => {
    if (removing) return
    setRemoving(true)
    const epoch = knownEpoch()
    try {
      await removePasskey(id, confirmToken)
      void forgetRemovedPasskeyVault()
      remember(epoch, 'passkeys', (known<PasskeyInfo[]>('passkeys') ?? []).filter((p) => p.id !== id))
      setDeletingId(null)
      showToast({ icon: 'check', title: 'Passkey removed' })
    } catch (err) {
      if (!confirmToken && needsConfirmation(err)) {
        setConfirmFor(id)
        return
      }
      showToast({ icon: 'x', title: 'Could not remove the passkey', description: passkeyRemovalMessage(err), danger: true })
    } finally {
      setRemoving(false)
    }
  }, [removing, showToast, forgetRemovedPasskeyVault])

  return (
    <SettingsRow
      label="Passkeys"
      hint="Sign in with your device's biometrics instead of a password."
    >
      <StepUpAuth
        open={stepUpOpen}
        onConfirmed={handleStepUpConfirmed}
        onClose={closeStepUp}
        description="Confirm your identity before adding a new passkey."
        submitLabel="Continue"
      />
      <StepUpAuth
        open={confirmFor !== null}
        onConfirmed={(token) => {
          const id = confirmFor
          setConfirmFor(null)
          if (id) void handleDelete(id, token)
        }}
        onClose={() => setConfirmFor(null)}
        description="Confirm it is you before removing this passkey."
        submitLabel="Remove passkey"
      />
      <PasskeyCopyNotice {...copyNotice} />
      <div className="flex flex-col gap-2 max-w-[420px]">
        {passkeys.map((pk) => (
          <div key={pk.id ?? ''} className="flex flex-col gap-1">
            <div
              data-testid="passkey-row"
              className="flex items-center gap-2 px-3 py-2 bg-paper-2 border border-line rounded-md"
            >
              <Icon name="key" size={13} className="text-amber-deep shrink-0" />
              <div className="flex-1 min-w-0">
                <div className="text-[13px] font-medium text-ink truncate">{pk.name ?? '—'}</div>
                <div className="text-[11px] font-mono text-ink-3">
                  Added {pk.created_at ? formatDocumentDate(pk.created_at) : '—'}
                </div>
                {pk.prf === false && (
                  <div className="text-[11px] text-ink-3 mt-0.5">{PASSKEY_SIGNS_IN_ONLY}</div>
                )}
              </div>
              <BBButton
                size="sm"
                variant="ghost"
                onClick={() => setDeletingId(pk.id ?? null)}
              >
                Remove
              </BBButton>
            </div>
            {pk.id && deletingId === pk.id && (
              <div className="flex items-center gap-2 px-3 py-2 rounded-md border border-red/30 bg-red/5">
                <span className="text-xs text-ink-2 flex-1">Remove this passkey?</span>
                <BBButton size="sm" variant="danger" onClick={() => handleDelete(pk.id)} disabled={removing}>
                  Confirm
                </BBButton>
                <BBButton size="sm" variant="ghost" onClick={() => setDeletingId(null)}>
                  Cancel
                </BBButton>
              </div>
            )}
          </div>
        ))}
        {stored === undefined && loading && (
          <div className="h-8 flex items-center">
            <span className="w-3.5 h-3.5 border-2 border-line-2 border-t-ink-3 rounded-full animate-spin" />
          </div>
        )}
        {stored === undefined && !loading && loadError !== null && (
          <div className="flex items-center gap-2">
            <span className="text-[12.5px] text-ink-3">Could not load your passkeys.</span>
            <BBButton size="sm" variant="ghost" onClick={() => void reload()}>Try again</BBButton>
          </div>
        )}
        {stored !== undefined && passkeys.length === 0 && (
          <span className="text-[12.5px] text-ink-3">No passkeys yet.</span>
        )}
        <BBButton size="sm" variant="ghost" onClick={handleAdd} disabled={adding}>
          <Icon name="plus" size={12} className="mr-1.5" />
          {adding ? 'Adding...' : 'Add passkey'}
        </BBButton>
      </div>
    </SettingsRow>
  )
}

/* ── TOTP / 2FA ──────────────────────────────────── */

type TotpStep = 'idle' | 'setup' | 'verify' | 'backup'

/** Only a wrong code is called one; a lost connection or a limit says so itself. */
function codeError(err: unknown): string {
  return err instanceof ApiError && err.code === 'invalid_totp_code' ? 'Invalid code. Try again.' : userFriendlyError(err)
}

/**
 * Whether two-factor is on right now, asked after a try that failed for another reason than its
 * code: an earlier try can have gone through while its answer was lost. Null: could not ask.
 */
async function totpOnNow(err: unknown): Promise<boolean | null> {
  if (err instanceof ApiError && err.code === 'invalid_totp_code') return null
  return (await getMe().catch(() => null))?.totp_enabled ?? null
}

/**
 * Task 1610 — the settings row used to run its OWN `getMe()` fetch and start
 * `enabled` at `false` while it was in flight, so an already-enrolled account
 * briefly showed the "Set up" affordance on every mount. `useAuth()`'s
 * `user.totp_enabled` is already resolved by the time this renders —
 * `ProtectedRoute` (app.tsx) blocks on `loading` before any protected page,
 * including this one, ever mounts — so read it directly instead of a second,
 * racy round trip. This is also the "entry point" the task's repro item asked
 * to pin down: the race made "click Set up before the fetch settles" the only
 * way to send an ALREADY-enabled account into a bare `setup2fa()` call, which
 * the server correctly 403s (`confirmation_required` — server behavior is
 * correct, this fix removes the client's ability to hit it by mistake).
 */
export function TotpSection() {
  const { showToast } = useToast()
  const { user, refreshUser } = useAuth()
  const enabled = user?.totp_enabled ?? false
  const [step, setStep] = useState<TotpStep>('idle')
  const [qrDataUrl, setQrDataUrl] = useState('')
  const [secret, setSecret] = useState('')
  const [backupCodes, setBackupCodes] = useState<string[]>([])
  const [code, setCode] = useState('')
  // Mutually exclusive inline panels under the On-state row — only one of
  // "Turn off" / "Set up again" can be expanded at a time.
  const [panel, setPanel] = useState<'none' | 'disable' | 'reauth'>('none')
  const [disableCode, setDisableCode] = useState('')
  const [reauthCode, setReauthCode] = useState('')
  const [stepUpOpen, setStepUpOpen] = useState(false)
  const [error, setError] = useState('')
  // One request at a time: a second set-up would replace the secret of the code on screen.
  const [busy, setBusy] = useState(false)
  // Two-factor was off when this set-up began, so finding it on means this code turned it on.
  const [freshSetup, setFreshSetup] = useState(false)
  // When this set-up was shown, and whether an earlier code try's answer was lost: the server
  // keeps a set-up open for 15 minutes, so a second try within 14 minutes of a lost answer may
  // find it already enabled by that first try.
  const setupAt = useRef(0)
  const answerLost = useRef(false)

  /** The secret, its code and the backup codes stay no longer than their step. */
  const forgetSetup = useCallback(() => {
    setCode('')
    setSecret('')
    setQrDataUrl('')
    setBackupCodes([])
  }, [])

  /** Shared by the fresh-setup and the reauthenticated "set up again" paths —
   *  both end at the same QR/secret/backup-codes step. */
  const runSetup = useCallback(async (opts?: { code?: string; confirmToken?: string }) => {
    const data = await setup2fa(opts)
    const url = await QRCode.toDataURL(data.qr_uri, { width: 180, margin: 1 })
    setSecret(data.secret)
    setBackupCodes(data.backup_codes)
    setQrDataUrl(url)
    setFreshSetup(!opts)
    setupAt.current = Date.now()
    answerLost.current = false
    setStep('setup')
  }, [])

  const handleSetup = useCallback(async () => {
    setError('')
    setBusy(true)
    try {
      await runSetup()
    } catch (err) {
      // Defensive, not the primary fix: if the account turns out to already
      // have 2FA on (e.g. enabled in another tab moments ago) the server
      // still 403s `confirmation_required` here. Never show that raw error —
      // refresh the known status and drop into the same "set up again"
      // confirmation the On-state offers.
      if (err instanceof ApiError && err.code === 'confirmation_required') {
        refreshUser().catch(() => {})
        setPanel('reauth')
        return
      }
      showToast({ icon: 'x', title: 'Failed to start two-factor setup', danger: true })
    } finally {
      setBusy(false)
    }
  }, [runSetup, refreshUser, showToast])

  const handleReauthCode = useCallback(async () => {
    setError('')
    setBusy(true)
    try {
      await runSetup({ code: reauthCode })
      setPanel('none')
      setReauthCode('')
    } catch (err) {
      if (err instanceof ApiError && err.code === 'invalid_totp_code') {
        setError('Incorrect code. Try again.')
      } else {
        setError('Could not verify that code. Try again, or use your password instead.')
      }
    } finally {
      setBusy(false)
    }
  }, [reauthCode, runSetup])

  const handleStepUpConfirmed = useCallback(async (confirmToken: string) => {
    setStepUpOpen(false)
    setError('')
    setBusy(true)
    try {
      await runSetup({ confirmToken })
      setPanel('none')
      setReauthCode('')
    } catch {
      showToast({ icon: 'x', title: 'Failed to start two-factor setup', danger: true })
    } finally {
      setBusy(false)
    }
  }, [runSetup, showToast])

  const handleVerify = useCallback(async () => {
    setError('')
    setBusy(true)
    let ranOut = false
    try {
      await enable2fa(code).catch(async (err) => {
        if (freshSetup && (await totpOnNow(err)) === true) return
        if (err instanceof ApiError && (err.status === 0 || err.status >= 500)) {
          answerLost.current = true
          throw err
        }
        if (!freshSetup && err instanceof ApiError && err.status === 400 && err.message.includes('already enabled')) {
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
      // Refresh AuthProvider's `user` so anything deriving live state from
      // `user.totp_enabled` (e.g. the drive's welcome checklist, task 1527)
      // sees this immediately instead of the stale value from login/boot
      // until a full page reload (Codex review, PR #74).
      refreshUser().catch(() => {})
    } catch (err) {
      setError(codeError(err))
    } finally {
      setBusy(false)
    }
  }, [code, freshSetup, refreshUser])

  const handleBackupDone = useCallback(() => {
    setStep('idle')
    forgetSetup()
    showToast({ icon: 'check', title: 'Two-factor authentication enabled' })
    // The On-state chip reads straight from useAuth().user now, so it needs
    // the same refresh handleVerify already fires — belt and suspenders for
    // callers that land here without that refresh having settled yet.
    refreshUser().catch(() => {})
  }, [forgetSetup, showToast, refreshUser])

  const handleDisable = useCallback(async () => {
    setError('')
    setBusy(true)
    try {
      await disable2fa(disableCode).catch(async (err) => {
        if ((await totpOnNow(err)) !== false) throw err
      })
      setPanel('none')
      setDisableCode('')
      showToast({ icon: 'check', title: 'Two-factor authentication disabled' })
      // See handleVerify above — same stale-`user` fix (Codex review, PR #74).
      refreshUser().catch(() => {})
    } catch (err) {
      setError(codeError(err))
    } finally {
      setBusy(false)
    }
  }, [disableCode, showToast, refreshUser])

  // Rendered from every branch below (StepUpAuth itself no-ops while closed),
  // so "Use your password instead" works no matter which panel triggered it.
  const stepUpModal = (
    <StepUpAuth
      open={stepUpOpen}
      onConfirmed={handleStepUpConfirmed}
      onClose={() => setStepUpOpen(false)}
      description="Confirm your password to set up two-factor authentication again."
      submitLabel="Continue"
    />
  )

  if (step === 'setup') {
    return (
      <SettingsRow
        label="Two-factor authentication"
        hint="Scan the QR code with your authenticator app, then enter the 6-digit code."
      >
        <div className="flex flex-col gap-4 max-w-[420px]">
          {qrDataUrl && (
            <div className="flex gap-4 items-start">
              <div className="rounded-md border border-line p-1.5 bg-white shrink-0">
                <img src={qrDataUrl} alt="QR code" width={120} height={120} />
              </div>
              <div className="flex-1">
                <div className="text-[11px] text-ink-3 mb-1">Or enter manually:</div>
                <code className="text-[12px] font-mono text-ink-2 break-all">{secret}</code>
              </div>
            </div>
          )}
          <div className="flex flex-col gap-2">
            <BBInput
              value={code}
              onChange={(e) => setCode(e.target.value)}
              placeholder="6-digit code"
              className="max-w-[200px] font-mono"
              maxLength={6}
            />
            {error && <div className="text-xs text-red-text">{error}</div>}
          </div>
          <div className="flex gap-2">
            <BBButton size="sm" onClick={handleVerify} disabled={busy || code.length < 6}>
              Verify
            </BBButton>
            <BBButton size="sm" variant="ghost" onClick={() => { setStep('idle'); forgetSetup(); setError('') }} disabled={busy}>
              Cancel
            </BBButton>
          </div>
        </div>
        {stepUpModal}
      </SettingsRow>
    )
  }

  if (step === 'backup') {
    const copyBackupCodes = async () => {
      const text = backupCodes.map((c, i) => `${String(i + 1).padStart(2, '0')}. ${c}`).join('\n')
      const full = `Beebeeb — Two-factor backup codes\n${'─'.repeat(30)}\n\n${text}\n\nEach code can only be used once.\nGenerated: ${new Date().toISOString()}`
      try {
        await navigator.clipboard.writeText(full)
      } catch {
        showToast({ icon: 'x', title: 'Could not copy the codes', description: 'Write them down, or select and copy them yourself.', danger: true })
        return
      }
      // Auto-clear clipboard after 60s to limit exposure of backup codes
      setTimeout(() => { navigator.clipboard.writeText('').catch(() => {}) }, 60000)
      showToast({ icon: 'check', title: 'Backup codes copied to clipboard' })
    }

    return (
      <SettingsRow
        label="Two-factor authentication"
        hint="Save these backup codes. They won't be shown again."
      >
        <div className="flex flex-col gap-3 max-w-[420px]">
          <div className="p-4 bg-paper-2 border border-line rounded-lg">
            <div className="grid grid-cols-2 gap-x-6 gap-y-2">
              {backupCodes.map((c, i) => (
                <div key={i} className="flex items-baseline gap-2">
                  <span className="font-mono text-[10px] text-ink-4 w-4 text-right select-none">{i + 1}.</span>
                  <span className="font-mono text-[14px] font-medium text-ink tracking-wide">{c}</span>
                </div>
              ))}
            </div>
            <div className="mt-3 pt-3 border-t border-line flex items-center gap-2">
              <BBButton size="sm" variant="ghost" onClick={copyBackupCodes} className="gap-1.5">
                <Icon name="copy" size={11} />
                Copy all codes
              </BBButton>
            </div>
          </div>
          <div className="text-[11px] text-ink-3 leading-relaxed">
            Store these somewhere safe — a password manager or printed copy.
            Each code works once if you lose access to your authenticator app.
          </div>
          <BBButton size="sm" variant="amber" onClick={handleBackupDone}>I've saved these codes</BBButton>
        </div>
        {stepUpModal}
      </SettingsRow>
    )
  }

  return (
    <SettingsRow
      label="Two-factor authentication"
      hint="Add a second layer with an authenticator app."
    >
      {enabled ? (
        <div className="flex flex-col gap-2 max-w-[420px]">
          <div className="flex items-center gap-2">
            <BBChip variant="green">On</BBChip>
            <BBButton
              size="sm"
              variant="ghost"
              onClick={() => { setPanel(panel === 'disable' ? 'none' : 'disable'); setError('') }}
            >
              Turn off
            </BBButton>
            <BBButton
              size="sm"
              variant="ghost"
              onClick={() => { setPanel(panel === 'reauth' ? 'none' : 'reauth'); setError('') }}
            >
              Set up again
            </BBButton>
          </div>
          {panel === 'disable' && (
            <div className="flex flex-col gap-2 p-3 bg-paper-2 border border-line rounded-md">
              <div className="text-[12.5px] text-ink-2">Enter your current authenticator code to turn off two-factor authentication.</div>
              <BBInput
                value={disableCode}
                onChange={(e) => setDisableCode(e.target.value)}
                placeholder="6-digit code"
                className="max-w-[200px] font-mono"
                maxLength={6}
              />
              {error && <div className="text-xs text-red-text">{error}</div>}
              <div className="flex gap-2">
                <BBButton size="sm" variant="danger" onClick={handleDisable} disabled={busy || disableCode.length < 6}>
                  Turn off two-factor
                </BBButton>
                <BBButton size="sm" variant="ghost" onClick={() => { setPanel('none'); setDisableCode(''); setError('') }}>
                  Cancel
                </BBButton>
              </div>
            </div>
          )}
          {panel === 'reauth' && (
            <div className="flex flex-col gap-2 p-3 bg-paper-2 border border-line rounded-md">
              <div className="text-[12.5px] text-ink-2">
                Two-factor authentication is already on. Enter your current authenticator code to
                set it up again — this replaces your existing secret and backup codes.
              </div>
              <BBInput
                value={reauthCode}
                onChange={(e) => setReauthCode(e.target.value)}
                placeholder="6-digit code"
                className="max-w-[200px] font-mono"
                maxLength={6}
              />
              {error && <div className="text-xs text-red-text">{error}</div>}
              <div className="flex items-center justify-between gap-3">
                <button
                  type="button"
                  onClick={() => { setError(''); setStepUpOpen(true) }}
                  className="text-[12px] text-ink-3 hover:text-ink transition-colors cursor-pointer"
                >
                  Use your password instead
                </button>
                <div className="flex gap-2">
                  <BBButton size="sm" variant="ghost" onClick={() => { setPanel('none'); setReauthCode(''); setError('') }}>
                    Cancel
                  </BBButton>
                  <BBButton size="sm" variant="amber" onClick={handleReauthCode} disabled={busy || reauthCode.length < 6}>
                    Continue
                  </BBButton>
                </div>
              </div>
            </div>
          )}
        </div>
      ) : (
        <BBButton size="sm" onClick={handleSetup} disabled={busy}>Set up</BBButton>
      )}
      {stepUpModal}
    </SettingsRow>
  )
}

/* ── Add Device Panel ────────────────────────────── */
//
// Task 1528 (Guus ruling, 2026-09-25): "remove scan QR for now (not sure if
// it works)". The add-device-via-QR panel (formerly `AddDevicePanel`,
// generating a QR + 6-digit code for a new device to scan) is removed from
// this UI. Corrected 2026-09-25 (web #73 continuation, item 9): this
// comment previously claimed the QR-scanning half was "left in place, just
// unreferenced" in device-provision.tsx — that's wrong; it was actually
// DELETED from that file by the same 1528 change (jsQR, decryptFromQr, and
// all camera/scan state — see device-provision.tsx's own header comment
// and the PR #73 diff). Only src/lib/qr-crypto.ts's three exports
// (encryptForQr/decryptFromQr/generateCode) remain, as dead code with zero
// call sites anywhere in src/ as of this date.

/* ── Devices & sessions ──────────────────────────── */

// Task 1543 finding 4: the old `Session` shape (list_sessions) carried no
// device_name/kind/country, so every row rendered the literal word "Session"
// — a user responding to a suspected compromise had no way to tell which row
// was which device. Reuse the richer /api/v1/account/sessions endpoint
// (AccountSession: device_name, device_kind, country_code, last_active_at)
// that the orphaned AccountActivityPanel already consumed but nothing ever
// rendered.
function sessionDeviceIcon(kind: string): 'file-code' | 'settings' | 'link' | 'shield' | 'cloud' {
  switch (kind) {
    case 'cli': return 'file-code'
    case 'desktop': return 'settings'
    case 'api': return 'link'
    case 'ios':
    case 'android': return 'shield'
    default: return 'cloud'
  }
}

function timeAgoLabel(iso: string): string {
  const then = new Date(iso).getTime()
  const diffMs = Date.now() - then
  const mins = Math.floor(diffMs / 60_000)
  if (mins < 1) return 'Active just now'
  if (mins < 60) return `Active ${mins}m ago`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `Active ${hours}h ago`
  const days = Math.floor(hours / 24)
  if (days < 30) return `Active ${days}d ago`
  return `Active ${formatDocumentDate(iso)}`
}

/** The list after a sign-out: only what `keep` says is left. */
function keepSessions(epoch: unknown, keep: (s: AccountSession) => boolean) {
  const list = known<{ sessions: AccountSession[] }>(SESSIONS_KEY)
  if (list) remember(epoch, SESSIONS_KEY, { ...list, sessions: list.sessions.filter(keep) })
}

function DevicesSessionsSection() {
  const { showToast } = useToast()
  // The "Sign in a new device" row is shown only while the server's switch is on.
  const switchOn = useSignInSwitch() === 'on'
  const { value: stored, loading: sessionsLoading, error: sessionsError } = useKnown(SESSIONS_KEY, getAccountSessions)
  const sessions = stored?.sessions ?? []
  const [revoking, setRevoking] = useState<string | null>(null)
  const [signingOut, setSigningOut] = useState(false)
  const [revokingAll, setRevokingAll] = useState(false)
  const [confirmAllOpen, setConfirmAllOpen] = useState(false)

  const confirmRevoke = useCallback(async (id: string) => {
    if (signingOut) return
    setSigningOut(true)
    const epoch = knownEpoch()
    try {
      await revokeAccountSession(id).catch((err) => {
        // Already signed out: the answer to an earlier try was lost.
        if (!(err instanceof ApiError && err.status === 404)) throw err
      })
      keepSessions(epoch, (s) => s.id !== id)
      setRevoking(null)
      showToast({ icon: 'check', title: 'Device signed out' })
    } catch {
      showToast({ icon: 'x', title: 'Could not sign out that device', danger: true })
    } finally {
      setSigningOut(false)
    }
  }, [signingOut, showToast])

  // Task 1543 finding 1: this bulk action existed server-side and in a
  // client wrapper (revokeAllOtherSessions) but was reachable from NO
  // rendered page — every logout affordance in the app only ever signed out
  // the current session, one at a time. A user who suspects their account is
  // compromised needs to kill every OTHER session in one action.
  const handleRevokeAll = useCallback(async (confirmToken?: string) => {
    setRevokingAll(true)
    const epoch = knownEpoch()
    try {
      const result = await signOutEverywhereElse(confirmToken)
      keepSessions(epoch, (s) => s.is_current)
      const n = result.revoked
      showToast({ icon: 'check', title: n === null ? 'Signed out of your other sessions' : `Signed out of ${n} other ${n === 1 ? 'session' : 'sessions'}` })
    } catch (err) {
      if (!confirmToken && needsConfirmation(err)) {
        setConfirmAllOpen(true)
        return
      }
      showToast({ icon: 'x', title: 'Could not sign out the other sessions', description: userFriendlyError(err), danger: true })
    } finally {
      setRevokingAll(false)
    }
  }, [showToast])

  const otherSessionsCount = sessions.filter((s) => !s.is_current).length

  return (
    <SettingsRow
      label="Devices & sessions"
      hint="Every device holding an active session."
    >
      <div className="flex flex-col gap-2 max-w-[480px]">
        {switchOn && (
      <a
        href={accountPageUrl('/device')}
        data-testid="new-device-entry-devices"
        className="flex items-center gap-3.5 rounded-xl border border-line bg-paper shadow-1 px-4 py-3.5 max-w-[480px] hover:bg-paper-2 transition-colors"
      >
        <span className="w-10 h-10 rounded-lg bg-paper-2 flex items-center justify-center text-ink-2 shrink-0">
          <Icon name="plus" size={18} />
        </span>
        <span className="flex-1 min-w-0">
          <span className="block text-[15px] font-semibold text-ink">Sign in a new device</span>
          <span className="block text-[13px] text-ink-3">Type the code it shows</span>
        </span>
        <Icon name="chevron-right" size={16} className="text-ink-3" />
      </a>
        )}
        {!sessionsLoading && otherSessionsCount > 0 && (
          <div className="flex justify-end mb-0.5">
            <BBButton
              size="sm"
              variant="ghost"
              onClick={() => void handleRevokeAll()}
              disabled={revokingAll}
              className="text-ink-3 hover:text-red-text"
            >
              {revokingAll ? (
                <>
                  <span className="w-3 h-3 border-[1.5px] border-current border-t-transparent rounded-full animate-spin mr-1.5 inline-block" />
                  Signing out…
                </>
              ) : 'Sign out everywhere else'}
            </BBButton>
          </div>
        )}
        {sessionsLoading ? (
          <div className="h-8 flex items-center">
            <span className="w-3.5 h-3.5 border-2 border-line-2 border-t-ink-3 rounded-full animate-spin" />
          </div>
        ) : stored === undefined ? (
          <span className="text-[12.5px] text-ink-3">{userFriendlyError(sessionsError)}</span>
        ) : sessions.length === 0 ? (
          <div className="text-[12.5px] text-ink-3 py-2">No active sessions</div>
        ) : (
          sessions.map((s) => (
            <div key={s.id} className="flex flex-col gap-1">
              <div className="flex items-center gap-2.5 px-3 py-2 bg-paper-2 border border-line rounded-md">
                <div
                  className="w-6 h-6 rounded-md flex items-center justify-center border shrink-0"
                  style={{
                    background: s.is_current ? 'var(--color-ink)' : 'var(--color-paper-3)',
                    borderColor: s.is_current ? 'var(--color-ink)' : 'var(--color-line)',
                    color: s.is_current ? 'var(--color-amber)' : 'var(--color-ink-3)',
                  }}
                >
                  <Icon name={sessionDeviceIcon(s.device_kind)} size={11} />
                </div>
                <div className="flex-1 min-w-0">
                  <div className="text-[13px] font-medium text-ink flex items-center gap-1.5">
                    <span className="truncate">{s.device_name}</span>
                    {s.is_current && <BBChip variant="amber">Current</BBChip>}
                  </div>
                  <div className="text-[11px] font-mono text-ink-3">
                    {timeAgoLabel(s.last_active_at ?? s.created_at)}
                    {s.country_code && <> · {s.country_code}</>}
                  </div>
                </div>
                {!s.is_current && (
                  <BBButton size="sm" variant="ghost" onClick={() => setRevoking(s.id)}>
                    Sign out
                  </BBButton>
                )}
              </div>
              {revoking === s.id && (
                <div className="flex items-center gap-2 px-3 py-2 rounded-md border border-red/30 bg-red/5">
                  <span className="text-xs text-ink-2 flex-1">This device will be signed out.</span>
                  <BBButton size="sm" variant="danger" onClick={() => confirmRevoke(s.id)} disabled={signingOut}>
                    Sign out
                  </BBButton>
                  <BBButton size="sm" variant="ghost" onClick={() => setRevoking(null)}>
                    Cancel
                  </BBButton>
                </div>
              )}
            </div>
          ))
        )}
        <StepUpAuth
          open={confirmAllOpen}
          onConfirmed={(token) => {
            setConfirmAllOpen(false)
            void handleRevokeAll(token)
          }}
          onClose={() => setConfirmAllOpen(false)}
          description="Confirm it is you before signing out your other devices."
          submitLabel="Sign out others"
        />
      </div>
    </SettingsRow>
  )
}

/* ── Main security page ──────────────────────────── */

export function SettingsSecurity() {
  return (
    <SettingsShell activeSection="security">
      <SettingsHeader
        title="Security"
        subtitle="Your master key, sign-in methods, and active sessions."
      />
      <RecoveryPhraseSection />
      <RecentSignInsSection />
      <MasterPasswordSection />
      <VaultTimeoutSection />
      <PasskeysSection />
      <TotpSection />
      <DevicesSessionsSection />
    </SettingsShell>
  )
}
