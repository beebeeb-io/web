// The names on the Shared page: opened a group at a time and shown as they come.
import { useEffect, useRef, useState } from 'react'
import { cachedName, nameCacheEpoch, rememberName, type ReadName } from '../../lib/name-cache'

/** A sealed name, the row it is shown in and the file it belongs to. */
export interface SealedName {
  rowId: string
  fileId: string
  sealed: string
}

export type ShareNames = Record<string, string>

const NONE: ShareNames = {}
const GROUP = 32

/**
 * Names by row id. A name this tab opened earlier is there at once; a row
 * without one yet is left out. `open` answers in the order it was asked, with
 * null for a name that can't be opened. A lock empties the names.
 */
export function useShareNames<T extends SealedName>(
  rows: readonly T[],
  unlocked: boolean,
  open: (rows: T[]) => Promise<(ReadName | null)[]>,
): ShareNames {
  const [names, setNames] = useState<ShareNames>(NONE)
  const openRef = useRef(open)
  openRef.current = open

  useEffect(() => {
    if (!unlocked) {
      setNames(NONE)
      return
    }
    let live = true
    const epoch = nameCacheEpoch()
    const known: ShareNames = {}
    const waiting: T[] = []
    for (const row of rows) {
      // Not an envelope: a name from before names were sealed.
      const name = row.sealed.startsWith('{') ? cachedName(row.fileId, row.sealed)?.name : row.sealed
      if (name) known[row.rowId] = name
      else waiting.push(row)
    }
    // A row that was already on screen keeps what it showed until it is read again.
    setNames((before) => {
      const next = { ...known }
      for (const { rowId } of waiting) if (before[rowId] !== undefined) next[rowId] = before[rowId]
      return next
    })
    void (async () => {
      for (let at = 0; at < waiting.length && live; at += GROUP) {
        const group = waiting.slice(at, at + GROUP)
        const read = await openRef.current(group).catch((): null[] => group.map(() => null))
        if (!live) return
        const opened: ShareNames = {}
        group.forEach((row, i) => {
          const name = read[i]
          if (name) rememberName(epoch, row.fileId, row.sealed, name)
          opened[row.rowId] = name?.name ?? 'Encrypted file'
        })
        setNames((before) => ({ ...before, ...opened }))
      }
    })()
    return () => { live = false }
  }, [rows, unlocked])

  return names
}
