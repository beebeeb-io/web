import { describe, expect, test } from 'bun:test'
import { signupStep } from '../src/lib/onboarding/step-count'

/**
 * The one count of the sign-up bar (frames F1-F3): four steps, Email, Master key, Password,
 * First files, the same on every screen of the document; an unknown step shows no bar.
 */

describe('signupStep: the four-step bar', () => {
  test('the email group is 1 of 4: enter_email, pilot_key, verify_email_code, accept_terms', () => {
    for (const id of ['enter_email', 'pilot_key', 'verify_email_code', 'accept_terms']) {
      expect(signupStep(id)).toEqual({ position: 1, total: 4 })
    }
  })

  test('the master key is 2 of 4', () => {
    expect(signupStep('save_recovery_phrase')).toEqual({ position: 2, total: 4 })
  })

  test('the password group is 3 of 4: set_password, create_account and the passkey', () => {
    for (const id of ['set_password', 'create_account', 'passkey_offer']) {
      expect(signupStep(id)).toEqual({ position: 3, total: 4 })
    }
  })

  test('the first files is 4 of 4', () => {
    expect(signupStep('first_files')).toEqual({ position: 4, total: 4 })
  })

  test('an unknown step shows no bar', () => {
    for (const id of ['created', 'ceremony_unavailable', 'account_created_setup_failed', 'bogus', '']) {
      expect(signupStep(id)).toBeNull()
    }
  })
})
