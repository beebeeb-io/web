/** Rows on their way out of a list: held by id, counted, left out of every list until released. */
export function createLeavingRows() {
  const counts = new Map<string, number>()
  return {
    hold(ids: readonly string[]): () => void {
      for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1)
      let released = false
      return () => {
        if (released) return
        released = true
        for (const id of ids) {
          const left = (counts.get(id) ?? 0) - 1
          if (left > 0) counts.set(id, left)
          else counts.delete(id)
        }
      }
    },
    without<T extends { id: string }>(rows: T[]): T[] {
      if (counts.size === 0) return rows
      return rows.filter((row) => !counts.has(row.id))
    },
  }
}
