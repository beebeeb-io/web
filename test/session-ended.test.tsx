/** A session that ran out, and the start when the server has not answered. */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { mockModuleScoped } from './helpers/scoped-module-mock'

let problem: 'offline' | 'server' | null = 'offline'
let retried = 0

await mockModuleScoped('../src/lib/auth-context.tsx', import.meta.dir, (real: Record<string, unknown>) => ({
  ...real,
  useAuth: (): unknown => ({
    user: null,
    loading: true,
    startProblem: problem,
    retryStart: () => {
      retried++
    },
    endSession: () => {},
    login: async () => ({}),
    refreshUser: async () => {},
    verify2fa: async () => ({}),
    logout: async () => {},
  }),
}))

const { SignedOutInactiveNotice } = await import('../src/components/account-inactive')
const { StartUnreachable } = await import('../src/components/start-unreachable')
const { clearSignedOutInactive, markSignedOut, SESSION_ENDED_NOTICE } = await import('../src/lib/account-inactive')

beforeEach(() => {
  clearSignedOutInactive()
  problem = 'offline'
  retried = 0
})
afterEach(clearSignedOutInactive)

describe('the session-ended notice', () => {
  test('shows the sentence with its own data-testid', () => {
    markSignedOut('session_ended')
    const html = renderToStaticMarkup(<SignedOutInactiveNotice />)
    expect(html).toContain('data-testid="session-ended-notice"')
    expect(html).toContain(SESSION_ENDED_NOTICE)
  })

  test('keeps the other two notices as they were', () => {
    markSignedOut('inactive')
    expect(renderToStaticMarkup(<SignedOutInactiveNotice />)).toContain('data-testid="account-inactive-notice"')
    markSignedOut('device_revoked')
    expect(renderToStaticMarkup(<SignedOutInactiveNotice />)).toContain('data-testid="device-revoked-notice"')
  })
})

describe('StartUnreachable', () => {
  test('offline: the frame, the line and Try again', () => {
    problem = 'offline'
    const html = renderToStaticMarkup(<StartUnreachable />)
    expect(html).toContain("Can&#x27;t reach Beebeeb")
    expect(html).toContain('data-testid="start-unreachable"')
    expect(html).toContain('Check your internet connection.')
    expect(html).toContain('Try again')
  })

  test('server: its own line, nothing changed on this browser', () => {
    problem = 'server'
    const html = renderToStaticMarkup(<StartUnreachable />)
    expect(html).toContain('Beebeeb is having trouble at the moment.')
    expect(html).toContain('Nothing on this browser has changed.')
    expect(html).toContain('Try again')
  })
})

describe('ending a session keeps the locked box', () => {
  const auth = readFileSync(path.resolve(import.meta.dir, '../src/lib/auth-context.tsx'), 'utf8')
  const end = auth.slice(auth.indexOf('const endSession = useCallback'), auth.indexOf('const value = useMemo'))

  test('endSession drops the legacy bearer only, never clears this browser', () => {
    expect(end).toContain('clearLegacyBearer()')
    expect(end).not.toContain('clearThisBrowser')
    expect(end).toContain("support ? 'support_ended' : 'session_ended'")
  })

  test('the expiry dialog never sends anyone to the sign-in page outside Sign out now', () => {
    const src = readFileSync(path.resolve(import.meta.dir, '../src/components/session-timeout-warning.tsx'), 'utf8')
    const from = src.indexOf('const handleLogout =')
    expect(from).toBeGreaterThan(-1)
    const to = src.indexOf('const minutes', from)
    expect(to).toBeGreaterThan(from)
    const logoutBlock = src.slice(from, to)
    const rest = src.slice(0, from) + src.slice(to)
    expect(logoutBlock).toContain("navigate('/login'")
    expect(rest).not.toContain("navigate('/login'")
  })
})
