// The folders a move dialog may show for one folder: folders of that parent, not in Trash.
import type { SyncNode } from './api'

/** The folders of one parent that are not in Trash. */
export function foldersOf(nodes: readonly SyncNode[], parentId: string | null): SyncNode[] {
  return nodes.filter(
    (node) => node.is_folder && !node.is_trashed && (node.parent_id ?? null) === parentId,
  )
}
