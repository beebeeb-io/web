/**
 * Follow an opaque `next_cursor` until the source reports the last page (or a
 * safety cap is hit), accumulating every item in order. The cursor is a black
 * box — we only ever pass back whatever the previous page returned, never parse
 * it (task 0739 keyset pagination). `fetchPage(undefined)` fetches the first page.
 *
 * `maxTotal` is an outer bound so a pathological or hostile listing can't loop
 * unbounded or exhaust browser memory; on hitting it we stop and warn (the
 * caller decides whether a truncated set is acceptable for its use).
 */
export interface CollectPagedOptions<T> {
  /** Rows already asked for the first page: the first page is not asked again. */
  first?: { items: T[]; nextCursor: string | null }
  /** Called after each page with every row so far and whether more are coming. */
  onPage?: (all: readonly T[], more: boolean) => void
}

export async function collectPaged<T>(
  fetchPage: (cursor?: string) => Promise<{ items: T[]; nextCursor: string | null }>,
  maxTotal: number,
  label = 'collectPaged',
  opts: CollectPagedOptions<T> = {},
): Promise<T[]> {
  const all: T[] = []
  let cursor: string | undefined
  let first = opts.first
  do {
    let items: T[]
    let nextCursor: string | null
    if (first) {
      items = first.items
      nextCursor = first.nextCursor
      first = undefined
    } else {
      ({ items, nextCursor } = await fetchPage(cursor))
    }
    for (const item of items) all.push(item)
    cursor = nextCursor ?? undefined
    if (all.length >= maxTotal) {
      const capped = all.slice(0, maxTotal)
      opts.onPage?.(capped, false)
      if (cursor) {
        console.warn(`[${label}] hit ${maxTotal}-item cap — listing truncated`)
      }
      return capped
    }
    opts.onPage?.(all, Boolean(cursor))
  } while (cursor)
  return all
}
