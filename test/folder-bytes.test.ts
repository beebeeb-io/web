import { expect, test } from 'bun:test'
import { selectedBytes } from '../src/lib/folder-bytes'
import type { SyncNode } from '../src/lib/api'

function node(over: Partial<SyncNode> & { id: string }): SyncNode {
  return {
    id: over.id,
    name_encrypted: over.id,
    parent_id: null,
    is_folder: false,
    size_bytes: 0,
    mime_type: null,
    content_hash: null,
    version_number: 1,
    has_thumbnail: false,
    has_large_thumbnail: false,
    storage_pool_id: null,
    is_trashed: false,
    is_starred: false,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    ...over,
  }
}

test('a folder in a folder counts every file under it, also a file chosen beside its folder once', () => {
  const nodes = [
    node({ id: 'outer', is_folder: true }),
    node({ id: 'inner', is_folder: true, parent_id: 'outer' }),
    node({ id: 'deep', size_bytes: 300, parent_id: 'inner' }),
    node({ id: 'beside', size_bytes: 200 }),
    node({ id: 'outside', size_bytes: 500 }),
  ]
  expect(selectedBytes(['outer'], nodes)).toEqual({ bytes: 300, complete: true })
  expect(selectedBytes(['outer', 'beside'], nodes)).toEqual({ bytes: 500, complete: true })
  expect(selectedBytes(['beside', 'outer'], nodes)).toEqual({ bytes: 500, complete: true })
  expect(selectedBytes(['outer', 'deep'], nodes)).toEqual({ bytes: 300, complete: true })
})

test('a chosen folder that is not in the list leaves the size incomplete', () => {
  const nodes = [node({ id: 'f', size_bytes: 10 })]
  expect(selectedBytes(['f', 'unknown'], nodes)).toEqual({ bytes: 10, complete: false })
})

test('rows in Trash count for nothing and a circle in the rows ends', () => {
  const nodes = [
    node({ id: 'a', is_folder: true, parent_id: 'b' }),
    node({ id: 'b', is_folder: true, parent_id: 'a' }),
    node({ id: 'live', size_bytes: 40, parent_id: 'a' }),
    node({ id: 'trashed', size_bytes: 99, parent_id: 'a', is_trashed: true }),
  ]
  expect(selectedBytes(['a'], nodes)).toEqual({ bytes: 40, complete: true })
})
