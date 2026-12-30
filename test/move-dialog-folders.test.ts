import { describe, expect, test } from 'bun:test'
import type { SyncNode } from '../src/lib/api'
import { foldersOf } from '../src/lib/move-dialog-folders'

function node(id: string, overrides: Partial<SyncNode> = {}): SyncNode {
  return {
    id,
    name_encrypted: `enc-${id}`,
    parent_id: null,
    is_folder: true,
    size_bytes: 0,
    mime_type: null,
    content_hash: null,
    version_number: 1,
    has_thumbnail: false,
    has_large_thumbnail: false,
    storage_pool_id: null,
    is_trashed: false,
    is_starred: false,
    created_at: '2026-10-01T00:00:00.000Z',
    updated_at: '2026-10-01T00:00:00.000Z',
    ...overrides,
  }
}

describe('foldersOf', () => {
  test('folders of the root are the untrashed root folders', () => {
    const nodes = [
      node('a'),
      node('b'),
      node('child', { parent_id: 'a' }),
      node('gone', { is_trashed: true }),
    ]
    expect(foldersOf(nodes, null).map((n) => n.id)).toEqual(['a', 'b'])
  })

  test('folders of a folder are its own untrashed folders', () => {
    const nodes = [
      node('a'),
      node('child-1', { parent_id: 'a' }),
      node('child-2', { parent_id: 'a', is_trashed: true }),
      node('other', { parent_id: 'b' }),
    ]
    expect(foldersOf(nodes, 'a').map((n) => n.id)).toEqual(['child-1'])
  })

  test('a folder in Trash is left out', () => {
    const nodes = [node('a', { is_trashed: true }), node('b')]
    expect(foldersOf(nodes, null).map((n) => n.id)).toEqual(['b'])
  })

  test('files are left out', () => {
    const nodes = [
      node('f', { is_folder: false }),
      node('a'),
      node('file-in-a', { parent_id: 'a', is_folder: false }),
    ]
    expect(foldersOf(nodes, null).map((n) => n.id)).toEqual(['a'])
    expect(foldersOf(nodes, 'a')).toEqual([])
  })
})
