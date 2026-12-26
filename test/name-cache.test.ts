import { beforeEach, describe, expect, test } from 'bun:test'
import { cachedName, clearNameCache, nameCacheEpoch, rememberName } from '../src/lib/name-cache'

const read = { name: 'Trip.pdf', mimeType: 'application/pdf', takenMs: null }

describe('name cache', () => {
  beforeEach(() => clearNameCache())

  test('gives the name while the sealed text is the same', () => {
    rememberName(nameCacheEpoch(), 'a', '{one}', read)
    expect(cachedName('a', '{one}')).toEqual(read)
    expect(cachedName('a', '{two}')).toBeUndefined()
    expect(cachedName('b', '{one}')).toBeUndefined()
  })

  test('gives the day a photo was taken back with its name', () => {
    rememberName(nameCacheEpoch(), 'a', '{one}', { name: 'Beach.jpg', mimeType: 'image/jpeg', takenMs: 1_750_000_000_000 })
    expect(cachedName('a', '{one}')).toEqual({ name: 'Beach.jpg', mimeType: 'image/jpeg', takenMs: 1_750_000_000_000 })
  })

  test('a new sealed text takes the place of the old one', () => {
    rememberName(nameCacheEpoch(), 'a', '{one}', read)
    rememberName(nameCacheEpoch(), 'a', '{two}', { name: 'Tour.pdf', mimeType: null, takenMs: null })
    expect(cachedName('a', '{two}')?.name).toBe('Tour.pdf')
    expect(cachedName('a', '{one}')).toBeUndefined()
  })

  test('is empty after a clear, and work from before it leaves nothing behind', () => {
    const before = nameCacheEpoch()
    rememberName(before, 'a', '{one}', read)
    clearNameCache()
    expect(cachedName('a', '{one}')).toBeUndefined()

    rememberName(before, 'a', '{one}', read)
    expect(cachedName('a', '{one}')).toBeUndefined()

    rememberName(nameCacheEpoch(), 'a', '{one}', read)
    expect(cachedName('a', '{one}')).toEqual(read)
  })
})
