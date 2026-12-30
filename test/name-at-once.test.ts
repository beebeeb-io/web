// A renamed row shows its new name at once, keeps it with the answer, and
// puts the old name back when the rename is refused. Nothing outlives a lock.
import { beforeEach, describe, expect, test } from 'bun:test'
import {
  cachedName,
  clearNameCache,
  nameCacheEpoch,
  rememberName,
  showNameAtOnce,
} from '../src/lib/name-cache'

describe('showNameAtOnce', () => {
  beforeEach(() => clearNameCache())

  test('shows the new name at once, with the rest of the row read kept', () => {
    const row = { id: 'row-1', name_encrypted: 'sealed-old' }
    rememberName(nameCacheEpoch(), 'row-1', 'sealed-old', { name: 'old.txt', mimeType: 'text/plain', takenMs: 42 })
    const shown = showNameAtOnce(row, 'new.txt')
    expect(cachedName('row-1', 'sealed-old')).toEqual({ name: 'new.txt', mimeType: 'text/plain', takenMs: 42 })
    shown.keep('sealed-new')
    expect(cachedName('row-1', 'sealed-new')).toEqual({ name: 'new.txt', mimeType: 'text/plain', takenMs: 42 })
    expect(cachedName('row-1', 'sealed-old')).toBeUndefined()
  })

  test('a row not opened before shows the new name without a mime type or date', () => {
    const row = { id: 'row-2', name_encrypted: 'sealed-old' }
    const shown = showNameAtOnce(row, 'fresh.txt')
    expect(cachedName('row-2', 'sealed-old')).toEqual({ name: 'fresh.txt', mimeType: null, takenMs: null })
    shown.keep('sealed-new')
    expect(cachedName('row-2', 'sealed-new')).toEqual({ name: 'fresh.txt', mimeType: null, takenMs: null })
  })

  test('undo puts the previous name back', () => {
    const row = { id: 'row-3', name_encrypted: 'sealed-old' }
    rememberName(nameCacheEpoch(), 'row-3', 'sealed-old', { name: 'old.txt', mimeType: 'text/plain', takenMs: null })
    const shown = showNameAtOnce(row, 'new.txt')
    expect(cachedName('row-3', 'sealed-old')?.name).toBe('new.txt')
    shown.undo()
    expect(cachedName('row-3', 'sealed-old')?.name).toBe('old.txt')
  })

  test('undo drops the entry when there was no previous one', () => {
    const row = { id: 'row-4', name_encrypted: 'sealed-old' }
    const shown = showNameAtOnce(row, 'new.txt')
    shown.undo()
    expect(cachedName('row-4', 'sealed-old')).toBeUndefined()
    expect(cachedName('row-4', 'sealed-new')).toBeUndefined()
  })

  test('after a lock, keep and undo do nothing', () => {
    const row = { id: 'row-5', name_encrypted: 'sealed-old' }
    const shown = showNameAtOnce(row, 'new.txt')
    clearNameCache()
    shown.keep('sealed-new')
    shown.undo()
    expect(cachedName('row-5', 'sealed-new')).toBeUndefined()
    expect(cachedName('row-5', 'sealed-old')).toBeUndefined()
    // An entry written after the lock stays untouched.
    rememberName(nameCacheEpoch(), 'row-5', 'sealed-new', { name: 'later.txt', mimeType: null, takenMs: null })
    shown.undo()
    expect(cachedName('row-5', 'sealed-new')?.name).toBe('later.txt')
  })
})
