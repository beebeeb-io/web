/**
 * Fields have 16px text on a touch screen, so Safari on a phone does not zoom
 * the page in when one is tapped. Zooming by hand stays possible.
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const read = (path: string) => readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), 'utf8')

describe('field size on a touch screen', () => {
  test('input, textarea and select get 16px', () => {
    const rule = read('src/index.css').match(/@media \(pointer: coarse\) \{\s*([^{}]+)\{([^{}]*)\}\s*\}/)
    expect(rule).not.toBeNull()
    const [, selectors, body] = rule!
    expect(selectors).toMatch(/^input\b/m)
    expect(selectors).toMatch(/^\s*textarea,$/m)
    expect(selectors).toMatch(/^\s*select\s*$/m)
    expect(body).toContain('font-size: 16px;')
  })

  for (const page of ['index.html', 'account.html']) {
    test(`${page} lets people zoom`, () => {
      const html = read(page)
      expect(html).toContain('name="viewport"')
      expect(html).not.toContain('maximum-scale')
      expect(html).not.toContain('user-scalable')
    })
  }
})
