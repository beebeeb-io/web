// The account key on account.beebeeb.io.
//
// THE RULE: "The key lives in page memory from sign-in to approval, at most 10 minutes, and is
// freed on approve, leave, sign-out and hide. Nothing is written to storage."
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
// - /password, /email and /passkeys use core's `AccountFlow` (wasm) through account-flow.ts,
//   with the held handle and core's stable error codes passed on.
import init, { WasmAccountKey } from 'beebeeb-wasm-account'
import { ApiError } from '@beebeeb/shared'
import { fromBase64, toBase64, zeroize } from '../lib/crypto/helpers'
import { getPasskeyCopy, getPasswordCopy, putPasswordCopy, recoveryCheckMatches, setPublicKey } from './api'
import { confirmPassword } from './confirm'
import { proveSessionKey } from './pages/flow'

export const API_ORIGIN = (import.meta.env.VITE_API_URL || 'https://api.beebeeb.io').replace(/\/+$/, '')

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
  /** The words are a valid master key, but of another account. */
  | 'not_this_account'
  /** The server could not say whose words these are: nothing was opened. */
  | 'not_checked'
  /** Core has no step to approve here: the request was already sent, or the page stopped it. */
  | 'wrong_state'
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
/** Goes up with every free, so a key that is still being opened knows that the page was left meanwhile. */
let freed = 0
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
    if (pageHidden()) {
      dropAccountKey()
      return
    }
    if (!held) return
    __clock.clearTimeout(held.timer)
    held.timer = __clock.setTimeout(dropAccountKey, Math.max(0, ACCOUNT_KEY_MAX_MS - (__clock.now() - held.openedAt)))
  })
}

/** Free the key now. Safe to call at any time, any number of times. */
export function dropAccountKey(): void {
  freed++
  const h = held
  held = null
  removeLeaveListeners()
  if (!h) return
  __clock.clearTimeout(h.timer)
  freeQuietly(h.key)
}

/** A key that opens while the page is already hidden waits one minute for the person to come back. */
const HIDDEN_OPEN_MS = 60_000
const pageHidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden'

function hold(key: WasmAccountKey): WasmAccountKey {
  // One key at a time: a second open replaces (and frees) the first.
  dropAccountKey()
  const timer = __clock.setTimeout(dropAccountKey, pageHidden() ? HIDDEN_OPEN_MS : ACCOUNT_KEY_MAX_MS)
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
    case 'wrong_state':
      return 'wrong_state'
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
    let key: WasmAccountKey
    try {
      key = WasmAccountKey.fromPasswordCopy(wrap, source.password, source.accountId.toLowerCase())
    } finally {
      zeroize(wrap)
    }
    const whose = await proveKey(key)
    if (whose === 'other') {
      freeQuietly(key)
      throw new AccountKeyError('no_copy')
    }
    if (whose === 'unbound') await bindKey(key, source.password)
    return key
  } finally {
    // The password is dropped as soon as the copy was tried.
    source.password = ''
  }
}

/** The server checked the key first; these two codes ask for something else. */
async function proveKey(key: WasmAccountKey): Promise<'own' | 'other' | 'unbound' | 'unknown'> {
  try {
    await proveSessionKey(key)
    return 'own'
  } catch (err) {
    const code = err instanceof Error ? err.message : ''
    if (code === 'key_not_proven') return 'other'
    // The server keeps no public key for this account yet: nothing to check against.
    if (code === 'key_binding_missing') return 'unbound'
    if (code === 'hardware_identity_required' || code === 'email_code_required') return 'own'
    return 'unknown'
  }
}

/** An account for which the server keeps no public key yet: every approval is checked against that key, so it is stored
 *  now, once and for good. Only when the server's recovery check says that this key is the account's. Never throws. */
async function bindKey(key: WasmAccountKey, password: string | undefined): Promise<'own' | 'unknown'> {
  try {
    if (!(await recoveryCheckMatches(key.recoveryCheck()))) return 'unknown'
  } catch {
    return 'unknown'
  }
  if (password) {
    try {
      const { confirmation_token } = await confirmPassword(password)
      await setPublicKey(key.sharingPublicKey(), confirmation_token)
    } catch {
      // Not stored this time: the next sign-in with the password tries again.
    }
  }
  return 'own'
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
  if (source.accountId) {
    const proven = await proveKey(key)
    const whose = proven === 'unbound' ? await bindKey(key, password) : proven
    // Words say nothing about whose they are: only a key that the server confirmed is held.
    if (whose !== 'own') {
      freeQuietly(key)
      throw new AccountKeyError(whose === 'other' ? 'not_this_account' : 'not_checked')
    }
    if (password) {
      // After the words, store a password copy so the next sign-in needs only the password. A copy
      // that could not be stored costs the words once more next time, so it does not fail the open.
      try {
        await sealPasswordCopy(key, password, source.accountId)
      } catch {
        // Not stored this time.
      }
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
 * whatever key was held and throws an `AccountKeyError`. Leaving or signing out while it opens
 * (it asks the server in between) ends in `no_key`: the key is freed, never held. The order the
 * page tries: passkey, password copy, another device, 12 words.
 */
export async function openAccountKey(source: KeySource): Promise<WasmAccountKey> {
  // A new open always starts empty: the previous key goes whatever happens next.
  dropAccountKey()
  const mine = freed
  let key: WasmAccountKey | null = null
  try {
    // Core's file did not load: no answer, as when the copy cannot be fetched. The sign-in then asks the password again.
    await ensureKeyWasm().catch(() => {
      throw new ApiError('Could not reach the server. Check your connection and try again.', 0)
    })
    if ('passkey' in source) key = fromPasskey(source)
    else if ('phrase' in source) key = await fromPhrase(source)
    else if ('handoff' in source) key = source.handoff.takeAccountKey()
    else if ('password' in source && 'accountId' in source) key = await fromPasswordCopy(source)
    else throw new AccountKeyError('failed')
    if ('passkey' in source && (await proveKey(key)) === 'other') throw new AccountKeyError('passkey_did_not_open')
    if (key.msLeft() <= 0) throw new AccountKeyError('expired')
    if (mine !== freed) throw new AccountKeyError('no_key')
    return hold(key)
  } catch (err) {
    if (key) freeQuietly(key)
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

export {
  addPasskeyWithFlow,
  changeEmailWithFlow,
  changePasswordWithFlow,
  verifyEmailWithFlow,
  type AddedPasskeyResult,
  type ChangeEmailResult,
  type ChangePasswordResult,
} from './account-flow'
