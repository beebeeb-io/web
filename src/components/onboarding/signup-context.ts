// Shared types and the after-account and terminal helpers of the pre-account sign-up flow.
import { createElement, type MutableRefObject, type ReactNode } from 'react'
import { readSignupDraft, type SignupDraft } from '../../lib/onboarding/signup-draft'
import type { CeremonyProxy } from '../../lib/crypto'
import type { Screen, StepScreen } from '../../lib/onboarding/plan'
import type { AccountCreatedInfo, OnboardingPorts } from '../../lib/onboarding/ports'
import type { OnboardingDocument, SignupPolicy } from '../../lib/onboarding/types'
import {
  StepBlocked,
  StepFallback,
  SignupUnavailable,
  UnsupportedSchema,
  UpdateRequired,
} from './blocking-screens'
import { markFirstFilesPending } from './first-files'

export interface Session {
  email: string
  pilotKey: string
  ticket: string
  /** Held only until the device vault is wrapped (create_account), then dropped. */
  password: string
  /** When email-start last succeeded, for the "send a new code in m:ss" countdown. */
  emailSentAt: number | null
  /** New words were shown in this sign-up; a reload makes them void. */
  wordsShown: boolean
  /** Making the account was asked and no clear answer came: it may exist. */
  maybeMade: boolean
}

export const freshSession = (): Session => ({
  email: '',
  pilotKey: '',
  ticket: '',
  password: '',
  emailSentAt: null,
  wordsShown: false,
  maybeMade: false,
})

export interface Ctx {
  doc: OnboardingDocument
  policy: SignupPolicy
  ports: OnboardingPorts
  /** Null until the WASM ceremony is ready; the secret-bearing steps wait for it. */
  ceremony: CeremonyProxy | null
  session: MutableRefObject<Session>
  screen: StepScreen
  /** Mark a spec step done; clear removes ids so the planner returns to them. */
  done: (id: string) => void
  undo: (...ids: string[]) => void
  notice: string
  setNotice: (n: string) => void
  startOver: () => void
  /** The account exists, so leaving this page loses nothing any more: no question before it. */
  stopAsking: () => void
}

/** A context in which the ceremony exists (the steps that touch the password or master key). */
export type CeremonyCtx = Ctx & { ceremony: CeremonyProxy }


/** The text shown for a refusal from the core ceremony. */
export function ceremonyMessage(code: string): string {
  switch (code) {
    case 'password_mismatch':
      return 'The two passwords do not match.'
    case 'password_too_short':
      return 'That password is too short.'
    case 'phrase_word_mismatch':
      return "These words don't match your master key. Check them against what you saved."
    case 'breach_prefix_mismatch':
      return 'We could not check this password against known breaches. Try again.'
    case 'phrase_answer_count':
      return 'Fill in every word.'
    default:
      return 'Something went wrong on this device. Try again.'
  }
}

/** Screens the planner can return that are not an interactive step. */
export function renderTerminalScreen(screen: Screen, onRefresh: () => void, onSignOut?: () => Promise<void>): ReactNode {
  switch (screen.kind) {
    case 'update_required':
      return createElement(UpdateRequired, { screen, onSignOut })
    case 'unsupported_schema':
      return createElement(UnsupportedSchema, { screen })
    case 'signup_unavailable':
      return createElement(SignupUnavailable, { screen })
    case 'fallback':
      return createElement(StepFallback, { screen })
    case 'blocked':
      return createElement(StepBlocked, { screen, onRefresh })
    default:
      return null
  }
}

/**
 * What follows once the account exists, in this order: the vault key into this browser, the passkey
 * card, then the port that moves on. A key that could not be kept ends it before the card.
 */
export async function finishNewAccount(
  info: AccountCreatedInfo,
  ports: Pick<OnboardingPorts, 'keepAccountKey' | 'onAccountCreated'>,
  onKept: () => void,
  offerPasskey: (info: AccountCreatedInfo) => Promise<void>,
): Promise<void> {
  try {
    markFirstFilesPending(info.userId)
    await ports.keepAccountKey?.(info)
    onKept()
    await offerPasskey(info)
    await ports.onAccountCreated(info)
  } finally {
    info.masterKey.fill(0)
  }
}

const STEPS_THAT_ASK: readonly string[] = ['save_recovery_phrase', 'set_password', 'create_account']

/** Whether closing or reloading the page now would lose the words or an account that is half made. */
export function leavingAsks(screen: Screen, kept: boolean, wordsSaved = false): boolean {
  return screen.kind === 'step' && !kept && (wordsSaved || STEPS_THAT_ASK.includes(screen.stepId))
}

/** The browser's own question before the page closes or reloads. Returns the clean-up. */
export function askBeforeLeaving(): () => void {
  function onBeforeUnload(e: BeforeUnloadEvent) {
    e.preventDefault()
    e.returnValue = ''
  }
  window.addEventListener('beforeunload', onBeforeUnload)
  return () => window.removeEventListener('beforeunload', onBeforeUnload)
}


export const CODE_RELOADED_NOTICE = 'This page was loaded again. Ask for a new code to go on.'
export const WORDS_RELOADED_NOTICE =
  'This page was loaded again. Ask for a new code to go on. The 12 words you saw before are no longer valid: you get new ones.'
export const WORDS_GONE_NOTICE = 'This page was loaded again. The 12 words you saw before are no longer valid: you get new ones.'
export const MAYBE_MADE_NOTICE =
  'This page was loaded again while your account was being made. Keep the 12 words you saved and try to sign in first. If that does not work, go on here: you then get 12 new words.'

export interface RestoredSignup {
  session: Session
  completed: string[]
  notice: string
}

/** What this tab keeps from a draft: the address, the countdown and a notice when a step was open. */
export function restoreSignup(
  doc: Pick<OnboardingDocument, 'steps'>,
  initialCompleted: readonly string[] | undefined,
  draft: SignupDraft | null = readSignupDraft(),
): RestoredSignup {
  if (initialCompleted || !draft || doc.steps.some((s) => s.id === 'pilot_key')) {
    return { session: freshSession(), completed: initialCompleted ? [...initialCompleted] : [], notice: '' }
  }
  const session = freshSession()
  session.email = draft.email
  session.emailSentAt = draft.sentAt
  session.wordsShown = draft.wordsShown
  session.maybeMade = draft.finishing === true
  return {
    session,
    completed: ['enter_email'],
    notice: draft.finishing
      ? MAYBE_MADE_NOTICE
      : draft.wordsShown
        ? draft.verified
          ? WORDS_RELOADED_NOTICE
          : WORDS_GONE_NOTICE
        : draft.verified
          ? CODE_RELOADED_NOTICE
          : '',
  }
}
