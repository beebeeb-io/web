// The in-memory tree: every node by id, with an index from a folder to what is
// in it, so listing one folder never walks the whole account.

import type { SyncNode } from '../api'

/**
 * A `Map` of nodes that also knows the children of each folder. Every write
 * goes through `set`, `delete` or `clear`, which keep the index right; a node
 * is replaced, never changed in place.
 *
 * Takes no entries: `Map`'s constructor would call `set` before the index
 * exists.
 */
export class NodeTree extends Map<string, SyncNode> {
  /** Parent id (null for the root) to the ids of its children. */
  private readonly childIds = new Map<string | null, Set<string>>()

  constructor() {
    super()
  }

  override set(id: string, node: SyncNode): this {
    const parentId = node.parent_id ?? null
    const previous = this.get(id)
    if (previous && (previous.parent_id ?? null) !== parentId) this.unlink(id, previous)
    let siblings = this.childIds.get(parentId)
    if (!siblings) {
      siblings = new Set()
      this.childIds.set(parentId, siblings)
    }
    siblings.add(id)
    return super.set(id, node)
  }

  override delete(id: string): boolean {
    const previous = this.get(id)
    if (previous) this.unlink(id, previous)
    return super.delete(id)
  }

  override clear(): void {
    this.childIds.clear()
    super.clear()
  }

  /** The nodes directly in a folder; `null` is the root. */
  childrenOf(parentId: string | null): SyncNode[] {
    const out: SyncNode[] = []
    for (const id of this.childIds.get(parentId) ?? []) {
      const node = this.get(id)
      if (node) out.push(node)
    }
    return out
  }

  private unlink(id: string, node: SyncNode): void {
    const parentId = node.parent_id ?? null
    const siblings = this.childIds.get(parentId)
    if (!siblings) return
    siblings.delete(id)
    if (siblings.size === 0) this.childIds.delete(parentId)
  }
}
