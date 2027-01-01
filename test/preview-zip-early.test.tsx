// A ZIP waits for its name: until the decrypted name is here the load shows
// the waiting state and chooses no way, so it never lands on the download
// card. When the name comes the load starts afresh and shows the list.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { shouldWaitForName } from '../src/components/preview/file-preview'
import { hasPreview } from '../src/components/preview/file-kinds'

describe('a ZIP waits for its name', () => {
  test('a file whose name is not here waits, unless it is a request row or the wait is over', () => {
    expect(shouldWaitForName({ nameIsKnown: false, isRequestRow: false, waitOver: false })).toBe(true)
    expect(shouldWaitForName({ nameIsKnown: true, isRequestRow: false, waitOver: false })).toBe(false)
    expect(shouldWaitForName({ nameIsKnown: false, isRequestRow: true, waitOver: false })).toBe(false)
    expect(shouldWaitForName({ nameIsKnown: false, isRequestRow: false, waitOver: true })).toBe(false)
  })

  test('an unnamed row is not told apart from a ZIP: a named ZIP has a preview', () => {
    expect(hasPreview(null, 'data_0001.zip')).toBe(true)
    expect(hasPreview(null, 'a1b2c3')).toBe(false)
  })

  test('the load effect waits for the name before any way is chosen', () => {
    const path = fileURLToPath(new URL('../src/components/preview/file-preview.tsx', import.meta.url))
    const src = readFileSync(path, 'utf8')
    const start = src.indexOf('// Load + decrypt content for the current selection')
    const body = src.slice(start, src.indexOf('// `versions` is intentionally NOT a dependency', start))
    const waitAt = body.indexOf('shouldWaitForName(')
    const noPreviewAt = body.indexOf('setNoPreview(true)')
    const zipAt = body.indexOf('listZipInPieces(')
    expect(waitAt).toBeGreaterThan(0)
    expect(noPreviewAt).toBeGreaterThan(waitAt)
    expect(zipAt).toBeGreaterThan(noPreviewAt)
    // The waiting state's states are cleared at the start of every run.
    expect(body.indexOf('setNoPreview(false)')).toBeLessThan(waitAt)
    expect(body.indexOf('setArchive(null)')).toBeLessThan(waitAt)
    // The name coming and the wait ending both start the load afresh.
    const marker = src.indexOf('// `versions` is intentionally NOT a dependency', start)
    const depsLine = src.slice(marker).split('\n').find((line) => /^\s*\}, \[/.test(line)) ?? ''
    expect(depsLine).toContain('nameIsKnown')
    expect(depsLine).toContain('nameWaitOver')
    expect(depsLine).toContain('isRequestRow')
  })

  test('the name wait ends at five seconds with the row as it comes, download included', () => {
    const path = fileURLToPath(new URL('../src/components/preview/file-preview.tsx', import.meta.url))
    const src = readFileSync(path, 'utf8')
    expect(src).toContain('NAME_WAIT_MS = 5000')
    expect(src).toContain('setNameWaitOver(true), NAME_WAIT_MS')
  })
})
