/**
 * Fetching the onboarding document (task 1745, spec 5.2 and 5.8 rule 6).
 *
 * `GET /api/v1/onboarding`. Web sends no onboarding-specific headers (spec 5.9:
 * "web never sends the new headers"); the shared `request()` client already
 * carries `X-Beebeeb-Client: web`. A schema major above ours is still handled
 * by the parser (rule 5), so a server that ignores the missing header cannot
 * strand the page.
 *
 * Every outcome is a value, never a throw, because the caller's job is to pick
 * a screen: a 404 (old server), a network failure and a document we cannot draw
 * all mean the same thing, "use the legacy path" (rule 6), and only a document
 * newer than we understand means "update".
 */

import { ApiError, request } from '@beebeeb/shared'
import { takeEarlyDocument } from './early-document'
import { parseOnboardingDocument } from './parse'
import type { OnboardingDocument } from './types'

export type FetchOutcome =
  | { kind: 'document'; doc: OnboardingDocument }
  | { kind: 'unsupported_schema' }
  | { kind: 'legacy'; reason: 'not_found' | 'unauthorized' | 'network' | 'malformed' }

export async function fetchOnboardingDocument(): Promise<FetchOutcome> {
  let raw: unknown
  try {
    const early = takeEarlyDocument()
    try {
      raw = await (early ?? request<unknown>('/api/v1/onboarding'))
    } catch (err) {
      // The early question got no answer from the server: ask once more.
      if (!early || !(err instanceof ApiError) || err.status !== 0) throw err
      raw = await request<unknown>('/api/v1/onboarding')
    }
  } catch (err) {
    if (err instanceof ApiError) {
      if (err.status === 404 || err.status === 405) return { kind: 'legacy', reason: 'not_found' }
      if (err.status === 401) return { kind: 'legacy', reason: 'unauthorized' }
    }
    return { kind: 'legacy', reason: 'network' }
  }
  return outcomeFromRaw(raw)
}

/** Split out so the 404 / garbage / newer-major cases are unit-testable without a network. */
export function outcomeFromRaw(raw: unknown): FetchOutcome {
  const parsed = parseOnboardingDocument(raw)
  if (parsed.ok) return { kind: 'document', doc: parsed.doc }
  if (parsed.reason === 'unsupported_schema') return { kind: 'unsupported_schema' }
  return { kind: 'legacy', reason: 'malformed' }
}

/**
 * The Terms version in force, from the same document the document flow sends
 * (`policy.terms.version`). The one source for every web path that creates an
 * account: the server answers 400 `terms_version_required` without it while the
 * signup-ticket flow is on. Null when the document is unavailable (404, network,
 * malformed): the caller then sends no version, as an old server expects.
 */
export async function fetchTermsVersion(): Promise<string | null> {
  const out = await fetchOnboardingDocument()
  return out.kind === 'document' ? (out.doc.policy?.terms.version ?? null) : null
}

/**
 * The version to send at register-finish: exactly the one the page showed, so a
 * person is never registered under a version they were not shown. Fetches (once)
 * only when the page never had one.
 */
export async function termsVersionToSend(
  shown: string | null | undefined,
  fetchOnce: () => Promise<string | null> = fetchTermsVersion,
): Promise<string | null> {
  return shown ? shown : fetchOnce()
}
