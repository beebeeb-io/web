import { describe, expect, it } from 'bun:test'

import { applyOpToTree } from '../src/lib/sync/tree-ops'
import type { SyncNode } from '../src/lib/api'

const file = (over: Partial<SyncNode> = {}): SyncNode => ({
  id: 'f1', name_encrypted: 'sealed-1', parent_id: null, is_folder: false, size_bytes: 3, mime_type: null,
  content_hash: null, version_number: 1, has_thumbnail: false, has_large_thumbnail: false,
  storage_pool_id: null, is_trashed: false, is_starred: false, created_at: '', updated_at: '', ...over,
})

describe('a new version of a file in the sync tree', () => {
  it('takes the sealed name that belongs to the new content', () => {
    const tree = new Map([['f1', file()]])
    applyOpToTree(tree, new Set(), 'file_update', { id: 'f1', name_encrypted: 'sealed-2', size_bytes: 36, version_number: 2 })
    expect(tree.get('f1')).toMatchObject({ name_encrypted: 'sealed-2', size_bytes: 36, version_number: 2 })
  })
  it('takes the number of pieces along with the size, and keeps it when the change says nothing about it', () => {
    const tree = new Map([['f1', file({ chunk_count: 1 })]])
    applyOpToTree(tree, new Set(), 'file_update', { id: 'f1', size_bytes: 36, chunk_count: 5, version_number: 2 })
    expect(tree.get('f1')).toMatchObject({ size_bytes: 36, chunk_count: 5 })
    applyOpToTree(tree, new Set(), 'file_update', { id: 'f1', has_thumbnail: true })
    expect(tree.get('f1')?.chunk_count).toBe(5)
  })
  it('keeps the name when the change says nothing about it', () => {
    const tree = new Map([['f1', file()]])
    applyOpToTree(tree, new Set(), 'file_update', { id: 'f1', has_thumbnail: true })
    expect(tree.get('f1')).toMatchObject({ name_encrypted: 'sealed-1', has_thumbnail: true })
  })
})
