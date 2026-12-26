/** What the server's answer about an upload session means for the upload that asks. */
import { expect, test } from 'bun:test'
import { preserveGlobals, setGlobal } from './helpers/scoped-global'
import { uploadSessionIsOpen } from '../src/lib/api-files'

preserveGlobals('fetch')
const respond = (status: number, body: unknown) =>
  setGlobal('fetch', async () => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }))

test('an answer without an error: open', async () => {
  respond(200, {})
  expect(await uploadSessionIsOpen('s')).toBe(true)
})

test('gone, finished, or ended by this call in a folder of somebody else: not open', async () => {
  respond(404, { error: 'not_found', message: 'Not found' })
  expect(await uploadSessionIsOpen('s')).toBe(false)
  respond(409, { error: 'conflict', message: 'Finished' })
  expect(await uploadSessionIsOpen('s')).toBe(false)
  respond(403, { error: 'shared_write_unsupported', message: 'Refused' })
  expect(await uploadSessionIsOpen('s')).toBe(false)
})

test('any other refusal is no answer', async () => {
  respond(403, { error: 'forbidden', message: 'Not allowed' })
  await expect(uploadSessionIsOpen('s')).rejects.toThrow()
})
