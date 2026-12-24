// What the gate's sheets share: the OPAQUE handshake of the password step-up, bytes in base64 and wiped, the focus trap, and the
// queue and core that `createAccount` hands the gate on its client.
import { useEffect, useRef, useState } from 'react'
import {
  ApiError,
  IncorrectPasswordError,
  SessionTooOldForConfirmationError,
  readErrorResponse,
} from '@beebeeb/shared'
import type { AccountCore } from '../core'
import { createSheets } from './sheets'
import type { Sheets } from './sheets'
import type { AccountClient } from '../types'

/** What `createAccount` puts on the client besides `AccountClient`: the queue it made with `createSheets()`, the `core` of its options, and a failed afterSignIn with its retry. */
interface ClientSeam {
  sheets?: Sheets
  core?: () => Promise<AccountCore>
  afterSignInFailed?: () => boolean
  retryAfterSignIn?: () => Promise<void>
}

/** Whether the product's afterSignIn threw and has not succeeded yet. */
export function afterSignInFailedOf(account: AccountClient): boolean {
  return (account as unknown as ClientSeam).afterSignInFailed?.() ?? false
}

/** Runs afterSignIn again for the account that is still loading. */
export function retryAfterSignInOf(account: AccountClient): Promise<void> {
  const seam = account as unknown as ClientSeam
  return typeof seam.retryAfterSignIn === 'function' ? seam.retryAfterSignIn() : account.refresh()
}

const queues = new WeakMap<AccountClient, Sheets>()

/** The queue of the client. More than one `AccountGate` over one client shows one question at a time. */
export function sheetsOf(account: AccountClient): Sheets {
  const seam = account as unknown as ClientSeam
  if (seam.sheets) return seam.sheets
  let queue = queues.get(account)
  if (!queue) {
    queue = createSheets()
    queues.set(account, queue)
  }
  return queue
}

/** The core module the client was given, loaded when first needed. */
export async function coreOf(account: AccountClient): Promise<AccountCore> {
  const seam = account as unknown as ClientSeam
  if (typeof seam.core === 'function') return seam.core()
  throw new Error('The account client does not hand over its core')
}

// ── Bytes ───────────────────────────────────────────────────────────────

/** The bytes in the words of base64. */
export function toBase64(bytes: Uint8Array): string {
  let binary = ''
  const step = 0x8000
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step))
  }
  return btoa(binary)
}

/** The bytes that these words of base64 name. */
export function fromBase64(text: string): Uint8Array {
  const binary = atob(text)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i)
  return out
}

/** Fills the bytes with zeros. */
export function zeroize(bytes: Uint8Array): void {
  bytes.fill(0)
}

// ── The step-up ─────────────────────────────────────────────────────────

function postJson(account: AccountClient, path: string, body: unknown, signal?: AbortSignal): Promise<Response> {
  return account.fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  })
}

async function readJson(res: Response): Promise<Record<string, unknown>> {
  try {
    const body: unknown = await res.json()
    return body !== null && typeof body === 'object' ? (body as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

async function fail(res: Response): Promise<never> {
  const info = await readErrorResponse(res)
  throw new ApiError((info.body.message ?? info.body.error ?? info.fallbackMessage) as string, res.status, info.code, info.body)
}

/** Older accounts without an OPAQUE credential confirm with the password itself. */
async function confirmPlaintext(account: AccountClient, password: string, signal?: AbortSignal): Promise<string> {
  const res = await postJson(account, '/api/v1/auth/confirm', { password }, signal)
  if (res.status === 401) {
    const body = await readJson(res)
    if (body.error === 'session_too_old_for_confirmation') throw new SessionTooOldForConfirmationError()
    throw new IncorrectPasswordError()
  }
  if (!res.ok) await fail(res)
  const done = (await res.json()) as { confirmation_token: string }
  return done.confirmation_token
}

interface OpaqueStart {
  message: Uint8Array
  state: Uint8Array
}

interface OpaqueFinish {
  message: Uint8Array
  session_key: Uint8Array
  export_key: Uint8Array
}

/**
 * Trades the password for a short-lived `X-Confirm-Token` with the OPAQUE handshake of the server. A wrong password fails here, on
 * this device; the keys the handshake yields are wiped at once and never leave this function.
 */
export async function confirmPassword(account: AccountClient, password: string, signal?: AbortSignal): Promise<string> {
  const core = await coreOf(account)
  const bytes = new TextEncoder().encode(password)
  let finish: OpaqueFinish | null = null
  try {
    const start = (await core.opaque_login_start(bytes)) as OpaqueStart
    const startRes = await postJson(account, '/api/v1/auth/confirm-opaque-start', { client_message: toBase64(start.message) }, signal)
    if (startRes.status === 409) {
      const body = await readJson(startRes)
      if (body.opaque_unavailable === true) return await confirmPlaintext(account, password, signal)
      throw new ApiError((body.message ?? body.error ?? startRes.statusText) as string, 409)
    }
    if (!startRes.ok) await fail(startRes)

    const server = (await startRes.json()) as { server_message: string; server_state: string; ksf_version: number }
    try {
      finish = (await core.opaque_login_finish(start.state, bytes, fromBase64(server.server_message), server.ksf_version)) as OpaqueFinish
    } catch {
      throw new IncorrectPasswordError()
    }
    zeroize(finish.session_key)
    zeroize(finish.export_key)

    const finishRes = await postJson(account, '/api/v1/auth/confirm-opaque-finish', {
      client_message: toBase64(finish.message),
      server_state: server.server_state,
    }, signal)
    if (finishRes.status === 401) throw new IncorrectPasswordError()
    if (!finishRes.ok) await fail(finishRes)
    const done = (await finishRes.json()) as { confirmation_token: string }
    return done.confirmation_token
  } finally {
    zeroize(bytes)
    if (finish) {
      zeroize(finish.session_key)
      zeroize(finish.export_key)
    }
  }
}

// ── The focus of a sheet ────────────────────────────────────────────────

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

export function focusablesIn(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (el) => !el.hasAttribute('disabled') && el.tabIndex !== -1 && el.getAttribute('aria-hidden') !== 'true',
  )
}

/** Tab and Shift+Tab go round inside the sheet. */
export function cycleTab(root: HTMLElement | null, event: KeyboardEvent): void {
  if (!root) return
  const items = focusablesIn(root)
  if (items.length === 0) {
    event.preventDefault()
    return
  }
  const current = document.activeElement instanceof HTMLElement ? document.activeElement : null
  const index = current ? items.indexOf(current) : -1
  const next = event.shiftKey
    ? index <= 0
      ? items.length - 1
      : index - 1
    : index === -1 || index === items.length - 1
      ? 0
      : index + 1
  event.preventDefault()
  items[next]?.focus()
}

/** The focus stays inside the element while it is mounted, and goes back to where it was when it goes. */
export function useFocusTrap<T extends HTMLElement>() {
  const ref = useRef<T | null>(null)
  const [previous] = useState(() => (document.activeElement instanceof HTMLElement ? document.activeElement : null))
  useEffect(() => {
    const root = ref.current
    if (!root) return
    if (!root.contains(document.activeElement)) {
      const preferred =
        root.querySelector<HTMLElement>('input:not([disabled]), textarea:not([disabled]), select:not([disabled])') ??
        focusablesIn(root)[0] ??
        root
      preferred.focus()
    }
    return () => {
      if (previous && document.contains(previous)) previous.focus()
    }
  }, [previous])
  return ref
}
