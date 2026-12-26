// Passkeys: the list, renaming, removing. Adding one needs the account's master key, so it goes to the account page.
// Removing a passkey cannot be undone, so it asks first; the server's answer stands on the row.
import { useEffect, useState } from 'react'
import { ApiError, BBButton, BBInput, Icon } from '@beebeeb/shared'
import type { AccountClient } from '../types'
import { listPasskeys } from '../api/account'
import { removePasskey, renamePasskey } from '../api/security'
import type { PasskeyInfo } from '../api/security'
import { PageHead, Row, Note, NotReady, WorkButton, useLoaded, errorText, day } from './parts'
import type { PageProps } from './account-page'

const LAST_METHOD_TEXT =
  'This is the last way you can sign in to this account. Add a password or another passkey before removing it.'

function PasskeyItem({ account, passkey, onChanged }: { account: AccountClient; passkey: PasskeyInfo; onChanged: () => Promise<void> }) {
  const [renaming, setRenaming] = useState(false)
  const [name, setName] = useState(passkey.name ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const startRename = () => {
    setName(passkey.name ?? '')
    setError('')
    setRenaming(true)
  }

  const cancelRename = () => {
    setRenaming(false)
    setError('')
  }

  const saveName = async () => {
    const trimmed = name.trim()
    if (trimmed.length === 0) {
      setError('Give the passkey a name.')
      return
    }
    if ([...trimmed].length > 64) {
      setError('A name can be at most 64 characters.')
      return
    }
    setError('')
    setBusy(true)
    try {
      await renamePasskey(account, passkey.id, trimmed)
      setRenaming(false)
      await onChanged()
    } catch (e) {
      if (e instanceof ApiError && e.code === 'invalid_passkey_name') {
        setError(e.message || 'That name did not work. Try another.')
      } else if (e instanceof ApiError && e.status === 404) {
        setRenaming(false)
        await onChanged()
      } else {
        setError(errorText(e))
      }
    } finally {
      setBusy(false)
    }
  }

  const remove = async () => {
    setError('')
    let token: string | null
    try {
      token = await account.confirm({
        title: `Remove "${passkey.name || 'this passkey'}"?`,
        text: 'This passkey can no longer sign you in. Adding it again is only possible at the account page.',
        action: 'Remove',
        danger: true,
      })
    } catch (e) {
      setError(errorText(e))
      return
    }
    if (token === null) return
    setBusy(true)
    try {
      await removePasskey(account, passkey.id, token)
      await onChanged()
    } catch (e) {
      if (e instanceof ApiError && e.status === 400) {
        setError(e.message || LAST_METHOD_TEXT)
      } else if (e instanceof ApiError && e.status === 404) {
        await onChanged()
      } else {
        setError(errorText(e))
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex flex-col gap-1.5 max-w-[460px]">
      <div className="flex items-center gap-2 px-3 py-2 bg-paper-2 border border-line rounded-md">
        <Icon name="key" size={13} className="text-amber-deep shrink-0" />
        <div className="flex-1 min-w-0">
          <div className="text-[13px] font-medium text-ink truncate">{passkey.name || 'Passkey'}</div>
          <div className="text-[11px] font-mono text-ink-3">Added {day(passkey.created_at)}</div>
        </div>
        {!renaming && (
          <>
            <BBButton type="button" size="sm" variant="ghost" onClick={startRename} disabled={busy}>Rename</BBButton>
            <BBButton type="button" size="sm" variant="ghost" onClick={() => void remove()} disabled={busy}>
              {busy ? 'Removing…' : 'Remove'}
            </BBButton>
          </>
        )}
      </div>
      {renaming && (
        <div className="flex flex-col gap-2 p-3 rounded-md border border-line bg-paper-2">
          <BBInput
            label="Name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={64}
            autoFocus
            error={error || undefined}
          />
          <div className="flex gap-2">
            <BBButton type="button" size="sm" variant="amber" onClick={() => void saveName()} disabled={busy}>
              {busy ? 'Saving…' : 'Save'}
            </BBButton>
            <BBButton type="button" size="sm" variant="ghost" onClick={cancelRename} disabled={busy}>Cancel</BBButton>
          </div>
        </div>
      )}
      {!renaming && error && <p role="alert" className="text-xs text-red-text">{error}</p>}
    </div>
  )
}

export function PasskeysPage({ account, onPage }: PageProps) {
  const { state, again } = useLoaded(() => listPasskeys(account))
  const [opened, setOpened] = useState(false)
  const [blocked, setBlocked] = useState(false)

  useEffect(() => {
    if (!opened) return
    const look = () => {
      if (document.visibilityState === 'visible') void again()
    }
    document.addEventListener('visibilitychange', look)
    window.addEventListener('focus', look)
    return () => {
      document.removeEventListener('visibilitychange', look)
      window.removeEventListener('focus', look)
    }
  }, [opened, again])

  return (
    <>
      <PageHead title="Passkeys" back="sign-in-and-security" onPage={onPage} />
      <Row label="Your passkeys" hint="Sign in with the biometrics of your device instead of your password.">
        {state.kind !== 'ready' ? (
          <NotReady state={state} again={again} rows={2} />
        ) : state.value.length === 0 ? (
          <p className="text-[12.5px] text-ink-3">No passkeys yet.</p>
        ) : (
          <div className="flex flex-col gap-1.5">
            {state.value.map((pk) => (
              <PasskeyItem key={pk.id} account={account} passkey={pk} onChanged={again} />
            ))}
          </div>
        )}
      </Row>
      <Row
        label="Add a passkey"
        hint="Adding a passkey needs your account's master key, which this app never has. It is done at the account page."
      >
        <div className="flex flex-col items-start gap-2 max-w-[620px]">
          <WorkButton
            busy={false}
            variant="amber"
            onClick={() => {
              const tab = window.open(account.accountPageUrl('passkeys'), '_blank')
              if (tab !== null) { try { tab.opener = null } catch { /* noopener not assignable */ } }
              setBlocked(tab === null)
              setOpened(tab !== null)
            }}
          >
            Open the account page
          </WorkButton>
          {opened && !blocked && <Note>Finish in the tab that opens. When you come back here, this list looks again.</Note>}
          {blocked && (
            <Note kind="error">
              Your browser blocked the new tab. Allow this page to open a tab, or open the account page yourself.
            </Note>
          )}
        </div>
      </Row>
    </>
  )
}
