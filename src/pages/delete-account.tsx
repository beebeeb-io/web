// The /delete-account route: erase-request confirmation and status.
import { useState, useCallback, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import { Icon } from '@beebeeb/shared'
import { BBButton } from '@beebeeb/shared'
import { BBInput } from '@beebeeb/shared'
import { BBCheckbox } from '@beebeeb/shared'
import { StepUpAuth } from '../components/step-up-auth'
import { DeleteCodePrompt } from '../components/delete-code-prompt'
import { StoreRenewalNotice } from '../components/store-renewal'
import { classifyDeleteError, codeStillWorks, storeOfRefusal, storeRenewalAsksFirst } from '../lib/delete-second-factor'
import type { Store } from '../lib/account-delete-link'
import { deleteAccountPermanently, ApiError } from '../lib/api'
import { useAuth } from '../lib/auth-context'

const deletionItems: [string, string][] = [
  ['All files and versions', 'Encrypted blobs shredded from all regions'],
  ['All shared links', 'Active links stop working immediately'],
  ['Access for team members', 'All workspace memberships revoked'],
  ['Audit logs', 'Retained 12 months per GDPR Art. 17'],
]

export function DeleteAccount() {
  const navigate = useNavigate()
  const { logout, user } = useAuth()
  const [confirmation, setConfirmation] = useState('')
  const [understood, setUnderstood] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pwPromptOpen, setPwPromptOpen] = useState(false)
  const [pendingToken, setPendingToken] = useState<string | null>(null)
  const [codeError, setCodeError] = useState<string | null>(null)
  /** What was typed when the server said that a plan renews through a store: "go on" sends it again. */
  const [storeNotice, setStoreNotice] = useState<{ token: string; code?: string; typedAt: number; store: Store } | null>(null)
  const [codeRanOut, setCodeRanOut] = useState(false)
  const storeRenewalKnown = useRef(false)

  const canDelete = confirmation === 'DELETE' && understood && !loading

  const handleDelete = useCallback(() => {
    if (!canDelete) return
    setError(null)
    storeRenewalKnown.current = false
    setPwPromptOpen(true)
  }, [canDelete])

  const runDelete = useCallback(
    async (token: string, code?: string) => {
      setPwPromptOpen(false)
      setLoading(true)
      setError(null)
      setCodeError(null)
      setCodeRanOut(false)
      const typedAt = Date.now()
      try {
        await deleteAccountPermanently(confirmation, token, code, storeRenewalKnown.current)
        // Clear AuthContext's `user`, KeyContext's `isUnlocked`, and the
        // vault/session storage via the same sign-out routine every other
        // logout path uses (task 1407) — the account is already gone
        // server-side, but the client still believes it's signed in and
        // unlocked. Without this, GuestRoute (app.tsx) bounces the /login
        // navigation below straight back to `/` because `user && isUnlocked`
        // are both still truthy, showing the deleted user's stale Drive.
        await logout()
        navigate('/login', { replace: true })
      } catch (e) {
        if (!storeRenewalKnown.current && storeRenewalAsksFirst(e)) {
          setPendingToken(null)
          setStoreNotice({ token, code, typedAt, store: storeOfRefusal(e) })
          setLoading(false)
          return
        }
        const raw = e instanceof Error ? e.message : 'Failed to delete account'
        const verdict = classifyDeleteError(
          e instanceof ApiError ? e.status : undefined,
          e instanceof ApiError ? e.code : undefined,
          raw,
          code !== undefined,
        )
        if (verdict.restartStepUp) {
          // The step-up token is spent: drop it and start over from the password.
          setPendingToken(null)
          setError(verdict.serverMessage ? `${verdict.serverMessage} ${verdict.message}` : verdict.message)
          if (verdict.serverMessage || storeRenewalKnown.current) setPwPromptOpen(true)
        } else if (code !== undefined) {
          setCodeError(verdict.message)
        } else {
          setError(verdict.message)
        }
        setLoading(false)
      }
    },
    [confirmation, navigate, logout],
  )

  const performDelete = useCallback(
    async (token: string) => {
      setPwPromptOpen(false)
      if (user?.totp_enabled) {
        setPendingToken(token)
        setCodeError(null)
        setCodeRanOut(false)
        return
      }
      await runDelete(token)
    },
    [runDelete, user?.totp_enabled],
  )

  const goOn = () => {
    if (!storeNotice) return
    storeRenewalKnown.current = true
    setStoreNotice(null)
    const { token, code, typedAt } = storeNotice
    if (code) {
      // A refusal of a request with a code is shown in the code prompt.
      setPendingToken(token)
      if (!codeStillWorks(code, typedAt)) {
        setCodeRanOut(true)
        return
      }
    }
    void runDelete(token, code)
  }

  return (
    <div className="min-h-screen flex items-center justify-center bg-paper p-xl">
      <StepUpAuth
        open={pwPromptOpen}
        description="Enter your password to permanently delete your account. This cannot be undone."
        submitLabel="Delete account"
        onConfirmed={performDelete}
        onClose={() => setPwPromptOpen(false)}
      />
      <DeleteCodePrompt
        open={pendingToken !== null}
        busy={loading}
        error={codeError}
        ranOut={codeRanOut}
        onSubmit={(code) => pendingToken && void runDelete(pendingToken, code)}
        onClose={() => setPendingToken(null)}
      />
      <StoreRenewalNotice
        stores={[storeNotice?.store ?? 'apple']}
        open={storeNotice !== null}
        onContinue={goOn}
        onClose={() => setStoreNotice(null)}
      />
      <div className="w-full max-w-[480px] bg-paper border border-line-2 rounded-xl shadow-3 overflow-hidden">
        {/* Header */}
        <div className="px-xl py-lg border-b border-line">
          <div className="flex items-center gap-2">
            <Icon name="trash" size={14} className="text-red" />
            <h2 className="text-lg font-bold text-ink">Delete your account</h2>
          </div>
          <p className="text-[13px] text-ink-3 mt-1">
            This cannot be undone. Read carefully.
          </p>
        </div>

        {/* Body */}
        <div className="p-xl">
          {/* Warning banner */}
          <div className="px-3.5 py-3 rounded-lg border border-red-border bg-red-bg mb-lg">
            <p className="text-[12.5px] leading-relaxed text-red">
              Within <strong>30 days</strong>, your encrypted blobs are permanently shredded
              from all regions. After that there is nothing to recover -- not for you, not for
              us, not for anyone with a court order.
            </p>
          </div>

          {/* What gets deleted */}
          <div className="mb-lg">
            <div className="text-[10px] font-semibold uppercase tracking-wider text-ink-3 mb-2">
              What gets deleted
            </div>
            {deletionItems.map(([label, detail], i) => (
              <div
                key={i}
                className={`flex items-center gap-2.5 py-[7px] ${
                  i < deletionItems.length - 1 ? 'border-b border-line' : ''
                }`}
              >
                <Icon name="trash" size={12} className="text-ink-3 shrink-0" />
                <span className="text-[13px] text-ink flex-1">{label}</span>
                <span className="text-[11px] font-mono text-ink-3">{detail}</span>
              </div>
            ))}
          </div>

          {/* Type DELETE */}
          <div className="mb-md">
            <label className="block text-xs font-medium text-ink-2 mb-1.5">
              Type DELETE to confirm
            </label>
            <BBInput
              value={confirmation}
              onChange={(e) => setConfirmation(e.target.value)}
              placeholder="DELETE"
              className="font-mono font-semibold"
            />
          </div>

          {/* Checkbox */}
          <div className="mb-lg">
            <BBCheckbox
              checked={understood}
              onChange={setUnderstood}
              label="I understand my files are encrypted and cannot be recovered after deletion."
            />
          </div>

          {/* Error */}
          {error && (
            <div className="mb-md px-3 py-2 bg-red/10 border border-red/20 rounded-md text-xs text-red">
              {error}
            </div>
          )}

          {/* Buttons */}
          <div className="flex gap-2.5">
            <BBButton
              size="lg"
              className="flex-1 justify-center"
              onClick={() => navigate(-1)}
            >
              Cancel
            </BBButton>
            <BBButton
              variant="danger"
              size="lg"
              className="flex-1 justify-center"
              onClick={handleDelete}
              disabled={!canDelete}
            >
              {loading ? 'Deleting...' : 'Delete permanently'}
            </BBButton>
          </div>
        </div>
      </div>
    </div>
  )
}
