// Epic account-signin, task 21: approving a Station asks for a password step-up token that names
// purpose device_approval and the lookup's request_id (server 19 answers 403 confirmation_required without).
import { expect, test } from 'bun:test'
import { bindingFields } from '../src/account/confirm'
import { pickGrantedScopes, pollGrantedScopes } from '../src/account/api'
import { STATION_SCOPES, chosenScopes, withScopes } from '../src/account/pages/review'

test('station step-up body carries purpose and request_id', () => {
  expect(bindingFields({ purpose: 'device_approval', requestId: '5d1c0000-0000-4000-8000-000000000000' })).toEqual({
    purpose: 'device_approval',
    request_id: '5d1c0000-0000-4000-8000-000000000000',
  })
})

test('an ordinary step-up carries neither', () => {
  expect(bindingFields()).toEqual({})
})

test('every v1 Station scope has a plain label', () => {
  for (const s of ['account:device', 'app:status', 'app:alerts']) expect(STATION_SCOPES[s]?.title).toBeTruthy()
})

test('alerts off leaves status and the always-on scope only', () => {
  const asked = ['account:device', 'app:status', 'app:alerts']
  expect(chosenScopes(asked, { 'app:alerts': true })).toEqual(['account:device', 'app:status'])
  expect(chosenScopes(asked, {})).toEqual(asked)
  expect(chosenScopes(null, {})).toBeNull()
})

test('the chosen scopes ride in the approve body, the rest of core\'s request is kept', () => {
  const req = { method: 'POST', path: '/x/approve', body: { via: 'none', name: 'Box' } }
  expect(withScopes(req, ['account:device', 'app:status']).body).toEqual({ via: 'none', name: 'Box', scopes: ['account:device', 'app:status'] })
  expect(withScopes(req, null)).toBe(req)
})

test('the granted scopes come from the server row of that name, newest first', () => {
  const rows = [
    { name: 'Box', claimed_at: '2026-12-01T00:00:00Z', scopes: ['account:device', 'app:status', 'app:alerts'] },
    { name: 'Box', claimed_at: '2026-12-18T00:00:00Z', scopes: ['account:device', 'app:status'] },
    { name: 'Other', claimed_at: '2026-12-19T00:00:00Z', scopes: ['account:device'] },
  ]
  expect(pickGrantedScopes(rows, 'Box')).toEqual(['account:device', 'app:status'])
  expect(pickGrantedScopes(rows, 'Nope')).toBeNull()
  expect(pickGrantedScopes([{ name: 'Box' }], 'Box')).toBeNull()
})

test('only rows claimed after the approve started count', () => {
  const rows = [{ name: 'Box', claimed_at: '2026-12-01T00:00:00Z', scopes: ['old'] }]
  expect(pickGrantedScopes(rows, 'Box', Date.parse('2026-12-18T00:00:00Z'))).toBeNull()
  expect(pickGrantedScopes(rows, 'Box', Date.parse('2026-11-30T00:00:00Z'))).toEqual(['old'])
})

test('the scopes read retries until the box has redeemed, then stops', async () => {
  let reads = 0
  const waits: number[] = []
  let got: string[] | null = null
  await pollGrantedScopes('Box', 0, (s) => (got = s), {
    cancelled: () => false,
    read: async () => (++reads < 4 ? null : ['account:device']),
    wait: async (ms) => void waits.push(ms),
  })
  expect(reads).toBe(4)
  expect(waits).toEqual([2000, 2000, 2000])
  expect(got).toEqual(['account:device'])
})

test('the scopes read gives up after ~20 s and stops when unmounted', async () => {
  let reads = 0
  await pollGrantedScopes('Box', 0, () => {}, { cancelled: () => false, read: async () => (reads++, null), wait: async () => {} })
  expect(reads).toBe(11)
  let n = 0
  let called = false
  await pollGrantedScopes('Box', 0, () => (called = true), { cancelled: () => n++ > 0, read: async () => ['x'], wait: async () => {} })
  expect(called).toBe(false)
})
