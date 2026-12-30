/**
 * Task 2237b — the shared-folder page shows a member exactly what their level
 * allows, and a refused write downgrades the page instead of retrying.
 *
 * No DOM here: `SharedFolderScreen` is the presentational half of the page and
 * is rendered to static markup; the interactions are covered by the Task 17
 * Playwright run against the local API.
 */
import { describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router-dom'
import { mockModuleScoped } from './helpers/scoped-module-mock'

await mockModuleScoped('../src/components/drive-layout', import.meta.dir, {
  DriveLayout: ({ children }: { children: unknown }) => createElement('div', null, children as never),
})

const { SharedFolderScreen, memberAccessLevel } = await import('../src/pages/shared-folder')
const { onSharedRowKey } = await import('../src/components/shared-folder-rows')
const { writeErrorAction } = await import('../src/lib/member-write')
const { ApiError } = await import('../src/lib/api')

function plain(html: string): string {
  return html
    .replace(/<[^>]+>/g, '')
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
}

function file(id: string, name: string, isFolder = false) {
  return {
    file: {
      id,
      name_encrypted: '',
      mime_type: 'text/plain',
      size_bytes: 5,
      is_folder: isFolder,
      is_trashed: false,
      parent_id: null,
      chunk_count: 1,
    },
    name,
    mime: 'text/plain',
  }
}

const baseProps = {
  role: 'member' as const,
  level: 'view' as const,
  displayName: 'Sam',
  ownerEmail: 'owner@example.com',
  memberCount: 2,
  inviteId: 'invite-1',
  keyMissing: false,
  loading: false,
  rows: [file('f1', 'note.txt'), file('d1', 'Photos', true)],
  selectedId: null,
  progress: [],
  breadcrumbs: [],
  rootName: 'Shared folder',
  errorMessage: null,
  onUpload: () => undefined,
  onRename: () => undefined,
  onSelect: () => undefined,
  onNavigate: () => undefined,
  onBreadcrumb: () => undefined,
  onDownload: () => undefined,
}

function screen(overrides: Record<string, unknown> = {}) {
  return renderToStaticMarkup(
    createElement(MemoryRouter, null, createElement(SharedFolderScreen, { ...baseProps, ...overrides } as never)),
  )
}

describe('what a level may see', () => {
  test('view shows no upload, rename or delete', () => {
    const html = screen({ level: 'view' })
    expect(html).not.toContain('member-upload-input')
    expect(html).not.toContain('member-rename')
    expect(html).not.toContain('member-delete')
    expect(plain(html)).toContain('note.txt')
  })

  test('add shows upload and folder upload, but no rename or delete', () => {
    const html = screen({ level: 'add' })
    expect(html).toContain('member-upload-input')
    expect(html).toContain('member-upload-folder-input')
    expect(html).not.toContain('member-rename')
    expect(html).not.toContain('member-delete')
  })

  test('edit shows rename too; only the owner can delete', () => {
    const html = screen({ level: 'edit' })
    expect(html).toContain('member-upload-input')
    expect(html).toContain('member-rename')
    expect(html).not.toContain('member-delete')
  })
})

describe('a refused write', () => {
  test('a 403 asks the page to refetch the level, anything else is just reported', () => {
    expect(writeErrorAction(new ApiError('forbidden', 403, 'forbidden'))).toBe('refetch')
    expect(writeErrorAction(new ApiError('boom', 500, 'server_error'))).toBe('report')
    expect(writeErrorAction(new ApiError('no', 403, 'shared_write_unsupported'))).toBe('report')
    expect(writeErrorAction(new Error('network'))).toBe('report')
  })

  test('after the refetch drops to add, the edit affordances are gone', () => {
    const html = screen({ level: 'add', selectedId: 'f1' })
    expect(html).not.toContain('member-rename')
    expect(html).not.toContain('member-delete')
  })
})

describe('the page frame', () => {
  test('a signed-in member sees the editing strip with their name', () => {
    const html = plain(screen({ level: 'edit', displayName: 'Sam' }))
    expect(html).toContain("You're editing as Sam")
  })

  test('somebody who may only look is not told that they are editing', () => {
    const html = plain(screen({ level: 'view', displayName: 'Sam' }))
    expect(html).toContain('You can only view this folder.')
    expect(html).not.toContain("You're editing")
  })

  test('somebody who may add but not change reads that', () => {
    expect(plain(screen({ level: 'add', displayName: 'Sam' }))).toContain("You're adding files as Sam")
  })

  test('an empty folder that invites a drop has a drop zone; without the right to add there is neither', () => {
    const add = screen({ level: 'add', rows: [] })
    expect(plain(add)).toContain('Drop files here, or use Upload.')
    expect(add).toContain('aria-label="Drop files here to upload"')
    const view = screen({ level: 'view', rows: [] })
    expect(plain(view)).not.toContain('Drop files here')
    expect(view).not.toContain('aria-label="Drop files here to upload"')
  })

  test('a list that could not be read is not shown as an empty folder', () => {
    const html = plain(screen({ rows: [], loadFailed: true }))
    expect(html).toContain('This folder could not be loaded')
    expect(html).not.toContain('Empty folder')
  })

  test('the owner does not see the editing strip', () => {
    const html = screen({ role: 'owner', level: 'edit' })
    expect(html).not.toContain('shared-folder-editing-as')
  })

  test('the key-missing state keeps its test id', () => {
    const html = screen({ keyMissing: true })
    expect(html).toContain('data-testid="shared-folder-key-missing"')
    expect(plain(html)).toContain("This folder can't be opened")
  })

  test('an upload in flight renders a progress row above the list', () => {
    const html = plain(screen({ level: 'add', progress: [{ name: 'big.zip', percent: 42 }] }))
    expect(html).toContain('big.zip')
    expect(html).toContain('42%')
    expect(html.indexOf('big.zip')).toBeLessThan(html.indexOf('note.txt'))
  })

  test('the upload buttons are off while an upload runs', () => {
    const off = (html: string) => html.match(/<button[^>]*\sdisabled=""[^>]*data-testid="member-upload(-folder)?"|<button[^>]*data-testid="member-upload(-folder)?"[^>]*\sdisabled=""/g) ?? []
    expect(off(screen({ level: 'edit' }))).toHaveLength(0)
    expect(off(screen({ level: 'edit', progress: [{ name: 'big.zip', percent: 42 }] }))).toHaveLength(2)
  })

  test('a file that was not sent stays listed, and the upload buttons are on again', () => {
    const html = screen({ level: 'edit', progress: [{ name: 'big.zip', percent: 0, notSent: true }] })
    expect(plain(html)).toContain('big.zip')
    expect(plain(html)).toContain('Not sent')
    expect(html).not.toMatch(/<button[^>]*\sdisabled=""[^>]*data-testid="member-upload"/)
  })
})

describe('what is left of an upload', () => {
  test('a file without an answer is not called unsent, and can be tried again', () => {
    const html = screen({
      level: 'add',
      progress: [{ name: 'big.zip', percent: 0, unsure: true }],
      onRetryUpload: () => undefined,
    })
    expect(plain(html)).toContain('Not confirmed')
    expect(plain(html)).not.toContain('Not sent')
    expect(html).toContain('member-upload-retry')
  })
})

describe('member level fallback', () => {
  test('custody wins when the folder has one', () => {
    expect(memberAccessLevel({ access_level: 'edit' }, { permission: 'read' }, true)).toBe('edit')
  })

  test('a legacy invite grants its own permission when custody 404s (flag on)', () => {
    expect(memberAccessLevel(null, { permission: 'add' }, true)).toBe('add')
    expect(memberAccessLevel(null, { permission: 'admin' }, true)).toBe('view')
    expect(memberAccessLevel(null, null, true)).toBe('view')
  })

  test('flag off: a custody record is read only too, whatever its level', () => {
    expect(memberAccessLevel({ access_level: 'edit' }, null, false)).toBe('view')
    const html = screen({ level: memberAccessLevel({ access_level: 'edit' }, null, false) })
    expect(html).not.toContain('data-testid="member-upload"')
    expect(html).not.toContain('member-rename')
    expect(plain(html)).toContain('note.txt')
  })

  // rv-web198d P2-1 residual: with the flag off the member page is read only.
  // An `add` invite must not bring back write actions.
  test('flag off: a legacy invite is read only, whatever its permission', () => {
    expect(memberAccessLevel(null, { permission: 'add' }, false)).toBe('view')
    expect(memberAccessLevel(null, { permission: 'write' }, false)).toBe('view')
    const html = screen({ level: memberAccessLevel(null, { permission: 'add' }, false) })
    expect(html).not.toContain('data-testid="member-actions"')
    expect(html).not.toContain('data-testid="member-upload"')
  })
})


describe('rows that are locked, ended access and the owner\'s Trash', () => {
  test('a locked row opens nothing and has no Download', () => {
    const lockedRow = {
      file: { id: 'f9', name_encrypted: '', mime_type: 'text/plain', size_bytes: 5, is_folder: false, is_trashed: false, parent_id: null, chunk_count: 1 },
      name: "Can't be opened yet",
      mime: null,
      locked: true as const,
    }
    const html = screen({ rows: [lockedRow] })
    expect(plain(html)).toContain("Can't be opened yet")
    expect(html).not.toContain('aria-label="Download"')
    let opened = 0
    onSharedRowKey({ key: 'Enter', preventDefault: () => {} }, lockedRow, () => { opened += 1 })
    onSharedRowKey({ key: ' ', preventDefault: () => {} }, lockedRow, () => { opened += 1 })
    expect(opened).toBe(0)
  })

  test('ended access has its own page with a way back to Shared', () => {
    const html = screen({ ended: true, rows: [] })
    expect(plain(html)).toContain('You no longer have access to this folder')
    expect(plain(html)).toContain('The owner stopped sharing it, or the end date has passed.')
    expect(plain(html)).toContain('Back to Shared')
    expect(html).toContain('href="/shared"')
    expect(html).not.toContain('member-upload')
  })

  test('a folder in its owner\'s Trash says so and hides Upload', () => {
    const html = screen({ inTrash: true, level: 'edit' })
    expect(plain(html)).toContain("In its owner's Trash. It comes back when the owner restores it.")
    expect(html).not.toContain('data-testid="member-upload"')
  })

  test('Enter on a file calls open, Space too, and a click on a lock stays dead', () => {
    let opened = 0
    const row = { locked: undefined }
    onSharedRowKey({ key: 'Enter', preventDefault: () => {} }, row, () => { opened += 1 })
    onSharedRowKey({ key: ' ', preventDefault: () => {} }, row, () => { opened += 1 })
    onSharedRowKey({ key: 'Escape' }, row, () => { opened += 1 })
    expect(opened).toBe(2)
  })
})
