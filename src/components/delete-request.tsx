// Asking to delete an account: password, second factor where there is one, then the email with the
// link. Used by the settings page and the locked screen. It deletes nothing and nobody is signed out.
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { StepUpAuth } from './step-up-auth'
import { DeleteCodePrompt } from './delete-code-prompt'
import { requestAccountDeletion } from '../lib/api'
import { useAuth } from '../lib/auth-context'
import { DELETE_AFTER_CONFIRM } from '../lib/account-delete-link'
import { accountDeletion, useScheduledDeletion, type ScheduledDeletion } from '../lib/account-deletion'
import { deleteRefusal, type DeleteRefusal } from '../lib/delete-second-factor'
import { formatDue } from '../lib/erase-request'

const STEP_UP_TEXT = 'Enter your password. We then email you a link to confirm. Nothing is deleted until you confirm with that link.'

export interface DeleteRequest {
  /** Opens the password step. */
  ask: () => void
  sending: boolean
  /** The last email that went out, or null. */
  sent: { linkExpiresAt: string | null } | null
  error: DeleteRefusal | null
  /** A deletion that is confirmed already: there is nothing to ask for. */
  scheduled: ScheduledDeletion | null
  /** The two dialogs; render them once. */
  dialogs: ReactNode
}

export function useDeleteRequest(): DeleteRequest {
  const { user } = useAuth()
  const [stepUpText, setStepUpText] = useState<string | null>(null)
  const [tokenForCode, setTokenForCode] = useState<string | null>(null)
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
  }, [scheduled])

  const send = async (token: string, code?: string) => {
    if (inFlight.current) return
    inFlight.current = true
    setSending(true)
    setError(null)
    try {
      setSent(await requestAccountDeletion(token, code))
    } catch (err) {
      const refusal = deleteRefusal(err)
      if (refusal.needsCode) setNeedsCode(true)
      if (refusal.scheduled && user) void accountDeletion.refresh(user.user_id)
      if (refusal.askAgain) setStepUpText(refusal.message)
      else setError(refusal)
    } finally {
      inFlight.current = false
      setSending(false)
      setTokenForCode(null)
    }
  }

  return {
    ask: () => {
      if (inFlight.current) return
      setError(null)
      setStepUpText(STEP_UP_TEXT)
    },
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
            setStepUpText(null)
            if ((user?.totp_enabled || needsCode) && method !== 'passkey') setTokenForCode(token)
            else void send(token)
          }}
          onClose={() => setStepUpText(null)}
        />
        <DeleteCodePrompt
          open={tokenForCode !== null}
          busy={sending}
          onSubmit={(code) => tokenForCode && void send(tokenForCode, code)}
          onClose={() => setTokenForCode(null)}
        />
      </>
    ),
  }
}

/** What the person reads once the email is out. Takes the focus, so it is read aloud. */
export function DeleteRequestSent({ linkExpiresAt }: { linkExpiresAt: string | null }) {
  const { user } = useAuth()
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => ref.current?.focus(), [])
  return (
    <div
      ref={ref}
      tabIndex={-1}
      className="flex flex-col gap-3 text-[13px] text-ink-2 leading-relaxed outline-none"
      data-testid="delete-request-sent"
    >
      <p className="font-medium text-ink">
        Check your email. We sent a link to <span className="break-all">{user?.email ?? 'your email address'}</span>.
      </p>
      <p>
        Nothing is deleted until you open that link and press Delete my account. You stay signed in.
        {linkExpiresAt && ` The link works until ${formatDue(linkExpiresAt)}.`}
      </p>
      <p>{DELETE_AFTER_CONFIRM}</p>
      <p>No email? Look in your spam folder, or ask for a new link. The new link replaces this one.</p>
    </div>
  )
}
