import { expect, test } from 'bun:test'
import { sortFiles } from '../src/components/file-list-sort'
import type { DriveFile } from '../src/lib/api'

function file(over: Partial<DriveFile> & { id: string }): DriveFile {
  return {
    id: over.id,
    name_encrypted: over.id,
    parent_id: null,
    mime_type: null,
    size_bytes: 0,
    chunk_count: 1,
    is_folder: false,
    is_trashed: false,
    is_starred: false,
    has_thumbnail: false,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    ...over,
  } as DriveFile
}

const nameOf = (names: Record<string, string>) => (f: DriveFile) => names[f.id] ?? ''

test('an empty name stands last in both name orders', () => {
  const rows = [file({ id: 'b' }), file({ id: 'empty' }), file({ id: 'a' })]
  const names = { a: 'a.txt', b: 'b.txt' }
  expect(sortFiles(rows, 'name-asc', nameOf(names)).map((f) => f.id)).toEqual(['a', 'b', 'empty'])
  expect(sortFiles(rows, 'name-desc', nameOf(names)).map((f) => f.id)).toEqual(['b', 'a', 'empty'])
})

test('two empty names keep the order they came in', () => {
  const rows = [file({ id: 'e1' }), file({ id: 'e2' }), file({ id: 'a' })]
  const names = { a: 'a.txt' }
  expect(sortFiles(rows, 'name-asc', nameOf(names)).map((f) => f.id)).toEqual(['a', 'e1', 'e2'])
  expect(sortFiles(rows, 'name-desc', nameOf(names)).map((f) => f.id)).toEqual(['a', 'e1', 'e2'])
})

test('starred-first puts an empty name last in its group and behind the folders', () => {
  const rows = [
    file({ id: 'plain-empty' }),
    file({ id: 'plain-file' }),
    file({ id: 'folder', is_folder: true }),
    file({ id: 'star-a', is_starred: true }),
    file({ id: 'star-empty', is_starred: true }),
    file({ id: 'star-folder', is_folder: true, is_starred: true }),
  ]
  const names = { 'plain-file': 'm.txt', folder: 'Zeta', 'star-a': 'a.txt', 'star-folder': 'A folder' }
  expect(sortFiles(rows, 'starred-first', nameOf(names)).map((f) => f.id)).toEqual([
    'star-folder', 'star-a', 'star-empty', 'folder', 'plain-file', 'plain-empty',
  ])
})

test('type-asc reads an unnamed row by its MIME type and keeps empty names last in a group', () => {
  const rows = [
    file({ id: 'other', mime_type: 'application/octet-stream' }),
    file({ id: 'doc', mime_type: 'text/plain' }),
    file({ id: 'pic', mime_type: 'image/png' }),
    file({ id: 'named', mime_type: 'image/png' }),
  ]
  const names = { named: 'b.png' }
  expect(sortFiles(rows, 'type-asc', nameOf(names)).map((f) => f.id)).toEqual(['named', 'pic', 'doc', 'other'])
})
