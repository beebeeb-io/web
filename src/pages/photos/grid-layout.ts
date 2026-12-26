// Where everything stands in the Photos grid, by arithmetic: only what is near the screen is in the page, and the rest
// keeps its height. In CSS pixels, from the top of the list.

export interface GridSizes {
  /** Cells next to each other. */
  columns: number
  /** The side of a cell. */
  cell: number
  /** Between two cells. */
  gap: number
  /** The heading of a day, with the space under it. */
  head: number
  /** The space under a day. */
  after: number
}

export interface GridLayout {
  sizes: GridSizes
  /** How many photos each day has; never 0. */
  counts: number[]
  /** Where each day begins, and as the last one where the list ends. */
  tops: number[]
}

const rowsOf = ({ sizes, counts }: GridLayout, day: number) => Math.ceil(counts[day] / sizes.columns)

export function layoutDays(counts: number[], sizes: GridSizes): GridLayout {
  const { columns, cell, gap, head, after } = sizes
  const tops = [0]
  let top = 0
  for (const count of counts) {
    top += head + Math.ceil(count / columns) * (cell + gap) - gap + after
    tops.push(top)
  }
  return { sizes, counts, tops }
}

/** The day at this height; above the list the first one, under it the last one. */
export function dayAt({ counts, tops }: GridLayout, y: number): number {
  let low = 0
  let high = counts.length - 1
  while (low < high) {
    const middle = (low + high + 1) >> 1
    if (tops[middle] <= y) low = middle
    else high = middle - 1
  }
  return low
}

/** The rows of a day between two heights: the first one, and the one after the last. */
export function rowsBetween(layout: GridLayout, day: number, from: number, to: number): { first: number; end: number } {
  const { sizes, tops } = layout
  const rows = rowsOf(layout, day)
  const step = sizes.cell + sizes.gap
  const start = tops[day] + sizes.head
  const inDay = (row: number) => Math.min(rows, Math.max(0, row))
  return { first: inDay(Math.floor((from - start) / step)), end: inDay(Math.ceil((to - start) / step)) }
}

/** Where the row of a photo begins. */
export function topOfPhoto({ sizes, tops }: GridLayout, day: number, index: number): number {
  return tops[day] + sizes.head + Math.floor(index / sizes.columns) * (sizes.cell + sizes.gap)
}

/** The first photo that is on the screen when its upper edge is at `y`. */
export function photoAt(layout: GridLayout, y: number): { day: number; index: number } {
  const { sizes, counts, tops } = layout
  const day = dayAt(layout, y)
  // The first row that ends under the edge; past the last row it is the next day's.
  const row = Math.max(0, Math.floor((y - tops[day] - sizes.head - sizes.cell) / (sizes.cell + sizes.gap)) + 1)
  if (row < rowsOf(layout, day)) return { day, index: row * sizes.columns }
  if (day + 1 < counts.length) return { day: day + 1, index: 0 }
  return { day, index: counts[day] - 1 }
}
