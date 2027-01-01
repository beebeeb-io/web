// The pre-account onboarding flow and its terminal screens.
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { BBButton, BBCheckbox, BBInput, Icon } from '@beebeeb/shared'
import { runBreachCheck } from '../../lib/onboarding/breach-step'
import { CeremonyError, type BreachCheckProxy, type CeremonyProxy, type PasswordEvaluation } from '../../lib/crypto'
import { planScreen } from '../../lib/onboarding/plan'
import { runCreateAccount } from '../../lib/onboarding/create-account'
import type { OnboardingPorts } from '../../lib/onboarding/ports'
import type { OnboardingDocument } from '../../lib/onboarding/types'
import { RecoveryPhraseExport } from '../recovery-phrase-export'
import { AddressTaken } from './address-taken'
import { PasskeyOffer, SIGNUP_STEP_LABELS, passkeyOfferSupported } from './passkey-offer'
import { signupStep } from '../../lib/onboarding/step-count'
import { ErrorLine, OnboardingFrame, Spinner } from './frame'
import { clearSignupDraft, saveSignupDraft } from '../../lib/onboarding/signup-draft'
import {
  askBeforeLeaving,
  restoreSignup,
  ceremonyMessage,
  finishNewAccount,
  leavingAsks,
  renderTerminalScreen,
  type CeremonyCtx,
  type Ctx,
  type Session,
  freshSession,
} from './signup-context'
import { EnterEmailStep, PilotKeyStep, VerifyEmailCodeStep } from './signup-email-steps'

export { askBeforeLeaving, finishNewAccount, leavingAsks, renderTerminalScreen } from './signup-context'
export { CODE_RELOADED_NOTICE, WORDS_RELOADED_NOTICE, WORDS_GONE_NOTICE, MAYBE_MADE_NOTICE, restoreSignup, type RestoredSignup } from './signup-context'

/**
 * The pre-account flow (stage `pre_account`): enter_email, verify_email_code,
 * accept_terms, save_recovery_phrase (the master key words), set_password,
 * create_account, in core's order (`ceremonyStepOrder`: master key first, then the password)
 * with the numbers the document declares.
 *
 * What lives where (spec 5.5, 5.12):
 *   - The planner (`planScreen`) picks the screen. This file never decides
 *     order, never skips a step on its own, never invents policy.
 *   - Password policy, the breach gate, the master key and OPAQUE all run
 *     in the core WASM ceremony. The fields below are inputs and buttons.
 *   - The ceremony is wiped (`dispose` = `abandon` + free) when the flow is
 *     left, restarted, or fails for a reason the person cannot retry.
 */

// ── accept_terms ─────────────────────────────────────────────────────────────

function AcceptTermsStep({ ctx }: { ctx: Ctx }) {
  const { policy, screen } = ctx
  const version =
    typeof screen.step.params.version === 'string' ? (screen.step.params.version as string) : policy.terms.version
  const [terms, setTerms] = useState(false)
  const [understood, setUnderstood] = useState(false)
  const bar = signupStep('accept_terms')
  return (
    <OnboardingFrame
      screen="step:accept_terms"
      title="Terms and privacy"
      position={bar?.position}
      total={bar?.total}
      stepLabels={bar ? SIGNUP_STEP_LABELS : undefined}
    >
      <p className="text-xs text-ink-3 mb-3" data-testid="terms-links">
        Read the{' '}
        {policy.terms.url ? (
          <a href={policy.terms.url} target="_blank" rel="noopener noreferrer" className="text-amber-deep hover:underline">Terms of Service</a>
        ) : (
          'Terms of Service'
        )}{' '}
        and the{' '}
        {policy.terms.privacyUrl ? (
          <a href={policy.terms.privacyUrl} target="_blank" rel="noopener noreferrer" className="text-amber-deep hover:underline">Privacy Policy</a>
        ) : (
          'Privacy Policy'
        )}
        . Version <span className="font-mono">{version}</span>.
      </p>
      <div className="flex flex-col gap-3 mb-4">
        <BBCheckbox checked={terms} onChange={setTerms} label="I accept the Terms of Service and the Privacy Policy." />
        <BBCheckbox
          checked={understood}
          onChange={setUnderstood}
          label="I understand that Beebeeb can't recover my account if I forget my password and lose my master key."
        />
      </div>
      <BBButton
        variant="amber"
        size="lg"
        className="w-full"
        disabled={!terms || !understood}
        onClick={() => ctx.done('accept_terms')}
        data-testid="accept-terms-continue"
      >
        Continue
      </BBButton>
    </OnboardingFrame>
  )
}

// ── set_password ─────────────────────────────────────────────────────────────

const METER_CLASS = ['bg-red', 'bg-ink-4', 'bg-amber', 'bg-green']

function hintText(e: PasswordEvaluation): { text: string; tone: string } {
  switch (e.hint) {
    case 'need_more_characters':
      return { text: `Needs at least ${e.min_length} characters, ${e.missing_characters} more.`, tone: 'text-red-text' }
    case 'mix_case_and_add_number_or_symbol':
      return { text: 'Mix upper and lowercase, and add a number or symbol.', tone: 'text-ink-3' }
    case 'mix_case':
      return { text: 'Mix upper and lowercase.', tone: 'text-ink-3' }
    case 'add_number_or_symbol':
      return { text: 'Add a number or symbol.', tone: 'text-ink-3' }
    default:
      return e.strength === 'strong'
        ? { text: 'Strong.', tone: 'text-green-text' }
        : { text: 'Good.', tone: 'text-ink-3' }
  }
}

function SetPasswordStep({ ctx }: { ctx: CeremonyCtx }) {
  const { policy, ports, ceremony, session } = ctx
  const [password, setPassword] = useState('')
  const [confirmation, setConfirmation] = useState('')
  const [show, setShow] = useState(false)
  const [evaluation, setEvaluation] = useState<PasswordEvaluation | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  // Advisory meter from core. The gate is `setPassword`, never this.
  useEffect(() => {
    if (!password) {
      setEvaluation(null)
      return
    }
    let cancelled = false
    ports.ceremony
      .evaluate(password, policy.password.minLength)
      .then((e) => {
        if (!cancelled) setEvaluation(e)
      })
      .catch(() => {
        if (!cancelled) setEvaluation(null)
      })
    return () => {
      cancelled = true
    }
  }, [password, policy.password.minLength, ports.ceremony])

  const matches = password.length > 0 && password === confirmation
  const mismatch = confirmation.length > 0 && password !== confirmation

  async function submit(e: FormEvent) {
    e.preventDefault()
    setBusy(true)
    setError('')
    let breach: BreachCheckProxy | null = null
    try {
      const bc = policy.password.breachCheck
      if (bc) {
        breach = await ports.ceremony.breach(ceremony, password)
        await runBreachCheck(ports, breach, bc)
      }
      await ceremony.setPassword(password, confirmation, breach)
      session.current.password = password
      ctx.done('set_password')
    } catch (err) {
      if (err instanceof CeremonyError) {
        if (err.code === 'password_breached') {
          setError('This password appears in known data breaches. Choose a different one.')
        } else if (err.code === 'breach_check_blocked') {
          setError('We could not check this password against known breaches, and we do not let you continue without that check. Try again.')
        } else {
          setError(ceremonyMessage(err.code))
        }
      } else {
        setError('Something went wrong on this device. Try again.')
      }
    } finally {
      await breach?.dispose()
      setBusy(false)
    }
  }

  const hint = evaluation ? hintText(evaluation) : null
  const bar = signupStep('set_password')

  return (
    <OnboardingFrame
      screen="step:set_password"
      title="Choose a password for this device"
      subtitle="Your password only unlocks your master key on this device."
      position={bar?.position}
      total={bar?.total}
      stepLabels={bar ? SIGNUP_STEP_LABELS : undefined}
    >
      <form onSubmit={submit}>
        <BBInput
          label="Password"
          type={show ? 'text' : 'password'}
          placeholder={`At least ${policy.password.minLength} characters`}
          value={password}
          onChange={(e) => {
            setPassword(e.currentTarget.value)
            setError('')
          }}
          autoComplete="new-password"
          data-testid="onboarding-password"
          trailing={
            <button
              type="button"
              className="text-ink-3 hover:text-ink-2"
              onClick={() => setShow(!show)}
              aria-label={show ? 'Hide password' : 'Show password'}
            >
              <Icon name={show ? 'eye-off' : 'eye'} size={16} />
            </button>
          }
          required
        />
        {evaluation && hint && (
          <div className="mt-2 mb-3" data-testid="password-strength">
            <div className="flex gap-1">
              {[1, 2, 3, 4].map((i) => (
                <div
                  key={i}
                  className={`flex-1 h-[3px] rounded-full ${i <= evaluation.level ? METER_CLASS[evaluation.level - 1] : 'bg-paper-3'}`}
                />
              ))}
            </div>
            <div className="flex items-baseline justify-between mt-1.5 gap-3">
              <p className={`text-xs ${hint.tone}`} data-testid="password-strength-message">{hint.text}</p>
              <p className="text-[11px] text-ink-4 font-mono shrink-0">
                {evaluation.length} / {evaluation.min_length}
              </p>
            </div>
          </div>
        )}
        <BBInput
          label="Confirm password"
          type={show ? 'text' : 'password'}
          placeholder="Type it again"
          value={confirmation}
          onChange={(e) => {
            setConfirmation(e.currentTarget.value)
            setError('')
          }}
          autoComplete="new-password"
          className="mt-3"
          data-testid="onboarding-password-confirm"
          required
        />
        <div className="mb-3.5 min-h-[16px] mt-1.5">
          {mismatch && <p className="text-xs text-red-text" data-testid="confirm-mismatch">Does not match yet.</p>}
          {matches && <p className="text-xs text-green-text" data-testid="confirm-match">Match.</p>}
        </div>
        {error && <ErrorLine>{error}</ErrorLine>}
        <div className="flex items-center gap-3">
          <BBButton type="button" variant="ghost" onClick={() => ctx.undo('accept_terms')}>
            Back
          </BBButton>
          <BBButton
            type="submit"
            variant="amber"
            size="lg"
            className="flex-1"
            disabled={busy || !matches || !evaluation?.meets_minimum}
            data-testid="set-password-continue"
          >
            {busy ? 'Checking' : 'Continue'}
          </BBButton>
        </div>
      </form>
    </OnboardingFrame>
  )
}

// ── save_recovery_phrase (ceremony: save_phrase; the tick is the confirmation) ────────

/** Message for a failed `adoptPhrase`: core's `crypto` code means the 12 words are not a valid phrase. */
export function adoptPhraseMessage(code: string | undefined): string {
  return code === 'crypto' || code === 'phrase_invalid'
    ? 'That is not a valid master key. Check the 12 words and their order.'
    : 'Something went wrong on this device. Try again.'
}

/** Spread pasted text over `count` word fields: lowercase, whitespace-split, at most `count`. Null when it is not a multi-word paste. */
export function spreadPastedPhrase(text: string, count: number): string[] | null {
  const parts = text.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (parts.length < 2) return null
  return Array.from({ length: count }, (_, i) => parts[i] ?? '')
}

/** Hand the typed words to core. Resolves to an error message, or null on success. */
export async function adoptTypedPhrase(
  ceremony: Pick<CeremonyProxy, 'adoptPhrase'>,
  words: string[],
): Promise<string | null> {
  try {
    await ceremony.adoptPhrase(words.map((w) => w.trim().toLowerCase()).join(' '))
    return null
  } catch (err) {
    return adoptPhraseMessage(err instanceof CeremonyError ? err.code : undefined)
  }
}

function SaveRecoveryPhraseStep({ ctx }: { ctx: CeremonyCtx }) {
  const { ceremony, policy, session } = ctx
  const [phase, setPhase] = useState<'loading' | 'show'>('loading')
  const [words, setWords] = useState<string[]>([])
  const [saved, setSaved] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [adopting, setAdopting] = useState(false)
  const [adoptWords, setAdoptWords] = useState<string[]>([])
  const started = useRef(false)
  const wordCount = policy.recoveryPhrase.wordCount

  useEffect(() => {
    if (started.current) return
    started.current = true
    ;(async () => {
      try {
        await ceremony.beginPhrase() // Argon2id, about a second
        setWords((await ceremony.phrase()).split(' '))
        setPhase('show')
        session.current.wordsShown = true
        saveSignupDraft({ email: session.current.email, sentAt: session.current.emailSentAt, verified: true, wordsShown: true })
      } catch (err) {
        setError(err instanceof CeremonyError ? ceremonyMessage(err.code) : 'Could not create your master key.')
        setPhase('show')
      }
    })()
    // Drop the words from React state when this step is left.
    return () => {
      setWords([])
      setAdoptWords([])
    }
  }, [ceremony])

  function startAdopting() {
    setError('')
    setWords([]) // no second phrase in React state while the user types their own; core still holds the generated one
    setAdoptWords(Array.from({ length: wordCount }, () => ''))
    setAdopting(true)
  }

  function backToNewPhrase() {
    setError('')
    setAdoptWords([])
    setAdopting(false)
    void showAgain() // re-read the phrase core already holds: no second beginPhrase (no extra Argon2id)
  }

  function setAdoptWord(i: number, value: string) {
    const spread = spreadPastedPhrase(value, wordCount)
    setError('')
    if (spread) return setAdoptWords(spread)
    const next = adoptWords.slice()
    next[i] = value.trim().toLowerCase()
    setAdoptWords(next)
  }

  async function adopt(e: FormEvent) {
    e.preventDefault()
    setBusy(true)
    setError('')
    const message = await adoptTypedPhrase(ceremony, adoptWords)
    setBusy(false)
    if (message) return setError(message)
    setAdoptWords([])
    setWords([])
    // Their own words stay valid after a reload: no line about void words.
    session.current.wordsShown = false
    saveSignupDraft({ wordsShown: false })
    ctx.done('save_recovery_phrase') // adopted counts as confirmed: no confirm sub-step
  }

  async function acknowledge() {
    setBusy(true)
    setError('')
    try {
      await ceremony.acknowledgePhraseSaved()
      setWords([])
      ctx.done('save_recovery_phrase')
    } catch (err) {
      setError(err instanceof CeremonyError ? ceremonyMessage(err.code) : 'Something went wrong. Try again.')
      setBusy(false)
    }
  }

  async function showAgain() {
    try {
      setWords((await ceremony.phrase()).split(' '))
      setPhase('show')
      setSaved(false)
      session.current.wordsShown = true
      saveSignupDraft({ email: session.current.email, sentAt: session.current.emailSentAt, verified: true, wordsShown: true })
    } catch {
      setError('The words are no longer available. Start over to get a new master key.')
    }
  }

  const bar = signupStep('save_recovery_phrase')

  if (phase === 'loading') {
    return (
      <OnboardingFrame
        screen="step:save_recovery_phrase"
        title="Your master key"
        position={bar?.position}
        total={bar?.total}
        stepLabels={bar ? SIGNUP_STEP_LABELS : undefined}
      >
        <Spinner label="Generating your master key" />
      </OnboardingFrame>
    )
  }

  if (adopting) {
    return (
      <OnboardingFrame
        screen="step:save_recovery_phrase"
        title="Use your existing master key"
        subtitle="Your offline Pass vault will open with this account."
        position={bar?.position}
        total={bar?.total}
        stepLabels={bar ? SIGNUP_STEP_LABELS : undefined}
        wide
      >
        <form onSubmit={adopt} data-phase="adopt">
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 mb-3.5">
            {adoptWords.map((w, i) => (
              <BBInput
                key={i}
                label={`Word ${i + 1}`}
                value={w}
                onChange={(e) => setAdoptWord(i, e.currentTarget.value)}
                autoComplete="off"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                className="font-mono"
                data-testid={`adopt-word-${i + 1}`}
              />
            ))}
          </div>
          {error && <ErrorLine>{error}</ErrorLine>}
          <div className="flex items-center gap-3">
            <BBButton type="button" variant="ghost" onClick={backToNewPhrase} data-testid="adopt-back">
              Back to a new master key
            </BBButton>
            <BBButton
              type="submit"
              variant="amber"
              size="lg"
              className="flex-1"
              disabled={busy || adoptWords.some((a) => !a.trim())}
              data-testid="adopt-continue"
            >
              Continue
            </BBButton>
          </div>
        </form>
      </OnboardingFrame>
    )
  }

  return (
    <OnboardingFrame
      screen="step:save_recovery_phrase"
      title="Your master key"
      subtitle={`Your master key: ${policy.recoveryPhrase.wordCount} words. Your password only unlocks it on this device. Anyone with these words can open your vault; without them, a forgotten password means the data is gone. Beebeeb can't recover it.`}
      position={bar?.position}
      total={bar?.total}
      stepLabels={bar ? SIGNUP_STEP_LABELS : undefined}
      wide
    >
      <div data-phase="show">
        {words.length > 0 && (
          <div className="bg-paper-2 border border-line rounded-lg p-4 mb-4 select-text" data-testid="phrase-words">
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-x-5 gap-y-2.5">
              {words.map((w, i) => (
                <div key={i} className="flex items-baseline gap-2 pb-1.5 border-b border-dashed border-line">
                  <span className="font-mono text-[11px] text-ink-4 w-5 select-none">{String(i + 1).padStart(2, '0')}</span>
                  <span className="font-mono text-sm font-medium text-ink" data-testid={`phrase-word-${i + 1}`}>{w}</span>
                </div>
              ))}
            </div>
          </div>
        )}
        {words.length > 0 && (
          <div className="mb-4">
            <RecoveryPhraseExport words={words} email={session.current.email} />
          </div>
        )}
        {error && <ErrorLine>{error}</ErrorLine>}
        <div className="mb-3">
          <BBCheckbox checked={saved} onChange={setSaved} label="I have saved my master key somewhere safe, outside Beebeeb." />
        </div>
        <BBButton
          variant="amber"
          size="lg"
          className="w-full"
          disabled={!saved || busy || words.length === 0}
          onClick={acknowledge}
          data-testid="phrase-saved"
        >
          Continue
          <Icon name="chevron-right" size={16} className="ml-1.5" />
        </BBButton>
        <button
          type="button"
          onClick={startAdopting}
          className="mt-4 block text-xs text-ink-3 underline underline-offset-2 hover:text-ink-2"
          data-testid="adopt-link"
        >
          I already have a master key
        </button>
      </div>
    </OnboardingFrame>
  )
}

// ── create_account ───────────────────────────────────────────────────────────

/**
 * The account exists on the server but finishing it on this device failed
 * (vault, refresh, network). Registering again would collide with it, so there
 * is deliberately no "Try again" and no "Start over" here: the way forward is to
 * sign in, which unlocks the vault from the password the person just chose.
 */
export function AccountCreatedSetupFailed() {
  return (
    <OnboardingFrame
      screen="account_created_setup_failed"
      title="Your account was created"
      subtitle="We could not finish setting it up on this device. Nothing is lost: your account, password and master key are all valid."
    >
      <p className="text-[13px] text-ink-2 leading-relaxed mb-4">
        Sign in with the email and password you just chose to finish. Do not sign up again with the same address.
      </p>
      <a
        href="/login"
        data-testid="account-created-sign-in"
        className="inline-flex w-full items-center justify-center rounded-lg bg-amber px-lg py-md text-base font-medium text-on-amber hover:brightness-95"
      >
        Sign in
        <Icon name="chevron-right" size={16} className="ml-1.5" />
      </a>
    </OnboardingFrame>
  )
}

function CreateAccountStep({ ctx }: { ctx: CeremonyCtx }) {
  const { ceremony, session, ports, doc } = ctx
  const bar = signupStep('create_account')
  const [status, setStatus] = useState('Setting up account encryption')
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [accountExists, setAccountExists] = useState(false)
  const [addressTaken, setAddressTaken] = useState(false)
  const running = useRef(-1)

  useEffect(() => {
    if (running.current === attempt) return
    running.current = attempt
    ;(async () => {
      setError('')
      const s = session.current
      saveSignupDraft({ email: s.email, sentAt: s.emailSentAt, verified: true, wordsShown: s.wordsShown, finishing: true })
      const outcome = await runCreateAccount({
        ceremony,
        ports,
        session: s,
        doc,
        onStatus: setStatus,
      })
      if (outcome.kind === 'ticket_invalid' || outcome.kind === 'failed_before_account') {
        if (outcome.maybeMade) s.maybeMade = true
        else if (!s.maybeMade) saveSignupDraft({ finishing: false })
      }
      switch (outcome.kind) {
        case 'created':
          clearSignupDraft()
          ctx.done('create_account')
          return
        case 'ticket_invalid':
          ctx.setNotice(
            s.maybeMade
              ? 'We could not see if your account was made. Keep your 12 words and try to sign in first. If that does not work, ask for a new code here.'
              : 'Your email code expired before the account was created. Request a new one. Your password and master key are kept.',
          )
          ctx.undo('verify_email_code')
          return
        case 'account_exists_setup_failed':
          // The account exists: no retry, no start over (either would collide with it).
          clearSignupDraft()
          ctx.stopAsking() // "Sign in" on that screen leaves this page
          setAccountExists(true)
          return
        case 'address_taken':
          clearSignupDraft()
          ctx.stopAsking()
          setAddressTaken(true)
          return
        case 'failed_before_account':
          setError(
            outcome.rateLimited
              ? 'Too many sign-ups from this network. Try again later.'
              : s.maybeMade
                ? 'We lost the connection and could not see if your account was made. Keep your 12 words and your password. Try again, or sign in.'
                : 'We could not create your account. Nothing was stored. You can try again.',
          )
          return
      }
    })()
  }, [attempt, ceremony, ctx, doc, ports, session])

  if (accountExists) return <AccountCreatedSetupFailed />

  if (addressTaken) return <AddressTaken />

  return (
    <OnboardingFrame
      screen="step:create_account"
      title="Creating your account"
      position={bar?.position}
      total={bar?.total}
      stepLabels={bar ? SIGNUP_STEP_LABELS : undefined}
    >
      {error ? (
        <>
          <ErrorLine>{error}</ErrorLine>
          <div className="flex gap-3">
            <BBButton variant="ghost" onClick={ctx.startOver}>Start over</BBButton>
            <BBButton variant="amber" className="flex-1" onClick={() => setAttempt((n) => n + 1)}>Try again</BBButton>
          </div>
          {session.current.maybeMade && (
            <a href="/login" className="mt-3 inline-block text-xs text-ink-3 underline hover:text-ink-2" data-testid="maybe-made-sign-in">
              Sign in
            </a>
          )}
        </>
      ) : (
        <div className="py-4" data-testid="create-account-progress">
          <Spinner label={status} />
        </div>
      )}
    </OnboardingFrame>
  )
}

// ── the flow ─────────────────────────────────────────────────────────────────

function renderStep(ctx: Ctx, stepOrderReady: boolean): ReactNode {
  const { ceremony } = ctx
  const withCeremony = (render: (c: CeremonyCtx) => ReactNode): ReactNode => {
    const bar = signupStep(ctx.screen.stepId)
    return ceremony && stepOrderReady ? (
      render({ ...ctx, ceremony })
    ) : (
      <OnboardingFrame
        screen={`step:${ctx.screen.stepId}`}
        title="Preparing encryption"
        position={bar?.position}
        total={bar?.total}
        stepLabels={bar ? SIGNUP_STEP_LABELS : undefined}
      >
        <Spinner label="Loading the encryption module" />
      </OnboardingFrame>
    )
  }
  switch (ctx.screen.stepId) {
    case 'enter_email':
      return <EnterEmailStep ctx={ctx} />
    case 'pilot_key':
      return <PilotKeyStep ctx={ctx} />
    case 'verify_email_code':
      return <VerifyEmailCodeStep ctx={ctx} />
    case 'accept_terms':
      return <AcceptTermsStep ctx={ctx} />
    case 'set_password':
      return withCeremony((c) => <SetPasswordStep ctx={c} />)
    case 'save_recovery_phrase':
      return withCeremony((c) => <SaveRecoveryPhraseStep ctx={c} />)
    case 'create_account':
      return withCeremony((c) => <CreateAccountStep ctx={c} />)
    default:
      return null
  }
}

export function PreAccountFlow({
  doc,
  ports,
  initialCompleted,
}: {
  doc: OnboardingDocument
  ports: OnboardingPorts
  /** Tests and the fixture page only: start with these spec steps already done. */
  initialCompleted?: readonly string[]
}) {
  const policy = doc.policy
  const [restored] = useState(() => restoreSignup(doc, initialCompleted))
  const [completed, setCompleted] = useState<ReadonlySet<string>>(() => new Set(restored.completed))
  const [notice, setNotice] = useState(restored.notice)
  const [ceremony, setCeremony] = useState<CeremonyProxy | null>(null)
  const [ceremonyFailed, setCeremonyFailed] = useState(false)
  const [generation, setGeneration] = useState(0)
  const session = useRef<Session>(restored.session)
  // Step 3: the passkey offer, shown between "the account exists" and the port that moves on.
  const [offer, setOffer] = useState<{ masterKey: Uint8Array; password: string; resolve: () => void } | null>(null)
  // The vault key is in this browser: from here a reload opens the account.
  const [kept, setKept] = useState(false)
  const stopAsking = useCallback(() => setKept(true), [])
  const flowPorts = useMemo<OnboardingPorts>(
    () => ({
      ...ports,
      onAccountCreated: (created) => {
        clearSignupDraft() // the account exists: nothing to come back to
        return finishNewAccount(created, ports, stopAsking, async ({ masterKey, password }) => {
          if (!(await passkeyOfferSupported())) return
          await new Promise<void>((resolve) => setOffer({ masterKey, password, resolve }))
          setOffer(null)
        })
      },
    }),
    [ports, stopAsking],
  )

  // Core's step order, loaded with the ceremony; until then the document's own order (the first
  // screens, enter_email and the email code, come first in both).
  const [stepOrder, setStepOrder] = useState<string[] | null>(null)
  const screen = useMemo(() => planScreen(doc, completed, stepOrder), [doc, completed, stepOrder])

  const asks = leavingAsks(screen, kept, completed.has('save_recovery_phrase'))
  useEffect(() => (asks ? askBeforeLeaving() : undefined), [asks])

  const needsEmailVerification = doc.steps.some((s) => s.id === 'verify_email_code' && s.required)
  const minLength = policy?.password.minLength ?? 12
  const verifyWordCount = policy?.recoveryPhrase.verifyWordCount ?? 3
  const breachRequired = !!policy?.password.breachCheck
  // The ceremony applies the value it was CONSTRUCTED with (a client cannot pick
  // it per call), so it must come from the document, not a constant.
  const breachFailOpen = policy?.password.breachCheck?.failOpen ?? true

  // One ceremony per attempt. Re-created only when the numbers it was built
  // from change or the person starts over; disposed (abandon + free) on leave.
  useEffect(() => {
    let cancelled = false
    let made: CeremonyProxy | null = null
    setCeremonyFailed(false)
    ports.ceremony
      .stepOrder()
      .then((order) => {
        if (!cancelled) setStepOrder(order)
      })
      .catch(() => {
        if (!cancelled) setCeremonyFailed(true)
      })
    ports.ceremony
      .create({
        minLength,
        emailVerificationRequired: needsEmailVerification,
        verifyWordCount,
        breachCheckRequired: breachRequired,
        breachFailOpen,
      })
      .then((c) => {
        if (cancelled) {
          void c.dispose()
          return
        }
        made = c
        setCeremony(c)
      })
      .catch(() => {
        if (!cancelled) setCeremonyFailed(true)
      })
    return () => {
      cancelled = true
      setCeremony(null)
      if (made) void made.dispose()
    }
  }, [ports.ceremony, minLength, verifyWordCount, breachRequired, breachFailOpen, needsEmailVerification, generation])

  const done = useCallback((id: string) => setCompleted((prev) => new Set(prev).add(id)), [])
  const undo = useCallback(
    (...ids: string[]) =>
      setCompleted((prev) => {
        const next = new Set(prev)
        for (const id of ids) next.delete(id)
        return next
      }),
    [],
  )
  const startOver = useCallback(() => {
    session.current = freshSession()
    clearSignupDraft()
    setCompleted(new Set())
    setNotice('')
    setKept(false)
    setGeneration((g) => g + 1)
  }, [])

  // Every pre-account step is done: the account exists, fetch the document again.
  const refreshed = useRef(false)
  useEffect(() => {
    if (screen.kind === 'created' && !refreshed.current) {
      refreshed.current = true
      clearSignupDraft()
      void ports.actions.refresh()
    }
  }, [screen.kind, ports.actions])

  if (screen.kind === 'created') {
    return (
      <OnboardingFrame screen="created" title="Your account is ready">
        <Spinner label="Opening your vault" />
      </OnboardingFrame>
    )
  }
  if (screen.kind !== 'step') {
    return <>{renderTerminalScreen(screen, () => void ports.actions.refresh())}</>
  }
  if (!policy) return null

  if (ceremonyFailed) {
    return (
      <OnboardingFrame screen="ceremony_unavailable" title="Encryption did not load" subtitle="This page needs its encryption module to create an account. Reload and try again.">
        <BBButton variant="amber" className="w-full" onClick={() => window.location.reload()}>Reload</BBButton>
      </OnboardingFrame>
    )
  }

  const ctx: Ctx = { doc, policy, ports: flowPorts, ceremony, session, screen, done, undo, notice, setNotice, startOver, stopAsking }
  // The offer card shows over the create_account step, which stays mounted (hidden): unmounting it
  // would lose its run-once guard and run account creation a second time on "Not now".
  return (
    <>
      {offer && <PasskeyOffer masterKey={offer.masterKey} password={offer.password} onDone={offer.resolve} />}
      <div hidden={!!offer}>{renderStep(ctx, stepOrder !== null)}</div>
    </>
  )
}
