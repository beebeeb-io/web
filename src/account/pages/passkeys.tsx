// /passkeys: the account's passkeys, and adding a new one. Adding asks for the password step-up,
// registers the passkey (WebAuthn with the PRF extension), and seals a copy of the open key under
// its PRF output. The key comes from this page's own sign-in flow, stays an opaque handle in
// key.ts, and is freed on leaving, hiding and signing out.
import { type Dispatch, type SetStateAction, useCallback, useEffect, useRef, useState } from 'react'
import { BBButton, Icon, type AuthUser, type PasskeyInfo, type PasskeyRegisterStartResponse } from '@beebeeb/shared'
import { useToast } from '../../components/toast'
import { PasskeyCopyNotice } from '../../components/passkey-copy-notice'
import { startPasskeyRegistration } from '../../lib/api-passkeys'
import { formatDocumentDate } from '../../lib/dates'
import { PASSKEY_SIGNS_IN_ONLY, PASSKEY_TOOK_TOO_LONG, passkeyAddedMessage, passkeyErrorMessage } from '../../lib/passkey-errors'
import { deletePasskey, listPasskeys } from '../api'
import { needsConfirmation, passkeyRemovalMessage } from '../../lib/account-signin-changes'
import { AccountKeyError, addPasskeyWithFlow, heldAccountKey } from '../key'
import { PasswordStepUp } from '../password-step-up'
import { AccountShell, PageHeader, Row, Spinner } from '../shell'
import { Notice } from './card'
import { useFreeKeyOnLeave } from '../use-free-key-on-leave'
import { SignInGate } from './gate'
import { describeBrowser } from './flow'
import { SignInFlow } from './sign-in'

export function Passkeys() {
  return <SignInGate>{(user) => <PasskeysFor user={user} />}</SignInGate>
}

function PasskeysFor({ user }: { user: AuthUser }) {
  useFreeKeyOnLeave()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [, setKeyTick] = useState(0)
  if (!heldAccountKey() && !busy && !notice && !error) {
    return <SignInFlow needKey lockedEmail={user.email} onDone={() => setKeyTick((n) => n + 1)} />
  }
  return <PasskeysPage busy={busy} setBusy={setBusy} error={error} setError={setError} notice={notice} setNotice={setNotice} onKeyLost={() => setKeyTick((n) => n + 1)} />
}

function PasskeysPage({
  onKeyLost,
  busy,
  setBusy,
  error,
  setError,
  notice,
  setNotice,
}: {
  onKeyLost: () => void
  busy: boolean
  setBusy: Dispatch<SetStateAction<boolean>>
  error: string
  setError: Dispatch<SetStateAction<string>>
  notice: string
  setNotice: Dispatch<SetStateAction<string>>
}) {
  const { showToast } = useToast()
  const [passkeys, setPasskeys] = useState<PasskeyInfo[] | null | 'error'>(null)
  const [removing, setRemoving] = useState<string | null>(null)
  const [removeBusy, setRemoveBusy] = useState(false)
  const [stepUpOpen, setStepUpOpen] = useState(false)
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null)
  const [noticeOpen, setNoticeOpen] = useState(false)
  /** The registration that waits for Continue. The server keeps its challenge for 5 minutes. */
  const started = useRef<{ start: PasskeyRegisterStartResponse; at: number } | null>(null)

  const load = useCallback(() => {
    listPasskeys().then(setPasskeys).catch(() => setPasskeys('error'))
  }, [])

  useEffect(() => {
    load()
  }, [load])

  async function handleRemove(id: string, confirmToken?: string) {
    if (removeBusy) return
    setRemoveBusy(true)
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
    } finally {
      setRemoveBusy(false)
    }
  }

  async function handleConfirmed(confirmToken: string) {
    setStepUpOpen(false)
    setError('')
    setNotice('')
    if (!heldAccountKey()) {
      onKeyLost()
      return
    }
    setBusy(true)
    let start: PasskeyRegisterStartResponse
    try {
      start = await startPasskeyRegistration(confirmToken)
    } catch (err) {
      setError(passkeyErrorMessage(err))
      setBusy(false)
      return
    }
    if (start.stores_key_copy === true) {
      // Busy stays on: the page keeps standing behind the notice.
      started.current = { start, at: Date.now() }
      setNoticeOpen(true)
      return
    }
    await add(start, false)
  }

  async function add(start: PasskeyRegisterStartResponse, storesCopy: boolean) {
    try {
      const result = await addPasskeyWithFlow(start, storesCopy, describeBrowser())
      load()
      if (result.keyCopyStored) {
        showToast({ icon: 'check', title: 'Passkey added' })
      } else {
        setNotice(passkeyAddedMessage(false))
      }
    } catch (err) {
      if (err instanceof AccountKeyError && (err.code === 'no_key' || err.code === 'expired')) {
        onKeyLost()
        return
      }
      setError(passkeyErrorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  function onCopyContinue() {
    const waiting = started.current
    if (!waiting) return
    started.current = null
    setNoticeOpen(false)
    if (Date.now() - waiting.at > 3 * 60_000) {
      setBusy(false)
      setError(PASSKEY_TOOK_TOO_LONG)
      return
    }
    void add(waiting.start, true)
  }

  function onCopyCancel() {
    started.current = null
    setNoticeOpen(false)
    setBusy(false)
  }

  return (
    <AccountShell>
      <PageHeader
        title="Passkeys"
        subtitle="Sign in to Drive and Pass with your device's fingerprint or face instead of a password."
      />
      <Row label="Passkeys" hint="Each passkey is kept on one of your devices and also signs you in to Drive and Pass.">
        <div className="flex flex-col gap-3 max-w-[480px]">
          <div className="flex items-center gap-2">
            <BBButton size="sm" variant="amber" onClick={() => setStepUpOpen(true)} disabled={busy}>
              {busy ? 'Adding...' : 'Add passkey'}
            </BBButton>
          </div>
          {error && (
            <Notice tone="red" icon="shield">
              {error}
            </Notice>
          )}
          {notice && (
            <Notice tone="amber" icon="info">
              {notice}
            </Notice>
          )}
          {passkeys === null ? (
            <Spinner />
          ) : passkeys === 'error' ? (
            <p className="text-[12.5px] text-ink-3 py-1.5">Could not load your passkeys. Reload to try again.</p>
          ) : passkeys.length === 0 ? (
            <p className="text-[12.5px] text-ink-3 py-1.5">No passkeys yet.</p>
          ) : (
            <ul className="flex flex-col gap-2">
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
                    <BBButton size="sm" variant="ghost" onClick={() => setRemoving(pk.id)}>
                      Remove
                    </BBButton>
                  </div>
                  {removing === pk.id && (
                    <div className="flex flex-wrap items-center gap-2 px-3 py-2 rounded-md border border-red/30 bg-red/5">
                      <span className="text-xs text-ink-2 flex-1">This passkey will no longer sign you in.</span>
                      <BBButton size="sm" variant="danger" onClick={() => void handleRemove(pk.id)} disabled={removeBusy}>
                        Remove passkey
                      </BBButton>
                      <BBButton size="sm" variant="ghost" onClick={() => setRemoving(null)}>
                        Cancel
                      </BBButton>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      </Row>
      <PasswordStepUp
        open={stepUpOpen}
        onConfirmed={(t) => void handleConfirmed(t)}
        onClose={() => setStepUpOpen(false)}
        description="Enter your password to add a passkey."
        submitLabel="Continue"
      />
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
      <PasskeyCopyNotice open={noticeOpen} onContinue={onCopyContinue} onCancel={onCopyCancel} />
    </AccountShell>
  )
}
