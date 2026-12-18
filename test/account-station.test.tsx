// Epic account-signin, task 21: approving a Station asks for a password step-up token that names
// purpose device_approval and the lookup's request_id (server 19 answers 403 confirmation_required without).
import { expect, test } from 'bun:test'
import { bindingFields } from '../src/account/confirm'
import { STATION_SCOPES } from '../src/account/pages/review'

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
