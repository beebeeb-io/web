import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import type { RefObject } from 'react'
import { WindowedRows } from '../src/components/windowed-rows'

const rows = Array.from({ length: 1000 }, (_, i) => ({ id: `row-${i}`, name: `File ${i}` }))

describe('WindowedRows', () => {
  test('the spacer has the height of all rows and only the first ones are drawn', () => {
    const scrollRef: RefObject<HTMLElement | null> = { current: null }
    const out = renderToStaticMarkup(
      <WindowedRows rows={rows} keyOf={(row) => row.id} scrollRef={scrollRef} estimate={40}>
        {(row, index, last) => (
          <div data-row={index} data-last={last ? '1' : '0'}>{row.name}</div>
        )}
      </WindowedRows>,
    )
    expect(out).toContain('height:40000px')
    expect(out).toContain('data-index="0"')
    expect(out).toContain('File 0')
    expect(out).toContain('File 10')
    expect(out).not.toContain('File 999')
  })
})
