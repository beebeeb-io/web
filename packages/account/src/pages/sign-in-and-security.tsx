// Everything about getting in, where the account is signed in, and getting out.
import type { ReactNode } from 'react'
import { BBButton } from '@beebeeb/shared'
import { useProfile } from '../gate/use-account'
import { getTwoFactorStatus, listPasskeys, listSessions } from '../api/account'
import { PageHead, LinkRow, Note, useLoaded } from './parts'
import { RecentActivity } from './activity'
import type { PageProps } from './account-page'

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div>
      <h3 className="px-4 md:px-7 pt-5 pb-1.5 text-[11px] font-semibold uppercase tracking-wider text-ink-3">{title}</h3>
      {children}
    </div>
  )
}

export function SignInAndSecurityPage({ account, onPage }: PageProps) {
  const profile = useProfile(account)
  const twoFactor = useLoaded(() => getTwoFactorStatus(account))
  const passkeys = useLoaded(() => listPasskeys(account))
  const devices = useLoaded(() => listSessions(account))

  // Each value by itself: a row whose value can't be loaded stands without one and still opens.
  const error =
    twoFactor.state.kind === 'error'
      ? twoFactor.state.text
      : passkeys.state.kind === 'error'
        ? passkeys.state.text
        : devices.state.kind === 'error'
          ? devices.state.text
          : null

  const again = () => {
    void Promise.all([twoFactor.again(), passkeys.again(), devices.again()])
  }

  const twoFactorValue = twoFactor.state.kind === 'ready' ? (twoFactor.state.value.enabled ? 'On' : 'Off') : undefined
  const passkeysValue = passkeys.state.kind === 'ready' ? String(passkeys.state.value.length) : undefined
  const devicesValue = devices.state.kind === 'ready' ? String(devices.state.value.length) : undefined
  const appLockValue = account.stayUnlocked > 0 ? 'On' : 'Off'

  return (
    <>
      <PageHead title="Sign-in and security" back="home" onPage={onPage} />
      {error !== null && (
        <div className="px-4 md:px-7 pt-4 flex flex-col items-start gap-2">
          <Note kind="error">{error}</Note>
          <BBButton type="button" size="sm" onClick={again}>Try again</BBButton>
        </div>
      )}
      <Group title="Sign-in">
        <LinkRow icon="lock" label="Password" onClick={() => onPage('password')} />
        <LinkRow icon="mail" label="Email" value={profile.email} onClick={() => onPage('email')} />
        <LinkRow icon="shield" label="Two-factor authentication" value={twoFactorValue} onClick={() => onPage('two-factor')} />
        <LinkRow icon="key" label="Passkeys" value={passkeysValue} onClick={() => onPage('passkeys')} />
      </Group>
      {account.product.keys !== 'none' && (
        <Group title="This browser">
          <LinkRow icon="eye" label="App lock" value={appLockValue} onClick={() => onPage('app-lock')} />
        </Group>
      )}
      <Group title="Devices">
        <LinkRow icon="settings" label="Devices and sessions" value={devicesValue} onClick={() => onPage('devices')} />
        <LinkRow icon="scan" label="Sign in a new device" onClick={() => onPage('approve-sign-in')} />
      </Group>
      <Group title="Delete">
        <LinkRow icon="trash" label="Delete your Beebeeb account" danger onClick={() => onPage('delete-account')} />
      </Group>
      <RecentActivity account={account} onPage={onPage} />
    </>
  )
}
