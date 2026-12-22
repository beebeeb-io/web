// The page the account deletion email links to: confirm the deletion, or keep the account.
import { useEffect, useRef, useState, type ReactNode, type Ref } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { BBButton } from '@beebeeb/shared'
import { AuthShellFrame } from '../components/auth-shell-frame'
import { cancelDeleteByLink, confirmDeleteByLink, type DeleteLinkProblem } from '../lib/account-delete-link'
import { formatDay } from '../lib/coupon'
import { formatDue } from '../lib/erase-request'
import { readCancelToken } from '../lib/erase-request-link'

/**
 * `/account/delete/confirm#t=<token>`. Vault-free like the erase-request link pages: no session,
 * no crypto worker, no credentialed request, so it works signed out, locked and in any browser.
 *
 * The token is read from the fragment, taken out of the address bar and the history entry, and
 * kept in memory only. Opening the page changes nothing (mail scanners open links and run their
 * JavaScript): the confirm goes out on the press of the button.
 */
export type KeepState = 'idle' | 'working' | 'invalid' | DeleteLinkProblem

export type DeleteConfirmView =
  /** The page cannot know whether this link was confirmed before, so it offers both ways. */
  | { kind: 'ready'; keep: KeepState }
  | { kind: 'working' }
  | { kind: 'scheduled'; shredAfter: string; cancelUntil: string; keep: KeepState }
  | { kind: 'subscription' }
  | { kind: 'invalid'; keep: KeepState }
  /** No token in the address: a reload after it was read, or a cut-off link. */
  | { kind: 'no-token' }
  | { kind: 'problem'; problem: DeleteLinkProblem; keep: KeepState }
  | { kind: 'kept' }

export function AccountDeleteConfirmPage() {
  const location = useLocation()
  const navigate = useNavigate()
  const [link, setLink] = useState(() => ({ token: readCancelToken(location.hash), opened: 0 }))
  const seenHash = useRef(location.hash)

  // Opening the link again in this tab changes only the fragment, so the page does not reload:
  // take the token again and start over.
  useEffect(() => {
    if (location.hash && location.hash !== seenHash.current) {
      const token = readCancelToken(location.hash)
      setLink((prev) => ({ token, opened: prev.opened + 1 }))
    }
    seenHash.current = location.hash
    if (location.hash) navigate(location.pathname, { replace: true })
  }, [location.hash, location.pathname, navigate])

  return <DeleteConfirmFlow key={link.opened} token={link.token} />
}

function DeleteConfirmFlow({ token }: { token: string | null }) {
  const [view, setView] = useState<DeleteConfirmView>(token ? { kind: 'ready', keep: 'idle' } : { kind: 'no-token' })
  const titleRef = useRef<HTMLHeadingElement>(null)
  const acted = useRef(false)
  const busy = useRef(false)

  // After an action, the result's heading takes the focus.
  useEffect(() => {
    if (!acted.current || busy.current) return
    titleRef.current?.focus()
  }, [view])

  const confirm = async () => {
    if (!token || busy.current) return
    acted.current = true
    busy.current = true
    setView({ kind: 'working' })
    const result = await confirmDeleteByLink(token)
    busy.current = false
    setView(result.kind === 'subscription' ? result : { ...result, keep: 'idle' })
  }

  const keep = async () => {
    if (!token || busy.current || !('keep' in view)) return
    acted.current = true
    busy.current = true
    setView({ ...view, keep: 'working' })
    const result = await cancelDeleteByLink(token)
    busy.current = false
    if (result.kind === 'kept') setView({ kind: 'kept' })
    else setView({ ...view, keep: result.kind === 'invalid' ? 'invalid' : result.problem })
  }

  return <DeleteConfirmContent view={view} onConfirm={() => void confirm()} onKeep={() => void keep()} titleRef={titleRef} />
}

export interface DeleteConfirmContentProps {
  view: DeleteConfirmView
  onConfirm: () => void
  onKeep: () => void
  titleRef?: Ref<HTMLHeadingElement>
}

/** Pure presentation of every state. */
export function DeleteConfirmContent({ view, onConfirm, onKeep, titleRef }: DeleteConfirmContentProps) {
  const { title, body } = content(view, onConfirm, onKeep)
  return (
    <AuthShellFrame title={title} hideTrust titleRef={titleRef}>
      <div className="flex flex-col gap-3 text-[13px] text-ink-3 leading-relaxed" data-testid={`account-delete-${view.kind}`}>
        {body}
      </div>
      {/* One live region for the outcome, mounted in every state so the change is announced. */}
      <p role="status" aria-live="polite" className="sr-only" data-testid="account-delete-live">
        {deleteConfirmAnnouncement(view)}
      </p>
    </AuthShellFrame>
  )
}

/** The sentence the live region announces after an action. Problems announce themselves (role="alert"). */
export function deleteConfirmAnnouncement(view: DeleteConfirmView): string {
  switch (view.kind) {
    case 'scheduled':
      return view.keep === 'idle'
        ? `Deletion scheduled. Nothing is deleted yet. You can keep your account until ${formatDue(view.cancelUntil)}.`
        : ''
    case 'subscription':
      return 'Nothing changed. Cancel your subscription first.'
    case 'invalid':
      return view.keep === 'idle' ? 'This link does not work any more. Nothing changed.' : ''
    case 'kept':
      return 'Deletion cancelled. Your account stays.'
    default:
      return ''
  }
}

const NEW_LINK = 'To get a new link, open the Beebeeb app where you asked to delete your account and ask again.'

const linkClass = 'text-amber-deep font-medium hover:underline'

function content(view: DeleteConfirmView, onConfirm: () => void, onKeep: () => void): { title: string; body: ReactNode } {
  switch (view.kind) {
    case 'ready':
    case 'working':
      return {
        title: 'Delete your Beebeeb account?',
        body: (
          <>
            <p>
              This link is for deleting your Beebeeb account and everything in it. If nobody has confirmed yet, nothing
              has changed, and nothing changes unless you confirm here.
            </p>
            <p>
              After you confirm, your account keeps working as usual on every device for 30 days. Until an hour before
              the end you can change your mind with the same link. After that, everything is deleted and nothing can
              bring it back, not you, not Beebeeb.
            </p>
            <p>
              Did you not ask for this? Press Keep my account in case it was already confirmed. Then change your password,
              because someone else knows it.
            </p>
            <BBButton
              type="button"
              variant="danger"
              size="lg"
              className="w-full"
              disabled={view.kind === 'working' || view.keep === 'working'}
              onClick={onConfirm}
              data-testid="account-delete-confirm"
            >
              {view.kind === 'working' ? 'Confirming…' : 'Delete my account'}
            </BBButton>
            <p>
              Already confirmed and changed your mind? Keep your account with this same link, until an hour before it is
              deleted.
            </p>
            <KeepAccount
              state={view.kind === 'ready' ? view.keep : 'idle'}
              disabled={view.kind === 'working'}
              onKeep={onKeep}
            />
          </>
        ),
      }

    case 'scheduled':
      return {
        title: 'Deletion scheduled',
        body: (
          <>
            <p>
              <span className="text-ink font-medium">Nothing is deleted yet.</span> Your account keeps working as usual
              on every device until <span className="text-ink font-medium">{formatDay(view.shredAfter)}</span>. Then your
              account and everything in it is deleted, and nothing can bring it back, not you, not Beebeeb.
            </p>
            <p>
              Changed your mind? You can keep your account until{' '}
              <span className="text-ink font-medium">{formatDue(view.cancelUntil)}</span>, here or by opening the same
              link in our email again.
            </p>
            <KeepAccount state={view.keep} onKeep={onKeep} />
          </>
        ),
      }

    case 'subscription':
      return {
        title: 'Cancel your subscription first',
        body: (
          <>
            <p>You still have an active subscription, so your account was not scheduled for deletion. Nothing changed.</p>
            <p>
              Cancel the subscription on the billing page of the account you want to delete. Then open the link in our
              email again. The same link keeps working until the time in that email.
            </p>
            <a href="/settings/billing" className={linkClass} data-testid="account-delete-billing">
              Go to billing
            </a>
          </>
        ),
      }

    case 'invalid':
      return {
        title: 'This link does not work any more',
        body: (
          <>
            <p>It was already used, a newer link replaced it, or it is older than 24 hours. Nothing changed just now.</p>
            <p>
              If you confirmed before and changed your mind, you can keep your account with this link until an hour
              before it is deleted.
            </p>
            <KeepAccount state={view.keep} onKeep={onKeep} />
            <p>If you have a newer email from us, open the link in that one.</p>
            <p>{NEW_LINK}</p>
          </>
        ),
      }

    case 'no-token':
      return {
        title: 'This link does not work',
        body: (
          <>
            <p>
              The address of this page is not complete. Nothing changed just now. If you reloaded the page, open the link
              in our email again.
            </p>
            <p>{NEW_LINK}</p>
          </>
        ),
      }

    case 'kept':
      return {
        title: 'Deletion cancelled',
        body: (
          <>
            <p>Your account stays as it was. Nothing was deleted. We are sending you an email to say so.</p>
            <p>
              Did you not ask for the deletion yourself? Then someone else can get into your account and may be able to
              read your email. Change your email password and your Beebeeb password.
            </p>
            <a href="/" className={linkClass}>
              Open Beebeeb
            </a>
          </>
        ),
      }

    case 'problem':
      return {
        title: 'We could not confirm this',
        body: (
          <>
            <p role="alert">
              {view.problem === 'no-answer'
                ? "We did not get a clear answer from Beebeeb. Nothing is deleted, but we can't tell whether your confirmation arrived. If you still want to delete your account, try again. If you changed your mind, press Keep my account."
                : PROBLEM_NOTHING_CHANGED[view.problem]}
            </p>
            <BBButton
              type="button"
              variant="danger"
              size="lg"
              className="w-full"
              disabled={view.keep === 'working'}
              onClick={onConfirm}
              data-testid="account-delete-retry"
            >
              Try again
            </BBButton>
            {view.problem === 'no-answer' && <KeepAccount state={view.keep} onKeep={onKeep} />}
          </>
        ),
      }
  }
}

const PROBLEM_NOTHING_CHANGED: Record<Exclude<DeleteLinkProblem, 'no-answer'>, string> = {
  offline: 'You are offline. Nothing changed. Try again when you are connected.',
  'rate-limited': 'There were too many tries from this network just now. Nothing changed. Wait a minute, then try again.',
}

function keepError(state: KeepState): string | null {
  switch (state) {
    case 'idle':
    case 'working':
      return null
    case 'invalid':
      return 'There is no deletion this link can stop. Nothing was scheduled with it, it was stopped already, or the time to change your mind has passed.'
    case 'no-answer':
      return "We did not get a clear answer from Beebeeb, so we can't tell whether the deletion was stopped. Try again. When it is stopped, you get an email."
    default:
      return PROBLEM_NOTHING_CHANGED[state]
  }
}

function KeepAccount({ state, disabled, onKeep }: { state: KeepState; disabled?: boolean; onKeep: () => void }) {
  const error = keepError(state)
  return (
    <>
      {error && (
        <p role="alert" className="text-red" data-testid="account-delete-keep-error">
          {error}
        </p>
      )}
      {state !== 'invalid' && (
        <BBButton
          type="button"
          variant="amber"
          size="lg"
          className="w-full"
          disabled={disabled || state === 'working'}
          onClick={onKeep}
          data-testid="account-delete-keep"
        >
          {state === 'working' ? 'Keeping your account…' : 'Keep my account'}
        </BBButton>
      )}
    </>
  )
}
