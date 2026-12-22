/** A 409 on "Delete forever" that carries the lists says what was deleted and what was kept. */
import { expect, test } from 'bun:test'
import { preserveGlobals, setGlobal } from './helpers/scoped-global'
import { bulkPermanentDelete } from '../src/lib/api-files'

preserveGlobals('fetch')
const respond = (status: number, body: unknown) =>
  setGlobal('fetch', async () => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }))

test('the lists of a plain answer', async () => {
  respond(200, { deleted: ['a'], skipped_not_trashed: ['b'], missing: ['c'] })
  expect(await bulkPermanentDelete(['a', 'b', 'c'], 't')).toEqual({ deleted: ['a'], skipped_not_trashed: ['b'], missing: ['c'], kept: [] })
})

test('a kept folder comes with the rest of the lists', async () => {
  respond(409, {
    error: 'has_live_descendants', message: '1 folder was kept.',
    refused: [{ id: 'f' }], cycles: ['g'], deleted: ['a'], skipped_not_trashed: [], missing: [],
  })
  expect(await bulkPermanentDelete(['a', 'f', 'g'], 't')).toEqual({
    deleted: ['a'], skipped_not_trashed: [], missing: [], kept: ['f', 'g'], keptReason: '1 folder was kept.',
  })
})

test('a 409 without lists stays an error', async () => {
  respond(409, { error: 'protected_folder', message: 'Not allowed' })
  await expect(bulkPermanentDelete(['a'], 't')).rejects.toThrow('Not allowed')
})
