// Drive web signs in at the account page.
// "Sign in" sends the tab to account.beebeeb.io and back (core's redirect flow, client drive-web);
// "Sign in with another device" shows a QR and a code and polls. Core builds every request and reads every
// answer (WasmSignIn); this file only sends them. The account key the sign-in brings stays an opaque handle
// that is freed at once: Drive opens its vault in the app (the password or the 12 words), as it always did.
// Never log a request's form, a code, a QR text, a token, a key or a callback address.
import type { WasmSignIn } from 'beebeeb-wasm-account'
import { describeBrowser, groupCode } from './signin-format'

/** Where the account page sends the browser back to (https://app.beebeeb.io/signin). */
export const SIGNIN_RETURN_PATH = '/signin'
export const DRIVE_CLIENT_ID = 'drive-web'

/** The old password form stays one release behind this flag, so a problem with the account page cannot lock anyone out. */
export function legacyLoginEnabled(): boolean {
  return import.meta.env.VITE_LEGACY_LOGIN === '1'
}

/** The account page (never production from a dev build: VITE_ACCOUNT_URL points at the local one). */
export function accountPageUrl(path = ''): string {
  const base = (import.meta.env.VITE_ACCOUNT_URL as string | undefined) || 'https://account.beebeeb.io'
  return base.replace(/\/+$/, '') + path
}

function apiUrl(): string {
  return import.meta.env.VITE_API_URL || 'https://api.beebeeb.io'
}

// ── The trip to the account page ───────────────────────────────────────
// The blob core seals (the PKCE verifier, the handoff key pair, the device code) goes to sessionStorage; the
// 32-byte key that opens it is kept apart in localStorage. Both go the moment the trip is over.
const BLOB_KEY = 'bb-signin-blob'
const TRIP_KEY = 'bb-signin-trip'
// One seal per trip, named prefix:start time:id (tabs share localStorage).
const SEAL_PREFIX = 'bb-signin-seal'
const SEAL_MAX_MS = 60 * 60 * 1000
const NEXT_KEY = 'bb-signin-next'

function ss(): Storage | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage
  } catch {
    return null
  }
}
function ls(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

function dropOldSeals(): void {
  const store = ls()
  if (!store) return
  try {
    for (const k of Object.keys(store)) {
      if (!k.startsWith(SEAL_PREFIX)) continue
      const at = Number(k.split(':')[1])
      if (!(Date.now() - at < SEAL_MAX_MS)) store.removeItem(k)
    }
  } catch {
    // Storage blocked.
  }
}

export function clearTrip(): void {
  try {
    const name = ss()?.getItem(TRIP_KEY) ?? null
    ss()?.removeItem(BLOB_KEY)
    ss()?.removeItem(NEXT_KEY)
    ss()?.removeItem(TRIP_KEY)
    if (name?.startsWith(SEAL_PREFIX)) ls()?.removeItem(name)
    ls()?.removeItem(SEAL_PREFIX)
  } catch {
    // Storage blocked: nothing was kept.
  }
}

/** A sign-in that this tab started is waiting for its return. */
export function hasSavedTrip(): boolean {
  try {
    return ss()?.getItem(BLOB_KEY) != null
  } catch {
    return false
  }
}

function toHex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
}
function fromHex(h: string): Uint8Array {
  const out = new Uint8Array(h.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16)
  return out
}

interface WireRequest {
  method: string
  path: string
  contentType: string
  body?: unknown
  form?: string
}
interface WireResponse {
  status: number
  text: string
  retryAfter: number | null
}

/** Core builds paths from the API origin's root (/oauth/..., /api/v1/...). */
async function send(req: WireRequest, signal?: AbortSignal): Promise<WireResponse> {
  if (!req.path.startsWith('/') || req.path.startsWith('//')) throw new Error('protocol')
  const res = await fetch(`${apiUrl()}${req.path}`, {
    method: req.method,
    headers: { 'Content-Type': req.contentType, Accept: 'application/json' },
    body: req.form ?? (req.body !== undefined ? JSON.stringify(req.body) : undefined),
    credentials: 'include',
    cache: 'no-store',
    signal,
  })
  const retry = Number(res.headers.get('Retry-After'))
  return { status: res.status, text: await res.text(), retryAfter: Number.isFinite(retry) && retry > 0 ? retry : null }
}

let wasmReady: Promise<typeof import('beebeeb-wasm-account')> | null = null
/** Core's account WASM, loaded once and only when a sign-in starts (it is not part of Drive's first load). */
export function loadAccountCore(): Promise<typeof import('beebeeb-wasm-account')> {
  if (wasmReady === null) {
    wasmReady = import('beebeeb-wasm-account').then(async (m) => {
      await m.default()
      return m
    })
    wasmReady.catch(() => {
      wasmReady = null
    })
  }
  return wasmReady
}

function newSignIn(core: typeof import('beebeeb-wasm-account'), redirect: boolean): WasmSignIn {
  const version = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '0'
  // Sixth argument: the account page's address on this machine, for testing only; never in production.
  const accountOrigin = import.meta.env.PROD ? null : accountPageUrl()
  return new core.WasmSignIn(DRIVE_CLIENT_ID, describeBrowser(), 'web', version, redirect ? `${window.location.origin}${SIGNIN_RETURN_PATH}` : null, accountOrigin)
}

interface Shown {
  qrText: string
  typedCode: string
  authorizeUrl?: string
  expiresIn: number
  interval: number
}

/** The address the account page is opened at: only ever the page the server named for this request. */
export function isAccountAuthorizeUrl(url: string): boolean {
  try {
    const u = new URL(url)
    const base = new URL(accountPageUrl('/'))
    return u.origin === base.origin && u.pathname === '/authorize'
  } catch {
    return false
  }
}

/**
 * "Sign in": ask the server for a request, seal what the trip needs, and return the account page address (with
 * the QR text after #: browsers never send that part to a server). `next` is the Drive path to come back to.
 */
export async function beginRedirectSignIn(next: string | null): Promise<string> {
  const core = await loadAccountCore()
  const si = newSignIn(core, true)
  try {
    const started = await send(si.start() as WireRequest)
    const shown = si.onStarted(started.status, started.text, started.retryAfter) as Shown
    if (!shown.authorizeUrl || !isAccountAuthorizeUrl(shown.authorizeUrl)) throw new Error('protocol')
    const sealKey = crypto.getRandomValues(new Uint8Array(32))
    const blob = si.suspend(sealKey)
    clearTrip()
    dropOldSeals()
    const name = `${SEAL_PREFIX}:${Date.now()}:${toHex(crypto.getRandomValues(new Uint8Array(16)))}`
    ss()?.setItem(TRIP_KEY, name)
    ss()?.setItem(BLOB_KEY, blob)
    ls()?.setItem(name, toHex(sealKey))
    if (next) ss()?.setItem(NEXT_KEY, next)
    sealKey.fill(0)
    return shown.authorizeUrl
  } finally {
    si.free()
  }
}

export type ReturnResult =
  | { kind: 'done'; email: string; accountId: string; next: string | null }
  | { kind: 'ended'; reason: 'denied' | 'wrong_code' | 'expired' | 'failed' | 'lost' }

/** The account page sent the browser back with a code: exchange it, and turn the answer into a Drive session. */
export async function finishRedirectSignIn(callbackUrl: string, signal?: AbortSignal): Promise<ReturnResult> {
  const blob = ss()?.getItem(BLOB_KEY) ?? null
  const name = ss()?.getItem(TRIP_KEY) ?? null
  const seal = name?.startsWith(SEAL_PREFIX) ? (ls()?.getItem(name) ?? null) : null
  const next = ss()?.getItem(NEXT_KEY) ?? null
  if (!blob || !seal || !/^[0-9a-f]{64}$/.test(seal)) {
    clearTrip()
    return { kind: 'ended', reason: 'lost' }
  }
  const core = await loadAccountCore()
  let si: WasmSignIn
  try {
    si = core.WasmSignIn.resume(blob, fromHex(seal))
  } catch {
    clearTrip()
    return { kind: 'ended', reason: 'lost' }
  }
  try {
    let step: Step
    let accepted = false
    try {
      // Core checks that the address is this sign-in's own callback; only its acceptance ends the
      // saved trip (point 6: an address that is not ours must not throw the sign-in away).
      const req = si.finishRedirect(callbackUrl) as WireRequest
      accepted = true
      const res = await send(req, signal)
      step = si.onToken(res.status, res.text, res.retryAfter) as Step
    } catch (err) {
      const msg = String((err as Error)?.message ?? err)
      if (!accepted) {
        // Not this sign-in's callback: keep what was saved and only report it.
        return { kind: 'ended', reason: /denied/.test(msg) ? 'denied' : 'failed' }
      }
      // Core accepted the address and answered, or the answer could not be read: the trip is over.
      clearTrip()
      return { kind: 'ended', reason: /denied/.test(msg) ? 'denied' : 'failed' }
    }
    // Core accepted the callback and produced a step: the saved trip has done its work.
    clearTrip()
    if (step.kind === 'done') return finishDone(si, step, next)
    if (step.kind === 'ended') return { kind: 'ended', reason: mapEnded(step.reason) }
    return { kind: 'ended', reason: 'failed' }
  } finally {
    si.free()
  }
}

function mapEnded(reason: string): 'denied' | 'wrong_code' | 'expired' | 'failed' {
  if (reason === 'denied' || reason === 'wrong_code' || reason === 'expired') return reason
  return 'failed'
}

type Step =
  | { kind: 'waiting'; secs: number }
  | { kind: 'done'; sessionToken?: string; sessionId: string; accountId: string; email: string }
  | { kind: 'ended'; reason: 'denied' | 'wrong_code' | 'product_off' | 'expired' | 'failed' | 'already_handled' }

async function finishDone(si: WasmSignIn, step: Extract<Step, { kind: 'done' }>, next: string | null): Promise<ReturnResult> {
  // The key the sign-in brought is freed at once: Drive opens its vault in the app.
  try {
    si.takeAccountKey().free()
  } catch {
    // None came (a passkey without PRF on the account page): the vault opens in the app the same way.
  }
  const ok = await adoptSession(step.sessionToken)
  if (!ok) return { kind: 'ended', reason: 'failed' }
  return { kind: 'done', email: step.email, accountId: step.accountId, next }
}

/** The token is traded for the API cookie, as Drive's boot does for an older session; nothing is kept in storage. */
async function adoptSession(token: string | undefined): Promise<boolean> {
  if (!token) return false
  const res = await fetch(`${apiUrl()}/api/v1/auth/upgrade-session`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    credentials: 'include',
    body: '{}',
  })
  return res.ok
}

// ── "Sign in with another device": the QR and the code ──────────────────

export { describeBrowser, groupCode }

export async function beginAnotherDevice(signal: AbortSignal): Promise<{ qrText: string; code: string; expiresIn: number; wait: () => Promise<ReturnResult> }> {
  const core = await loadAccountCore()
  const si = newSignIn(core, false)
  let shown: Shown
  try {
    const started = await send(si.start() as WireRequest, signal)
    shown = si.onStarted(started.status, started.text, started.retryAfter) as Shown
  } catch (err) {
    si.free()
    throw err
  }
  const endsAt = Date.now() + shown.expiresIn * 1000
  const wait = async (): Promise<ReturnResult> => {
    try {
      let lost = false // no answer came to the last poll: it may have been the one that signs in
      for (;;) {
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, Math.max(1, shown.interval) * 1000)
          signal.addEventListener('abort', () => {
            clearTimeout(t)
            reject(new DOMException('aborted', 'AbortError'))
          })
        })
        if (Date.now() >= endsAt) return { kind: 'ended', reason: lost ? 'lost' : 'expired' }
        let res: WireResponse
        try {
          res = await send(si.poll() as WireRequest, signal)
        } catch (err) {
          // A dropped connection: the request lives on, so ask again until the code runs out.
          if (err instanceof TypeError) {
            lost = true
            continue
          }
          throw err
        }
        const step = si.onToken(res.status, res.text, res.retryAfter) as Step
        if (step.kind === 'waiting') {
          // A proxy's 502 can stand in for the real answer; a 429 says nothing about an answer that was lost before it.
          if (res.status !== 429) lost = res.status >= 500
          continue
        }
        if (step.kind === 'done') return await finishDone(si, step, null)
        return { kind: 'ended', reason: lost && step.reason === 'failed' ? 'lost' : mapEnded(step.reason) }
      }
    } finally {
      si.free()
    }
  }
  return { qrText: shown.qrText, code: groupCode(shown.typedCode), expiresIn: shown.expiresIn, wait }
}
