/**
 * The names this tab has already opened, by row id. In memory only: nothing
 * here is ever stored, and a lock empties it.
 *
 * An entry holds for one sealed text. A rename seals a new text, so the old
 * name is not found any more. The epoch counts the locks: work that began
 * before a lock and ends after it cannot put a name back.
 */
export interface ReadName {
  name: string
  mimeType: string | null
  /** When a photo or video was taken, in milliseconds since 1970 (UTC), from the same record; null without one. */
  takenMs: number | null
}

const names = new Map<string, { sealed: string; read: ReadName }>()
let epoch = 0

/** The name of a row, only while its sealed text is the same. */
export function cachedName(id: string, sealed: string): ReadName | undefined {
  const entry = names.get(id)
  return entry && entry.sealed === sealed ? entry.read : undefined
}

/** Take this before the first await, and hand it to `rememberName`. */
export function nameCacheEpoch(): number {
  return epoch
}

/** Does nothing when the vault was locked since `startedIn` was taken. */
export function rememberName(startedIn: number, id: string, sealed: string, read: ReadName): void {
  if (startedIn !== epoch) return
  names.set(id, { sealed, read })
}

/** Drops a row's entry, in memory only. */
export function forgetName(id: string): void {
  names.delete(id)
}

/**
 * Shows a new name for a row at once, before the server has answered. `keep`
 * remembers the same read under the sealed text the server returned; `undo`
 * puts the previous entry back, or drops it when there was none. After a lock
 * both do nothing.
 */
export function showNameAtOnce(
  row: { id: string; name_encrypted: string },
  name: string,
): { keep(sealed: string): void; undo(): void } {
  const startedIn = nameCacheEpoch()
  const previous = names.get(row.id)
  const read: ReadName = { name, mimeType: previous?.read.mimeType ?? null, takenMs: previous?.read.takenMs ?? null }
  rememberName(startedIn, row.id, row.name_encrypted, read)
  return {
    keep(sealed: string): void {
      rememberName(startedIn, row.id, sealed, read)
    },
    undo(): void {
      if (startedIn !== epoch) return
      if (previous) names.set(row.id, previous)
      else forgetName(row.id)
    },
  }
}

/** Empties the cache and begins a new epoch. */
export function clearNameCache(): void {
  names.clear()
  epoch += 1
}
