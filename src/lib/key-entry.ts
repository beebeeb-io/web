// The account's 12 words in its Pass vault: stored at sign-up, told, added and revealed (core `KeyEntryFlow`).
import * as Comlink from 'comlink'
import { ApiError, expectedUserHeaders, request } from '@beebeeb/shared'
import type { KeyEntryCall, KeyEntryDone, KeyEntrySend, KeyEntryStatus } from '../workers/crypto.worker'
import { API_URL } from './api-session'
import { fromBase64, toBase64 } from './crypto/helpers'
import { withProxy } from './crypto/service'

export type { KeyEntryStatus }

/** `code` is core's: `words_do_not_match`, `pass_not_enabled`, `offline`, `busy` or `failed`. */
export class KeyEntryError extends Error {
  readonly code: string
  constructor(code: string) {
    super(`key entry: ${code}`)
    this.name = 'KeyEntryError'
    this.code = code
  }
}

const REQUEST_TIMEOUT_MS = 30_000

/** Core's requests over the shared client. `null` means no answer, which core reports as `offline`. */
function sendAs(userId: string): KeyEntrySend {
  return async ({ method, path, body }) => {
    // Every request of a call belongs to the account the call started for: a lock, a sign-out or
    // another account in this browser ends it.
    if (expectedUserHeaders()['X-Beebeeb-Expected-User'] !== userId) return null
    try {
      const answer = await request<unknown>(path, {
        method,
        body: body == null ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
      return { status: 200, body: JSON.stringify(answer ?? null) }
    } catch (err) {
      if (!(err instanceof ApiError) || err.status === 0) return null
      return { status: err.status, body: JSON.stringify(err.details ?? { error: err.code }) }
    }
  }
}

async function run(userId: string, masterKey: Uint8Array, call: KeyEntryCall): Promise<KeyEntryDone> {
  try {
    return await withProxy(
      (p) => p.keyEntry(masterKey, call, Comlink.proxy(sendAs(userId))) as Promise<KeyEntryDone>,
    )
  } catch (err) {
    throw new KeyEntryError(typeof err === 'string' ? err : 'failed')
  }
}

/** Whether the words are stored. A draft that is still waiting in this browser goes first. */
export async function keyEntryStatus(userId: string, masterKey: Uint8Array): Promise<KeyEntryStatus> {
  await flushKeyEntryDraft(userId, masterKey)
  return (await run(userId, masterKey, { op: 'status' })).status ?? 'not_stored'
}

/** Store the words the person typed. Core proves them against the key first and sends nothing when they are wrong. */
export async function keyEntryAdd(
  userId: string,
  masterKey: Uint8Array,
  email: string,
  words: string[],
): Promise<KeyEntryStatus> {
  const done = await run(userId, masterKey, { op: 'storeWords', words: words.join(' '), email, apiBase: API_URL, userId })
  return done.status ?? 'not_stored'
}

/** The 12 words, or null when there are none to show. Call it only right after a fresh `StepUpAuth` confirmation. */
export async function keyEntryReveal(userId: string, masterKey: Uint8Array): Promise<string[] | null> {
  return (await run(userId, masterKey, { op: 'reveal' })).words ?? null
}

// ── The sealed draft of a new account ───────────────────────────────────────
// Sealed by core, no readable word in it. It waits here, under its own account's id, until the server took it.

const DRAFT_PREFIX = 'bb_key_entry_draft:'
const sending = new Map<string, Promise<void>>()

/** Sign-up: keep the draft and try to store it. Nobody waits for it and it never throws. */
export function storeKeyEntryDraft(userId: string, masterKey: Uint8Array, draft: Uint8Array | null): void {
  if (!draft) return
  try {
    localStorage.setItem(DRAFT_PREFIX + userId, toBase64(draft))
  } catch {
    /* storage blocked: this one try is all there is */
  }
  void sendDraft(userId, masterKey, draft)
}

/** Try the waiting draft of this account again, if there is one. Never throws. */
export async function flushKeyEntryDraft(userId: string, masterKey: Uint8Array): Promise<void> {
  let draft: Uint8Array | null = null
  try {
    const kept = localStorage.getItem(DRAFT_PREFIX + userId)
    if (kept) draft = fromBase64(kept)
  } catch {
    /* storage blocked or not a draft */
  }
  if (draft) await sendDraft(userId, masterKey, draft)
}

function sendDraft(userId: string, masterKey: Uint8Array, draft: Uint8Array): Promise<void> {
  const running = sending.get(userId)
  if (running) return running
  const sent = run(userId, masterKey, { op: 'storeDraft', draft })
    .then(({ status }) => {
      // `not_stored`: the person deleted the entry, so it stays deleted. `hidden` (travel mode): try later.
      if (status !== 'hidden') localStorage.removeItem(DRAFT_PREFIX + userId)
    })
    .catch(() => {
      /* refused or offline: the draft waits for the next start or plan change */
    })
    .finally(() => sending.delete(userId))
  sending.set(userId, sent)
  return sent
}

/** Sign-out: no draft stays behind in this browser. */
export function clearKeyEntryDrafts(): void {
  try {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith(DRAFT_PREFIX)) localStorage.removeItem(key)
    }
  } catch {
    /* storage blocked: nothing was kept */
  }
}
