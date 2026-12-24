// Asking to delete an account: password, second factor where there is one, then the email with the
// link. Used by the settings page and the locked screen. It deletes nothing and nobody is signed out.
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { StepUpAuth } from './step-up-auth'
import { DeleteCodePrompt } from './delete-code-prompt'
import { StoreRenewalNotice } from './store-renewal'
import { requestAccountDeletion, resendAccountDeletion } from '../lib/api'
import { useAuth } from '../lib/auth-context'
import { DELETE_AFTER_CONFIRM, type Store } from '../lib/account-delete-link'
import { accountDeletion, useScheduledDeletion, type ScheduledDeletion } from '../lib/account-deletion'
import { codeStillWorks, confirmationStillWorks, deleteRefusal, storeOfRefusal, type DeleteRefusal } from '../lib/delete-second-factor'
import { formatDue } from '../lib/erase-request'

const STEP_UP_TEXT = 'Confirm that it is you. We then email you a link to confirm the deletion. Nothing is deleted until you confirm with that link.'
const STEP_UP_AGAIN_TEXT = 'That took a while, so no email was sent yet. Confirm again that it is you.'

export interface SentLink {
  linkExpiresAt: string | null
  /** It took the place of a link sent before. */
  again?: boolean
}

export interface DeleteRequest {
  /** Opens the password step. */
  ask: () => void
  /** Once an email went out: a new link, without the password or a code. */
  askNewLink: () => void
  sending: boolean
  /** The last email that went out, or null. */
  sent: SentLink | null
  error: DeleteRefusal | null
  /** A deletion that is confirmed already: there is nothing to ask for. */
  scheduled: ScheduledDeletion | null
  /** The dialogs; render them once. */
  dialogs: ReactNode
}

export function useDeleteRequest(): DeleteRequest {
  const { user } = useAuth()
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

  // Confirmed since: that link is used, so the page no longer points to it, also not after a keep.
  useEffect(() => {
    if (!scheduled) return
    setSent(null)
    setError(null)
    setStepUpText(null)
    setTokenForCode(null)
    setStoreNotice(null)
  }, [scheduled])

  const send = async (token: string, code?: string) => {
    if (inFlight.current) return
    inFlight.current = true
    setSending(true)
    setError(null)
    const typedAt = Date.now()
    try {
      setSent(await requestAccountDeletion(token, code, storeRenewalKnown.current))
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
      setSent({ ...(await resendAccountDeletion()), again: true })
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
    ask: () => {
      if (inFlight.current) return
      setError(null)
      storeRenewalKnown.current = false
      setStepUpText(STEP_UP_TEXT)
    },
    askNewLink: () => void askNewLink(),
    sending,
    sent,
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

/** What the person reads once the email is out. Takes the focus, so it is read aloud. */
export function DeleteRequestSent({ sent }: { sent: SentLink }) {
  const { user } = useAuth()
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => ref.current?.focus(), [sent])
  return (
    <div
      ref={ref}
      tabIndex={-1}
      className="flex flex-col gap-3 text-[13px] text-ink-2 leading-relaxed outline-none"
      data-testid="delete-request-sent"
    >
      <p className="font-medium text-ink">
        Check your email. We sent a {sent.again ? 'new link' : 'link'} to <span className="break-all">{user?.email ?? 'your email address'}</span>.
      </p>
      <p>
        Nothing is deleted until you open that link and press Delete my account. You stay signed in.
        {sent.linkExpiresAt && ` The link works until ${formatDue(sent.linkExpiresAt)}.`}
        {sent.again && ' The link we sent before does not work any more.'}
      </p>
      <p>{DELETE_AFTER_CONFIRM}</p>
      <p>No email? Look in your spam folder, or ask for a new link. The new link replaces this one.</p>
    </div>
  )
}
