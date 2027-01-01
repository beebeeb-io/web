// The email steps of the pre-account sign-up flow: enter_email, pilot_key and verify_email_code.
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { BBButton, BBInput } from '@beebeeb/shared'
import { ActionError } from '../../lib/onboarding/ports'
import { formatCountdown, resendRemainingSeconds } from '../../lib/onboarding/resend'
import { EMAIL_RE, clearSignupDraft, saveSignupDraft } from '../../lib/onboarding/signup-draft'
import { signupStep } from '../../lib/onboarding/step-count'
import type { Ctx } from './signup-context'
import { SIGNUP_STEP_LABELS } from './passkey-offer'
import { ErrorLine, OnboardingFrame, RegionFooter } from './frame'


// ── enter_email ──────────────────────────────────────────────────────────────

export function EnterEmailStep({ ctx }: { ctx: Ctx }) {
  const { session, ports, doc } = ctx
  const bar = signupStep('enter_email')
  const [email, setEmail] = useState(session.current.email)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function submit(e: FormEvent) {
    e.preventDefault()
    const trimmed = email.trim()
    if (!EMAIL_RE.test(trimmed)) {
      setError('Enter a valid email address.')
      return
    }
    setBusy(true)
    setError('')
    try {
      const previous = session.current.email
      const same = previous !== '' && previous.toLowerCase() === trimmed.toLowerCase()
      if (same && session.current.emailSentAt !== null) {
        // Same address, mail already sent: do not send a second one.
        saveSignupDraft({ email: trimmed, sentAt: session.current.emailSentAt, verified: false, wordsShown: session.current.wordsShown, finishing: session.current.maybeMade })
        ctx.done('enter_email')
        return
      }
      // The verified email changed: core withdraws verification, keeps the secrets.
      if (previous && !same && session.current.ticket) {
        await ctx.ceremony?.emailChanged()
        session.current.ticket = ''
        ctx.undo('verify_email_code')
      }
      await ports.actions.emailStart(trimmed, session.current.pilotKey)
      const sentAt = Date.now()
      session.current.email = trimmed
      session.current.emailSentAt = sentAt
      saveSignupDraft({ email: trimmed, sentAt, verified: false, wordsShown: session.current.wordsShown, finishing: session.current.maybeMade })
      ctx.setNotice('')
      ctx.done('enter_email')
    } catch (err) {
      setError(
        err instanceof ActionError && err.code === 'rate_limited'
          ? 'Too many requests for this address. Try again later.'
          : 'We could not send the email. Check your connection and try again.',
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <OnboardingFrame
      screen="step:enter_email"
      title="Create your account"
      subtitle="Start with your email. Everything you store is encrypted on your device before it leaves it, so we cannot read any of it."
      position={bar?.position}
      total={bar?.total}
      stepLabels={bar ? SIGNUP_STEP_LABELS : undefined}
    >
      <form onSubmit={submit}>
        <BBInput
          label="Email"
          type="email"
          placeholder="you@example.com"
          value={email}
          onChange={(e) => setEmail(e.currentTarget.value)}
          icon="mail"
          className="mb-3.5"
          autoComplete="email"
          autoFocus
          data-testid="onboarding-email"
          required
        />
        {error && <ErrorLine>{error}</ErrorLine>}
        <BBButton type="submit" variant="amber" size="lg" className="w-full" disabled={busy || !email.trim()}>
          Continue
        </BBButton>
        <RegionFooter line={doc.copy.region_line} />
      </form>
    </OnboardingFrame>
  )
}

// ── pilot_key ────────────────────────────────────────────────────────────────

export function PilotKeyStep({ ctx }: { ctx: Ctx }) {
  const bar = signupStep('pilot_key')
  const [key, setKey] = useState(ctx.session.current.pilotKey)
  return (
    <OnboardingFrame
      screen="step:pilot_key"
      title="Pilot access key"
      subtitle="Sign-up currently needs a pilot access key. Contact the team if you are a pilot."
      position={bar?.position}
      total={bar?.total}
      stepLabels={bar ? SIGNUP_STEP_LABELS : undefined}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault()
          ctx.session.current.pilotKey = key.trim()
          ctx.done('pilot_key')
        }}
      >
        <BBInput
          label="Access key"
          value={key}
          onChange={(e) => setKey(e.currentTarget.value)}
          icon="key"
          autoComplete="off"
          className="mb-3.5"
          data-testid="onboarding-pilot-key"
          required
        />
        <BBButton type="submit" variant="amber" size="lg" className="w-full" disabled={!key.trim()}>
          Continue
        </BBButton>
      </form>
    </OnboardingFrame>
  )
}

// ── verify_email_code ────────────────────────────────────────────────────────

/** Wrong guesses the server allows across all live codes of one address (contract README). */
export const GUESS_BUDGET = 5

/** Whether a completed code may be sent without a press: never a code already tried, and not while busy. */
export function shouldAutoVerify(code: string, length: number, tried: ReadonlySet<string>, busy: boolean): boolean {
  return !busy && code.length === length && !tried.has(code)
}

/** What the code field does with what was typed, pasted or filled in by the phone. */
export function onCodeTyped(raw: string, length: number, tried: ReadonlySet<string>, busy: boolean): { code: string; send: boolean } {
  const code = raw.replace(/\D/g, '').slice(0, length)
  return { code, send: shouldAutoVerify(code, length, tried, busy) }
}

export function VerifyEmailCodeStep({ ctx }: { ctx: Ctx }) {
  const { policy, session, ports, screen } = ctx
  const bar = signupStep('verify_email_code')
  const length = typeof screen.step.params.length === 'number' ? screen.step.params.length : policy.emailCode.length
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [resent, setResent] = useState(false)
  // Wrong codes on this screen. The server gives all live codes ONE shared
  // guess budget (5); once it is spent a fresh code is the only way forward
  // and the server issues it at once, so the wait is lifted (task 1738 F2).
  const [failedVerifies, setFailedVerifies] = useState(0)
  const budgetSpent = failedVerifies >= GUESS_BUDGET
  // Codes already sent from this screen: a wrong one is never sent again by itself.
  const tried = useRef<Set<string>>(new Set())

  // A resend sends a fresh code, but only `resend_after_seconds` after the last
  // one (the server enforces the same window); count it down live.
  // `sentAt` lives in state, not just in the session ref: the effect below must
  // re-run on EVERY resend, and a boolean that stays true after the first one
  // would not (the countdown froze at 1:00 on the second resend).
  const [sentAt, setSentAt] = useState<number | null>(session.current.emailSentAt)
  const [now, setNow] = useState(() => Date.now())
  const remaining = resendRemainingSeconds(sentAt, policy.emailCode.resendAfterSeconds, now)
  useEffect(() => {
    if (resendRemainingSeconds(sentAt, policy.emailCode.resendAfterSeconds, Date.now()) <= 0) return
    setNow(Date.now())
    const timer = setInterval(() => {
      const t = Date.now()
      setNow(t)
      if (resendRemainingSeconds(sentAt, policy.emailCode.resendAfterSeconds, t) <= 0) {
        clearInterval(timer)
      }
    }, 1000)
    return () => clearInterval(timer)
  }, [sentAt, policy.emailCode.resendAfterSeconds])

  async function verify(candidate: string) {
    if (busy) return
    setBusy(true)
    setError('')
    tried.current.add(candidate)
    try {
      if (!ctx.ceremony) {
        setError('Encryption is still loading. Try again in a moment.')
        return
      }
      const { ticket } = await ports.actions.emailVerify(session.current.email, candidate.trim())
      session.current.ticket = ticket
      await ctx.ceremony.emailVerified()
      // A code only goes to an address without an account: an earlier try did not make one.
      session.current.maybeMade = false
      saveSignupDraft({
        email: session.current.email,
        sentAt: session.current.emailSentAt,
        verified: true,
        wordsShown: session.current.wordsShown,
        finishing: false,
      })
      ctx.setNotice('')
      ctx.done('verify_email_code')
    } catch (err) {
      if (err instanceof ActionError && err.code === 'rate_limited') {
        setError('Too many tries. Wait a few minutes before trying again.')
      } else {
        setFailedVerifies((n) => n + 1)
        setError('That code is not right, or it has expired.')
      }
    } finally {
      setBusy(false)
    }
  }

  async function submit(e: FormEvent) {
    e.preventDefault()
    await verify(code)
  }

  async function askAgain() {
    setBusy(true)
    setError('')
    try {
      await ports.actions.emailStart(session.current.email, session.current.pilotKey)
      const sent = Date.now()
      session.current.emailSentAt = sent
      setNow(sent)
      setSentAt(sent)
      setFailedVerifies(0)
      setCode('')
      setResent(true)
      tried.current = new Set()
      ctx.setNotice('')
      saveSignupDraft({ email: session.current.email, sentAt: sent, verified: false, wordsShown: session.current.wordsShown, finishing: session.current.maybeMade })
    } catch {
      setError('We could not send another email. Try again later.')
    } finally {
      setBusy(false)
    }
  }

  const canAskAgain = remaining <= 0 || budgetSpent

  return (
    <OnboardingFrame
      screen="step:verify_email_code"
      title="Check your email"
      // Anti-enumeration copy (spec 5.9): the same words for every address.
      subtitle={
        <>
          If this address can be used, we sent a code to
          <b className="block font-medium text-ink [overflow-wrap:anywhere] my-0.5 mb-1.5" data-testid="verify-email-address">
            {session.current.email}
          </b>
          If you already have an account, the email says so.
        </>
      }
      position={bar?.position}
      total={bar?.total}
      stepLabels={bar ? SIGNUP_STEP_LABELS : undefined}
    >
      <form onSubmit={submit}>
        {ctx.notice && (
          <p className="text-xs text-ink-2 mb-3 border border-line rounded-md bg-paper-2 px-3 py-2" data-testid="code-notice">
            {ctx.notice}
            {session.current.maybeMade && (
              <>
                {' '}
                <a href="/login" className="underline hover:text-ink" data-testid="maybe-made-sign-in">Sign in</a>
              </>
            )}
          </p>
        )}
        <BBInput
          label={`${length}-digit code`}
          inputMode="numeric"
          autoComplete="one-time-code"
          value={code}
          maxLength={length}
          onChange={(e) => {
            const typed = onCodeTyped(e.currentTarget.value, length, tried.current, busy)
            setCode(typed.code)
            if (typed.send) void verify(typed.code)
          }}
          className="mb-3.5 font-mono"
          autoFocus
          data-testid="onboarding-code"
          required
        />
        {error && <ErrorLine>{error}</ErrorLine>}
        {budgetSpent && (
          <p className="text-xs text-ink-2 mb-3" data-testid="guess-budget-spent">
            Too many wrong codes. Ask for a new one.
          </p>
        )}
        <BBButton type="submit" variant="amber" size="lg" className="w-full" disabled={busy || code.length !== length}>
          Verify
        </BBButton>
        <div className="mt-3 flex items-center justify-between gap-3 text-xs text-ink-3">
          <button
            type="button"
            className="text-left underline hover:text-ink-2"
            onClick={() => {
              clearSignupDraft()
              ctx.undo('enter_email')
            }}
            data-testid="use-different-email"
          >
            Use a different email
          </button>
          {canAskAgain ? (
            <button type="button" className="underline hover:text-ink-2" onClick={askAgain} disabled={busy}>
              Send a new code
            </button>
          ) : (
            <span data-testid="ask-again-at">
              You can ask for a new code in <span className="font-mono">{formatCountdown(remaining)}</span>
            </span>
          )}
        </div>
        {resent && <p className="text-xs text-ink-3 mt-2">If this address can be used, a new email is on its way.</p>}
      </form>
    </OnboardingFrame>
  )
}
