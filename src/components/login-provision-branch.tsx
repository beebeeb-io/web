// The login branch that provisions vault keys for an account without them.
import { useState } from 'react'
import { DeviceProvision } from './device-provision'
import { VaultLockedNoKey } from './vault-locked-no-key'
import { isPostResetLockedDevice } from '../lib/post-reset-lock'
import { STALE_VAULT_NOTICE } from '../lib/sign-in-unlock'
import type { ProvisionAuthMethod } from '../lib/device-provision-logic'

/**
 * The "this device has no usable vault key" step that follows a server-proven
 * password: the master key (12 words), which re-seals the key under that
 * password. Used by the sign-in page (src/pages/login.tsx) and by the end of the
 * /set-password reset (src/pages/set-password.tsx).
 *
 * The phrase screen is the first thing shown: the password is already proven,
 * so the phrase is the only thing missing. The exits are for everybody who is
 * asked for the 12 words: "I've lost my master key" opens the self-service
 * exits (cancel billing, erase all files (a 72 h server-side request), delete
 * account), each behind its own confirmation, and the phrase button returns
 * here. `reason` only picks the words on the exits page.
 *
 * Exported through login.tsx too (test/1713-post-reset-provisioning-routing).
 */
export function LoginProvisionBranch({ password, authMethod, email, onProvisioned, staleVault, notice, passkeyCopy, resumed }: {
  password: string
  authMethod: ProvisionAuthMethod
  email?: string
  onProvisioned: () => void
  /** The sign-in just discarded a vault sealed under the previous password. */
  staleVault?: boolean
  /** Overrides the explanatory line above the phrase boxes. */
  notice?: string
  /** The passkey that signed in gets its copy of the master key here; says so above the boxes. */
  passkeyCopy?: boolean
  /** The page was loaded again at this step: see DeviceProvision. */
  resumed?: { onStartOver: () => void }
}) {
  const [showExits, setShowExits] = useState(false)
  // The exits are for everybody who is asked for the 12 words. `reason` only
  // picks the words: 'new-password' after a reset or a discarded vault,
  // 'new-browser' for a browser that never held the key.
  const afterReset = isPostResetLockedDevice() || !!staleVault

  if (showExits) {
    return (
      <VaultLockedNoKey
        reason={afterReset ? 'new-password' : 'new-browser'}
        onUnlockWithPhrase={() => setShowExits(false)}
      />
    )
  }
  return (
    <DeviceProvision
      password={password}
      authMethod={authMethod}
      email={email}
      onProvisioned={onProvisioned}
      notice={notice ?? (staleVault ? STALE_VAULT_NOTICE : undefined)}
      passkeyCopy={passkeyCopy}
      onLostPhrase={() => setShowExits(true)}
      resumed={resumed}
    />
  )
}
