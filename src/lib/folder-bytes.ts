// How much a selection holds, with everything in its folders, as far as this browser knows the list.
import type { SyncNode } from './api'

/** `complete` is false when a chosen folder is not in the list, so the real size can be more. */
export function selectedBytes(ids: readonly string[], nodes: readonly SyncNode[]): { bytes: number; complete: boolean } {
  const byId = new Map<string, SyncNode>()
  const children = new Map<string, SyncNode[]>()
  for (const node of nodes) {
    byId.set(node.id, node)
    if (node.parent_id === null) continue
    const list = children.get(node.parent_id)
    if (list) list.push(node)
    else children.set(node.parent_id, [node])
  }
  let bytes = 0
  let complete = true
  const seen = new Set<string>()
  const stack: string[] = []
  const visit = (node: SyncNode) => {
    if (seen.has(node.id)) return
    seen.add(node.id)
    if (node.is_trashed) return
    if (node.is_folder) stack.push(node.id)
    else bytes += node.size_bytes
  }
  for (const id of ids) {
    const node = byId.get(id)
    if (!node) { complete = false; continue }
    visit(node)
  }
  while (stack.length > 0) {
    const folderId = stack.pop() as string
    for (const child of children.get(folderId) ?? []) visit(child)
  }
  return { bytes, complete }
}
