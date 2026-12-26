// Core's AccountFlow for /password, /email and /passkeys: each flow asks for HTTP steps with the
// held key handle; the steps are performed here and core's stable error codes are passed on.
import { AccountFlow, WasmBreachCheck, passkeyPrfEvalInput } from 'beebeeb-wasm-account'
import { ApiError, type PasskeyRegisterStartResponse } from '@beebeeb/shared'
import { toBase64, zeroize } from '../lib/crypto/helpers'
import {
  credentialToRegistrationJSON,
  finishPasskeyRegistration,
  serverOptsToCreateOptions,
} from '../lib/api-passkeys'
import {
  API_ORIGIN,
  AccountFlowError,
  AccountKeyError,
  ensureKeyWasm,
  heldAccountKey,
  storePasswordCopy,
} from './key'
import { prfOutputOf } from './passkey'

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
    let text: string
    try {
      res = await fetch(`${API_ORIGIN}${step.path}`, init)
      text = await res.text()
    } catch {
      // After the last step the server may have changed the password although no answer came.
      throw new AccountFlowError(step.path === '/api/v1/auth/change-password-finish' ? 'maybe_changed' : 'network')
    }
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
  /** False when the account can have a password copy and none was stored for the new password. */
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
  } catch (err) {
    // 404: this account has no password copies yet, so there was nothing to refresh.
    passwordCopyStored = err instanceof ApiError && err.status === 404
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
  if (outcome.kind === 'email_changed') return { email: newEmail.trim().toLowerCase(), needsCode: true }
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

/** The PRF output of the passkey that was just made; null when the person refuses. The answer itself is never sent. */
async function askPrfOutput(created: PublicKeyCredential, rpId: string | undefined): Promise<Uint8Array | null> {
  try {
    const transports = (created.response as AuthenticatorAttestationResponse).getTransports?.() as AuthenticatorTransport[] | undefined
    const answer = (await navigator.credentials.get({
      publicKey: {
        challenge: crypto.getRandomValues(new Uint8Array(32)),
        rpId,
        allowCredentials: [{ type: 'public-key', id: created.rawId, transports }],
        userVerification: 'required',
        timeout: 60_000,
        extensions: { prf: { eval: { first: passkeyPrfEvalInput() } } } as AuthenticationExtensionsClientInputs,
      },
    })) as PublicKeyCredential | null
    return answer?.id === created.id ? prfOutputOf(answer) : null
  } catch {
    return null
  }
}

/**
 * Register a new passkey with the server's start answer (the page asked for it after the password
 * step-up), and seal a copy of the open key under the passkey's PRF output when the browser and
 * authenticator give one. `storesCopy`: the person has read that a copy of the master key is stored;
 * without it none is made. The PRF output and the sealed copy are zeroed here; the key stays a handle.
 */
export async function addPasskeyWithFlow(
  start: PasskeyRegisterStartResponse,
  storesCopy: boolean,
  name?: string,
): Promise<AddedPasskeyResult> {
  await ensureKeyWasm()
  if (!heldAccountKey()) throw new AccountKeyError('no_key')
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
    prf?: { enabled?: boolean; results?: { first?: ArrayBuffer } }
  }
  const first = ext?.prf?.results?.first
  // No copy without the sentence before it: the page shows that when the server stores one.
  let prfOutput: Uint8Array | null = first && storesCopy ? new Uint8Array(first) : null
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
  // Many devices only say at creation that they can give a PRF result: ask that one passkey once more.
  if (!prfOutput && storesCopy && ext?.prf?.enabled === true) {
    prfOutput = await askPrfOutput(credential, publicKey.rp.id)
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
