// The settings profile page.
import { useState, useCallback } from 'react'
import { SettingsShell, SettingsHeader, SettingsRow } from '../../components/settings-shell'
import { BBInput } from '@beebeeb/shared'
import { BBButton } from '@beebeeb/shared'
import { BBToggle } from '@beebeeb/shared'
import { Icon } from '@beebeeb/shared'
import { useAuth } from '../../lib/auth-context'
import { knownEpoch, readKnown, remember, sameAccount, useKnown } from '../../lib/account-known'
import { useToast } from '../../components/toast'
import { userFriendlyError } from '../../lib/user-friendly-error'
import {
  getPreference, setPreference,
  getMyProfile, updatePublicProfile,
} from '../../lib/api'
import { ChangeEmailDialog } from '../../components/settings/change-email-dialog'
import { formatDocumentDate } from '../../lib/dates'
import { accountPageUrl } from '../../lib/account-signin'
import { useSignInSwitch } from '../login'

const PROFILE_KEY = 'profile'

interface Profile {
  displayName: string
  username: string
  publicProfile: boolean
  recoveryContact: string
}

/** Both halves or an error: saving sends the whole profile, so a half that was not read is never saved as empty. */
async function readProfile(): Promise<Profile> {
  const [pref, account] = await Promise.all([
    getPreference<{ display_name?: string; public_profile?: boolean; recovery_contact?: string }>('profile'),
    getMyProfile(),
  ])
  return {
    displayName: pref?.display_name ?? account.display_name ?? '',
    username: account.username ?? '',
    publicProfile: pref?.public_profile === true,
    recoveryContact: pref?.recovery_contact ?? '',
  }
}

export function SettingsProfile() {
  const { user } = useAuth()
  const { showToast } = useToast()
  // The "Sign in a new device" row is shown only while the server's switch is on.
  const switchOn = useSignInSwitch() === 'on'

  const { value: stored } = useKnown(PROFILE_KEY, readProfile)
  // Only what was changed here: an answer that comes in later fills the rest and leaves this alone.
  const [draft, setDraft] = useState<Partial<Profile>>({})
  const displayName = draft.displayName ?? stored?.displayName ?? ''
  const username = draft.username ?? stored?.username ?? ''
  const publicProfile = draft.publicProfile ?? stored?.publicProfile ?? false
  const [usernameError, setUsernameError] = useState<string | null>(null)
  const [savingProfile, setSavingProfile] = useState(false)

  const [emailChangeOpen, setEmailChangeOpen] = useState(false)

  const email = user?.email ?? ''
  const initials = email ? email.split('@')[0].slice(0, 2).toUpperCase() : '??'

  const handleSaveProfile = useCallback(async () => {
    // Validate username before saving
    if (username) {
      const usernameOk = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/.test(username)
      if (!usernameOk) {
        setUsernameError('3-32 chars, lowercase letters, numbers, or hyphens. Must start and end with a letter or number.')
        return
      }
    }
    setUsernameError(null)
    setSavingProfile(true)
    const epoch = knownEpoch()
    const mine = sameAccount()
    try {
      // Without what is stored nothing is saved: the empty fields would replace it.
      const next: Profile = { ...(stored ?? (await readKnown(PROFILE_KEY, readProfile))), ...draft }
      if (!mine()) return
      await Promise.all([
        setPreference('profile', {
          display_name: next.displayName,
          public_profile: next.publicProfile,
          recovery_contact: next.recoveryContact,
        }),
        // Save username + display_name to the users table via the profile endpoint
        updatePublicProfile({
          username: next.username || undefined,
          display_name: next.displayName || undefined,
        }),
      ])
      remember(epoch, PROFILE_KEY, next)
      // What was typed while this was saving stays.
      setDraft((d) => (d === draft ? {} : d))
      showToast({ icon: 'check', title: 'Profile saved' })
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to save'
      if (msg.toLowerCase().includes('taken') || msg.toLowerCase().includes('already')) {
        setUsernameError('Username is already taken. Choose a different one.')
      } else {
        showToast({ icon: 'x', title: 'Failed to save', description: userFriendlyError(err), danger: true })
      }
    } finally {
      setSavingProfile(false)
    }
  }, [stored, draft, username, showToast])

  const closeEmailChange = useCallback(() => setEmailChangeOpen(false), [])

  return (
    <SettingsShell activeSection="profile">

      <ChangeEmailDialog open={emailChangeOpen} onClose={closeEmailChange} />

      <SettingsHeader
        title="Account"
        subtitle="Your identity and how you appear to others."
      />
      {switchOn && (

      <a
        href={accountPageUrl('/device')}
        data-testid="new-device-entry"
        className="flex items-center gap-3.5 rounded-xl border border-line bg-paper shadow-1 px-4 py-3.5 mb-5 max-w-[640px] hover:bg-paper-2 transition-colors"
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

      <SettingsRow label="Email" hint="The email you sign in with.">
        <BBInput aria-label="Email" value={email} readOnly className="max-w-[340px]" />
      </SettingsRow>

      <SettingsRow label="Display name" hint="Shown on shared links if you choose to reveal it.">
        <BBInput
          aria-label="Display name"
          value={displayName}
          onChange={(e) => { const v = e.target.value; setDraft((d) => ({ ...d, displayName: v })) }}
          placeholder="Your name"
          className="max-w-[340px]"
        />
      </SettingsRow>

      <SettingsRow label="Username" hint="Your public handle at app.beebeeb.io/p/:username — lowercase, 3-32 chars.">
        <div className="flex flex-col gap-1 max-w-[340px]">
          <div className="relative">
            <span className="pointer-events-none absolute inset-y-0 left-3 flex items-center text-[12px] text-ink-3 select-none">@</span>
            <BBInput
              aria-label="Username"
              value={username}
              onChange={(e) => { const v = e.target.value.toLowerCase(); setDraft((d) => ({ ...d, username: v })); setUsernameError(null) }}
              placeholder="your-handle"
              className="pl-7 max-w-[340px]"
              error={usernameError ?? undefined}
            />
          </div>
          {username && !usernameError && (
            <span className="text-[11px] text-ink-4 font-mono">
              app.beebeeb.io/p/{username}
            </span>
          )}
        </div>
      </SettingsRow>

      <SettingsRow label="Avatar" hint="Derived from your email. Avatar upload is not available in a zero-knowledge vault.">
        <div
          className="w-14 h-14 rounded-full flex items-center justify-center text-paper text-[22px] font-semibold shrink-0"
          style={{ background: 'linear-gradient(135deg, oklch(0.8 0.15 82), oklch(0.6 0.14 50))' }}
        >
          {initials}
        </div>
      </SettingsRow>

      <SettingsRow label="Public profile" hint="Let people find you by handle when sharing.">
        <div className="flex items-center gap-2.5">
          <BBToggle aria-label="Public profile" on={publicProfile} onChange={(on) => setDraft((d) => ({ ...d, publicProfile: on }))} />
          <span className="text-[12.5px] text-ink-3">
            {publicProfile ? 'On' : 'Off'} · you are {publicProfile ? 'visible' : 'invisible'} by handle
          </span>
        </div>
      </SettingsRow>

      <SettingsRow label="Account created" hint="">
        <span className="text-sm text-ink-3 font-mono">
          {user?.created_at ? formatDocumentDate(user.created_at) : '--'}
        </span>
      </SettingsRow>

      <div className="flex justify-end px-7 py-4">
        <BBButton variant="amber" onClick={handleSaveProfile} disabled={savingProfile}>
          {savingProfile ? 'Saving...' : 'Save profile'}
        </BBButton>
      </div>

      {/* ── Danger zone ──────────────────────────────────────────────────── */}
      <div className="mt-4 mb-1 border-t border-line pt-4">
        <h2 className="text-[11px] font-semibold uppercase tracking-widest text-red-text px-7 py-3">
          Danger zone
        </h2>
      </div>

      <div className="mx-7 mb-6 rounded-lg border border-red/20 bg-red/5 overflow-hidden">
        <SettingsRow label="Change email" hint="Change the email address you sign in with." danger>
          <BBButton size="sm" variant="ghost" onClick={() => setEmailChangeOpen(true)}>
            Change email
          </BBButton>
        </SettingsRow>

      </div>
    </SettingsShell>
  )
}
