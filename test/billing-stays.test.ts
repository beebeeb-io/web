import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { mockModuleScoped } from './helpers/scoped-module-mock'

let planCalls = 0
await mockModuleScoped('../src/lib/api', import.meta.dir, {
  getPlans: async () => {
    planCalls += 1
    if (planCalls === 1) throw new Error('down')
    return [{ id: 'pro', name: 'Pro' }] as never
  },
})

const { answerLost } = await import('../src/pages/billing/lost-answer')
const { readPlans } = await import('../src/lib/account-plans')
const { forgetKnown } = await import('../src/lib/account-known')
const { ApiError } = await import('../src/lib/api')

afterEach(() => {
  forgetKnown('plans')
})

describe('answerLost', () => {
  test('no answer and server trouble may have gone through', () => {
    expect(answerLost(new ApiError('network', 0))).toBe(true)
    expect(answerLost(new ApiError('down', 503))).toBe(true)
  })

  test('a refusal or an unrelated error went nowhere', () => {
    expect(answerLost(new ApiError('conflict', 409))).toBe(false)
    expect(answerLost(new ApiError('gone', 404))).toBe(false)
    expect(answerLost(new Error('plain'))).toBe(false)
  })
})

describe('readPlans', () => {
  test('asks once for two callers, and again after a failure', async () => {
    planCalls = 0
    forgetKnown('plans')
    await expect(readPlans()).rejects.toThrow('down')
    expect(planCalls).toBe(1)
    const [a, b] = await Promise.all([readPlans(), readPlans()])
    expect(planCalls).toBe(2)
    expect(a).toEqual(b)
    expect(a.length).toBe(1)
  })
})

describe('billing page source', () => {
  const root = resolve(import.meta.dir, '..')
  const billing = readFileSync(resolve(root, 'src/pages/billing.tsx'), 'utf8')
  const overdue = readFileSync(resolve(root, 'src/pages/billing/use-pay-overdue-flow.ts'), 'utf8')

  test('shows the refresh line when a read behind the page failed', () => {
    expect(billing).toContain('billing-refresh-failed')
    expect(billing).toContain('This page could not be refreshed. What you see may be from a moment ago.')
  })

  test('a link from a mail asks about the plan read on this visit', () => {
    expect(overdue).toMatch(/confirmIntentAction\(confirmIntentRaw, sub, \{[^}]*loadState/)
    expect(overdue).toMatch(/loading: !subRead && loadState !== 'failed'/)
    expect(overdue).toMatch(/\[confirmIntentRaw, loadState\]/)
  })
})
