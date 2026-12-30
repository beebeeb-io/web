// The head of a long text: the first lines that fit a quick look, with what was left out named.

export const MAX_LINES = 500
export const HEAD_BYTES = 2 * 1024 * 1024
export const LINE_CHARS = 20_000

export interface TextHead {
  /** All of the text read, without its last (incomplete) line when more follows. */
  read: string
  /** The first lines to show, long lines cut at LINE_CHARS. */
  text: string
  /** What was left out: lines, size, or nothing. */
  cut: 'lines' | 'size' | null
  /** True when a line was cut, so the text is not fit for colouring. */
  plain: boolean
}

export function textHead(raw: string, more: boolean): TextHead {
  let read = raw
  if (more) {
    const end = read.lastIndexOf('\n')
    if (end !== -1) read = read.slice(0, end)
  }
  const lines = read.split('\n')
  const kept = lines.slice(0, MAX_LINES)
  let plain = false
  const text = kept
    .map((line) => {
      if (line.length > LINE_CHARS) {
        plain = true
        return `${line.slice(0, LINE_CHARS)}…`
      }
      return line
    })
    .join('\n')
  const overLines = lines.length > MAX_LINES
  const cut: TextHead['cut'] = overLines ? 'lines' : more || plain ? 'size' : null
  return { read, text, cut, plain }
}
