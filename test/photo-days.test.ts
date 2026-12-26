import { describe, expect, test } from 'bun:test'
import {
  decodeDays,
  encodeDays,
  groupPhotoDays,
  nextPhotoDays,
  photoMoment,
  sealedHash,
  type PhotoDays,
} from '../src/lib/photo-days'

const A = '0b9f0d5e-6a0c-4f3e-9a53-0d1f5c7b2e11'
const B = '1b9f0d5e-6a0c-4f3e-9a53-0d1f5c7b2e12'
const C = 'fb9f0d5e-6a0c-4f3e-9a53-0d1f5c7b2e13'

const HEADER_BYTES = 8
const ENTRY_BYTES = 32

/** The clock of this machine, so that the tests hold in every time zone. */
const at = (...time: [number, number, number, number, number, number]) =>
  new Date(time[0], time[1] - 1, time[2], time[3], time[4], time[5]).getTime()

const days = (): PhotoDays => new Map([
  [A, { hash: sealedHash('{a}'), takenMs: Date.UTC(2025, 5, 15, 15, 6, 40) }],
  [B, { hash: sealedHash('{b}'), takenMs: null }],
  // Before 1970.
  [C, { hash: sealedHash('{c}'), takenMs: -86_400_000 }],
])

describe('the packed index', () => {
  test('three photos come back as they went in', () => {
    const packed = encodeDays(days())
    expect(packed.length).toBe(HEADER_BYTES + 3 * ENTRY_BYTES)
    expect(new TextDecoder().decode(packed.subarray(0, 6))).toBe('BBPDX1')
    expect([...decodeDays(packed)]).toEqual([...days()])
  })

  test('reads from the middle of a larger buffer', () => {
    const packed = encodeDays(days())
    const larger = new Uint8Array(packed.length + 7)
    larger.set(packed, 5)
    expect([...decodeDays(larger.subarray(5, 5 + packed.length))]).toEqual([...days()])
  })

  test('an empty index is only its header', () => {
    expect(encodeDays(new Map()).length).toBe(HEADER_BYTES)
    expect(decodeDays(encodeDays(new Map())).size).toBe(0)
  })

  test('an unknown header or a length that does not fit gives an empty index', () => {
    const packed = encodeDays(days())
    for (let i = 0; i < HEADER_BYTES; i++) {
      const other = packed.slice()
      other[i] ^= 1
      expect(decodeDays(other).size).toBe(0)
    }
    expect(decodeDays(packed.subarray(0, packed.length - 1)).size).toBe(0)
    expect(decodeDays(new Uint8Array(0)).size).toBe(0)
    expect(decodeDays(new Uint8Array(HEADER_BYTES - 1)).size).toBe(0)
  })

  test('a moment no clock can show is no day', () => {
    const packed = encodeDays(new Map([[A, { hash: sealedHash('{a}'), takenMs: 1 }]]))
    new DataView(packed.buffer).setBigInt64(HEADER_BYTES + 24, 2n ** 62n)
    expect(decodeDays(packed).get(A)).toEqual({ hash: sealedHash('{a}'), takenMs: null })
  })
})

test('the hash tells one sealed text from another', () => {
  expect(sealedHash('{one}')).toMatch(/^[0-9a-f]{16}$/)
  expect(sealedHash('{one}')).toBe(sealedHash('{one}'))
  expect(sealedHash('{one}')).not.toBe(sealedHash('{two}'))
  expect(sealedHash('')).toMatch(/^[0-9a-f]{16}$/)
})

test('a photo without a day stands on the day of its upload', () => {
  const uploaded = '2026-01-02T03:04:05Z'
  expect(photoMoment({ id: A, created_at: uploaded }, days())).toBe(Date.UTC(2025, 5, 15, 15, 6, 40))
  expect(photoMoment({ id: B, created_at: uploaded }, days())).toBe(Date.UTC(2026, 0, 2, 3, 4, 5))
  expect(photoMoment({ id: B, created_at: uploaded }, new Map())).toBe(Date.UTC(2026, 0, 2, 3, 4, 5))
})

describe('the index after the names were read', () => {
  const uploaded = '2026-01-02T03:04:05Z'
  const files = [A, B, C].map((id, i) => ({
    id,
    name_encrypted: ['{a}', '{b}', '{c}'][i],
    created_at: uploaded,
    uploaded_at: uploaded,
  }))
  const read = () => new Map([...days()].map(([id, { takenMs }]) => [id, { takenMs }]))

  test('is the same one when nothing changed', () => {
    const before = days()
    expect(nextPhotoDays(files, read(), before)).toBe(before)
  })

  test('starts from nothing', () => {
    expect([...nextPhotoDays(files, read(), new Map())]).toEqual([...days()])
  })

  test('a day stays when the record lost it, and a new day takes its place', () => {
    const renamed = files.map((f) => ({ ...f, name_encrypted: `${f.name_encrypted}2` }))
    const next = nextPhotoDays(renamed, new Map([
      [A, { takenMs: null }],
      [B, { takenMs: 5000 }],
      [C, { takenMs: 6000 }],
    ]), days())
    expect(next.get(A)).toEqual({ hash: sealedHash('{a}2'), takenMs: Date.UTC(2025, 5, 15, 15, 6, 40) })
    expect(next.get(B)).toEqual({ hash: sealedHash('{b}2'), takenMs: 5000 })
    expect(next.get(C)).toEqual({ hash: sealedHash('{c}2'), takenMs: 6000 })
  })

  test('holds the date an app gave, so the photo stays in its place when that date goes into the record', () => {
    const given = { ...files[0], created_at: '2019-08-01T10:00:00Z' }
    const noDay = new Map([[A, { takenMs: null }]])
    const index = nextPhotoDays([given], noDay, new Map())
    expect(index.get(A)).toEqual({ hash: sealedHash('{a}'), takenMs: Date.UTC(2019, 7, 1, 10, 0, 0) })
    expect(photoMoment({ id: A, created_at: uploaded }, index)).toBe(Date.UTC(2019, 7, 1, 10, 0, 0))
    // The moment of the upload is not one, and a day in the record comes first.
    expect(nextPhotoDays([files[0]], noDay, new Map()).get(A)?.takenMs).toBeNull()
    expect(nextPhotoDays([given], new Map([[A, { takenMs: 5000 }]]), index).get(A)?.takenMs).toBe(5000)
  })

  test('holds only photos of the list, and keeps one that could not be read now', () => {
    const before = days()
    const next = nextPhotoDays(files.slice(0, 2), new Map([[B, { takenMs: null }]]), before)
    expect([...next]).toEqual([[A, before.get(A)!], [B, before.get(B)!]])
    expect(nextPhotoDays(files, new Map(), new Map()).size).toBe(0)
  })
})

describe('the groups', () => {
  test('begin another day at midnight and another year at New Year', () => {
    const years = groupPhotoDays([
      { id: 'last-of-december', ms: at(2025, 12, 31, 23, 59, 59) },
      { id: 'new-year', ms: at(2026, 1, 1, 0, 0, 0) },
      { id: 'new-year-evening', ms: at(2026, 1, 1, 23, 59, 59) },
      { id: 'november', ms: at(2025, 11, 30, 12, 0, 0) },
      { id: 'second', ms: at(2026, 1, 2, 0, 0, 0) },
    ])
    expect(years).toEqual([
      {
        year: 2026,
        months: [{
          month: 1,
          days: [
            { startMs: at(2026, 1, 2, 0, 0, 0), ids: ['second'] },
            { startMs: at(2026, 1, 1, 0, 0, 0), ids: ['new-year-evening', 'new-year'] },
          ],
        }],
      },
      {
        year: 2025,
        months: [
          { month: 12, days: [{ startMs: at(2025, 12, 31, 0, 0, 0), ids: ['last-of-december'] }] },
          { month: 11, days: [{ startMs: at(2025, 11, 30, 0, 0, 0), ids: ['november'] }] },
        ],
      },
    ])
  })

  test('put the same moment in the order of the ids, however the rows came', () => {
    const ms = at(2025, 6, 15, 15, 6, 40)
    const rows = ['c', 'a', 'b'].map((id) => ({ id, ms }))
    expect(groupPhotoDays(rows)[0].months[0].days[0].ids).toEqual(['a', 'b', 'c'])
    expect(rows.map((r) => r.id)).toEqual(['c', 'a', 'b'])
  })

  test('are none without photos', () => {
    expect(groupPhotoDays([])).toEqual([])
  })
})
