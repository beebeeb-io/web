// Where the person left each folder, so Back and the path bar return to that row.
import { nameCacheEpoch } from '../../lib/name-cache'

/** Folder id (or 'root') to scroll position. In memory only, and gone with a lock. */
const places = new Map<string, number>()
let epoch = nameCacheEpoch()

function current(): Map<string, number> {
  if (epoch !== nameCacheEpoch()) {
    places.clear()
    epoch = nameCacheEpoch()
  }
  return places
}

export function folderPlace(folder: string): number {
  return current().get(folder) ?? 0
}

export function rememberFolderPlace(folder: string, top: number): void {
  if (top > 0) current().set(folder, top)
  else current().delete(folder)
}

/** A folder opened from the list starts at its top. */
export function forgetFolderPlace(folder: string): void {
  current().delete(folder)
}
