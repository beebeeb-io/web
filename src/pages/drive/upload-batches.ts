// Many files chosen together: one card, and one message when they are all over.
import type { UploadItem } from '../../components/upload-progress'

/** Which uploads were started together, so that they end in one message. */
export class UploadBatches {
  private readonly of = new Map<string, { left: Set<string>; arrived: string[] }>()
  begin(ids: string[]): void {
    const batch = { left: new Set(ids), arrived: [] as string[] }
    for (const id of ids) this.of.set(id, batch)
  }
  /** One upload is over: `name` when it arrived, else null. Gives the names that arrived once the last one is over. */
  settle(id: string, name: string | null): string[] | null {
    const batch = this.of.get(id)
    if (!batch) return null
    this.of.delete(id)
    batch.left.delete(id)
    if (name !== null) batch.arrived.push(name)
    return batch.left.size === 0 ? batch.arrived : null
  }
}

/**
 * One upload leaves the list. Without a group (or once its group is over) it
 * is simply gone; in a group a file that arrived stays as Done until every
 * one of the group is over, and then they all leave together. A cancelled
 * one leaves by itself, and takes any Done ones with it when it was the last.
 */
export function settleUpload(items: UploadItem[], id: string, how: 'arrived' | 'gone'): UploadItem[] {
  const item = items.find((u) => u.id === id)
  if (!item) return items
  if (!item.group) return items.filter((u) => u.id !== id)

  const groupId = item.group.id
  const changed = how === 'arrived'
    ? items.map((u) => (u.id === id ? { ...u, stage: 'Done' as const, progress: 100, bytesUploaded: u.size, waiting: false } : u))
    : items.filter((u) => u.id !== id)
  const sameGroup = changed.filter((u) => u.group?.id === groupId)
  if (sameGroup.length > 0 && sameGroup.every((u) => u.stage === 'Done')) {
    return changed.filter((u) => u.group?.id !== groupId)
  }
  return changed
}
