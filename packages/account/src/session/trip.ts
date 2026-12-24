// A trip to the account page: the sealed sign-in kept for the way back, and the QR trip where another device approves.
// Never a code, an address of a trip, a token or a key in an error text.
import { ApiError } from '@beebeeb/shared'
import type { CoreAccountKey, CoreProductKeys, CoreRequest, CoreShown, CoreSignIn, CoreSignInStep } from '../core'
import type { SignInEnd } from '../types'
import type { Http, Inside, TripResult } from './inner'
import { createKeyHolder, type StoredKeyHolder } from './keys'
const TRIP_MAX_AGE = 10 * 60 * 1000
function ls(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}
function ss(): Storage | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage
  } catch {
    return null
  }
}
function keysOf(s: Storage | null): string[] {
  const out: string[] = []
  if (!s) return out
  try {
    for (let i = 0; i < s.length; i++) {
      const k = s.key(i)
      if (k !== null) out.push(k)
    }
  } catch {
    // storage blocked
  }
  return out
}
function toHex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
}
function fromHex(h: string): Uint8Array {
  const out = new Uint8Array(h.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16)
  return out
}
function randomPart(): string {
  return toHex(crypto.getRandomValues(new Uint8Array(8)))
}
function prefix(productId: string): string {
  return `bb-account-${productId}-`
}
/** A path of the app itself: one `/`, not `//` or `/\`, no control characters. */
export function validNext(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) return null
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/\\')) return null
  if (/[\x00-\x1f\x7f]/.test(raw)) return null
  return raw
}
interface StoredTrip {
  blob: string
  at: number
  next: string | null
  r: string
}
function clearTrips(productId: string): void {
  const p = prefix(productId)
  const s = ss()
  const seals = new Set<string>()
  for (const k of keysOf(s)) {
    if (k.startsWith(`${p}trip-`)) {
      seals.add(k.slice(`${p}trip-`.length))
    } else if (k.startsWith(`${p}next-`)) {
      seals.add(k.slice(`${p}next-`.length))
    } else {
      continue
    }
    try {
      s?.removeItem(k)
    } catch {
      // storage blocked
    }
  }
  const l = ls()
  for (const r of seals) {
    try {
      l?.removeItem(`${p}trip-seal-${r}`)
    } catch {
      // storage blocked
    }
  }
}
/** The newest trip of this tab that is not older than ten minutes, with its seal and next. */
function newestTrip(productId: string): StoredTrip | null {
  const p = prefix(productId)
  const s = ss()
  if (!s) return null
  const now = Date.now()
  let best: StoredTrip | null = null
  for (const k of keysOf(s)) {
    if (!k.startsWith(`${p}trip-`)) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(s.getItem(k) ?? '')
    } catch {
      continue
    }
    if (!parsed || typeof parsed !== 'object') continue
    const raw = parsed as { blob?: unknown; at?: unknown }
    if (typeof raw.blob !== 'string' || typeof raw.at !== 'number') continue
    if (now - raw.at > TRIP_MAX_AGE || raw.at > now + 60_000) continue
    const r = k.slice(`${p}trip-`.length)
    if (!r) continue
    if (best && raw.at <= best.at) continue
    let nextRaw: string | null = null
    try {
      nextRaw = s.getItem(`${p}next-${r}`)
    } catch {
      nextRaw = null
    }
    best = { blob: raw.blob, at: raw.at, next: validNext(nextRaw), r }
  }
  return best
}
/** The next path of the newest trip, read synchronously before the first await. */
export function peekNext(productId: string): string | null {
  return newestTrip(productId)?.next ?? null
}
async function send(http: Http, req: CoreRequest, signal?: AbortSignal): Promise<{ status: number; text: string; retryAfter: number | null }> {
  if (typeof req.path !== 'string' || !req.path.startsWith('/') || req.path.startsWith('//')) throw new Error('protocol')
  const res = await http.bare(
    req.path,
    {
      method: req.method,
      headers: { 'Content-Type': req.contentType, Accept: 'application/json' },
      body: req.form ?? (req.body !== undefined ? JSON.stringify(req.body) : undefined),
      credentials: 'include',
      cache: 'no-store',
      signal,
    },
    null,
  )
  const retry = Number(res.headers.get('Retry-After'))
  return { status: res.status, text: await res.text(), retryAfter: Number.isFinite(retry) && retry > 0 ? retry : null }
}
function safeMessage(e: unknown): string {
  const m = String((e as Error)?.message ?? '')
  return /^[\w .,'-]{1,80}$/.test(m) ? m : 'Sign-in could not start.'
}
function startError(e: unknown, status: number): ApiError {
  if (e instanceof ApiError) return e
  return new ApiError(safeMessage(e), status, undefined)
}
/** The browser's own words, or empty when there are none. */
function navigatorUserAgent(): string {
  return typeof navigator !== 'undefined' && typeof navigator.userAgent === 'string' ? navigator.userAgent : ''
}
/** "Firefox on macOS", from a user agent string. A name for the device list, nothing more. */
export function describeDevice(ua: string): string {
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser'
  const os = /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Mac OS X/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : ''
  return (os ? `${browser} on ${os}` : browser).slice(0, 60)
}
export function describeBrowser(ua: string = navigatorUserAgent()): string {
  return describeDevice(ua)
}
export function groupCode(code: string): string {
  return (code.replace(/[^A-Za-z0-9]/g, '').toUpperCase().match(/.{1,4}/g) ?? []).join('-')
}
const DEFAULT_ACCOUNT_ORIGIN = 'https://account.beebeeb.io'
function newSignIn(core: Awaited<ReturnType<Inside['core']>>, inside: Inside, redirect: boolean) {
  const { product, server } = inside
  const origin = server.accountOrigin
  const accountOrigin = origin && origin !== DEFAULT_ACCOUNT_ORIGIN ? origin : null
  const redirectUri = redirect && typeof location !== 'undefined' ? `${location.origin}/signin` : null
  return new core.WasmSignIn(`${product.id}-web`, describeBrowser(), 'web', product.version, redirectUri, accountOrigin)
}
function isAccountAuthorizeUrl(url: string, accountOrigin: string): boolean {
  try {
    const u = new URL(url)
    const base = new URL(`${accountOrigin}/`)
    return u.origin === base.origin && u.pathname === '/authorize'
  } catch {
    return false
  }
}
type CoreEndedReason = 'denied' | 'wrong_code' | 'product_off' | 'expired' | 'failed'
function endedReason(reason: CoreEndedReason): SignInEnd {
  switch (reason) {
    case 'wrong_code':
      return 'wrong-code'
    case 'product_off':
      return 'product-off'
    case 'denied':
      return 'denied'
    case 'expired':
      return 'expired'
    default:
      return 'failed'
  }
}
/** Takes the keys the sign-in brought: the handle is freed at once. With `keys: 'none'` nothing is made. */
interface KeyTaking {
  takeAccountKey(): CoreAccountKey
}
function takeKeys(si: KeyTaking, inside: Inside, accountId: string): StoredKeyHolder | null {
  const needKeys = inside.product.keys !== 'none'
  let ak: CoreAccountKey | null = null
  try {
    ak = si.takeAccountKey()
  } catch {
    return null
  }
  if (!needKeys) {
    try {
      ak.free()
    } catch {
      // already free
    }
    return null
  }
  try {
    const withDrive = inside.product.keys === 'own-and-drive'
    const pk: CoreProductKeys = ak.productKeys(inside.product.id, accountId, withDrive)
    ak.free()
    ak = null
    return createKeyHolder(pk, accountId, withDrive)
  } catch {
    try {
      ak?.free()
    } catch {
      // already free
    }
    return null
  }
}
function finishDone(si: KeyTaking, step: Extract<CoreSignInStep, { kind: 'done' }>, next: string | null, inside: Inside): TripResult {
  const keys = takeKeys(si, inside, step.accountId)
  if (inside.product.keys !== 'none' && !keys) return { kind: 'ended', reason: 'failed' }
  if (!step.sessionToken) {
    keys?.close()
    return { kind: 'ended', reason: 'failed' }
  }
  return { kind: 'done', token: step.sessionToken, userId: step.accountId, email: step.email, keys, next }
}
/** Asks the server for a trip, seals it, keeps it under names with a random part, and gives the account page address. */
export async function beginTrip(inside: Inside, next: string | null, http: Http): Promise<string> {
  if (typeof location === 'undefined') throw new ApiError('Sign-in needs a browser page.', 0)
  const core = await inside.core()
  let status = 0
  const si = newSignIn(core, inside, true)
  try {
    const started = await send(http, si.start() as CoreRequest)
    status = started.status
    const shown = si.onStarted(status, started.text, started.retryAfter) as CoreShown
    if (!shown.authorizeUrl || !isAccountAuthorizeUrl(shown.authorizeUrl, inside.server.accountOrigin)) throw new Error('protocol')
    const sealKey = crypto.getRandomValues(new Uint8Array(32))
    let sealHex: string
    let blob: string
    try {
      sealHex = toHex(sealKey)
      blob = si.suspend(sealKey)
    } finally {
      sealKey.fill(0)
    }
    const r = randomPart()
    const p = prefix(inside.product.id)
    clearTrips(inside.product.id)
    try {
      ss()?.setItem(`${p}trip-${r}`, JSON.stringify({ blob, at: Date.now() }))
      ls()?.setItem(`${p}trip-seal-${r}`, sealHex)
      const safe = validNext(next)
      if (safe) ss()?.setItem(`${p}next-${r}`, safe)
    } catch {
      throw new Error('storage')
    }
    if (!newestTrip(inside.product.id)) throw new Error('storage')
    return shown.authorizeUrl
  } catch (e) {
    throw startError(e, status)
  } finally {
    si.free()
  }
}
/** Comes back from the account page: exchanges the code, takes the keys, and gives what the client must do with the session. */
export async function finishTrip(inside: Inside, callbackUrl: string, http: Http, signal?: AbortSignal): Promise<TripResult> {
  const p = prefix(inside.product.id)
  const trip = newestTrip(inside.product.id)
  let seal: string | null = null
  if (trip) {
    try {
      seal = ls()?.getItem(`${p}trip-seal-${trip.r}`) ?? null
    } catch {
      seal = null
    }
  }
  clearTrips(inside.product.id)
  if (!trip || !seal || !/^[0-9a-f]{64}$/.test(seal)) return { kind: 'ended', reason: 'lost' }
  let core: Awaited<ReturnType<Inside['core']>>
  try {
    core = await inside.core()
  } catch {
    return { kind: 'ended', reason: 'failed' }
  }
  let si: CoreSignIn
  const sealKey = fromHex(seal)
  try {
    si = core.WasmSignIn.resume(trip.blob, sealKey)
  } catch {
    sealKey.fill(0)
    return { kind: 'ended', reason: 'lost' }
  }
  sealKey.fill(0)
  try {
    let step: CoreSignInStep
    try {
      const req = si.finishRedirect(callbackUrl) as CoreRequest
      const res = await send(http, req, signal)
      step = si.onToken(res.status, res.text, res.retryAfter) as CoreSignInStep
    } catch (e) {
      return { kind: 'ended', reason: /denied/.test(String((e as Error)?.message ?? '')) ? 'denied' : 'failed' }
    }
    if (step.kind === 'done') return finishDone(si, step, trip.next, inside)
    if (step.kind === 'ended') return { kind: 'ended', reason: endedReason(step.reason) }
    return { kind: 'ended', reason: 'failed' }
  } finally {
    si.free()
  }
}
function abortError(): Error {
  if (typeof DOMException !== 'undefined') return new DOMException('aborted', 'AbortError')
  return new Error('aborted')
}
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError())
      return
    }
    const onAbort = () => {
      clearTimeout(t)
      reject(abortError())
    }
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}
export interface AnotherDeviceTrip {
  readonly shown: CoreShown
  readonly result: Promise<TripResult>
}
/** Signing in by another signed-in device: starts the trip and returns the wait loop. */
export async function beginAnotherDevice(inside: Inside, http: Http, signal: AbortSignal): Promise<AnotherDeviceTrip> {
  const core = await inside.core()
  let status = 0
  const si = newSignIn(core, inside, false)
  let shown: CoreShown
  try {
    const started = await send(http, si.start() as CoreRequest, signal)
    status = started.status
    shown = si.onStarted(status, started.text, started.retryAfter) as CoreShown
  } catch (e) {
    si.free()
    throw startError(e, status)
  }
  const result = (async (): Promise<TripResult> => {
    const until = Date.now() + Math.max(1, shown.expiresIn) * 1000
    try {
      for (;;) {
        try {
          await sleep(Math.max(1, shown.interval) * 1000, signal)
        } catch {
          return { kind: 'ended', reason: 'failed' }
        }
        if (Date.now() > until) return { kind: 'ended', reason: 'expired' }
        let res: { status: number; text: string; retryAfter: number | null }
        try {
          res = await send(http, si.poll() as CoreRequest, signal)
        } catch (e) {
          if (signal.aborted || (e as Error)?.name === 'AbortError') return { kind: 'ended', reason: 'failed' }
          return { kind: 'ended', reason: 'offline' }
        }
        let step: CoreSignInStep
        try {
          step = si.onToken(res.status, res.text, res.retryAfter) as CoreSignInStep
        } catch {
          return { kind: 'ended', reason: 'failed' }
        }
        if (step.kind === 'waiting') continue
        if (step.kind === 'done') return finishDone(si, step, null, inside)
        return { kind: 'ended', reason: endedReason(step.reason) }
      }
    } finally {
      si.free()
    }
  })()
  return { shown, result }
}
