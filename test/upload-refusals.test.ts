/**
 * What an upload makes of a refusal: a folder that is gone is called that, and a
 * session the server ended with its answer is not open any more.
 * Real api + real request(); only `fetch` is replaced.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { userFriendlyError } from '../src/lib/user-friendly-error'

const { initUpload, uploadSessionIsOpen } = await import('../src/lib/api')

const ID = '0b5c3a1e-7d2f-4c6a-9e8b-1f2a3b4c5d6e'
const FOLDER = '1c6d4b2f-8e30-4d7b-8f9c-2a3b4c5d6e7f'
const meta = { file_id: ID, name_encrypted: 'n', version_metadata_encrypted: 'n', size_bytes: 4, chunk_count: 1, parent_id: FOLDER }
const GONE = 'The folder this file goes into is no longer there. Choose another folder.'
const originalFetch = globalThis.fetch
let answers: Record<string, { status: number; body: unknown }> = {}

beforeEach(() => {
  answers = {}
  globalThis.fetch = (async (url: string) => {
    const { status, body } = answers[new URL(String(url)).pathname] ?? { status: 404, body: { error: 'not found' } }
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof fetch
})
afterEach(() => {
  globalThis.fetch = originalFetch
})

const reason = () => initUpload(meta).then(() => '', userFriendlyError)

test('an upload into a deleted folder says that the folder is gone', async () => {
  expect(await reason()).toBe(GONE)
})

test('an upload into a folder in the trash says the same', async () => {
  answers[`/api/v1/files/${FOLDER}`] = { status: 200, body: { id: FOLDER, is_trashed: true } }
  expect(await reason()).toBe(GONE)
})

test('with the folder there, a server without the route is what is said', async () => {
  answers[`/api/v1/files/${FOLDER}`] = { status: 200, body: { id: FOLDER, is_trashed: false } }
  expect(await reason()).toBe('This server cannot accept a protected upload; nothing was sent.')
})

test('a session that the server ended while refusing the call is not open', async () => {
  const path = '/api/v1/uploads/us-1/heartbeat'
  answers[path] = { status: 200, body: {} }
  expect(await uploadSessionIsOpen('us-1')).toBe(true)
  answers[path] = { status: 403, body: { error: 'shared_write_unsupported', message: 'Refused.' } }
  expect(await uploadSessionIsOpen('us-1')).toBe(false)
  answers[path] = { status: 403, body: { error: 'forbidden', message: 'Refused.' } }
  expect(await uploadSessionIsOpen('us-1').then(() => null, (e: { status: number }) => e.status)).toBe(403)
})
