import { ApiError } from '@beebeeb/shared'

/**
 * Task 2237b — the one form of a folder-link passphrase (crypto review).
 *
 * Kept apart from the crypto module so the public transport and the key code
 * can both use it without importing each other.
 */

/** A link passphrase that is empty or only spaces protects nothing; refuse it. */
export class EmptyLinkPassphraseError extends Error {
  constructor() {
    super("A passphrase can't be empty or only spaces.")
    this.name = 'EmptyLinkPassphraseError'
  }
}

/**
 * The one form of a link passphrase every client stretches and sends: Unicode
 * NFC (crypto review, core #44 pins NFC in core too), otherwise exactly as
 * typed (no trimming), so "é" typed as one code point or as e + accent opens
 * the same link. Empty or whitespace-only is refused, never treated as "no
 * passphrase" (that would silently make a plain link).
 */
export function normalizeLinkPassphrase(raw: string): string {
  const passphrase = raw.normalize('NFC')
  if (passphrase.trim().length === 0) throw new EmptyLinkPassphraseError()
  return passphrase
}

/**
 * Opens a locked share with the password as it was typed. Refused, and the same letters have another
 * form in Unicode (an accent as a letter of its own): once more in NFC, the form links are made with.
 * Gives back the form that opened it, for the downloads.
 */
export async function openLockedShare<T>(
  typed: string,
  verify: (passphrase: string) => Promise<T>,
): Promise<{ data: T; passphrase: string }> {
  try {
    return { data: await verify(typed), passphrase: typed }
  } catch (err) {
    const composed = typed.normalize('NFC')
    if (composed === typed || !(err instanceof ApiError) || err.status !== 401) throw err
    return { data: await verify(composed), passphrase: composed }
  }
}

/** A header holds bytes, not letters: the password as its UTF-8 bytes, the same ones the link was made with. */
export function passphraseHeaders(passphrase: string | undefined): Record<string, string> {
  if (!passphrase) return {}
  const bytes = new TextEncoder().encode(passphrase)
  return { 'X-Share-Passphrase': Array.from(bytes, (b) => String.fromCharCode(b)).join('') }
}
