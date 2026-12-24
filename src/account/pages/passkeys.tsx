// /passkeys: the account's passkeys, and adding a new one. Adding asks for the password step-up,
// registers the passkey (WebAuthn with the PRF extension), and seals a copy of the open key under
// its PRF output. The key comes from this page's own sign-in flow, stays an opaque handle in
// key.ts, and is freed on leaving, hiding and signing out.
import { useCallback, useEffect, useRef, useState } from 'react'
import { BBButton, Icon, type AuthUser, type PasskeyInfo } from '@beebeeb/shared'
import { useToast } from '../../components/toast'
import { passkeyErrorMessage } from '../../lib/passkey-errors'
import { deletePasskey, listPasskeys } from '../api'
import {
  AccountKeyError,
  addPasskeyWithFlow,
  dropAccountKey,
  heldAccountKey,
} from '../key'
import { PasswordStepUp } from '../password-step-up'
import { AccountShell, PageHeader, Row, Spinner } from '../shell'
import { Notice } from './card'
import { SignInGate } from './gate'
import { SignInFlow } from './sign-in'

function deviceName(): string {
  if (typeof navigator === 'undefined') return 'Passkey'
  const ua = navigator.userAgent
  const m = ua.match(/(Edg|Chrome|Firefox|Safari)\/[\d.]+/i)
  const browser = m ? (m[1] === 'Edg' ? 'Edge' : m[1]) : 'Browser'
  if (/iphone|ipad/i.test(ua)) return `${browser} on iOS`
  if (/android/i.test(ua)) return `${browser} on Android`
  if (/mac os|macintosh/i.test(ua)) return `${browser} on macOS`
  if (/windows/i.test(ua)) return `${browser} on Windows`
  if (/linux/i.test(ua)) return `${browser} on Linux`
  return browser
}

function useFreeKeyOnLeave() {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    if (timer.current !== null) {
      clearTimeout(timer.current)
      timer.current = null
    }
    return () => {
      // StrictMode runs setup-cleanup-setup in development: only a real unmount frees the key.
      timer.current = setTimeout(() => {
        timer.current = null
        dropAccountKey()
      }, 0)
    }
  }, [])
}

export function Passkeys() {
  return <SignInGate>{(user) => <PasskeysFor user={user} />}</SignInGate>
}

function PasskeysFor({ user }: { user: AuthUser }) {
  useFreeKeyOnLeave()
  const [, setKeyTick] = useState(0)
  if (!heldAccountKey()) {
    return <SignInFlow needKey lockedEmail={user.email} onDone={() => setKeyTick((n) => n + 1)} />
  }
  return <PasskeysPage onKeyLost={() => setKeyTick((n) => n + 1)} />
}

function PasskeysPage({ onKeyLost }: { onKeyLost: () => void }) {
  const { showToast } = useToast()
  const [passkeys, setPasskeys] = useState<PasskeyInfo[] | null | 'error'>(null)
  const [removing, setRemoving] = useState<string | null>(null)
  const [stepUpOpen, setStepUpOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  const load = useCallback(() => {
    listPasskeys().then(setPasskeys).catch(() => setPasskeys('error'))
  }, [])

  useEffect(() => {
    load()
  }, [load])

  async function handleRemove(id: string) {
    try {
      await deletePasskey(id)
      setPasskeys((prev) => (Array.isArray(prev) ? prev.filter((p) => p.id !== id) : prev))
      setRemoving(null)
      showToast({ icon: 'check', title: 'Passkey removed' })
    } catch {
      showToast({ icon: 'x', title: 'Could not remove the passkey. Try again.', danger: true })
    }
  }

  async function handleConfirmed(confirmToken: string) {
    setStepUpOpen(false)
    setError('')
    setNotice('')
    setBusy(true)
    try {
      const result = await addPasskeyWithFlow(confirmToken, deviceName())
      load()
      if (result.keyCopyStored) {
        showToast({ icon: 'check', title: 'Passkey added' })
      } else {
        setNotice(
          'Your passkey was added, but this browser could not store its encryption copy. ' +
            'You can still sign in with it; on a new device you may need your password or master key.',
        )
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
                        Added {pk.created_at ? new Date(pk.created_at).toLocaleDateString() : '—'}
                      </div>
                    </div>
                    <BBButton size="sm" variant="ghost" onClick={() => setRemoving(pk.id)}>
                      Remove
                    </BBButton>
                  </div>
                  {removing === pk.id && (
                    <div className="flex flex-wrap items-center gap-2 px-3 py-2 rounded-md border border-red/30 bg-red/5">
                      <span className="text-xs text-ink-2 flex-1">This passkey will no longer sign you in.</span>
                      <BBButton size="sm" variant="danger" onClick={() => void handleRemove(pk.id)}>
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
    </AccountShell>
  )
}
