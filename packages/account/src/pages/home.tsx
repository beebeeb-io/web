// The account's home: who is signed in, the name, and the way to the rest.
import { useState } from 'react'
import { BBButton, BBInput, Icon } from '@beebeeb/shared'
import { useProfile } from '../gate/use-account'
import { getMyProfile, updateProfile } from '../api/account'
import { PageHead, Row, LinkRow, Note, WorkButton, useLoaded, errorText } from './parts'
import type { PageProps } from './account-page'

export function HomePage({ account, onPage }: PageProps) {
  const profile = useProfile(account)
  const loaded = useLoaded(() => getMyProfile(account))
  const [editing, setEditing] = useState(false)
  const [name, setName] = useState('')
  const [saved, setSaved] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [signingOut, setSigningOut] = useState(false)
  const [signOutError, setSignOutError] = useState<string | null>(null)

  const startEdit = () => {
    setName(profile.name ?? '')
    setError(null)
    setSaved(false)
    setEditing(true)
  }

  const saveName = async () => {
    if (busy) return
    const value = name.trim()
    if (!value) {
      setError("A name can't be empty.")
      return
    }
    if (value.length > 64) {
      setError('This name is too long. Use at most 64 characters.')
      return
    }
    setBusy(true)
    setError(null)
    try {
      // The profile call writes both fields: keep the username that stands there.
      const current = loaded.state.kind === 'ready' ? loaded.state.value : await getMyProfile(account)
      await updateProfile(account, { username: current.username ?? '', display_name: value })
      await account.refresh()
      setBusy(false)
      setEditing(false)
      setSaved(true)
    } catch (e) {
      setBusy(false)
      setError(errorText(e))
    }
  }

  const signOut = async () => {
    if (signingOut) return
    setSigningOut(true)
    setSignOutError(null)
    try {
      const done = await account.signOut()
      // true: the gate shows the sign-in screen. false: the person stopped it.
      if (!done) setSigningOut(false)
    } catch (e) {
      setSignOutError(errorText(e))
      setSigningOut(false)
    }
  }

  return (
    <>
      <PageHead title="Account" text={`Signed in as ${profile.email}.`} onPage={onPage} />
      <Row label="Name" hint="Shown to people you share with, in every Beebeeb app.">
        {loaded.state.kind === 'loading' ? (
          <div className="h-4 w-2/3 rounded-sm bg-paper-3 animate-pulse" aria-busy="true" aria-label="Loading" />
        ) : loaded.state.kind === 'error' ? (
          <div className="flex flex-col items-start gap-2">
            <Note kind="error">{loaded.state.text}</Note>
            <BBButton type="button" size="sm" onClick={() => void loaded.again()}>Try again</BBButton>
          </div>
        ) : editing ? (
          <div className="flex flex-col gap-2 max-w-[340px]">
            <BBInput
              label="Name"
              value={name}
              onChange={(e) => { setName(e.target.value); setError(null); setSaved(false) }}
              autoComplete="name"
              autoFocus
              disabled={busy}
              maxLength={64}
              error={error ?? undefined}
            />
            <div className="flex gap-2">
              <WorkButton busy={busy} busyText="Saving…" variant="amber" size="sm" onClick={() => void saveName()}>Save</WorkButton>
              <BBButton type="button" size="sm" variant="ghost" disabled={busy} onClick={() => { setEditing(false); setError(null) }}>Cancel</BBButton>
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-1">
            <div className="flex items-center gap-3 min-w-0">
              <span className={`text-[13px] truncate ${profile.name?.trim() ? 'text-ink' : 'text-ink-3'}`}>
                {profile.name?.trim() || 'Add your name'}
              </span>
              <BBButton type="button" size="sm" variant="ghost" onClick={startEdit}>Edit</BBButton>
            </div>
            {saved && <p className="text-[11px] text-green">Name saved.</p>}
          </div>
        )}
      </Row>
      <Row label="Email" hint="Your sign-in email.">
        <button
          type="button"
          onClick={() => onPage('email')}
          className="inline-flex items-center gap-2 max-w-full text-[13px] text-ink hover:text-ink-2 cursor-pointer rounded-sm focus-visible:ring-2 focus-visible:ring-amber-deep"
        >
          <span className="truncate">{profile.email}</span>
          <Icon name="chevron-right" size={12} className="text-ink-3 shrink-0" />
        </button>
      </Row>
      <Row label="Master key" hint="Shown once at sign-up. We can't show it again. Keep your 12 words on paper or in a password manager." />
      <LinkRow icon="shield" label="Sign-in and security" onClick={() => onPage('sign-in-and-security')} />
      <LinkRow icon="cloud" label="Plan and storage" onClick={() => onPage('plan')} />
      <LinkRow icon="download" label="Export a copy of your data" onClick={() => onPage('export')} />
      <div className="px-4 md:px-7 py-5 flex flex-col items-start gap-3">
        {signOutError && <Note kind="error">{signOutError}</Note>}
        <WorkButton variant="danger" busy={signingOut} busyText="Signing out…" onClick={() => void signOut()}>Sign out</WorkButton>
        <p className="text-[11px] text-ink-3 leading-relaxed max-w-[560px]">
          This signs out of every Beebeeb app in this browser. This browser forgets your keys: to open your data here
          again you need your password and your master key (the 12 words), or another signed-in device.
        </p>
      </div>
    </>
  )
}
