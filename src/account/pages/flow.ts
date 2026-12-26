// Plumbing the account pages share: send a core request over HTTP, drive core's approval flow.
// Core builds every request (WasmSignIn, WasmApproval) and reads every answer; this file only sends.
// Never log a request's form or body, a code, a QR text, a token or a callback address.
import type { WasmAccountKey, WasmApproval } from 'beebeeb-wasm-account'
import { API_URL } from '../api'
import { describeBrowser, groupCode } from '../../lib/signin-format'

/** What core's wasm hands out for a request (beebeeb-wasm account_signin.rs, RequestJs). */
export interface WireRequest {
  method: string
  path: string
  contentType: string
  body?: unknown
  form?: string
  needsSession: boolean
  confirmToken?: string
}

export interface WireResponse {
  status: number
  text: string
  retryAfter: number | null
}

/** The server refused the request because this session must prove the account key first. */
export class SessionLockedError extends Error {
  constructor() {
    super('session_locked')
    this.name = 'SessionLockedError'
  }
}

/**
 * Send one request. The paths core builds start at the API origin's root (/oauth/..., /api/v1/...),
 * so they are joined to the API origin and never to a path of this page.
 */
export async function sendWire(req: WireRequest, signal?: AbortSignal): Promise<WireResponse> {
  if (!req.path.startsWith('/') || req.path.startsWith('//')) throw new Error('protocol')
  const headers: Record<string, string> = { 'Content-Type': req.contentType, Accept: 'application/json' }
  if (req.confirmToken) headers['X-Confirm-Token'] = req.confirmToken
  const res = await fetch(`${API_URL}${req.path}`, {
    method: req.method,
    headers,
    body: req.form ?? (req.body !== undefined ? JSON.stringify(req.body) : undefined),
    // The cookie is the session: approvers send it, and account-web's own sign-in gets it back.
    credentials: 'include',
    cache: 'no-store',
    signal,
  })
  const retry = Number(res.headers.get('Retry-After'))
  return { status: res.status, text: await res.text(), retryAfter: Number.isFinite(retry) && retry > 0 ? retry : null }
}

/** The facts of a request, as core's RequestFacts serialises them. */
export interface RequestFacts {
  request_id: string
  client_id: string
  client_label: string
  via: 'scan' | 'redirect' | 'typed' | 'none'
  device_name: string
  device_kind: string
  version: string
  check_words: string[] | null
  scopes: string[] | null
  measured: { at?: string | null; country?: string | null; address?: string | null; same_network?: boolean | null }
  expires_in: number
  redirect: boolean
}

export type EndCode = 'denied' | 'wrong_code' | 'product_off' | 'expired' | 'failed' | 'already_handled' | 'key_in_use'

export type Outcome =
  | { kind: 'review'; facts: RequestFacts }
  | { kind: 'approved'; redirectTo?: string }
  | { kind: 'ended'; reason: EndCode; redirectTo?: string }

interface StepJs {
  kind: 'send' | 'wait_for_device' | 'review' | 'approved' | 'ended'
  request?: WireRequest
  secs?: number
  facts?: RequestFacts
  redirectTo?: string
  reason?: EndCode
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => {
      clearTimeout(t)
      reject(new DOMException('aborted', 'AbortError'))
    })
  })

const isAbort = (err: unknown) => err instanceof DOMException && err.name === 'AbortError'

/** Errors after which the approval can be polled again while a typed code is being checked. */
function retryableWhileChecking(code: string): boolean {
  return ![
    'already_handled',
    'expired',
    'denied',
    'wrong_code',
    'protocol',
    'invalid_input',
    'wrong_state',
    'request_not_found',
    'account_key_expired',
    'session_locked',
    'invalid_credentials',
    'key_binding_missing',
  ].includes(code)
}

/** A typed code is good for ten minutes: go on asking for as long, never type it again. */
const CHECK_MAX_MS = 10 * 60_000

/**
 * Send `first`, hand each answer to core and follow what it says to send next, until core has a
 * review to show, the request is approved, or it ended. Throws core's error code (a JsError
 * message such as "rate_limited:480" or "already_handled") or a network error.
 *
 * While a typed code is checked (after the look-up answered), an error polls core again rather than
 * asking for a new approval: once the look-up answered, that code is used up and a new `fromTyped`
 * would be wrong. `retryCheck` is off for the approve and deny requests that follow a review.
 */
export async function driveApproval(
  approval: WasmApproval,
  first: WireRequest,
  signal?: AbortSignal,
  opts?: { retryCheck?: boolean },
): Promise<Outcome> {
  const retryCheck = opts?.retryCheck ?? true
  let req: WireRequest = first
  let checking = false
  let retries = 0
  const startedAt = Date.now()
  const canRetry = () => retryCheck && checking && Date.now() - startedAt < CHECK_MAX_MS
  const pollAgain = async (waitMs: number, original: unknown) => {
    retries++
    await sleep(waitMs, signal)
    try {
      req = approval.poll() as WireRequest
    } catch {
      throw original
    }
  }
  for (let guard = 0; guard < 600; guard++) {
    let res: WireResponse
    try {
      res = await sendWire(req, signal)
    } catch (err) {
      if (isAbort(err) || signal?.aborted) throw err
      if (canRetry()) {
        await pollAgain(Math.min(1000 * 2 ** (retries - 1), 8000), err)
        continue
      }
      if (/\/approve$/.test(req.path)) throw new Error('approve_unknown')
      throw err
    }
    if (res.status === 409 && /"key_in_use"/.test(res.text)) return { kind: 'ended', reason: 'key_in_use' }
    if (res.status === 403 && /"session_locked"/.test(res.text)) throw new SessionLockedError()
    let step: StepJs
    try {
      step = approval.onResponse(res.status, res.text, res.retryAfter) as StepJs
    } catch (err) {
      if (isAbort(err) || signal?.aborted) throw err
      const { code, retryAfter } = errorCode(err)
      if (canRetry() && retryableWhileChecking(code)) {
        const waitMs = retryAfter && retryAfter > 0 ? retryAfter * 1000 : Math.min(1000 * 2 ** (retries - 1), 8000)
        await pollAgain(waitMs, err)
        continue
      }
      if (code !== 'already_handled' && /\/approve$/.test(req.path)) throw new Error('approve_unknown')
      throw err
    }
    switch (step.kind) {
      case 'send':
        checking = retryCheck
        retries = 0
        req = step.request!
        break
      case 'wait_for_device':
        checking = retryCheck
        retries = 0
        await sleep(Math.max(1, step.secs ?? 2) * 1000, signal)
        req = approval.poll() as WireRequest
        break
      case 'review':
        return { kind: 'review', facts: step.facts! }
      case 'approved':
        return { kind: 'approved', redirectTo: step.redirectTo }
      case 'ended':
        return { kind: 'ended', reason: step.reason ?? 'failed', redirectTo: step.redirectTo }
    }
  }
  return { kind: 'ended', reason: 'failed' }
}

/** Core's thrown message to its code and the seconds of a rate limit. */
export function errorCode(err: unknown): { code: string; retryAfter?: number } {
  const msg = err instanceof Error ? err.message : String(err)
  const m = /^rate_limited:(\d+)/.exec(msg)
  if (m) return { code: 'rate_limited', retryAfter: Number(m[1]) }
  return { code: msg.split(/[ (:]/)[0] || 'failed' }
}

/** What the code entry shows for a lookup that failed with core's error `code` (AS-06b and its siblings). */
export type LookupFailure =
  | { kind: 'wrong' }
  | { kind: 'blocked'; minutes: number }
  | { kind: 'problem'; problem: 'shape' | 'network' | 'failed' }

export function lookupFailure(code: string, retryAfter?: number): LookupFailure {
  // An unknown or used code reaches core as the server's 404, which core reports as request_not_found.
  if (code === 'request_not_found') return { kind: 'wrong' }
  // The limit is 5 wrong codes per 10 minutes and the server sends no Retry-After today: say 10 minutes.
  if (code === 'rate_limited') return { kind: 'blocked', minutes: Math.max(1, Math.ceil((retryAfter ?? 600) / 60)) }
  if (code === 'invalid_input') return { kind: 'problem', problem: 'shape' }
  return { kind: 'problem', problem: code === 'network' ? 'network' : 'failed' }
}

function base64Bytes(text: string): Uint8Array {
  const norm = text.replace(/-/g, '+').replace(/_/g, '/')
  const padded = norm + '='.repeat((4 - (norm.length % 4)) % 4)
  const bin = atob(padded)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

function base64NoPad(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
  return btoa(bin).replace(/=+$/, '')
}

function uuidBytes(uuid: string): Uint8Array {
  const hex = uuid.replace(/-/g, '')
  if (!/^[0-9a-fA-F]{32}$/.test(hex)) throw new Error('protocol')
  const out = new Uint8Array(16)
  for (let i = 0; i < 16; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return out
}

function errorBodyCode(text: string, fallback: string): string {
  try {
    const j = JSON.parse(text) as { code?: unknown; error_code?: unknown; error?: unknown }
    if (typeof j.code === 'string') return j.code
    if (typeof j.error_code === 'string') return j.error_code
    if (typeof j.error === 'string') return j.error
    if (j.error && typeof j.error === 'object' && typeof (j.error as { code?: unknown }).code === 'string') {
      return (j.error as { code: string }).code
    }
  } catch {
    // Not JSON: keep the fallback.
  }
  return fallback
}

/**
 * Finish the key proof of this page's own session while the server requires it: core's account key
 * answers the server's challenge; only the request and answer encoding live here. Never logs a
 * challenge or an answer.
 */
export async function proveSessionKey(key: WasmAccountKey, signal?: AbortSignal): Promise<void> {
  const start = await sendWire(
    { method: 'POST', path: '/api/v1/auth/key-proof/start', contentType: 'application/json', body: {}, needsSession: true },
    signal,
  )
  if (start.status !== 200) {
    if (start.status === 429) throw new Error(`rate_limited:${start.retryAfter ?? 60}`)
    throw new Error(errorBodyCode(start.text, 'key_proof_failed'))
  }
  let challenge: { session_id?: unknown; account_id?: unknown; nonce?: unknown; server_public_key?: unknown }
  try {
    challenge = JSON.parse(start.text) as typeof challenge
  } catch {
    throw new Error('protocol')
  }
  if (
    typeof challenge.session_id !== 'string' ||
    typeof challenge.account_id !== 'string' ||
    typeof challenge.nonce !== 'string' ||
    typeof challenge.server_public_key !== 'string'
  ) {
    throw new Error('protocol')
  }
  const answer = key.answerSessionKeyProof(
    base64Bytes(challenge.nonce),
    base64Bytes(challenge.server_public_key),
    uuidBytes(challenge.session_id),
    uuidBytes(challenge.account_id),
  )
  const finish = await sendWire(
    {
      method: 'POST',
      path: '/api/v1/auth/key-proof/finish',
      contentType: 'application/json',
      body: { response: base64NoPad(answer) },
      needsSession: true,
    },
    signal,
  )
  if (finish.status !== 200) {
    if (finish.status === 429) throw new Error(`rate_limited:${finish.retryAfter ?? 60}`)
    if (finish.status === 401) throw new Error('key_not_proven')
    throw new Error(errorBodyCode(finish.text, 'key_proof_failed'))
  }
}

/** The device kinds the server takes (routes/signin/device.rs). A browser sends 'web'. */
export const SERVER_DEVICE_KINDS = ['web', 'extension', 'desktop', 'ios', 'android', 'cli', 'app'] as const
export const WEB_DEVICE_KIND = 'web'

/** The account's name as /auth/me gives it, when it has one. */
export function accountName(user: object): string | null {
  const u = user as { name?: unknown; display_name?: unknown }
  for (const v of [u.display_name, u.name]) if (typeof v === 'string' && v.trim()) return v.trim()
  return null
}

/** "Anna Visser" to "Anna". */
export function firstName(full: string): string {
  return full.trim().split(/\s+/)[0] ?? full
}

/** "Beebeeb Pass extension" to "Pass extension": the client as the frames name it. */
export function clientLabel(label: string): string {
  return label.replace(/^Beebeeb\s+/i, '').trim() || label
}

/** "Beebeeb Pass extension" to "Pass": the app's own name, for titles and sentences. */
export function clientName(label: string): string {
  return clientLabel(label).split(/\s+/)[0] ?? label
}

/** The app's whole name for "... is signed in on ...": the server's label, and the account page by what it is. */
export function signedInName(f: Pick<RequestFacts, 'client_id' | 'client_label'>): string {
  return f.client_id === 'account-web' ? 'Your account page' : f.client_label
}

/** "Firefox on macOS" to Browser and System; null when the name is not of that shape. */
export function browserSystem(deviceName: string): { browser: string; system: string } | null {
  const m = /^(Edge|Firefox|Chrome|Safari)(?: [\d.]+)? on (Windows|Android|iOS|macOS|Linux)(?: [\d.]+)?$/.exec(deviceName.trim())
  return m ? { browser: m[1], system: m[2] } : null
}

export { describeBrowser, groupCode }
