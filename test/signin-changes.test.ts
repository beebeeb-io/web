import { describe, expect, test, afterEach } from 'bun:test'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { ApiError } from '@beebeeb/shared'
import {
  needsConfirmation,
  passkeyRemovalMessage,
  removePasskey,
  signOutEverywhereElse,
} from '../src/lib/account-signin-changes'

interface CapturedCall {
  url: string
  method?: string
  headers: Record<string, string>
}

function capturingFetch(calls: CapturedCall[], responder: (url: string, method?: string) => { status: number; body: unknown }) {
  return (async (url: string, init?: RequestInit) => {
    const headers = (init?.headers as Record<string, string> | undefined) ?? {}
    calls.push({ url: String(url), method: init?.method, headers: { ...headers } })
    const { status, body: respBody } = responder(String(url), init?.method)
    return new Response(respBody === undefined ? '' : JSON.stringify(respBody), {
      status,
      headers: { 'content-type': 'application/json' },
    })
  }) as unknown as typeof fetch
}

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

describe('removePasskey', () => {
  test('sends X-Confirm-Token when a token is given', async () => {
    const calls: CapturedCall[] = []
    globalThis.fetch = capturingFetch(calls, () => ({ status: 204, body: undefined }))

    await removePasskey('pk-1', 'tok-abc')

    expect(calls.length).toBe(1)
    expect(calls[0].method).toBe('DELETE')
    expect(calls[0].url).toContain('/api/v1/auth/passkeys/pk-1')
    expect(calls[0].headers['X-Confirm-Token']).toBe('tok-abc')
  })

  test('sends no X-Confirm-Token without a token', async () => {
    const calls: CapturedCall[] = []
    globalThis.fetch = capturingFetch(calls, () => ({ status: 204, body: undefined }))

    await removePasskey('pk-1')

    expect('X-Confirm-Token' in calls[0].headers).toBe(false)
  })

  test('a 404 counts as removed', async () => {
    globalThis.fetch = capturingFetch([], () => ({ status: 404, body: { error: 'not_found', message: 'Not found' } }))

    await expect(removePasskey('pk-1', 'tok-abc')).resolves.toBeUndefined()
  })

  test('a refusal surfaces as ApiError', async () => {
    globalThis.fetch = capturingFetch([], () => ({
      status: 403,
      body: { error: 'confirmation_required', message: 'This action requires password confirmation' },
    }))

    let caught: unknown
    try {
      await removePasskey('pk-1')
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(ApiError)
    expect(needsConfirmation(caught)).toBe(true)
  })
})

describe('signOutEverywhereElse', () => {
  test('sends X-Confirm-Token when a token is given and returns the count', async () => {
    const calls: CapturedCall[] = []
    globalThis.fetch = capturingFetch(calls, () => ({ status: 200, body: { revoked: 3 } }))

    const result = await signOutEverywhereElse('tok-xyz')

    expect(calls[0].method).toBe('POST')
    expect(calls[0].url).toContain('/api/v1/account/sessions/revoke-all-others')
    expect(calls[0].headers['X-Confirm-Token']).toBe('tok-xyz')
    expect(result).toEqual({ revoked: 3 })
  })

  test('sends no X-Confirm-Token without a token', async () => {
    const calls: CapturedCall[] = []
    globalThis.fetch = capturingFetch(calls, () => ({ status: 200, body: { revoked: 1 } }))

    await signOutEverywhereElse()

    expect('X-Confirm-Token' in calls[0].headers).toBe(false)
  })
})

describe('needsConfirmation', () => {
  test('true for a 403 with code confirmation_required', () => {
    expect(needsConfirmation(new ApiError('Confirm first', 403, 'confirmation_required'))).toBe(true)
  })

  test('false for a 403 without the code and for other errors', () => {
    expect(needsConfirmation(new ApiError('Forbidden', 403))).toBe(false)
    expect(needsConfirmation(new ApiError('Other', 403, 'other_code'))).toBe(false)
    expect(needsConfirmation(new Error('confirmation_required'))).toBe(false)
    expect(needsConfirmation(null)).toBe(false)
  })
})

describe('passkeyRemovalMessage', () => {
  test('names the last way to sign in for a 400 with that message', () => {
    const err = new ApiError('This is the last way you can sign in to your account.', 400)
    expect(passkeyRemovalMessage(err)).toBe(
      'This is the last way to sign in to your account. Add a password or another passkey first.',
    )
  })

  test('uses userFriendlyError for everything else', () => {
    const err = new ApiError('Not found', 404)
    expect(passkeyRemovalMessage(err)).not.toBe(
      'This is the last way to sign in to your account. Add a password or another passkey first.',
    )
    expect(typeof passkeyRemovalMessage(err)).toBe('string')
    expect(typeof passkeyRemovalMessage(new Error('boom'))).toBe('string')
  })
})

describe('pages pass the step-up token along to the second try', () => {
  const SRC = path.resolve(import.meta.dir, '../src')
  const read = (rel: string) => readFileSync(path.join(SRC, rel), 'utf8')

  test('settings/security.tsx removes with the token and opens the step-up on confirmation', () => {
    const src = read('pages/settings/security.tsx')
    expect(src).toContain('removePasskey(id, confirmToken)')
    expect(src).toContain('handleDelete(id, token)')
    expect(src).toContain('signOutEverywhereElse(confirmToken)')
    expect(src).toContain('handleRevokeAll(token)')
  })

  test('passkey-setup.tsx removes with the token and opens the step-up on confirmation', () => {
    const src = read('pages/passkey-setup.tsx')
    expect(src).toContain('removePasskey(id, confirmToken)')
    expect(src).toContain('handleDelete(id, token)')
  })

  test('account passkeys, security and sessions pages pass the token along', () => {
    const passkeys = read('account/pages/passkeys.tsx')
    expect(passkeys).toContain('deletePasskey(id, confirmToken)')
    expect(passkeys).toContain('handleRemove(id, t)')
    const security = read('account/pages/security.tsx')
    expect(security).toContain('deletePasskey(id, confirmToken)')
    expect(security).toContain('handleRemove(id, t)')
    const sessions = read('account/pages/sessions.tsx')
    expect(sessions).toContain('endOtherSessions(confirmToken)')
    expect(sessions).toContain('endAll(t)')
  })
})
