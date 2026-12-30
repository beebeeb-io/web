// The change-password dialog: current/new password with ceremony feedback.
import { useState, useCallback, useEffect, useRef } from 'react'
import { useFocusTrap } from '../hooks/use-focus-trap'
import { BBButton } from '@beebeeb/shared'
import { BBInput, clearLegacyBearer, markSessionConfirmed } from '@beebeeb/shared'
import { Icon } from '@beebeeb/shared'
import { ApiError } from '@beebeeb/shared'
import { signInSwitchState } from '../lib/sign-in-switch'
import { holdSessionEnd } from '../lib/session-end-hold'
import {
  changePasswordOpaqueStart,
  changePasswordOpaqueFinish,
  confirmAction,
  getMe,
  IncorrectPasswordError,
} from '../lib/api'
import { useKeys } from '../lib/key-context'
import { useAuth } from '../lib/auth-context'
import { useToast } from './toast'
import { passwordNow } from '../lib/account-password-check'
import { userFriendlyError } from '../lib/user-friendly-error'
import {
  opaqueRegistrationStart,
  opaqueRegistrationFinish,
  computeRecoveryCheck,
  deriveX25519Public,
  toBase64,
  fromBase64,
} from '../lib/crypto'
import { checkPasswordBreached } from '../lib/breach-check'
import { clearPasswordVault, hasPasswordVault, wrapAndStore } from '../lib/vault'

/** How long an answer for the session before the change can still be on its way. */
const LATE_ANSWER_MS = 15_000

/** Lets the end of the session through again. When one came meanwhile it asks once more: a 401 to this question ends the session in the ordinary way. */
function release(hold: (() => boolean) | null): void {
  if (!hold?.()) return
  markSessionConfirmed()
  void getMe().catch(() => {})
}

interface ChangePasswordDialogProps {
  open: boolean
  onClose: () => void
  onSuccess?: (newSessionToken: string) => void
}

interface PasswordStrength {
  score: number // 0–4
  label: string
  color: string
}

function evaluateStrength(pw: string): PasswordStrength {
  if (pw.length === 0) return { score: 0, label: '', color: 'var(--color-line)' }
  let score = 0
  if (pw.length >= 12) score++
  if (pw.length >= 16) score++
  if (/[A-Z]/.test(pw) && /[a-z]/.test(pw)) score++
  if (/[0-9]/.test(pw) && /[^a-zA-Z0-9]/.test(pw)) score++

  const labels = ['Weak', 'Fair', 'Good', 'Strong']
  const colors = ['var(--color-red-text)', 'var(--color-amber-deep)', 'var(--color-green-text)', 'var(--color-green-text)']
  const idx = Math.min(score, 3)
  return { score: score + 1, label: labels[idx], color: colors[idx] }
}

export function ChangePasswordDialog({ open, onClose, onSuccess }: ChangePasswordDialogProps) {
  const { getMasterKey, setMasterKey, getResidentUserId } = useKeys()
  const { user, endSession } = useAuth()
  const { showToast } = useToast()
  const [currentPw, setCurrentPw] = useState('')
  const [newPw, setNewPw] = useState('')
  const [confirmPw, setConfirmPw] = useState('')
  const [loading, setLoading] = useState(false)
  const [looking, setLooking] = useState(false)
  const [unsure, setUnsure] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const masterKeyRef = useRef<Uint8Array | null>(null)
  const ownerRef = useRef<string | null>(null)
  const holdRef = useRef<(() => boolean) | null>(null)
  const openRef = useRef(open)
  openRef.current = open
  const focusTrapRef = useFocusTrap<HTMLDivElement>(open)

  // Lets the end of the session through again after a change.
  const letGo = useCallback(() => {
    const hold = holdRef.current
    holdRef.current = null
    release(hold)
  }, [])

  // Every opening starts empty, and what was typed goes with the dialog.
  useEffect(() => {
    if (!open) return
    openRef.current = true
    setError(null)
    setLoading(false)
    setLooking(false)
    setUnsure(false)
    return () => {
      setCurrentPw('')
      setNewPw('')
      setConfirmPw('')
      masterKeyRef.current = null
      openRef.current = false
      ownerRef.current = null
      letGo()
    }
  }, [open, letGo])

  // Not while the change runs: how it ended has to be seen. In the unsure view only the X closes.
  const close = () => {
    if (!loading || unsure) onClose()
  }

  const strength = evaluateStrength(newPw)
  const mismatch = confirmPw.length > 0 && newPw !== confirmPw
  const canSubmit =
    currentPw.length > 0 &&
    newPw.length >= 12 &&
    newPw === confirmPw &&
    !loading

  // (e) CRITICAL — lockout prevention. Re-wrap the local IndexedDB vault under
  //     the NEW password. Without this the wrapped key on this device (and the
  //     relogin path) still expects the OLD password, locking the user out.
  //     If this rare step fails (e.g. IndexedDB write error), the server
  //     credential is already the NEW password while the local vault is stale
  //     (OLD password) — which would fail to unlock on relogin. Clear the stale
  //     vault so the next sign-in re-provisions under the new password, and
  //     tell the user exactly what to do instead of leaving a vague error + a
  //     silent broken state.
  //
  //     The account is read once, together with the key, and handed on.
  const sealVault = useCallback(async (masterKey: Uint8Array, under: string, userId: string): Promise<boolean> => {
    try {
      if (await hasPasswordVault(userId)) {
        // Only the copy in this browser changes: the key in memory is the same one and stays as it is, or stays away after a lock.
        await wrapAndStore(masterKey, under, userId)
      } else if (getResidentUserId() === userId) {
        await setMasterKey(masterKey, under, userId)
      } else {
        throw new Error('Locked meanwhile, and there is no copy of this account here')
      }
      return true
    } catch {
      await clearPasswordVault(userId).catch(() => {})
      setError(
        'Your password was changed, but this device could not re-encrypt its ' +
          'local vault. Sign out and sign in again with your new password to re-secure it.',
      )
      return false
    }
  }, [getResidentUserId, setMasterKey])

  // The last answer from the server got lost: ask which password the account has now.
  const settle = useCallback(async (masterKey: Uint8Array, userId: string): Promise<'unsure' | 'done'> => {
    setLooking(true)
    try {
      const email = user?.email
      const now = email ? await passwordNow(email, newPw, currentPw) : 'unknown'
      if (now === 'new') {
        if (signInSwitchState() === 'on') clearLegacyBearer()
        // Also when the window was closed meanwhile: the copy in this browser goes with the new password.
        const sealed = await sealVault(masterKey, newPw, userId)
        if (!openRef.current) return 'done'
        if (!sealed) {
          setUnsure(false)
          return 'done'
        }
        try {
          await getMe()
        } catch {
          holdRef.current?.()
          holdRef.current = null
          showToast({
            icon: 'check',
            title: 'Your password was changed',
            description: 'Sign in with your new password to go on.',
          })
          endSession()
          onClose()
          return 'done'
        }
        onSuccess?.('')
        onClose()
        return 'done'
      }
      if (!openRef.current) return 'done'
      if (now === 'old') {
        setUnsure(false)
        setError('Your password was not changed. Check your connection and try again.')
        return 'done'
      }
      setUnsure(true)
      return 'unsure'
    } finally {
      setLooking(false)
    }
  }, [user?.email, newPw, currentPw, sealVault, showToast, endSession, onSuccess, onClose])

  const lookAgain = useCallback(() => {
    const masterKey = masterKeyRef.current
    const userId = ownerRef.current
    if (!masterKey || !userId || looking) return
    void settle(masterKey, userId).then((r) => { if (r === 'done') letGo() })
  }, [settle, looking, letGo])

  // Back online while unsure: ask again by itself.
  useEffect(() => {
    if (!open || !unsure) return
    const onOnline = () => lookAgain()
    window.addEventListener('online', onOnline)
    return () => window.removeEventListener('online', onOnline)
  }, [open, unsure, lookAgain])

  const handleSubmit = useCallback(async () => {
    if (!canSubmit) return
    setLoading(true)
    setError(null)
    let keepHold = false

    try {
      // (a) The vault must be unlocked — the master key does NOT change on a
      //     password change, but we need it to (e) re-wrap the local vault under
      //     the new password and to re-send the (unchanged) recovery_check +
      //     x25519 public key. getMasterKey() throws if the vault is locked.
      let masterKey: Uint8Array
      try {
        masterKey = getMasterKey()
      } catch {
        setError('Your vault is locked. Reload and unlock it before changing your password.')
        return
      }
      masterKeyRef.current = masterKey
      const userId = getResidentUserId()
      if (!userId) {
        setError('Your vault is locked. Reload and unlock it before changing your password.')
        return
      }
      ownerRef.current = userId

      // (b) Breach check against OUR OWN corpus (k-anonymity: only the first 5
      //     chars of the SHA-1 leave the device, and only to api.beebeeb.io).
      //     Fail-open — an unseeded corpus or a transient error never blocks a
      //     legitimate password change.
      const breach = await checkPasswordBreached(newPw)
      if (breach.breached) {
        setError(
          `This password has appeared in ${breach.count.toLocaleString()} known data breaches. ` +
            'Choose a different one.',
        )
        return
      }

      // (c) Two SEPARATE OPAQUE step-up tokens — the ConfirmedAction extractor
      //     consumes ONE confirm token per gated request, and BOTH the start and
      //     finish legs are gated, so we mint one for each. Both round-trips run
      //     while the CURRENT session is still valid (finish is what invalidates
      //     prior sessions). A wrong current password fails here (client-side
      //     OPAQUE finish or 401) → IncorrectPasswordError.
      const { confirmation_token: startToken } = await confirmAction(currentPw)

      // (d) OPAQUE re-registration for the NEW password.
      const regStart = await opaqueRegistrationStart(newPw)
      const { server_message } = await changePasswordOpaqueStart(
        toBase64(regStart.message),
        startToken,
      )
      const regUpload = await opaqueRegistrationFinish(
        regStart.state,
        newPw,
        fromBase64(server_message),
      )

      // The master key is unchanged, so recovery_check + x25519 public key are
      // re-sent UNCHANGED (server COALESCEs — a no-op write that keeps the row
      // self-consistent).
      const recoveryCheck = await computeRecoveryCheck(masterKey)
      const x25519Pub = await deriveX25519Public(masterKey)

      const { confirmation_token: finishToken } = await confirmAction(currentPw)
      let result: Awaited<ReturnType<typeof changePasswordOpaqueFinish>>
      // From here on an answer for the session before the change does not end the new one.
      letGo()
      holdRef.current = holdSessionEnd()
      try {
        result = await changePasswordOpaqueFinish(
          toBase64(regUpload),
          finishToken,
          toBase64(recoveryCheck),
          toBase64(x25519Pub),
        )
      } catch (finishErr) {
        if (finishErr instanceof IncorrectPasswordError) throw finishErr
        if (
          !(finishErr instanceof ApiError) ||
          finishErr.status === 0 ||
          finishErr.status >= 500 ||
          // The change ends the session it was asked with, so a repeat of the call can be answered like this.
          (finishErr.status === 401 && finishErr.code !== 'device_revoked') ||
          // The confirmation was made one call ago, so a repeat finds it used.
          finishErr.code === 'confirmation_required'
        ) {
          keepHold = (await settle(masterKey, userId)) === 'unsure'
          return
        }
        throw finishErr
      }

      // The new session is in the cookie. With sign-in at the account page the token is not kept beside it.
      if (signInSwitchState() === 'on') clearLegacyBearer()

      // A request sent with the old cookie can get its 401 later than this answer: the hold stays a little longer, also when the window closes.
      const hold = holdRef.current
      holdRef.current = null
      setTimeout(() => release(hold), LATE_ANSWER_MS)

      // (e) Re-wrap the local vault under the NEW password right after the server finish succeeds.
      if (!(await sealVault(masterKey, newPw, userId))) return

      // (f) Hand the fresh session token up so the caller persists it.
      onSuccess?.(result.session_token)
      onClose()
    } catch (e) {
      if (e instanceof IncorrectPasswordError) {
        setError('Current password is incorrect.')
      } else {
        setError(userFriendlyError(e))
      }
    } finally {
      setLoading(false)
      if (!keepHold) letGo()
    }
  }, [canSubmit, currentPw, newPw, getMasterKey, getResidentUserId, letGo, sealVault, settle, onClose, onSuccess])

  if (!open) return null

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center" onClick={() => { if (!loading && !unsure) onClose() }}>
      {/* Backdrop */}
      <div className="absolute inset-0 bg-ink/20" />

      {/* Dialog */}
      <div
        ref={focusTrapRef}
        role="dialog"
        aria-modal="true"
        aria-label="Change password"
        onClick={(e) => e.stopPropagation()}
        className="relative w-full max-w-[440px] bg-paper border border-line-2 rounded-xl shadow-3 overflow-hidden"
      >
        {/* Header */}
        <div className="px-xl py-lg border-b border-line">
          <div className="flex items-center gap-2.5">
            <Icon name="lock" size={14} className="text-ink" />
            <span className="text-sm font-semibold text-ink">Change password</span>
            <button
              onClick={close}
              aria-label="Close"
              className="ml-auto text-ink-3 hover:text-ink transition-colors"
            >
              <Icon name="x" size={14} />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="p-xl">
          {/* Warning */}
          <div className="flex items-start gap-2.5 px-3 py-2.5 mb-lg rounded-md bg-amber-bg border border-amber-deep/20">
            <Icon name="shield" size={12} className="text-amber-deep mt-0.5 shrink-0" />
            <p className="text-[12px] text-ink-2 leading-relaxed">
              This signs you out everywhere else. You stay signed in on this device.
            </p>
          </div>

          {unsure ? (
            <>
              <p className="text-[13px] text-ink-2 leading-relaxed">
                We can't see yet whether your password was changed. Keep this window open, check your connection and press Look again.
              </p>
              <p className="text-[11px] text-ink-3 leading-relaxed mt-2 mb-lg">
                If you close it now, try your new password first the next time you sign in. This browser may then ask for your 12 words once.
              </p>
              {error && (
                <div className="mb-md px-3 py-2 bg-red/10 border border-red/20 rounded-md text-xs text-red-text">
                  {error}
                </div>
              )}
              <BBButton
                variant="amber"
                size="lg"
                className="w-full justify-center"
                onClick={lookAgain}
                disabled={looking}
              >
                {looking ? 'Looking...' : 'Look again'}
              </BBButton>
            </>
          ) : (
            <>
              {/* Current password */}
              <BBInput
                label="Current password"
                type="password"
                value={currentPw}
                onChange={(e) => setCurrentPw(e.target.value)}
                placeholder="Enter current password"
                className="mb-md"
              />

              {/* New password */}
              <BBInput
                label="New password"
                type="password"
                value={newPw}
                onChange={(e) => setNewPw(e.target.value)}
                placeholder="At least 12 characters"
                hint={newPw.length > 0 && newPw.length < 12 ? 'Must be at least 12 characters' : undefined}
                error={newPw.length > 0 && newPw.length < 12 ? 'Too short' : undefined}
                className="mb-1"
              />

              {/* Strength meter */}
              {newPw.length > 0 && (
                <div className="mb-md">
                  <div className="flex gap-1 mt-2">
                    {[1, 2, 3, 4].map((seg) => (
                      <div
                        key={seg}
                        className="flex-1 h-[3px] rounded-sm transition-colors"
                        style={{
                          background: seg <= strength.score ? strength.color : 'var(--color-paper-3)',
                        }}
                      />
                    ))}
                  </div>
                  <div className="text-[11px] mt-1" style={{ color: strength.color }}>
                    {strength.label} {newPw.length > 0 && <span className="text-ink-4">-- {newPw.length} chars</span>}
                  </div>
                </div>
              )}

              {/* Confirm new password */}
              <BBInput
                label="Confirm new password"
                type="password"
                value={confirmPw}
                onChange={(e) => setConfirmPw(e.target.value)}
                placeholder="Re-enter new password"
                error={mismatch ? 'Passwords do not match' : undefined}
                className="mb-lg"
              />

              {/* Error */}
              {error && (
                <div className="mb-md px-3 py-2 bg-red/10 border border-red/20 rounded-md text-xs text-red-text">
                  {error}
                </div>
              )}

              {/* Submit */}
              <BBButton
                variant="amber"
                size="lg"
                className="w-full justify-center"
                onClick={handleSubmit}
                disabled={!canSubmit}
              >
                {loading ? 'Changing...' : 'Change password'}
              </BBButton>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
