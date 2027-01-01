import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'bun:test'
import {
  SIGNUP_DRAFT_KEY,
  SIGNUP_DRAFT_TTL_MS,
  clearSignupDraft,
  readSignupDraft,
  saveSignupDraft,
} from '../src/lib/onboarding/signup-draft'
import { onCodeTyped, shouldAutoVerify } from '../src/components/onboarding/signup-email-steps'
import { CODE_RELOADED_NOTICE, MAYBE_MADE_NOTICE, WORDS_GONE_NOTICE, WORDS_RELOADED_NOTICE, restoreSignup } from '../src/components/onboarding/signup-flow'
import { planScreen } from '../src/lib/onboarding/plan'
import { resendRemainingSeconds } from '../src/lib/onboarding/resend'
import { parseOnboardingDocument } from '../src/lib/onboarding/parse'
import { fixtureJson } from './helpers/onboarding-fixtures'

/**
 * What the web sign-up keeps in this tab for 30 minutes: the address, when the
 * code was sent, whether it was verified and whether the words were shown.
 */

function memStore() {
  const m = new Map<string, string>()
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
    raw: m,
  }
}

const T0 = 1_000_000_000

describe('signup draft storage', () => {
  test('kept and read back, and cleared', () => {
    const s = memStore()
    saveSignupDraft({ email: 'a@example.com', sentAt: T0, verified: false, wordsShown: false }, T0, s)
    expect(readSignupDraft(T0 + 1000, s)).toEqual({
      email: 'a@example.com',
      sentAt: T0,
      verified: false,
      wordsShown: false,
    })
    saveSignupDraft({ verified: true }, T0 + 2000, s)
    expect(readSignupDraft(T0 + 3000, s)?.verified).toBe(true)
    saveSignupDraft({ wordsShown: true }, T0 + 4000, s)
    expect(readSignupDraft(T0 + 5000, s)?.wordsShown).toBe(true)
    clearSignupDraft(s)
    expect(readSignupDraft(T0 + 6000, s)).toBeNull()
    expect(s.raw.has(SIGNUP_DRAFT_KEY)).toBe(false)
  })

  test('31 minutes old is gone and taken away; 30 minutes is still there', () => {
    const s = memStore()
    saveSignupDraft({ email: 'a@example.com', sentAt: T0 }, T0, s)
    expect(readSignupDraft(T0 + SIGNUP_DRAFT_TTL_MS, s)).not.toBeNull()
    expect(readSignupDraft(T0 + 31 * 60 * 1000, s)).toBeNull()
    expect(s.raw.has(SIGNUP_DRAFT_KEY)).toBe(false)
  })

  test('a malformed record, another version or an invalid address is null and removed', () => {
    const s = memStore()
    for (const raw of [
      'not json',
      JSON.stringify({ v: 2, at: T0, email: 'a@example.com', sentAt: T0, verified: false, wordsShown: false }),
      JSON.stringify({ v: 1, at: T0, email: 'not-an-address', sentAt: T0, verified: false, wordsShown: false }),
      JSON.stringify({ v: 1, at: T0, email: 'a@example.com' }),
    ]) {
      s.setItem(SIGNUP_DRAFT_KEY, raw)
      expect(readSignupDraft(T0 + 1, s)).toBeNull()
      expect(s.raw.has(SIGNUP_DRAFT_KEY)).toBe(false)
    }
  })

  test('an invalid address is never stored', () => {
    const s = memStore()
    saveSignupDraft({ email: 'nope', sentAt: T0 }, T0, s)
    expect(s.raw.has(SIGNUP_DRAFT_KEY)).toBe(false)
  })

  test('blocked storage never throws', () => {
    const boom = {
      getItem: () => {
        throw new Error('blocked')
      },
      setItem: () => {
        throw new Error('blocked')
      },
      removeItem: () => {
        throw new Error('blocked')
      },
    }
    expect(() => saveSignupDraft({ email: 'a@example.com', sentAt: T0 }, T0, boom)).not.toThrow()
    expect(readSignupDraft(T0, boom)).toBeNull()
    expect(() => clearSignupDraft(boom)).not.toThrow()
  })

  test('what is in the store holds no ticket, code, pilot key, word or password', () => {
    const s = memStore()
    saveSignupDraft({ email: 'a@example.com', sentAt: T0, verified: true, wordsShown: true }, T0, s)
    const raw = s.getItem(SIGNUP_DRAFT_KEY)!
    const parsed = JSON.parse(raw) as Record<string, unknown>
    expect(Object.keys(parsed).sort()).toEqual(['at', 'email', 'sentAt', 'v', 'verified', 'wordsShown'])
    for (const forbidden of ['ticket', 'code', 'pilot', 'password', 'phrase']) {
      expect(raw.toLowerCase()).not.toContain(forbidden)
    }
    expect(parsed.wordsShown).toBe(true)
  })
})

describe('coming back to the code step', () => {
  const doc = (() => {
    const r = parseOnboardingDocument(fixtureJson('pre_account.web.json'))
    if (!r.ok) throw new Error('fixture did not parse')
    return r.doc
  })()

  test('the draft puts the person back at the code step with the countdown where it was', () => {
    const draft = { email: 'a@example.com', sentAt: T0, verified: false, wordsShown: false }
    const restored = restoreSignup(doc, undefined, draft)
    expect(restored.session.email).toBe('a@example.com')
    expect(restored.session.emailSentAt).toBe(T0)
    expect(restored.completed).toEqual(['enter_email'])
    expect(restored.notice).toBe('')
    const screen = planScreen(doc, new Set(restored.completed))
    expect(screen.kind).toBe('step')
    if (screen.kind === 'step') expect(screen.stepId).toBe('verify_email_code')
    const resendAfter = doc.policy!.emailCode.resendAfterSeconds
    expect(resendRemainingSeconds(restored.session.emailSentAt, resendAfter, T0 + 18_000)).toBe(42)
  })

  test('a verified draft shows the loaded-again notice word for word', () => {
    const restored = restoreSignup(doc, undefined, {
      email: 'a@example.com',
      sentAt: T0,
      verified: true,
      wordsShown: false,
    })
    expect(restored.notice).toBe('This page was loaded again. Ask for a new code to go on.')
    expect(restored.notice).toBe(CODE_RELOADED_NOTICE)
  })

  test('a draft whose words were shown says they are no longer valid, word for word', () => {
    const restored = restoreSignup(doc, undefined, {
      email: 'a@example.com',
      sentAt: T0,
      verified: true,
      wordsShown: true,
    })
    expect(restored.notice).toBe(
      'This page was loaded again. Ask for a new code to go on. The 12 words you saw before are no longer valid: you get new ones.',
    )
    expect(restored.notice).toBe(WORDS_RELOADED_NOTICE)
  })

  test('words shown before a new code was asked for still get their line', () => {
    const restored = restoreSignup(doc, undefined, { email: 'a@example.com', sentAt: T0, verified: false, wordsShown: true })
    expect(restored.notice).toBe(WORDS_GONE_NOTICE)
    expect(restored.session.wordsShown).toBe(true)
  })

  test('an account that may have been made says to keep the words, before anything else', () => {
    const restored = restoreSignup(doc, undefined, { email: 'a@example.com', sentAt: T0, verified: true, wordsShown: true, finishing: true })
    expect(restored.notice).toBe(MAYBE_MADE_NOTICE)
    expect(restored.session.maybeMade).toBe(true)
  })

  test('another address or a new code keeps that line while the account may have been made', () => {
    const box = memStore()
    saveSignupDraft({ email: 'b@example.com', sentAt: T0, verified: false, wordsShown: true, finishing: true }, T0, box)
    expect(restoreSignup(doc, undefined, readSignupDraft(T0, box)).notice).toBe(MAYBE_MADE_NOTICE)
    const steps = readFileSync(new URL('../src/components/onboarding/signup-email-steps.tsx', import.meta.url), 'utf8')
    const saves = steps.match(/saveSignupDraft\(\{[^}]*\}\)/g) ?? []
    expect(saves).toHaveLength(4)
    for (const save of saves) expect(save).toContain('finishing:')
  })

  test('no draft, explicit completed steps or a pilot_key step restore nothing', () => {
    expect(restoreSignup(doc, undefined, null).completed).toEqual([])
    const withCompleted = restoreSignup(doc, ['enter_email', 'verify_email_code'], {
      email: 'a@example.com',
      sentAt: T0,
      verified: true,
      wordsShown: true,
    })
    expect(withCompleted.session.email).toBe('')
    expect(withCompleted.completed).toEqual(['enter_email', 'verify_email_code'])
    expect(withCompleted.notice).toBe('')
    const withPilot = { ...doc, steps: [...doc.steps, { id: 'pilot_key', status: 'todo' as const, required: true, ui: 'action' as const, params: {}, fallback: null }] }
    const restored = restoreSignup(withPilot, undefined, {
      email: 'a@example.com',
      sentAt: T0,
      verified: true,
      wordsShown: false,
    })
    expect(restored.session.email).toBe('')
    expect(restored.completed).toEqual([])
  })
})

describe('the last digit sends once', () => {
  test('a complete code that was not tried sends; the same code never sends again', () => {
    const tried = new Set<string>()
    expect(shouldAutoVerify('1234567', 8, tried, false)).toBe(false)
    expect(shouldAutoVerify('12345678', 8, tried, false)).toBe(true)
    tried.add('12345678')
    expect(shouldAutoVerify('12345678', 8, tried, false)).toBe(false)
    expect(shouldAutoVerify('87654321', 8, tried, false)).toBe(true)
    expect(shouldAutoVerify('87654321', 8, tried, true)).toBe(false)
  })

  test('a code filled in by the phone sends on arrival, and a wrong one is not retried by itself', () => {
    const tried = new Set<string>()
    expect(onCodeTyped('1111 1111', 8, tried, false)).toEqual({ code: '11111111', send: true })
    tried.add('11111111')
    expect(onCodeTyped('11111111', 8, tried, false)).toEqual({ code: '11111111', send: false })
  })
})
