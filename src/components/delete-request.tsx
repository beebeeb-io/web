// Asking to delete an account: password, second factor where there is one, then the email with the
// link. Used by the settings page and the locked screen. It deletes nothing and nobody is signed out.
// Until somebody confirms with that link, the request can be stopped here too.
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ApiError, BBButton } from '@beebeeb/shared'
import { StepUpAuth } from './step-up-auth'
import { DeleteCodePrompt } from './delete-code-prompt'
import { StoreRenewalNotice } from './store-renewal'
import { useToast } from './toast'
import { cancelAccountDeletion, requestAccountDeletion, resendAccountDeletion } from '../lib/api'
import { useAuth } from '../lib/auth-context'
import { DELETE_AFTER_CONFIRM, type Store } from '../lib/account-delete-link'
import {
  accountDeletion,
  keepRefusal,
  useRequestedDeletion,
  useScheduledDeletion,
  type ScheduledDeletion,
} from '../lib/account-deletion'
import { codeStillWorks, confirmationStillWorks, deleteRefusal, storeOfRefusal, type DeleteRefusal } from '../lib/delete-second-factor'
import { formatDue } from '../lib/erase-request'
import { sameAccountOrThrow } from '../lib/same-account'
import { userFriendlyError } from '../lib/user-friendly-error'

const STEP_UP_TEXT = 'Confirm that it is you. We then email you a link to confirm the deletion. Nothing is deleted until you confirm with that link.'
const STEP_UP_AGAIN_TEXT = 'That took a while, so no email was sent yet. Confirm again that it is you.'

const STOP_TEXT = 'Confirm that it is you. The link we emailed then stops working, and nothing is deleted.'
const STOP_AGAIN_TEXT = 'That took too long, so nothing changed. Confirm again that it is you.'
const STOP_UNKNOWN_TEXT =
  'We did not get a clear answer, so we do not know whether it was stopped. Try again. Nothing is deleted unless somebody opens the link in our email and confirms.'
const STOP_FAILED_TEXT =
  'We could not stop it, so the link in our email still works. Nothing is deleted unless somebody opens it and confirms. Try again later.'

/** No answer, or one that settles nothing: the request may be stopped already. */
function isUnclear(err: unknown): boolean {
  return !(err instanceof ApiError) || err.status === 0 || err.status >= 500
}

export interface SentLink {
  linkExpiresAt: string | null
  /** It took the place of a link sent before. */
  again?: boolean
  /** Sent before this screen opened, here or on another device. */
  earlier?: true
}

export interface DeleteRequest {
  /** Opens the password step. */
  ask: () => void
  /** Once an email went out: a new link, without the password or a code. */
  askNewLink: () => void
  sending: boolean
  /** Asks to confirm, then stops the request: the link in the email does not work any more. */
  stop: () => void
  stopping: boolean
  /** The last email that went out and can still be confirmed, or null. */
  sent: SentLink | null
  error: DeleteRefusal | null
  /** A deletion that is confirmed already: there is nothing to ask for. */
  scheduled: ScheduledDeletion | null
  /** The dialogs; render them once. */
  dialogs: ReactNode
}

export function useDeleteRequest(): DeleteRequest {
  const { user } = useAuth()
  const { showToast } = useToast()
  const [stopText, setStopText] = useState<string | null>(null)
  const [stopping, setStopping] = useState(false)
  const [stepUpText, setStepUpText] = useState<string | null>(null)
  const [tokenForCode, setTokenForCode] = useState<string | null>(null)
  /** What was typed when the server said that a plan renews through a store: "go on" sends it again. */
  const [storeNotice, setStoreNotice] = useState<{ token: string; code?: string; typedAt: number; store: Store } | null>(null)
  const [codeRanOut, setCodeRanOut] = useState(false)
  const storeRenewalKnown = useRef(false)
  /** When the person last confirmed with the password or a passkey. */
  const confirmedAt = useRef(0)
  const [needsCode, setNeedsCode] = useState(false)
  const [sending, setSending] = useState(false)
  const [sent, setSent] = useState<DeleteRequest['sent']>(null)
  const [error, setError] = useState<DeleteRefusal | null>(null)
  const inFlight = useRef(false)
  const scheduled = useScheduledDeletion()
  const requested = useRequestedDeletion()

  // Confirmed since: that link is used, so the page no longer points to it, also not after a keep.
  useEffect(() => {
    if (!scheduled) return
    setSent(null)
    setError(null)
    setStepUpText(null)
    setTokenForCode(null)
    setStoreNotice(null)
    setStopText(null)
  }, [scheduled])

  /** Whether the account of this page is the one signed in now. If not, the page says why and nothing goes out. */
  const isSameAccount = async (): Promise<boolean> => {
    try {
      await sameAccountOrThrow(user?.user_id)
      return true
    } catch (err) {
      setError({ message: userFriendlyError(err) })
      return false
    }
  }

  const ask = async () => {
    if (inFlight.current) return
    inFlight.current = true
    setSending(true)
    setError(null)
    storeRenewalKnown.current = false
    try {
      if (await isSameAccount()) setStepUpText(STEP_UP_TEXT)
    } finally {
      inFlight.current = false
      setSending(false)
    }
  }

  const send = async (token: string, code?: string) => {
    if (inFlight.current) return
    inFlight.current = true
    setSending(true)
    setError(null)
    const typedAt = Date.now()
    try {
      if (!(await isSameAccount())) return
      setSent(await requestAccountDeletion(token, code, storeRenewalKnown.current, { expectedUserId: user?.user_id }))
      if (user) void accountDeletion.refresh(user.user_id)
    } catch (err) {
      const refusal = deleteRefusal(err)
      if (refusal.needsCode) setNeedsCode(true)
      if (refusal.scheduled && user) void accountDeletion.refresh(user.user_id)
      if (refusal.storeRenews && !storeRenewalKnown.current) setStoreNotice({ token, code, typedAt, store: storeOfRefusal(err) })
      else if (refusal.askAgain) setStepUpText(refusal.message)
      else setError(refusal)
    } finally {
      inFlight.current = false
      setSending(false)
      setTokenForCode(null)
    }
  }

  const askNewLink = async () => {
    if (inFlight.current) return
    inFlight.current = true
    setSending(true)
    setError(null)
    try {
      if (!(await isSameAccount())) return
      setSent({ ...(await resendAccountDeletion({ expectedUserId: user?.user_id })), again: true })
      if (user) void accountDeletion.refresh(user.user_id)
    } catch (err) {
      const refusal = deleteRefusal(err, true)
      if (!refusal.linkGone) setError(refusal)
      // The link ran out, or it was used: then the deletion is scheduled and there is nothing to ask.
      else if (!user || !(await accountDeletion.refresh(user.user_id))) {
        setSent(null)
        storeRenewalKnown.current = false
        setStepUpText(refusal.message)
      }
    } finally {
      inFlight.current = false
      setSending(false)
    }
  }

  const stop = async (token: string) => {
    if (!user || inFlight.current) return
    const userId = user.user_id
    inFlight.current = true
    setStopping(true)
    setError(null)
    try {
      if (!(await isSameAccount())) return
      let refused: unknown = null
      try {
        await cancelAccountDeletion(token, { expectedUserId: userId })
      } catch (err) {
        refused = err
      }
      // After a refusal or a lost answer the server says how it stands: it may be stopped already.
      const now = refused === null ? null : await accountDeletion.refresh(userId)
      // That answer is about whoever is signed in now.
      if (refused !== null && now !== undefined && !(await isSameAccount())) return
      if (refused === null || (now === null && accountDeletion.getRequested(userId) === null)) {
        accountDeletion.kept(userId)
        setSent(null)
        showToast({
          icon: 'check',
          title: 'Your account stays',
          description: 'The link we emailed does not work any more. Nothing was deleted.',
        })
        return
      }
      if (keepRefusal(refused).askAgain) setStopText(STOP_AGAIN_TEXT)
      // Confirmed in the meantime: the screen and the notice above the page show that deletion.
      else if (now) return
      else setError({ message: now === undefined && isUnclear(refused) ? STOP_UNKNOWN_TEXT : STOP_FAILED_TEXT })
    } finally {
      inFlight.current = false
      setStopping(false)
    }
  }

  const goOn = () => {
    if (!storeNotice) return
    const { token, code, typedAt } = storeNotice
    storeRenewalKnown.current = true
    setStoreNotice(null)
    if (!confirmationStillWorks(confirmedAt.current)) setStepUpText(STEP_UP_AGAIN_TEXT)
    else if (code && !codeStillWorks(code, typedAt)) {
      setCodeRanOut(true)
      setTokenForCode(token)
    } else void send(token, code)
  }

  return {
    ask: () => void ask(),
    askNewLink: () => void askNewLink(),
    sending,
    stop: () => {
      if (inFlight.current) return
      setError(null)
      setStopText(STOP_TEXT)
    },
    stopping,
    sent: sent ?? (requested && !scheduled ? { linkExpiresAt: requested.linkExpiresAt, earlier: true } : null),
    error,
    scheduled,
    dialogs: (
      <>
        <StepUpAuth
          open={stepUpText !== null}
          description={stepUpText ?? undefined}
          submitLabel="Continue"
          onConfirmed={(token, method) => {
            confirmedAt.current = Date.now()
            setStepUpText(null)
            setCodeRanOut(false)
            if ((user?.totp_enabled || needsCode) && method !== 'passkey') setTokenForCode(token)
            else void send(token)
          }}
          onClose={() => setStepUpText(null)}
        />
        <StepUpAuth
          open={stopText !== null}
          description={stopText ?? undefined}
          submitLabel="Keep my account"
          onConfirmed={(token) => {
            setStopText(null)
            void stop(token)
          }}
          onClose={() => setStopText(null)}
        />
        <DeleteCodePrompt
          open={tokenForCode !== null}
          busy={sending}
          ranOut={codeRanOut}
          onSubmit={(code) => tokenForCode && void send(tokenForCode, code)}
          onClose={() => setTokenForCode(null)}
        />
        <StoreRenewalNotice
          stores={[storeNotice?.store ?? 'apple']}
          open={storeNotice !== null}
          onContinue={goOn}
          onClose={() => setStoreNotice(null)}
        />
      </>
    ),
  }
}

interface DeleteRequestSentProps {
  sent: SentLink
  onStop?: () => void
  stopping?: boolean
  /** Another call of this screen is out, so the button waits. */
  disabled?: boolean
}

/**
 * What the person reads while the email is out. After an email that went out just now it takes the
 * focus, so it is read aloud.
 */
export function DeleteRequestSent({ sent, onStop, stopping = false, disabled = false }: DeleteRequestSentProps) {
  const { user } = useAuth()
  const ref = useRef<HTMLDivElement>(null)
  const { linkExpiresAt, again, earlier } = sent
  useEffect(() => {
    if (!earlier) ref.current?.focus()
  }, [sent, earlier])
  return (
    <div
      ref={ref}
      tabIndex={-1}
      className="flex flex-col gap-3 text-[13px] text-ink-2 leading-relaxed outline-none"
      data-testid="delete-request-sent"
    >
      <p className="font-medium text-ink">
        {earlier ? 'You asked to delete your account. We sent a link' : `Check your email. We sent a ${again ? 'new link' : 'link'}`} to{' '}
        <span className="break-all">{user?.email ?? 'your email address'}</span>.
      </p>
      <p>
        Nothing is deleted until you open that link and press Delete my account. You stay signed in.
        {linkExpiresAt && ` The link works until ${formatDue(linkExpiresAt)}.`}
        {again && ' The link we sent before does not work any more.'}
      </p>
      <p>{DELETE_AFTER_CONFIRM}</p>
      <p>No email? Look in your spam folder, or ask for a new link. The new link replaces this one.</p>
      {onStop && (
        <BBButton
          type="button"
          size="sm"
          className="self-start"
          onClick={onStop}
          disabled={stopping || disabled}
          data-testid="delete-request-stop"
        >
          {stopping ? 'One moment…' : "I don't want to delete my account"}
        </BBButton>
      )}
    </div>
  )
}
