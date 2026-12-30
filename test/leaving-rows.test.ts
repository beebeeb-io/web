import { describe, expect, test } from 'bun:test'
import { createLeavingRows } from '../src/pages/drive/leaving-rows'

describe('leaving rows', () => {
  test('a held row is left out of every list, and comes back when the count is back to zero', () => {
    const leaving = createLeavingRows()
    const rows = [{ id: 'a' }, { id: 'b' }]
    expect(leaving.without(rows)).toBe(rows)

    const releaseOnce = leaving.hold(['a'])
    expect(leaving.without(rows)).toEqual([{ id: 'b' }])

    const releaseTwice = leaving.hold(['a'])
    releaseOnce()
    expect(leaving.without(rows)).toEqual([{ id: 'b' }])
    releaseOnce()
    expect(leaving.without(rows)).toEqual([{ id: 'b' }])
    releaseTwice()
    expect(leaving.without(rows)).toBe(rows)
  })

  test('held twice, released once, still out', () => {
    const leaving = createLeavingRows()
    const releaseOne = leaving.hold(['a'])
    const releaseTwo = leaving.hold(['a'])
    releaseOne()
    expect(leaving.without([{ id: 'a' }])).toEqual([])
    releaseTwo()
    expect(leaving.without([{ id: 'a' }])).toEqual([{ id: 'a' }])
  })
})
