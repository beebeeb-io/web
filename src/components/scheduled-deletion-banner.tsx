// The notice above every page while the account is scheduled for deletion, with the button that keeps it.
import { useEffect, useRef, useState } from 'react'
import { BBButton, Icon } from '@beebeeb/shared'
import { StepUpAuth } from './step-up-auth'
import { StoreRenewalText } from './store-renewal'
import { useToast } from './toast'
import { cancelAccountDeletion } from '../lib/api'
import { useAuth } from '../lib/auth-context'
import { accountDeletion, canKeep, keepRefusal, scheduledText, useScheduledDeletion } from '../lib/account-deletion'

const STEP_UP_TEXT = 'Confirm that it is you to keep your account. The deletion is then cancelled.'

export function ScheduledDeletionBanner() {
  const { user } = useAuth()
  const userId = user?.user_id
  const scheduled = useScheduledDeletion()
  const { showToast } = useToast()
  const [stepUpText, setStepUpText] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const inFlight = useRef(false)

  // The link is confirmed in another tab or on another device, so look again when the person comes back:
  // at most once a minute (later, when they were back sooner), and not without a connection.
  useEffect(() => {
    setStepUpText(null)
    setError('')
    if (!userId) return
    let later: ReturnType<typeof setTimeout> | undefined
    const look = () => {
      clearTimeout(later)
      const wait = accountDeletion.lookIn(userId)
      if (wait > 0) later = setTimeout(look, wait)
      else if (!inFlight.current && navigator.onLine) void accountDeletion.refresh(userId)
    }
    look()
    window.addEventListener('focus', look)
    return () => {
      clearTimeout(later)
      window.removeEventListener('focus', look)
    }
  }, [userId])

  if (!userId || !scheduled) return null

  const keep = async (token: string) => {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    setError('')
    try {
      let refused: unknown = null
      try {
        await cancelAccountDeletion(token)
        accountDeletion.kept(userId)
      } catch (err) {
        refused = err
      }
      // After a refusal or a lost answer the server says how it stands: it may be kept already.
      if (refused === null || (await accountDeletion.refresh(userId)) === null) {
        showToast({ icon: 'check', title: 'Deletion cancelled', description: 'Your account stays as it was. Nothing was deleted.' })
        return
      }
      const { message, askAgain } = keepRefusal(refused)
      if (askAgain) setStepUpText(message)
      else setError(message)
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }

  return (
    <div
      className="flex flex-wrap items-center gap-3 px-4 py-2.5 border-b border-red/30 bg-red/5 text-[12.5px]"
      data-testid="scheduled-deletion-banner"
    >
      <Icon name="trash" size={12} className="text-red-text shrink-0" />
      <span role="status" className="flex-1 min-w-[16rem] text-ink-2">
        {scheduledText(scheduled)}
        {scheduled.storeRenews && scheduled.storeRenews.length > 0 && (
          <span className="block mt-1">
            <StoreRenewalText stores={scheduled.storeRenews} />
          </span>
        )}
      </span>
      {canKeep(scheduled) && (
        <BBButton
          type="button"
          variant="amber"
          size="sm"
          disabled={busy}
          onClick={() => {
            setError('')
            setStepUpText(STEP_UP_TEXT)
          }}
          data-testid="scheduled-deletion-keep"
        >
          {busy ? 'Keeping your account…' : 'Keep my account'}
        </BBButton>
      )}
      {error && (
        <p role="alert" className="basis-full text-red-text">
          {error}
        </p>
      )}
      <StepUpAuth
        open={stepUpText !== null}
        description={stepUpText ?? undefined}
        submitLabel="Keep my account"
        onConfirmed={(token) => {
          setStepUpText(null)
          void keep(token)
        }}
        onClose={() => setStepUpText(null)}
      />
    </div>
  )
}
