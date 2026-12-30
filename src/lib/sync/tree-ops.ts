// The op → tree reducer. Kept free of client state so every caller (live
// stream, catch-up, optimistic submit, snapshot re-apply) shares one schema.

import type { SyncNode } from '../api'
import { payloadToNode, type FileDatesPayload } from './protocol'

/**
 * Mutate the in-memory tree based on op type + payload.
 *
 * `knownAbsent` tracks ids a completed snapshot confirmed absent; a create of
 * that id makes a later missing-node op resync again.
 */
export function applyOpToTree(
  tree: Map<string, SyncNode>,
  knownAbsent: Set<string>,
  opType: string,
  payload: Record<string, unknown>,
  at?: string,
): 'applied' | 'missing-node' {
  const when = () => at || new Date().toISOString()
  switch (opType) {
    case 'file_create':
    case 'folder_create': {
      const node = payloadToNode(payload, opType === 'folder_create', at)
      if (node) {
        tree.set(node.id, node)
        // The id exists now — a later missing-node op must resync again.
        knownAbsent.delete(node.id)
      }
      return 'applied'
    }
    case 'file_update': {
      const id = payload.id as string | undefined
      if (!id) return 'applied'
      const existing = tree.get(id)
      if (!existing) return 'missing-node'
      tree.set(id, {
        ...existing,
        // A new version seals the name again, bound to its own content: with the
        // older one the new content does not open.
        name_encrypted: (payload.name_encrypted as string | undefined) || existing.name_encrypted,
        size_bytes: (payload.size_bytes as number | undefined) ?? existing.size_bytes,
        // Belongs to the size: a download asks for that many pieces.
        chunk_count: (payload.chunk_count as number | undefined) ?? existing.chunk_count,
        version_number: ('version_number' in payload
          ? payload.version_number
          : existing.version_number) as number,
        content_hash:
          (payload.content_hash as string | undefined) ?? existing.content_hash,
        has_thumbnail:
          (payload.has_thumbnail as boolean | undefined) ?? existing.has_thumbnail,
        has_large_thumbnail:
          (payload.has_large_thumbnail as boolean | undefined) ?? existing.has_large_thumbnail,
        // A new version can land in another pool (task 1919: the person
        // picked another country); the drive shows that pool's country.
        storage_pool_id:
          'storage_pool_id' in payload
            ? ((payload.storage_pool_id as string | null | undefined) ?? null)
            : existing.storage_pool_id,
        updated_at: when(),
      })
      return 'applied'
    }
    case 'file_move':
    case 'folder_move': {
      const id = payload.id as string | undefined
      if (!id) return 'applied'
      const existing = tree.get(id)
      if (!existing) return 'missing-node'
      tree.set(id, {
        ...existing,
        parent_id: (payload.new_parent_id as string | null | undefined) ?? null,
        updated_at: when(),
      })
      return 'applied'
    }
    case 'file_rename':
    case 'folder_rename': {
      const id = payload.id as string | undefined
      if (!id) return 'applied'
      const existing = tree.get(id)
      if (!existing) return 'missing-node'
      tree.set(id, {
        ...existing,
        name_encrypted:
          (payload.new_name_encrypted as string | undefined) ?? existing.name_encrypted,
        updated_at: when(),
      })
      return 'applied'
    }
    case 'file_dates': {
      // The sealed name holds the day a photo was taken; `created_at` is the upload. Nobody changed the file, so
      // `updated_at` stays. A row in Trash has no node here and needs none: no resync for it.
      const { id, name_encrypted, created_at } = payload as Partial<FileDatesPayload>
      const existing = id ? tree.get(id) : undefined
      if (id && existing) {
        tree.set(id, {
          ...existing,
          name_encrypted: name_encrypted || existing.name_encrypted,
          created_at: created_at || existing.created_at,
        })
      }
      return 'applied'
    }
    case 'file_trash': {
      const id = payload.id as string | undefined
      if (!id) return 'applied'
      const existing = tree.get(id)
      // A row in Trash needs no node in the tree.
      if (!existing) return 'applied'
      tree.set(id, { ...existing, is_trashed: true })
      return 'applied'
    }
    case 'file_restore': {
      const id = payload.id as string | undefined
      if (!id) return 'applied'
      const existing = tree.get(id)
      if (!existing) return 'missing-node'
      tree.set(id, { ...existing, is_trashed: false })
      return 'applied'
    }
    case 'file_delete': {
      const id = payload.id as string | undefined
      if (id) tree.delete(id)
      return 'applied'
    }
    case 'folder_system_role': {
      // LD-0113: the server set or cleared a folder's system role (the Backups
      // root). `system_role: null` clears it.
      const id = payload.id as string | undefined
      if (!id) return 'applied'
      const existing = tree.get(id)
      if (!existing) return 'missing-node'
      tree.set(id, { ...existing, system_role: (payload.system_role as string | null | undefined) ?? null })
      return 'applied'
    }
        case 'share_create':
    case 'share_revoke':
      // Notification-only — UI listens for these to refresh share state.
      return 'applied'
    default:
      // Unknown op type — keep going. Future protocol versions may add
      // new types and we don't want to crash on them.
      return 'applied'
  }
}
