// The account key on account.beebeeb.io (epic account-signin, I8; task 08).
//
// THE RULE (Guus 2026-12-16, epic I8, verbatim): "The key lives in page memory from sign-in to
// approval, at most 10 minutes, and is freed on approve, leave, sign-out and hide. Nothing is
// written to storage."
// The page opens the master key only to hand it, sealed, to the device that is signing in.
//
// How this file keeps it:
// - The key exists only as core's opaque `WasmAccountKey`: no raw key bytes reach JavaScript.
// - One key at a time, held in this module's memory. Nothing goes to localStorage, sessionStorage,
//   IndexedDB or cookies, and nothing here logs a key, password, phrase, PRF output or copy.
// - It is freed (`free()` wipes it in core) on: (1) approve, (2) sign-out (api.ts signOut),
//   (3) leave: pagehide, beforeunload, back/forward, a route outside the sign-in flow
//   (`onRouteChange`) and a management page unmounting, (4) the page going hidden, (5) ten minutes
//   after it was opened, absolute, not idle (a timer, a check on every use, and core's own
//   ten-minute limit), (6) any error while opening it.
// - The password is dropped as soon as the copy is opened: the source object's password is
//   blanked and no reference is kept. A passkey without PRF signs in but gives no key.
// - /password, /email and /passkeys use core's `AccountFlow` (wasm) through this file: the steps
//   are performed here with the held handle and core's stable error codes are passed on.
import init, { AccountFlow, WasmAccountKey, WasmBreachCheck, passkeyPrfEvalInput } from 'beebeeb-wasm-account'
import { ApiError } from '@beebeeb/shared'
import { fromBase64, toBase64, zeroize } from '../lib/crypto/helpers'
import {
  credentialToRegistrationJSON,
  finishPasskeyRegistration,
  serverOptsToCreateOptions,
  startPasskeyRegistration,
} from '../lib/api-passkeys'
import { getPasskeyCopy, getPasswordCopy, putPasswordCopy } from './api'
import { confirmPassword } from './confirm'

const API_ORIGIN = (import.meta.env.VITE_API_URL || 'https://api.beebeeb.io').replace(/\/+$/, '')

/** The longest the page holds the key: ten minutes from opening (core enforces the same). */
export const ACCOUNT_KEY_MAX_MS = 10 * 60 * 1000

/** The routes of the sign-in and approve flow. Moving to any other route frees the key. */
export const KEY_ROUTES: readonly string[] = ['/sign-in', '/device', '/authorize']

/** The PRF output of a passkey and the passkey copy (escrow) it opens. Zeroed once used. */
export interface PasskeyCopy {
  prfOutput: Uint8Array
  copy: Uint8Array
}

/** Anything that hands over the key from a finished sign-in (core's `WasmSignIn` after `done`). */
export interface KeyHandoff {
  takeAccountKey(): WasmAccountKey
}

export type KeySource =
  | { passkey: PasskeyCopy }
  /** The password the person just signed in with (a fresh password sign-in) and the account id. */
  | { password: string; accountId: string }
  /** The 12 words. With the password and account id, a password copy is stored after it opens. */
  | { phrase: string; password?: string; accountId?: string }
  | { handoff: KeyHandoff }

export type KeyErrorCode =
  /** No password copy for the current password: ask another device or the 12 words. */
  | 'no_copy'
  /** A copy exists but the server hands it only right after a password sign-in. */
  | 'copy_not_fresh'
  /** The copy did not open: a wrong password, another account or an edited copy. */
  | 'wrong_password'
  | 'invalid_phrase'
  /** The passkey copy did not open with this passkey. */
  | 'passkey_did_not_open'
  /** The ten minutes are over: open it again. */
  | 'expired'
  /** No key is open. */
  | 'no_key'
  | 'failed'

export class AccountKeyError extends Error {
  constructor(readonly code: KeyErrorCode) {
    super(code)
    this.name = 'AccountKeyError'
  }
}

/** A core `AccountFlow` error, kept as its stable code string (never a message with secrets). */
export class AccountFlowError extends Error {
  constructor(readonly code: string) {
    super(code)
    this.name = 'AccountFlowError'
  }
}

/** Timers and the clock, replaceable by tests only. */
export const __clock = {
  now: (): number => Date.now(),
  setTimeout: (fn: () => void, ms: number): unknown => setTimeout(fn, ms),
  clearTimeout: (id: unknown): void => clearTimeout(id as ReturnType<typeof setTimeout>),
}

interface Held {
  key: WasmAccountKey
  openedAt: number
  timer: unknown
}

let held: Held | null = null
const listeners: Array<() => void> = []

let wasmReady: Promise<void> | null = null
/** Load core's WASM on this page once (the tests' preload has made the instance already). */
export function ensureKeyWasm(): Promise<void> {
  if (wasmReady === null) {
    wasmReady = init().then(
      () => undefined,
      (error: unknown) => {
        wasmReady = null
        throw error
      },
    )
  }
  return wasmReady
}

function freeQuietly(key: WasmAccountKey): void {
  try {
    key.free()
  } catch {
    // Already freed (or moved into core): nothing left to wipe.
  }
}

function removeLeaveListeners(): void {
  while (listeners.length > 0) listeners.pop()!()
}

function on(target: EventTarget | undefined, type: string, fn: () => void): void {
  if (!target || typeof target.addEventListener !== 'function') return
  target.addEventListener(type, fn)
  listeners.push(() => target.removeEventListener(type, fn))
}

function addLeaveListeners(): void {
  const win = typeof window !== 'undefined' ? (window as unknown as EventTarget) : undefined
  const doc = typeof document !== 'undefined' ? (document as unknown as EventTarget) : undefined
  on(win, 'pagehide', dropAccountKey)
  on(win, 'beforeunload', dropAccountKey)
  // Back and forward: the router changes the address without telling this file.
  on(win, 'popstate', () => {
    if (typeof location !== 'undefined') onRouteChange(location.pathname)
  })
  on(doc, 'visibilitychange', () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') dropAccountKey()
  })
}

/** Free the key now. Safe to call at any time, any number of times. */
export function dropAccountKey(): void {
  const h = held
  held = null
  removeLeaveListeners()
  if (!h) return
  __clock.clearTimeout(h.timer)
  freeQuietly(h.key)
}

function hold(key: WasmAccountKey): WasmAccountKey {
  // One key at a time: a second open replaces (and frees) the first.
  dropAccountKey()
  const timer = __clock.setTimeout(dropAccountKey, ACCOUNT_KEY_MAX_MS)
  held = { key, openedAt: __clock.now(), timer }
  addLeaveListeners()
  return key
}

/** The open key, or null. Past ten minutes it is freed here (timers can run late in a background tab). */
export function heldAccountKey(): WasmAccountKey | null {
  if (!held) return null
  if (__clock.now() - held.openedAt >= ACCOUNT_KEY_MAX_MS) {
    dropAccountKey()
    return null
  }
  return held.key
}

/** Milliseconds the open key has left (0 when none is open). */
export function accountKeyMsLeft(): number {
  const key = heldAccountKey()
  if (!key || !held) return 0
  return Math.max(0, ACCOUNT_KEY_MAX_MS - (__clock.now() - held.openedAt))
}

/** The router's address changed: a route outside the sign-in and approve flow frees the key. */
export function onRouteChange(pathname: string): void {
  if (!held) return
  const inFlow = KEY_ROUTES.some((r) => pathname === r || pathname.startsWith(r + '/'))
  if (!inFlow) dropAccountKey()
}

/** Core's error text to this file's code. */
function codeOf(err: unknown): KeyErrorCode {
  if (err instanceof AccountKeyError) return err.code
  const msg = err instanceof Error ? err.message : String(err)
  switch (msg) {
    case 'password_copy_did_not_open':
      return 'wrong_password'
    case 'invalid_phrase':
      return 'invalid_phrase'
    case 'passkey_did_not_open':
      return 'passkey_did_not_open'
    case 'account_key_expired':
      return 'expired'
    default:
      return 'failed'
  }
}

async function fromPasswordCopy(source: { password: string; accountId: string }): Promise<WasmAccountKey> {
  try {
    const state = await getPasswordCopy()
    if (!state.stored) throw new AccountKeyError('no_copy')
    if (!state.passwordWrap) throw new AccountKeyError('copy_not_fresh')
    const wrap = fromBase64(state.passwordWrap)
    try {
      return WasmAccountKey.fromPasswordCopy(wrap, source.password, source.accountId.toLowerCase())
    } finally {
      zeroize(wrap)
    }
  } finally {
    // The password is dropped as soon as the copy was tried.
    source.password = ''
  }
}

async function fromPhrase(source: { phrase: string; password?: string; accountId?: string }): Promise<WasmAccountKey> {
  let key: WasmAccountKey
  try {
    key = WasmAccountKey.fromPhrase(source.phrase.trim().toLowerCase().split(/\s+/).join(' '))
  } finally {
    source.phrase = ''
  }
  const password = source.password
  source.password = ''
  if (password && source.accountId) {
    // After the words, store a password copy so the next sign-in needs only the password. A copy
    // that could not be stored costs the words once more next time, so it does not fail the open.
    try {
      await sealPasswordCopy(key, password, source.accountId)
    } catch {
      // Not stored this time.
    }
  }
  return key
}

async function sealPasswordCopy(key: WasmAccountKey, password: string, accountId: string): Promise<void> {
  const state = await getPasswordCopy()
  const { confirmation_token } = await confirmPassword(password)
  const wrap = key.toPasswordCopy(password, accountId.toLowerCase())
  try {
    await putPasswordCopy(toBase64(wrap), state.passwordCounter, confirmation_token)
  } finally {
    zeroize(wrap)
  }
}

function fromPasskey(source: { passkey: PasskeyCopy }): WasmAccountKey {
  const { prfOutput, copy } = source.passkey
  try {
    return WasmAccountKey.fromPasskey(prfOutput, copy)
  } finally {
    zeroize(prfOutput)
    zeroize(copy)
  }
}

/**
 * Open the account key from one source and hold it for at most ten minutes. Any error frees
 * whatever key was held and throws an `AccountKeyError`. The order the page tries: passkey,
 * password copy, another device, 12 words.
 */
export async function openAccountKey(source: KeySource): Promise<WasmAccountKey> {
  // A new open always starts empty: the previous key goes whatever happens next.
  dropAccountKey()
  let key: WasmAccountKey | null = null
  try {
    await ensureKeyWasm()
    if ('passkey' in source) key = fromPasskey(source)
    else if ('phrase' in source) key = await fromPhrase(source)
    else if ('handoff' in source) key = source.handoff.takeAccountKey()
    else if ('password' in source && 'accountId' in source) key = await fromPasswordCopy(source)
    else throw new AccountKeyError('failed')
    if (key.msLeft() <= 0) throw new AccountKeyError('expired')
    return hold(key)
  } catch (err) {
    if (key) freeQuietly(key)
    dropAccountKey()
    if (err instanceof ApiError) throw err
    throw new AccountKeyError(codeOf(err))
  }
}

/** Anything that approves a sign-in request with the key (core's `WasmApproval`). */
export interface KeyApproval<R> {
  approve(key: WasmAccountKey, accountId: string): R
}

/**
 * Approve with the open key and free it at once. Core's `approve` returns the next request and
 * keeps what it needs for this one request in the approval itself; free the approval when it is
 * done. Throws `no_key` / `expired` when there is no key to approve with.
 */
export function approveWithAccountKey<R>(approval: KeyApproval<R>, accountId: string): R {
  const key = heldAccountKey()
  if (!key) throw new AccountKeyError(held === null ? 'no_key' : 'expired')
  try {
    return approval.approve(key, accountId)
  } catch (err) {
    throw new AccountKeyError(codeOf(err))
  } finally {
    dropAccountKey()
  }
}

/** Store a password copy with the open key (the key stays open). The password is not kept. */
export async function storePasswordCopy(password: string, accountId: string): Promise<void> {
  const key = heldAccountKey()
  if (!key) throw new AccountKeyError('no_key')
  try {
    await sealPasswordCopy(key, password, accountId)
  } catch (err) {
    if (err instanceof ApiError) throw err
    throw new AccountKeyError(codeOf(err))
  }
}

/** Fetch the passkey copy for a credential; null when the account has none for it. */
export async function fetchPasskeyCopy(credentialId: string): Promise<Uint8Array | null> {
  const b64 = await getPasskeyCopy(credentialId)
  return b64 ? fromBase64(b64) : null
}

/* ── Core's AccountFlow: /password, /email and /passkeys ─────────────── */

interface HostStep {
  done: boolean
  method: string
  path: string
  body_json: string
  confirm_token?: string | null
  outcome?: { kind: string; email?: string | null; others_ended?: boolean | null } | null
}

interface FlowOutcome {
  kind: string
  email?: string | null
  othersEnded?: boolean | null
}

/** A core/wasm error arrives as a JS string code or an Error; keep the code, never a message with secrets. */
function flowErrorCode(err: unknown): string {
  if (err instanceof AccountFlowError) return err.code
  if (err instanceof AccountKeyError) return err.code
  if (typeof err === 'string') return err.trim() || 'failed'
  if (err instanceof Error) return err.message.trim() || 'failed'
  return 'failed'
}

/** Perform each HTTP step core asks for, carrying the cookie session and the confirm token, and feed the reply back. */
async function followSteps(flow: AccountFlow, first: HostStep): Promise<HostStep> {
  let step = first
  while (!step.done) {
    if (!step.path.startsWith('/')) {
      throw new AccountFlowError('protocol')
    }
    const method = step.method.toUpperCase()
    const headers: Record<string, string> = {}
    const hasBody = method !== 'GET' && method !== 'HEAD' && step.body_json.length > 0
    if (hasBody) headers['Content-Type'] = 'application/json'
    if (step.confirm_token) headers['X-Confirm-Token'] = step.confirm_token
    const init: RequestInit = { method, credentials: 'include', cache: 'no-store', headers }
    if (hasBody) init.body = step.body_json
    let res: Response
    try {
      res = await fetch(`${API_ORIGIN}${step.path}`, init)
    } catch {
      throw new AccountFlowError('network')
    }
    const text = await res.text()
    step = flow.resume(res.status, text) as HostStep
  }
  return step
}

/** Run one AccountFlow from its first step to its outcome. The flow and its guide are freed either way. */
async function runAccountFlow(run: (flow: AccountFlow) => HostStep): Promise<FlowOutcome> {
  await ensureKeyWasm()
  const flow = new AccountFlow()
  try {
    let first: HostStep
    try {
      first = run(flow)
    } catch (err) {
      throw err instanceof AccountFlowError ? err : new AccountFlowError(flowErrorCode(err))
    }
    const last = await followSteps(flow, first)
    const o = last.outcome
    if (!o) throw new AccountFlowError('protocol')
    const out: FlowOutcome = { kind: o.kind }
    if (typeof o.email === 'string') out.email = o.email
    if (typeof o.others_ended === 'boolean' || o.others_ended === null) out.othersEnded = o.others_ended
    return out
  } catch (err) {
    throw err instanceof AccountFlowError ? err : new AccountFlowError(flowErrorCode(err))
  } finally {
    try {
      flow.abandon()
    } catch {
      // Already dropped.
    }
    try {
      flow.free()
    } catch {
      // Already freed.
    }
  }
}

/** The server's onboarding document as plain text: the password policy core's changePassword takes. */
async function fetchOnboardingRaw(): Promise<{ status: number; body: string }> {
  try {
    const res = await fetch(`${API_ORIGIN}/api/v1/onboarding`, {
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    })
    return { status: res.status, body: await res.text() }
  } catch {
    throw new AccountFlowError('network')
  }
}

/** The boundary document's breach-check policy, when it declares one. Only the API's own origin is fetched. */
function breachPolicy(body: string): { endpoint: string | null; failOpen: boolean } | null {
  try {
    const doc = JSON.parse(body) as {
      policy?: { password?: { breach_check?: unknown } }
      password?: { breach_check?: unknown }
    }
    const bc = (doc.policy?.password?.breach_check ?? doc.password?.breach_check) as
      | { endpoint?: unknown; fail_open?: unknown }
      | null
      | undefined
    if (!bc || typeof bc !== 'object') return null
    const raw = typeof bc.endpoint === 'string' ? bc.endpoint.trim() : ''
    let endpoint: string | null = null
    if (raw.startsWith('/')) endpoint = `${API_ORIGIN}${raw}`
    else if (raw.startsWith(`${API_ORIGIN}/`)) endpoint = raw
    return { endpoint, failOpen: bc.fail_open !== false }
  } catch {
    return null
  }
}

/** The breach endpoint's answer text, or null on any failure (core applies fail_open). */
async function fetchBreachBody(endpoint: string): Promise<string | null> {
  try {
    const res = await fetch(endpoint, { cache: 'no-store', headers: { Accept: 'text/plain, */*' } })
    if (!res.ok) return null
    const text = await res.text()
    return text.length > 0 ? text : null
  } catch {
    return null
  }
}

export interface ChangePasswordResult {
  /** Whether the other sessions ended; null when the server did not say. */
  othersEnded: boolean | null
  /** True when a fresh password copy for the new password was stored for this browser. */
  passwordCopyStored: boolean
}

/**
 * Change the signed-in password through core's AccountFlow (two step-ups and OPAQUE inside).
 * The open key supplies the unchanged recovery check and sharing key; after a new password the
 * password copy is stored again. The outcome's session token is never read: the API sets the cookie.
 */
export async function changePasswordWithFlow(input: {
  currentPassword: string
  newPassword: string
  accountId: string
}): Promise<ChangePasswordResult> {
  const key = heldAccountKey()
  if (!key) throw new AccountKeyError('no_key')
  let recoveryCheck: string
  let sharingPublicKey: string
  try {
    recoveryCheck = key.recoveryCheck()
    sharingPublicKey = key.sharingPublicKey()
  } catch (err) {
    throw new AccountFlowError(flowErrorCode(err))
  }
  const onboarding = await fetchOnboardingRaw()
  const bc = breachPolicy(onboarding.body)
  let check: WasmBreachCheck | null = null
  let handedOver = false
  let outcome: FlowOutcome
  try {
    if (bc) {
      await ensureKeyWasm()
      check = new WasmBreachCheck(input.newPassword)
      const prefix = check.prefix
      const template = bc.endpoint
      const endpoint = template && template.includes('{prefix}')
        ? template.replace('{prefix}', encodeURIComponent(prefix))
        : null
      const breachBody = endpoint ? await fetchBreachBody(endpoint) : null
      check.evaluate(prefix, breachBody, bc.failOpen)
    }
    outcome = await runAccountFlow((flow) => {
      const first = flow.changePassword(
        input.currentPassword,
        input.newPassword,
        recoveryCheck,
        sharingPublicKey,
        onboarding.status,
        onboarding.body,
        check,
      ) as HostStep
      // The wasm call takes the check by value and wipes it; do not free it after this.
      handedOver = true
      return first
    })
  } catch (err) {
    if (err instanceof AccountFlowError || err instanceof AccountKeyError) throw err
    throw new AccountFlowError(flowErrorCode(err))
  } finally {
    if (check && !handedOver) {
      try {
        check.free()
      } catch {
        // Already freed.
      }
    }
  }
  if (outcome.kind !== 'password_changed') throw new AccountFlowError('protocol')
  let passwordCopyStored = false
  try {
    await storePasswordCopy(input.newPassword, input.accountId)
    passwordCopyStored = true
  } catch {
    passwordCopyStored = false
  }
  return { othersEnded: outcome.othersEnded ?? null, passwordCopyStored }
}

export interface ChangeEmailResult {
  email: string | null
  /** The server sent an 8-digit code to the new address; `verifyEmailWithFlow` finishes the change. */
  needsCode: boolean
}

/** Start an email change through core's AccountFlow (its step-up happens inside); finish with verifyEmailWithFlow. */
export async function changeEmailWithFlow(newEmail: string, password: string): Promise<ChangeEmailResult> {
  const key = heldAccountKey()
  if (!key) throw new AccountKeyError('no_key')
  let recoveryCheck: string
  let sharingPublicKey: string
  try {
    recoveryCheck = key.recoveryCheck()
    sharingPublicKey = key.sharingPublicKey()
  } catch (err) {
    throw new AccountFlowError(flowErrorCode(err))
  }
  const outcome = await runAccountFlow(
    (flow) => flow.changeEmail(newEmail, password, recoveryCheck, sharingPublicKey) as HostStep,
  )
  if (outcome.kind === 'done') return { email: newEmail, needsCode: false }
  if (outcome.kind === 'email_changed') return { email: outcome.email ?? newEmail, needsCode: true }
  throw new AccountFlowError('protocol')
}

/** Verify the 8-digit code the server sent to the new address (core's verifyEmail). */
export async function verifyEmailWithFlow(code: string): Promise<void> {
  const outcome = await runAccountFlow((flow) => flow.verifyEmail(code) as HostStep)
  if (outcome.kind !== 'done') throw new AccountFlowError('protocol')
}

export interface AddedPasskeyResult {
  passkey: { id: string; name?: string | null; created_at?: string | null }
  /** True when the new passkey's PRF output sealed a copy of the open key (vault escrow stored). */
  keyCopyStored: boolean
}

/** Store a passkey's sealed key copy for the credential (never logged; zeroed by the caller). */
async function storePasskeyCopy(credentialId: string, encryptedVaultKey: string): Promise<void> {
  let res: Response
  try {
    res = await fetch(`${API_ORIGIN}/api/v1/auth/vault-key-escrow`, {
      method: 'POST',
      credentials: 'include',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ credential_id: credentialId, encrypted_vault_key: encryptedVaultKey }),
    })
  } catch {
    throw new AccountFlowError('network')
  }
  if (!res.ok) throw new AccountFlowError('escrow_failed')
}

/**
 * Register a new passkey after the password step-up gave its confirm token, and seal a copy of
 * the open key under the passkey's PRF output when the browser and authenticator give one. The
 * PRF output and the sealed copy are zeroed here; the key stays a handle.
 */
export async function addPasskeyWithFlow(confirmToken: string, name?: string): Promise<AddedPasskeyResult> {
  await ensureKeyWasm()
  if (!heldAccountKey()) throw new AccountKeyError('no_key')
  const start = await startPasskeyRegistration(confirmToken)
  const publicKey = serverOptsToCreateOptions(start.publicKey)
  const createOptions: PublicKeyCredentialCreationOptions = {
    ...publicKey,
    extensions: {
      ...(publicKey.extensions ?? {}),
      prf: { eval: { first: passkeyPrfEvalInput() } },
    } as unknown as AuthenticationExtensionsClientInputs,
  }
  let credential: PublicKeyCredential | null
  try {
    credential = (await navigator.credentials.create({ publicKey: createOptions })) as PublicKeyCredential | null
  } catch (err) {
    throw err instanceof Error ? err : new Error('Passkey creation failed')
  }
  if (!credential) throw new Error('No passkey was created.')
  const registration = credentialToRegistrationJSON(credential)
  const ext = credential.getClientExtensionResults() as unknown as {
    prf?: { results?: { first?: ArrayBuffer } }
  }
  const first = ext?.prf?.results?.first
  const prfOutput = first ? new Uint8Array(first) : null
  let passkey: { id: string; name?: string | null; created_at?: string | null }
  try {
    passkey = (await finishPasskeyRegistration(registration, start.reg_id, name)) as {
      id: string
      name?: string | null
      created_at?: string | null
    }
  } catch (err) {
    if (prfOutput) zeroize(prfOutput)
    throw err
  }
  let keyCopyStored = false
  if (prfOutput) {
    let sealed: Uint8Array | null = null
    try {
      const key = heldAccountKey()
      if (key) {
        sealed = key.toPasskeyCopy(prfOutput)
        await storePasskeyCopy(credential.id, toBase64(sealed))
        keyCopyStored = true
      }
    } catch {
      keyCopyStored = false
    } finally {
      zeroize(prfOutput)
      if (sealed) zeroize(sealed)
    }
  }
  return {
    passkey: { id: passkey.id, name: passkey.name ?? null, created_at: passkey.created_at ?? null },
    keyCopyStored,
  }
}
