// The page the account deletion email links to: confirm the deletion, or keep the account.
import { useEffect, useRef, useState, type MouseEvent, type ReactNode, type Ref } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { BBButton } from '@beebeeb/shared'
import { AuthShellFrame } from '../components/auth-shell-frame'
import { StoreRenewalText } from '../components/store-renewal'
import {
  cancelDeleteByLink,
  checkDeleteLink,
  confirmDeleteByLink,
  DELETE_AFTER_CONFIRM,
  NOT_DELETED_YET,
  STORE_WORDS,
  type DeleteCancelResult,
  type DeleteConfirmResult,
  type DeleteLinkCheck,
  type DeleteLinkProblem,
  type Store,
} from '../lib/account-delete-link'
import { formatDay } from '../lib/coupon'
import { formatDue } from '../lib/erase-request'
import { readCancelToken } from '../lib/erase-request-link'
import { createPressGate } from '../lib/press-gate'

/**
 * `/account/delete/confirm#t=<token>`. Vault-free like the erase-request link pages: no session,
 * no crypto worker, no credentialed request, so it works signed out, locked and in any browser.
 *
 * The token is read from the fragment, taken out of the address bar and the history entry, and
 * kept in memory only. Opening the page changes nothing (mail scanners open links and run their
 * JavaScript): it only asks how things stand, and the confirm goes out on the press of the button.
 */
export type KeepState = 'idle' | 'working' | 'invalid' | DeleteLinkProblem

/**
 * `unsure`: a delete or a keep was sent and its answer was lost, so the page does not know whether
 * the deletion is scheduled. It stays true until the server gives an answer that settles it.
 */
export type DeleteConfirmView =
  /** The page cannot know whether this link was confirmed before, so it offers both ways. */
  | { kind: 'ready'; keep: KeepState; unsure: boolean }
  | { kind: 'working' }
  /** The dates are null when the server did not say them. */
  | { kind: 'scheduled'; shredAfter: string | null; cancelUntil: string | null; canCancel?: boolean; storeRenews?: Store[]; keep: KeepState; unsure: boolean }
  | { kind: 'subscription' }
  | { kind: 'on-hold' }
  | { kind: 'invalid'; keep: KeepState; unsure: boolean }
  /** No token in the address: a reload after it was read, or a cut-off link. */
  | { kind: 'no-token' }
  | { kind: 'problem'; problem: DeleteLinkProblem; keep: KeepState; unsure: boolean }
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
  const [view, setView] = useState<DeleteConfirmView>(
    token ? { kind: 'ready', keep: 'idle', unsure: false } : { kind: 'no-token' },
  )
  const titleRef = useRef<HTMLHeadingElement>(null)
  const acted = useRef(false)
  const [gate] = useState(() => createPressGate())
  const [store, setStore] = useState<{ stores: Store[]; scheduled: boolean }>({ stores: [], scheduled: false })
  const checked = useRef(false)

  // Once per opened link: the call shares its limit with Delete and Keep. The buttons never wait for it.
  useEffect(() => {
    if (!token || checked.current) return
    checked.current = true
    void checkDeleteLink(token).then((answer) => {
      if (answer.stores.length === 0 && !answer.scheduled) return
      // The buttons move: Delete goes, or the notice pushes it down to where Keep was.
      gate.pause()
      setStore(answer)
      setView((shown) => viewAfterCheck(shown, answer))
    })
  }, [token, gate])

  // After an action, the result's heading takes the focus.
  useEffect(() => {
    if (!acted.current || gate.isWaiting()) return
    titleRef.current?.focus()
  }, [view, gate])

  const confirm = async () => {
    if (!token || !gate.press()) return
    acted.current = true
    const unsure = 'unsure' in view && view.unsure
    setView({ kind: 'working' })
    const result = await confirmDeleteByLink(token)
    gate.answered()
    setView(viewAfterConfirm(result, unsure))
  }

  const keep = async () => {
    if (!token || !('keep' in view) || !gate.press()) return
    acted.current = true
    setView({ ...view, keep: 'working' })
    const result = await cancelDeleteByLink(token)
    gate.answered()
    setView(viewAfterKeep(view, result))
  }

  return (
    <DeleteConfirmContent
      view={view}
      storeRenews={store.stores}
      alreadyScheduled={store.scheduled}
      onConfirm={() => void confirm()}
      onKeep={() => void keep()}
      isPaused={gate.isPaused}
      titleRef={titleRef}
    />
  )
}

/** What the page shows once it knows how things stand. After a press, the answer to that press decides. */
export function viewAfterCheck(view: DeleteConfirmView, check: DeleteLinkCheck): DeleteConfirmView {
  if (!check.scheduled || view.kind !== 'ready' || view.keep !== 'idle') return view
  return {
    kind: 'scheduled',
    shredAfter: check.shredAfter,
    cancelUntil: check.cancelUntil,
    canCancel: check.canCancel,
    ...(check.stores.length > 0 && { storeRenews: check.stores }),
    keep: 'idle',
    unsure: false,
  }
}

/** What the page shows after an answer to Delete. `unsure`: whether it was unsure before this press. */
export function viewAfterConfirm(result: DeleteConfirmResult, unsure: boolean): DeleteConfirmView {
  switch (result.kind) {
    case 'subscription':
    case 'on-hold':
      return result
    case 'scheduled':
      return { ...result, keep: 'idle', unsure: false }
    case 'invalid':
      // Does not settle it: the lost press may be what used the link.
      return { ...result, keep: 'idle', unsure }
    case 'problem':
      return { ...result, keep: 'idle', unsure: unsure || result.problem === 'no-answer' }
  }
}

/** What the page shows after an answer to Keep: the same screen, unless the account is kept. */
export function viewAfterKeep(
  view: Extract<DeleteConfirmView, { keep: KeepState }>,
  result: DeleteCancelResult,
): DeleteConfirmView {
  switch (result.kind) {
    case 'kept':
      return { kind: 'kept' }
    case 'invalid':
      return { ...view, keep: 'invalid', unsure: false }
    case 'problem':
      return { ...view, keep: result.problem, unsure: view.unsure || result.problem === 'no-answer' }
  }
}

export interface DeleteConfirmContentProps {
  view: DeleteConfirmView
  /** The plan renews through a store: said above every Delete button. A scheduled view carries its own answer. */
  storeRenews?: Store[]
  /** The deletion was confirmed before the page opened, so the notice does not call it still to be done. */
  alreadyScheduled?: boolean
  onConfirm: () => void
  onKeep: () => void
  isPaused?: () => boolean
  titleRef?: Ref<HTMLHeadingElement>
}

/** Pure presentation of every state. */
export function DeleteConfirmContent({
  view,
  storeRenews = [],
  alreadyScheduled = false,
  onConfirm,
  onKeep,
  isPaused,
  titleRef,
}: DeleteConfirmContentProps) {
  const { title, body } = content(view, storeRenews, alreadyScheduled, onConfirm, onKeep, (e) => {
    if (isPaused?.()) e.preventDefault()
  })
  return (
    <AuthShellFrame title={title} hideTrust titleRef={titleRef}>
      <div className="flex flex-col gap-3 text-[13px] text-ink-3 leading-relaxed" data-testid={`account-delete-${view.kind}`}>
        {body}
      </div>
      {/* One live region for the outcome, mounted in every state so the change is announced. */}
      <p role="status" aria-live="polite" className="sr-only" data-testid="account-delete-live">
        {deleteConfirmAnnouncement(view, storeRenews, alreadyScheduled)}
      </p>
    </AuthShellFrame>
  )
}

/** The words for a plan that renews through stores, joined. */
function storeWords(stores: Store[] = []): string {
  return stores.map((store) => STORE_WORDS[store].text).join(' ')
}

/**
 * The sentence the live region announces after an action, or when the notice about a store plan appears.
 * Problems announce themselves (role="alert").
 */
export function deleteConfirmAnnouncement(
  view: DeleteConfirmView,
  storeRenews: Store[] = [],
  alreadyScheduled = false,
): string {
  switch (view.kind) {
    case 'scheduled':
      if (view.keep !== 'idle') return ''
      return view.canCancel === false
        ? `Deletion scheduled. Nothing is deleted yet. This account is being deleted. It can't be stopped any more.${view.storeRenews?.length ? ` ${storeWords(view.storeRenews)}` : ''}`
        : `Deletion scheduled. Nothing is deleted yet. You can keep your account until ${keepUntil(view.cancelUntil)}.${view.storeRenews?.length ? ` ${storeWords(view.storeRenews)}` : ''}`
    case 'subscription':
      return 'Nothing changed. Cancel your subscription first.'
    case 'on-hold':
      return 'Nothing changed. Your account is on hold.'
    case 'invalid':
      if (view.keep !== 'idle') return ''
      return `${USED_TITLE}. ${view.unsure ? UNSURE : 'Nothing changed just now.'}`
    case 'kept':
      return 'Deletion cancelled. Your account stays.'
    // The same words in all three, so they are read once.
    case 'ready':
    case 'working':
    case 'problem':
      if (storeRenews.length === 0) return ''
      return alreadyScheduled ? storeWords(storeRenews) : `${NOT_DELETED_YET} ${storeWords(storeRenews)}`
    default:
      return ''
  }
}

const keepUntil = (cancelUntil: string | null) => (cancelUntil ? formatDue(cancelUntil) : 'an hour before it is deleted')

const NEW_LINK = 'you still want to delete your account, open the Beebeeb app where you asked for it and ask again.'

const UNSURE = 'We do not know whether your account is scheduled for deletion.'

const USED_TITLE = 'This link cannot confirm a deletion any more'

const REFUSED_TITLE = 'This link cannot stop a deletion'

const linkClass = 'text-amber-deep font-medium hover:underline'

/** A link that comes in the place of a button is only as wide as its text. */
const outcomeLinkClass = `${linkClass} self-start`

function content(
  view: DeleteConfirmView,
  storeRenews: Store[],
  alreadyScheduled: boolean,
  onConfirm: () => void,
  onKeep: () => void,
  onLink: (e: MouseEvent) => void,
): { title: string; body: ReactNode } {
  const storeNotice = storeRenews.length > 0 && (
    <p>
      <StoreRenewalText stores={storeRenews} before={!alreadyScheduled} onLink={onLink} />
    </p>
  )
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
            <p>{DELETE_AFTER_CONFIRM}</p>
            <p>
              Did you not ask for this?{' '}
              {view.kind === 'ready' && view.keep === 'invalid'
                ? 'Change your password, because someone else knows it.'
                : 'Press Keep my account in case it was already confirmed. Then change your password, because someone else knows it.'}
            </p>
            {storeNotice}
            <BBButton
              type="button"
              variant="danger"
              size="lg"
              className="w-full disabled:opacity-50"
              disabled={view.kind === 'working' || view.keep === 'working'}
              onClick={onConfirm}
              data-testid="account-delete-confirm"
            >
              {view.kind === 'working' ? 'Confirming…' : 'Delete my account'}
            </BBButton>
            {!(view.kind === 'ready' && view.keep === 'invalid') && (
              <p>
                Already confirmed and changed your mind? Keep your account with this same link, until an hour before it
                is deleted.
              </p>
            )}
            <KeepAccount
              state={view.kind === 'ready' ? view.keep : 'idle'}
              unsure={view.kind === 'ready' && view.unsure}
              disabled={view.kind === 'working'}
              onKeep={onKeep}
            />
          </>
        ),
      }

    case 'scheduled': {
      const canKeep = view.canCancel !== false
      if (canKeep && view.keep === 'invalid') {
        return { title: REFUSED_TITLE, body: <KeepAccount state={view.keep} unsure={view.unsure} onKeep={onKeep} /> }
      }
      return {
        title: view.unsure ? 'Deletion may still be scheduled' : 'Deletion scheduled',
        body: (
          <>
            <p>
              <span className="text-ink font-medium">Nothing is deleted yet.</span>{' '}
              {view.unsure ? 'If the deletion was not stopped, your' : 'Your'} account keeps working as usual on every
              device until{' '}
              <span className="text-ink font-medium">
                {view.shredAfter ? formatDay(view.shredAfter) : '30 days after the deletion was confirmed'}
              </span>
              . Then your account and everything in it is deleted, and nothing can bring it back, not you, not Beebeeb.
            </p>
            {view.storeRenews && view.storeRenews.length > 0 && (
              <p>
                <StoreRenewalText stores={view.storeRenews} onLink={onLink} />
              </p>
            )}
            {canKeep ? (
              <>
                <p>
                  Changed your mind? You can keep your account until{' '}
                  <span className="text-ink font-medium">{keepUntil(view.cancelUntil)}</span>, here or by opening the same
                  link in our email again.
                </p>
                <KeepAccount state={view.keep} unsure={view.unsure} onKeep={onKeep} />
              </>
            ) : (
              <p>This account is being deleted. It can't be stopped any more.</p>
            )}
          </>
        ),
      }
    }

    case 'subscription':
      return {
        title: 'Cancel your subscription first',
        body: (
          <>
            <p>
              You still have an active subscription, so your account was not scheduled for deletion. Nothing changed.
            </p>
            <p>
              Cancel the subscription on the billing page of the account you want to delete. Then open the link in our
              email again. The same link keeps working until the time in that email.
            </p>
            <a href="/settings/billing" className={outcomeLinkClass} onClick={onLink} data-testid="account-delete-billing">
              Go to billing
            </a>
          </>
        ),
      }

    case 'on-hold':
      return {
        title: 'Your account is on hold',
        body: (
          <>
            <p>
              While your account is on hold it can't be deleted. Nothing changed. Questions? Write to support@beebeeb.io.
            </p>
            <p>The link keeps working until the time in our email.</p>
          </>
        ),
      }

    case 'invalid':
      return {
        title: USED_TITLE,
        body: (
          <>
            <p>
              It was already used, a newer link replaced it, the request was stopped in the app, or the time in the email has passed.{' '}
              {(view.keep === 'idle' || view.keep === 'working') && (view.unsure ? UNSURE : 'Nothing changed just now.')}
            </p>
            {view.keep !== 'invalid' && (
              <>
                <p>If we sent you a newer email, open the link in the newest one.</p>
                <p>
                  If you confirmed before and changed your mind, you can keep your account with this link until an hour
                  before it is deleted.
                </p>
              </>
            )}
            <KeepAccount state={view.keep} unsure={view.unsure} onKeep={onKeep} />
            {view.keep !== 'invalid' && (
              <p>
                If you confirmed before and still want to delete your account, you do not have to do anything, unless we
                emailed you that the deletion was stopped. If nobody confirmed and {NEW_LINK}
              </p>
            )}
          </>
        ),
      }

    case 'no-token':
      return {
        title: 'Open the link in our email again',
        body: (
          <>
            <p>
              This page needs the full link from our email. Opening that link changes nothing until you press a button.
            </p>
            <p>If that link does not work and {NEW_LINK}</p>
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
            <a href="/" className={outcomeLinkClass} onClick={onLink}>
              Open Beebeeb
            </a>
          </>
        ),
      }

    case 'problem':
      return {
        title: view.keep === 'invalid' ? REFUSED_TITLE : 'We could not confirm this',
        body: (
          <>
            {/* After a failed Keep, the message next to that button says how things stand. */}
            {(view.keep === 'idle' || view.keep === 'working') && (
              <p role="alert">
                {view.problem === 'no-answer'
                  ? `We did not get a clear answer from Beebeeb. An account is only deleted 30 days after the deletion is confirmed. ${UNSURE}`
                  : notSent(view.problem, view.unsure)}
              </p>
            )}
            {view.keep !== 'invalid' && <p>If you changed your mind, press Keep my account.</p>}
            <p>If you still want to delete your account, press Delete my account.</p>
            {storeNotice}
            <BBButton
              type="button"
              variant="danger"
              size="lg"
              className="w-full disabled:opacity-50"
              disabled={view.keep === 'working'}
              onClick={onConfirm}
              data-testid="account-delete-retry"
            >
              Delete my account
            </BBButton>
            {/* A refusal takes the place of Keep, so Delete never moves to where Keep was. */}
            <KeepAccount state={view.keep} unsure={view.unsure} onKeep={onKeep} />
          </>
        ),
      }
  }
}

/** A press that never reached the server. It settles nothing about an earlier one that got no answer. */
function notSent(problem: Exclude<DeleteLinkProblem, 'no-answer'>, unsure: boolean): string {
  const state = unsure ? `This try changed nothing. ${UNSURE}` : 'Nothing changed.'
  return problem === 'offline'
    ? `You were offline. ${state} Connect to the internet first.`
    : `There were too many tries from this network just now. ${state} Wait a minute first.`
}

function keepError(state: KeepState, unsure: boolean): string | null {
  switch (state) {
    case 'idle':
    case 'working':
      return null
    case 'invalid':
      return 'There is no deletion this link can stop. Nothing is scheduled with it, the deletion was stopped already, or the time to change your mind has passed. When a deletion is stopped, you get an email. If we sent you a newer email, this older link does not work any more: open the link in the newest email.'
    case 'no-answer':
      return 'We did not get a clear answer from Beebeeb, so we do not know whether the deletion was stopped. Press Keep my account again. When it is stopped, you get an email.'
    default:
      return `${notSent(state, unsure)} Then press Keep my account again.`
  }
}

interface KeepAccountProps {
  state: KeepState
  unsure: boolean
  disabled?: boolean
  onKeep: () => void
}

function KeepAccount({ state, unsure, disabled, onKeep }: KeepAccountProps) {
  const error = keepError(state, unsure)
  return (
    <>
      {error && (
        <p role="alert" className="text-red-text" data-testid="account-delete-keep-error">
          {error}
        </p>
      )}
      {state === 'invalid' ? (
        <>
          <p>If nobody confirmed the deletion, nothing is scheduled and you do not have to do anything.</p>
          <p>
            Was it confirmed, did you get no email that it was stopped, and is there no newer email? Write to{' '}
            <a href="mailto:support@beebeeb.io" className={linkClass}>
              support@beebeeb.io
            </a>
            .
          </p>
        </>
      ) : (
        <BBButton
          type="button"
          variant="amber"
          size="lg"
          className="w-full disabled:opacity-50"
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
