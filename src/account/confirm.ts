// Password step-up for account.beebeeb.io: the same OPAQUE handshake as Drive's confirmAction
// (lib/api-auth-confirm.ts) against /auth/confirm-opaque-{start,finish}, but this origin holds no
// keys: the export key and session key the handshake yields are wiped at once, as sign-in does.
// No bearer token is read or sent; the API's cookie is the session.
import {
  ApiError,
  IncorrectPasswordError,
  SessionTooOldForConfirmationError,
  readErrorResponse,
} from '@beebeeb/shared'
import { fromBase64, opaqueLoginFinish, opaqueLoginStart, toBase64, zeroize } from '../lib/crypto'
import { API_URL } from './api'

interface ConfirmResult {
  confirmation_token: string
  expires_at: string
}

async function post(path: string, body: unknown): Promise<Response> {
  // A plain fetch, not request(): a 401 here is a wrong password, not an ended session.
  return fetch(`${API_URL}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    credentials: 'include',
  })
}

async function fail(res: Response): Promise<never> {
  const { body, fallbackMessage } = await readErrorResponse(res)
  const code = typeof body.error === 'string' ? body.error : undefined
  throw new ApiError((body.message ?? body.error ?? fallbackMessage) as string, res.status, code)
}

/** What a token is for. A Station approval asks for purpose device_approval bound to the lookup's
 *  request_id; without both the server answers 403 confirmation_required at approve. */
export interface StepUpBinding {
  purpose: 'device_approval'
  requestId: string
}

export function bindingFields(bind?: StepUpBinding): { purpose?: string; request_id?: string } {
  return bind ? { purpose: bind.purpose, request_id: bind.requestId } : {}
}

/** Older accounts without an OPAQUE credential confirm with the password itself. */
async function confirmPlaintext(password: string, bind?: StepUpBinding): Promise<ConfirmResult> {
  const res = await post('/api/v1/auth/confirm', { password, ...bindingFields(bind) })
  if (res.status === 401) {
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>
    if (body.error === 'session_too_old_for_confirmation') {
      throw new SessionTooOldForConfirmationError((body.message as string | undefined) ?? undefined)
    }
    throw new IncorrectPasswordError()
  }
  if (!res.ok) await fail(res)
  return (await res.json()) as ConfirmResult
}

/** Trade the password for a short-lived X-Confirm-Token. */
export async function confirmPassword(password: string, bind?: StepUpBinding): Promise<ConfirmResult> {
  const start = await opaqueLoginStart(password)
  const startRes = await post('/api/v1/auth/confirm-opaque-start', { client_message: toBase64(start.message) })

  if (startRes.status === 409) {
    const body = (await startRes.json().catch(() => ({}))) as Record<string, unknown>
    if (body.opaque_unavailable === true) return confirmPlaintext(password, bind)
    throw new ApiError((body.message ?? body.error ?? startRes.statusText) as string, 409)
  }
  if (!startRes.ok) await fail(startRes)

  const server = (await startRes.json()) as { server_message: string; server_state: string; ksf_version: number }
  let finish
  try {
    finish = await opaqueLoginFinish(start.state, password, fromBase64(server.server_message), server.ksf_version)
  } catch {
    // A wrong password fails here, on this device.
    throw new IncorrectPasswordError()
  }
  // The keys are Drive's business, not this page's.
  zeroize(finish.exportKey)
  zeroize(finish.sessionKey)

  const finishRes = await post('/api/v1/auth/confirm-opaque-finish', {
    client_message: toBase64(finish.message),
    server_state: server.server_state,
    ...bindingFields(bind),
  })
  if (finishRes.status === 401) throw new IncorrectPasswordError()
  if (!finishRes.ok) await fail(finishRes)
  return (await finishRes.json()) as ConfirmResult
}
