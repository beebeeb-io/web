/** An action on several items says which ones worked and which did not. */
import { beforeEach, describe, expect, test } from 'bun:test'
import { mockModuleScoped } from './helpers/scoped-module-mock'

let answer: (ids: string[]) => { trashed: string[]; already_trashed: string[]; missing: string[] }
const requests: string[][] = []
await mockModuleScoped('../src/lib/api', import.meta.dir, {
  bulkTrashFiles: async (ids: string[]) => {
    requests.push(ids)
    return answer(ids)
  },
})

const { listNames, runEach } = await import('../src/lib/bulk-outcome')
const { bulkToast, moveToast, trashToast } = await import('../src/lib/bulk-toast')
const { trashItems, TRASH_BATCH } = await import('../src/lib/bulk-trash')

const nameOf = (id: string) => `${id}.txt`

beforeEach(() => {
  requests.length = 0
  answer = (ids) => ({ trashed: ids, already_trashed: [], missing: [] })
})

test('runEach goes on after a failure and keeps the order', async () => {
  const ran: number[] = []
  const outcome = await runEach([1, 2, 3, 4], async (n) => {
    ran.push(n)
    if (n === 2) throw new Error('no')
  }, 1)
  expect(ran).toEqual([1, 2, 3, 4])
  expect(outcome.done).toEqual([1, 3, 4])
  expect(outcome.failed.map((f) => f.item)).toEqual([2])
})

test('names are listed up to three; unreadable names are counted', () => {
  expect(listNames(['a', 'b'])).toBe('a, b')
  expect(listNames(['a', 'b', 'c', 'd', null])).toBe('a, b, c and 2 more')
  expect(listNames([undefined, 'Encrypted file'])).toBe('2 items')
})

describe('the message', () => {
  const copy = { icon: 'folder' as const, all: { title: 'Files moved' }, none: 'Move failed', did: 'moved', nameOf }

  test('all, some and none', () => {
    expect(bulkToast({ done: ['a'], failed: [] }, copy)).toEqual({ icon: 'folder', title: 'Files moved' })
    expect(bulkToast({ done: ['a', 'b', 'c'], failed: [{ item: 'd', reason: 'Not found.' }, { item: 'e', reason: 'Not found.' }] }, copy))
      .toMatchObject({ title: '3 of 5 moved', description: 'Not moved: d.txt, e.txt. Not found.', danger: true })
    expect(bulkToast({ done: [], failed: [{ item: 'a', reason: 'Not found.' }] }, copy))
      .toMatchObject({ title: 'Move failed', description: 'Not found.', danger: true })
  })

  test('what is still going on counts in the total', () => {
    const failed = [{ item: 'c', reason: 'Not found.' }]
    expect(bulkToast({ done: ['a', 'b'], failed }, { ...copy, total: 5 })).toMatchObject({ title: '2 of 5 moved' })
    expect(bulkToast({ done: [], failed }, { ...copy, total: 2, note: 'Rest.' }))
      .toMatchObject({ title: '0 of 2 moved', description: 'Not moved: c.txt. Not found. Rest.' })
  })

  test('a move whose keys were not published is never a plain success', () => {
    const toast = moveToast({ done: ['a', 'b'], failed: [], unpublished: true }, { all: { title: 'Files moved' }, nameOf })
    expect(toast).toMatchObject({ title: 'Files moved', danger: true })
    expect(toast.description).toContain("isn't readable in the shared folder yet")
  })
})

test('a move that others cannot open yet says so, also next to a failure', () => {
  const copy = { all: { title: 'Moved to Trip', description: 'a.txt' }, nameOf }
  const moved = moveToast({ done: ['a'], failed: [], unpublished: false, notOpenable: 'not_published' }, copy)
  expect(moved).toMatchObject({ icon: 'lock', title: 'Moved to Trip' })
  expect(moved.description).toContain("can't open what you added yet")
  const some = moveToast({ done: ['a'], failed: [{ item: 'd', reason: 'Not found.' }], unpublished: false, notOpenable: 'not_published' }, copy)
  expect(some).toMatchObject({ title: '1 of 2 moved', danger: true })
  expect(some.description).toContain("can't open what you added yet")
})

describe('trashItems', () => {
  test("what the server calls missing is not done; an item already in the trash is", async () => {
    answer = () => ({ trashed: ['a'], already_trashed: ['b'], missing: ['c'] })
    const outcome = await trashItems(['a', 'b', 'c'])
    expect(outcome.done).toEqual(['a', 'b'])
    expect(outcome.moved).toEqual(['a'])
    expect(trashToast(outcome, nameOf)).toMatchObject({ title: '2 of 3 moved to Trash', danger: true })
  })

  test('a refused first request throws; a later one fails only what was left', async () => {
    answer = () => { throw new Error('refused') }
    await expect(trashItems(['a'])).rejects.toThrow('refused')

    requests.length = 0
    answer = (ids) => {
      if (requests.length === 2) throw new Error('refused')
      return { trashed: ids, already_trashed: [], missing: [] }
    }
    const ids = Array.from({ length: TRASH_BATCH + 2 }, (_, i) => `f${i}`)
    const outcome = await trashItems(ids)
    expect(outcome.done).toHaveLength(TRASH_BATCH)
    expect(outcome.failed.map((f) => f.item)).toEqual(ids.slice(TRASH_BATCH))
  })
})
