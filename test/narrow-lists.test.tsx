/**
 * Trash and Search show one line under the name on a phone: at 390 px the
 * name has the width and the line under it carries what the columns carry on
 * a wide screen; from 768 px on the columns are the same as before.
 */
import { beforeAll, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { TrashListHeader, TrashRow, permanentDeleteDescription } from '../src/pages/trash'
import { SearchListHeader, SearchRow } from '../src/pages/search'
import { TrashRowSkeleton } from '@beebeeb/shared'
import type { DriveFile } from '../src/lib/api'
import type { SearchIndexEntry } from '../src/hooks/use-search-index'
import { ensureWasm } from '../src/lib/format'

beforeAll(async () => {
  await ensureWasm()
})

const html = (el: React.ReactElement) => renderToStaticMarkup(el)

function file(over: Partial<DriveFile> = {}): DriveFile {
  return {
    id: 'f1',
    name_encrypted: '{"nonce":"x","ciphertext":"y"}',
    mime_type: 'text/plain',
    size_bytes: 2048,
    is_folder: false,
    is_trashed: true,
    parent_id: null,
    chunk_count: 1,
    is_starred: false,
    has_thumbnail: false,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...over,
  }
}

function trashRow(over: Partial<DriveFile> = {}, folder?: string) {
  const updated = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000).toISOString()
  return html(
    createElement(TrashRow, {
      file: file({ updated_at: updated, parent_id: folder ? 'p1' : null, ...over }),
      name: 'notes.txt',
      folder,
      selected: false,
      disabled: false,
      highlighted: false,
      last: true,
      onSelect: () => {},
      onToggleSelect: () => {},
      onRestore: () => {},
      onDelete: () => {},
    }),
  )
}

function entry(over: Partial<SearchIndexEntry> = {}): SearchIndexEntry {
  return {
    name: 'notes.txt',
    path: 'Work / Notes',
    type: 'file',
    size: 2048,
    parent: 'p1',
    starred: false,
    created: new Date().toISOString(),
    modified: new Date().toISOString(),
    tags: [],
    ...over,
  }
}

const source = (rel: string) =>
  readFileSync(fileURLToPath(new URL(`../${rel}`, import.meta.url)), 'utf8')

describe('Trash on a phone (390 px)', () => {
  const row = trashRow({}, 'Work')

  test('the three column layout gives the name the rest of the width', () => {
    expect(row).toContain('grid-cols-[24px_minmax(0,1fr)_auto]')
    expect(row).toContain('md:grid-cols-[24px_1.4fr_1fr_110px_110px_110px_100px]')
    // The name sits in a column that can shrink, and the text truncates.
    expect(row).toContain('class="min-w-0"')
    expect(row).toContain('text-[13px] text-ink-2 truncate')
  })

  test('the line under the name has the folder, the days left and the size', () => {
    expect(row).toContain('md:hidden block text-[11px] text-ink-3 truncate')
    expect(row).toContain('Work')
    expect(row).toMatch(/10 days left/)
    expect(row).toContain('2 KB')
    const inAllFiles = trashRow({ id: 'f2' })
    expect(inAllFiles).toContain('All files')
    // A folder has no size in the line.
    const folder = trashRow({ id: 'd1', is_folder: true, size_bytes: 0 }, 'Work')
    expect(folder).toContain('Work')
    expect(folder).not.toContain(' · 2 KB')
  })

  test('fewer than 7 days left is red, both in the line and in the column', () => {
    const soon = trashRow({ updated_at: new Date(Date.now() - 28 * 24 * 60 * 60 * 1000).toISOString() })
    expect(soon).toContain('<span class="font-semibold text-red-text">2 days left</span>')
    expect(soon).toContain('font-mono text-[11px] font-semibold text-red-text">2 days</span>')
  })

  test('the header hides its columns below md and keeps the name', () => {
    const head = html(createElement(TrashListHeader))
    expect(head).toContain('grid-cols-[24px_minmax(0,1fr)_auto]')
    expect(head).toContain('md:grid-cols-[24px_1.4fr_1fr_110px_110px_110px_100px]')
    for (const label of ['Was in', 'Deleted', 'Time left', 'Size']) {
      expect(head).toContain(`hidden md:block text-[10px] font-medium uppercase tracking-wider text-ink-3">${label}`)
    }
    expect(head).toContain('>Name<')
  })

  test('Restore and Delete are at least 40 px high on a phone', () => {
    expect(row).toMatch(/hover:underline inline-flex items-center min-h-10 md:min-h-0">\s*Restore/)
    expect(row).toMatch(/hover:underline inline-flex items-center min-h-10 md:min-h-0">\s*Delete/)
  })
})

describe('Trash on a wide screen (1280 px)', () => {
  const row = trashRow({}, 'Work')

  test('the seven columns stay as they were', () => {
    const grid = 'md:grid-cols-[24px_1.4fr_1fr_110px_110px_110px_100px]'
    expect(row).toContain(grid)
    expect(html(createElement(TrashListHeader))).toContain(grid)
    expect(html(createElement(TrashRowSkeleton))).toContain(grid)
    // No inline grid on the row, header or skeleton any more: the classes decide.
    expect(row).not.toContain('gridTemplateColumns')
    expect(html(createElement(TrashListHeader))).not.toContain('gridTemplateColumns')
    expect(html(createElement(TrashRowSkeleton))).not.toContain('gridTemplateColumns')
  })

  test('the four columns are shown from md on', () => {
    for (const text of ['Work', '2w ago', '10 days', '2 KB']) {
      expect(row).toMatch(new RegExp(`hidden md:block[^>]*>${text}`))
    }
  })
})

describe('Search on a phone and on a wide screen', () => {
  const row = html(createElement(SearchRow, { entry: entry(), last: true, onOpen: () => {} }))

  test('390 px: the name takes the width and one line under it has the path, size and age', () => {
    expect(row).toContain('grid-cols-[minmax(0,1fr)]')
    expect(row).toContain('md:grid-cols-[1.4fr_100px_100px_100px]')
    expect(row).toContain('class="min-w-0"')
    expect(row).toContain('md:hidden block text-[11px] text-ink-3 truncate')
    expect(row).toContain('Work / Notes')
    expect(row).toContain('2 KB')
    expect(row).toContain('just now')
  })

  test('1280 px: the four columns are as before and hidden below md', () => {
    expect(row).toContain('hidden md:block font-mono text-[11px] text-ink-3">just now')
    expect(row).toContain('hidden md:block font-mono text-[11px] text-ink-3">2 KB')
    expect(row).toContain('hidden md:block text-[11px] text-ink-3 truncate">Work / Notes')
    const head = html(createElement(SearchListHeader))
    expect(head).toContain('md:grid-cols-[1.4fr_100px_100px_100px]')
    for (const label of ['Modified', 'Size', 'Path']) {
      expect(head).toContain(`hidden md:block text-[10px] font-medium uppercase tracking-wider text-ink-3">${label}`)
    }
  })

  test('a folder result has no size in its line', () => {
    const folder = html(createElement(SearchRow, { entry: entry({ type: 'folder', path: '' }), last: true, onOpen: () => {} }))
    expect(folder).toContain('>--<')
    expect(folder).toContain('/')
    expect(folder).not.toContain('· --')
  })
})

describe('the row estimates from below 768 px on', () => {
  test('both pages use 56 below 768 px and their own value above', () => {
    const trash = source('src/pages/trash.tsx')
    const search = source('src/pages/search.tsx')
    expect(trash).toContain("const NARROW_VIEWPORT_QUERY = '(max-width: 767px)'")
    expect(search).toContain("const NARROW_VIEWPORT_QUERY = '(max-width: 767px)'")
    expect(trash).toContain('estimate={narrow ? 56 : 41}')
    expect(search).toContain('estimate={narrow ? 56 : 45}')
  })
})

describe('a delete that stopped halfway says one thing', () => {
  test('some deleted and an error: the count, and the rest is still in Trash', () => {
    expect(permanentDeleteDescription(500, 800, true, 'Re-authentication expired — please try again. Not deleted: a.txt.'))
      .toBe('500 of 800 were deleted for good. The rest is still in the Trash.')
  })

  test('nothing went, or no error: the server words stay', () => {
    expect(permanentDeleteDescription(0, 800, true, 'Permanent delete failed. Not deleted: a.txt.'))
      .toBe('Permanent delete failed. Not deleted: a.txt.')
    expect(permanentDeleteDescription(500, 800, false, '500 of 800 permanently deleted.')).toBe('500 of 800 permanently deleted.')
  })

  test('the Trash page uses it for a partial delete after an error', () => {
    const trash = source('src/pages/trash.tsx')
    expect(trash).toContain('if (stoppedByError && gone.size > 0)')
    expect(trash).toContain('toast.description = permanentDeleteDescription(gone.size, ids.length, stoppedByError, toast.description)')
  })
})
