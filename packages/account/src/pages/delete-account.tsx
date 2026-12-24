// The delete page: ask for the link, wait for the mail, the day the account goes, and "Keep my account".
// The server keeps the state (none, requested, scheduled); this page reads it and sends the person there.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { ApiError, BBInput } from '@beebeeb/shared'
import type { PageProps } from './account-page'
import type { ConfirmQuestion } from '../types'
import { useProfile } from '../gate/use-account'
import { Note, NotReady, PageHead, WorkButton, day, errorText, useLoaded } from './parts'
import {
  APPLE_SUBSCRIPTIONS_URL,
  GOOGLE_PLAY_SUBSCRIPTIONS_URL,
  GOOGLE_RENEWAL_LINK,
  GOOGLE_RENEWAL_TEXT_BEFORE,
  STORE_RENEWAL_LINK,
  STORE_RENEWAL_TEXT_BEFORE,
  STORE_UNKNOWN_RENEWAL_TEXT,
  cancelScheduledDelete,
  getDeletion,
  isDeadLink,
  requestDelete,
  resendDeleteLink,
} from '../api/delete'

const SEND_AGAIN_MS = 60_000

type Phase =
  | { readonly kind: 'main' }
  | { readonly kind: 'code'; readonly error: string | null; readonly storeKnown: boolean }
  | { readonly kind: 'store'; readonly store: 'apple' | 'google' | 'other'; readonly code: string | null }
  | { readonly kind: 'plan-first' }

type Notice = { readonly kind: 'info' | 'error'; readonly text: string; readonly beforeLink?: true } | null

function errorCode(e: unknown): string | undefined {
  return e instanceof ApiError ? e.code : undefined
}

export function DeleteAccountPage({ account, onPage }: PageProps) {
  const { state, again } = useLoaded(() => getDeletion(account))
  const profile = useProfile(account)
  const email = profile?.email ?? 'the email address of this account'
  const subscribe = useCallback((listener: () => void) => account.subscribe(listener), [account])
  const standingDeleted = useSyncExternalStore(subscribe, () => account.standing.deletedAfter ?? '')
  const [phase, setPhase] = useState<Phase>({ kind: 'main' })
  const [busy, setBusy] = useState<'request' | 'resend' | 'keep' | null>(null)
  const [notice, setNotice] = useState<Notice>(null)
  const [code, setCode] = useState('')
  const [sendAgainAt, setSendAgainAt] = useState(0)
  const [tick, setTick] = useState(() => Date.now())

  const deletion = state.kind === 'ready' ? state.value : null
  const scheduled = deletion?.kind === 'scheduled' ? deletion : null
  const requestedLinkExpires = deletion?.kind === 'requested' ? deletion.linkExpiresAt : null
  const isRequested = deletion?.kind === 'requested'
  const tried = useRef<string | null>(null)

  // When the standing says the account goes or was stopped elsewhere, read the page's state again, once per value.
  useEffect(() => {
    if (!deletion) return
    const now = deletion.kind === 'scheduled' ? deletion.shredAfter : ''
    if (now === (standingDeleted ?? '')) { tried.current = null; return }
    if (tried.current === now) return
    tried.current = now
    void account.refresh()
    void again()
  }, [deletion, standingDeleted, account, again])

  // A link that was sent no longer fits once the account is set to go.
  useEffect(() => {
    if (deletion?.kind === 'scheduled') setNotice((now) => (now?.beforeLink ? null : now))
  }, [deletion])

  // While a request or a schedule stands, look again now and then: a link may be opened in another tab.
  useEffect(() => {
    if (phase.kind !== 'main' || !deletion) return
    if (deletion.kind !== 'requested' && deletion.kind !== 'scheduled') return
    const timer = setInterval(() => void again(), 5000)
    return () => clearInterval(timer)
  }, [phase.kind, deletion, again])

  // The clock of "send the email again".
  useEffect(() => {
    if (sendAgainAt <= Date.now()) return
    const timer = setInterval(() => {
      const now = Date.now()
      setTick(now)
      if (now >= sendAgainAt) clearInterval(timer)
    }, 1000)
    return () => clearInterval(timer)
  }, [sendAgainAt])
  const cooldown = Math.max(0, Math.ceil((sendAgainAt - tick) / 1000))

  async function startDelete(storeKnown: boolean, secondFactor?: string) {
    setNotice(null)
    setBusy('request')
    try {
      const question: ConfirmQuestion = {
        title: 'Delete your account?',
        text: 'We will email you a link to confirm. Nothing is deleted until you open it.',
        action: 'Delete my account',
        danger: true,
      }
      const token = await account.confirm(question)
      if (token === null) return
      try {
        await requestDelete(account, token, { code: secondFactor, storeRenewalKnown: storeKnown })
        setPhase({ kind: 'main' })
        setSendAgainAt(Date.now() + SEND_AGAIN_MS)
        setTick(Date.now())
        await again()
        setNotice({ kind: 'info', text: `We sent a link to ${email}. Nothing is deleted until you open it.`, beforeLink: true })
      } catch (e) {
        const name = errorCode(e)
        if (name === 'wrong_password') {
          setPhase({ kind: 'main' })
          setNotice({ kind: 'info', text: 'The password was not right. Try again.' })
        } else if (name === 'second_factor_required') {
          setCode(secondFactor ?? '')
          setPhase({ kind: 'code', error: null, storeKnown })
        } else if (name === 'invalid_code' || name === 'invalid_totp_code') {
          setPhase({ kind: 'code', error: 'That code did not work. Try again.', storeKnown })
        } else if (name === 'managed_by_apple' || name === 'managed_by_google' || name === 'managed_by_store') {
          const store = name === 'managed_by_apple' ? 'apple' : name === 'managed_by_google' ? 'google' : 'other'
          setPhase({ kind: 'store', store, code: secondFactor ?? null })
        } else if (name === 'delete_subscription_active') {
          setPhase({ kind: 'plan-first' })
        } else if (name === 'delete_already_scheduled') {
          setPhase({ kind: 'main' })
          await again()
          setNotice({ kind: 'info', text: 'Your account is already set to be deleted.' })
        } else if (name === 'delete_email_failed') {
          setPhase({ kind: 'main' })
          setNotice({ kind: 'error', text: 'The email could not be sent. Try again in a moment.' })
        } else if (name === 'account_frozen') {
          setPhase({ kind: 'main' })
          setNotice({ kind: 'error', text: 'Your account is frozen. It cannot be deleted now.' })
        } else {
          setNotice({ kind: 'error', text: errorText(e) })
        }
      }
    } catch (e) {
      setNotice({ kind: 'error', text: errorText(e) })
    } finally {
      setBusy(null)
    }
  }

  async function sendAgain() {
    if (busy !== null || cooldown > 0) return
    setNotice(null)
    setBusy('resend')
    try {
      await resendDeleteLink(account)
      setSendAgainAt(Date.now() + SEND_AGAIN_MS)
      setTick(Date.now())
      await again()
      setNotice({ kind: 'info', text: 'The email is on its way. Open the link in it to confirm.', beforeLink: true })
    } catch (e) {
      const name = errorCode(e)
      if (isDeadLink(e)) {
        await again()
        setNotice({ kind: 'error', text: 'That link is no longer valid. Start the request again.' })
      } else if (name === 'delete_email_failed') {
        setNotice({ kind: 'error', text: 'The email could not be sent. Try again in a moment.' })
      } else if (e instanceof ApiError && e.status === 429) {
        setSendAgainAt(Date.now() + SEND_AGAIN_MS)
        setTick(Date.now())
        setNotice({ kind: 'error', text: 'Wait a minute before sending the email again.' })
      } else {
        setNotice({ kind: 'error', text: errorText(e) })
      }
    } finally {
      setBusy(null)
    }
  }

  async function keepAccount() {
    setNotice(null)
    setBusy('keep')
    try {
      const token = await account.confirm({
        title: 'Keep your account?',
        text: 'Your account will not be deleted.',
        action: 'Keep my account',
      })
      if (token === null) return
      try {
        await cancelScheduledDelete(account, token)
        await account.refresh()
        await again()
        setNotice({ kind: 'info', text: 'Your account is kept. Nothing will be deleted.' })
      } catch (e) {
        if (errorCode(e) === 'delete_not_scheduled') {
          await account.refresh()
          await again()
          const fresh = await getDeletion(account)
          const pastWindow = fresh.kind === 'scheduled' && fresh.cancelUntil !== null && new Date(fresh.cancelUntil) <= new Date()
          setNotice(
            pastWindow
              ? { kind: 'error', text: 'The time to stop the deletion has passed.' }
              : { kind: 'info', text: 'There is no deletion to cancel.' },
          )
        } else if (errorCode(e) === 'wrong_password') {
          setNotice({ kind: 'error', text: 'The password was not right. Try again.' })
        } else {
          setNotice({ kind: 'error', text: errorText(e) })
        }
      }
    } catch (e) {
      setNotice({ kind: 'error', text: errorText(e) })
    } finally {
      setBusy(null)
    }
  }

  return (
    <>
      <PageHead title="Delete your account" text="This cannot be undone. Read carefully." back="home" onPage={onPage} />
      <NotReady state={state} again={again} rows={3} />
      {state.kind === 'ready' && (
        <div className="px-4 md:px-7 py-4 flex flex-col gap-3.5">
          {notice && <Note kind={notice.kind}>{notice.text}</Note>}
          {phase.kind === 'main' && scheduled && (
            <>
              <Note kind="error">Your account will be permanently deleted on {day(scheduled.shredAfter)}.</Note>
              <p className="text-[13px] text-ink-2 leading-relaxed">
                You can keep using your account until then. After that day, your files and versions, shared links, access for others and
                account settings are gone for good.
              </p>
              {scheduled.storeSubscribes && <Note>{STORE_UNKNOWN_RENEWAL_TEXT}</Note>}
              {scheduled.onHold && (
                <Note>Your deletion is on hold while your account is frozen.</Note>
              )}
              {scheduled.cancelUntil && (
                <p className="text-[12px] text-ink-3 leading-relaxed">You can stop the deletion until {day(scheduled.cancelUntil)}.</p>
              )}
              <div>
                <WorkButton busy={busy === 'keep'} busyText="Keeping your account…" variant="amber" onClick={() => void keepAccount()}>
                  Keep my account
                </WorkButton>
              </div>
            </>
          )}
          {phase.kind === 'main' && !scheduled && isRequested && (
            <>
              <h3 className="text-[15px] font-semibold text-ink">Check your email</h3>
              <p className="text-[13px] text-ink-2 leading-relaxed">
                We sent a link to <span className="font-medium text-ink">{email}</span>. Open the link in the email to confirm the deletion.
                Nothing is deleted until you open it.
              </p>
              {requestedLinkExpires && (
                <p className="text-[12px] text-ink-3 leading-relaxed">
                  The link works once and expires on {day(requestedLinkExpires)}. After that, ask for a new one.
                </p>
              )}
              <div>
                <WorkButton
                  busy={busy === 'resend'}
                  busyText="Sending…"
                  variant="default"
                  disabled={cooldown > 0}
                  onClick={() => void sendAgain()}
                >
                  {cooldown > 0 ? `Send the email again (${cooldown}s)` : 'Send the email again'}
                </WorkButton>
              </div>
            </>
          )}
          {phase.kind === 'main' && !scheduled && !isRequested && (
            <>
              <Note kind="error">This cannot be undone. Read carefully.</Note>
              <p className="text-[13px] text-ink-2 leading-relaxed">
                When your account is deleted, everything is gone for good: your files and their versions, shared links, access for others,
                and account settings. We keep audit logs for 12 months where the law requires.
              </p>
              <p className="text-[13px] text-ink-2 leading-relaxed">
                When you confirm with the link we email you, your account is set to be deleted 30 days later. Until then everything keeps
                working and you can still keep your account. After that day your encrypted files are permanently shredded from all regions.
              </p>
              <p className="text-[12px] text-ink-3 leading-relaxed">
                We send the link to {email}. You can keep using your account until the day it is deleted.
              </p>
              <div>
                <WorkButton
                  busy={busy === 'request'}
                  busyText="Sending the email…"
                  variant="danger"
                  onClick={() => void startDelete(false)}
                >
                  Delete my account
                </WorkButton>
              </div>
            </>
          )}
          {phase.kind === 'code' && (
            <>
              <h3 className="text-[15px] font-semibold text-ink">Two-factor code</h3>
              <p className="text-[13px] text-ink-2 leading-relaxed">
                Enter the 6-digit code from your authenticator app, or an 8-character backup code.
              </p>
              <div className="max-w-[260px]">
                <BBInput
                  label="Code"
                  value={code}
                  onChange={(e) => setCode(e.target.value.trim())}
                  autoComplete="one-time-code"
                  autoFocus
                  maxLength={8}
                  error={phase.error ?? undefined}
                />
              </div>
              <div className="flex flex-wrap gap-2">
                <WorkButton
                  busy={busy === 'request'}
                  busyText="Checking…"
                  variant="amber"
                  disabled={code.length < 6}
                  onClick={() => void startDelete(phase.storeKnown, code)}
                >
                  Continue
                </WorkButton>
                <WorkButton
                  busy={false}
                  variant="ghost"
                  onClick={() => {
                    setPhase({ kind: 'main' })
                    setCode('')
                  }}
                >
                  Cancel
                </WorkButton>
              </div>
            </>
          )}
          {phase.kind === 'store' && (
            <>
              <h3 className="text-[15px] font-semibold text-ink">Before you delete your account</h3>
              <Note>
                {phase.store === 'apple' ? STORE_RENEWAL_TEXT_BEFORE : phase.store === 'google' ? GOOGLE_RENEWAL_TEXT_BEFORE : STORE_UNKNOWN_RENEWAL_TEXT}
              </Note>
              {phase.store === 'apple' && (
                <a href={APPLE_SUBSCRIPTIONS_URL} target="_blank" rel="noopener noreferrer" className="text-[12.5px] font-medium text-amber-deep underline self-start">
                  {STORE_RENEWAL_LINK}
                </a>
              )}
              {phase.store === 'google' && (
                <a href={GOOGLE_PLAY_SUBSCRIPTIONS_URL} target="_blank" rel="noopener noreferrer" className="text-[12.5px] font-medium text-amber-deep underline self-start">
                  {GOOGLE_RENEWAL_LINK}
                </a>
              )}
              <div className="flex flex-wrap gap-2">
                <WorkButton
                  busy={busy === 'request'}
                  busyText="Sending the email…"
                  variant="danger"
                  onClick={() => void startDelete(true, phase.code ?? undefined)}
                >
                  I know, go on
                </WorkButton>
                <WorkButton busy={false} variant="ghost" onClick={() => setPhase({ kind: 'main' })}>
                  Cancel
                </WorkButton>
              </div>
            </>
          )}
          {phase.kind === 'plan-first' && (
            <>
              <h3 className="text-[15px] font-semibold text-ink">Your plan is still active</h3>
              <p className="text-[13px] text-ink-2 leading-relaxed">
                Your plan is paid on the web, and deleting your account does not stop it. Cancel your plan first, then come back to delete
                the account.
              </p>
              <div className="flex flex-wrap gap-2">
                <WorkButton busy={false} variant="amber" onClick={() => onPage('plan')}>
                  Open my plan
                </WorkButton>
                <WorkButton busy={false} variant="ghost" onClick={() => setPhase({ kind: 'main' })}>
                  Back
                </WorkButton>
              </div>
            </>
          )}
        </div>
      )}
    </>
  )
}
