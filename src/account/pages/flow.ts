// Plumbing the account pages share: send a core request over HTTP, drive core's approval flow.
// Core builds every request (WasmSignIn, WasmApproval) and reads every answer; this file only sends.
// Never log a request's form or body, a code, a QR text, a token or a callback address.
import type { WasmApproval } from 'beebeeb-wasm-account'
import { API_URL } from '../api'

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

export type EndCode = 'denied' | 'wrong_code' | 'expired' | 'failed'

export type Outcome =
  | { kind: 'review'; facts: RequestFacts }
  | { kind: 'approved'; redirectTo?: string }
  | { kind: 'ended'; reason: EndCode }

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

/**
 * Send `first`, hand each answer to core and follow what it says to send next, until core has a
 * review to show, the request is approved, or it ended. Throws core's error code (a JsError
 * message such as "rate_limited:480" or "already_handled") or a network error.
 */
export async function driveApproval(approval: WasmApproval, first: WireRequest, signal?: AbortSignal): Promise<Outcome> {
  let req: WireRequest = first
  for (let guard = 0; guard < 600; guard++) {
    const res = await sendWire(req, signal)
    const step = approval.onResponse(res.status, res.text, res.retryAfter) as StepJs
    switch (step.kind) {
      case 'send':
        req = step.request!
        break
      case 'wait_for_device':
        await sleep(Math.max(1, step.secs ?? 2) * 1000, signal)
        req = approval.poll() as WireRequest
        break
      case 'review':
        return { kind: 'review', facts: step.facts! }
      case 'approved':
        return { kind: 'approved', redirectTo: step.redirectTo }
      case 'ended':
        return { kind: 'ended', reason: step.reason ?? 'failed' }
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

/** "Firefox on macOS", from the browser's own words. A name for the device list, nothing more. */
export function describeBrowser(ua: string = typeof navigator === 'undefined' ? '' : navigator.userAgent): string {
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser'
  const os = /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Mac OS X/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : ''
  return os ? `${browser} on ${os}` : browser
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

/** "Firefox on macOS" to Browser and System; null when the name is not of that shape. */
export function browserSystem(deviceName: string): { browser: string; system: string } | null {
  const m = /^(Edge|Firefox|Chrome|Safari)(?: [\d.]+)? on (Windows|Android|iOS|macOS|Linux)(?: [\d.]+)?$/.exec(deviceName.trim())
  return m ? { browser: m[1], system: m[2] } : null
}

/** "K7QM4WTD9HXP" to "K7QM-4WTD-9HXP". */
export function groupCode(code: string): string {
  return (code.replace(/[^A-Za-z0-9]/g, '').toUpperCase().match(/.{1,4}/g) ?? []).join('-')
}
