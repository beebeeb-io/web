/**
 * A folder in its owner's Trash, the level line without a display name,
 * why a file was refused, the guest quota message, and returning after restore.
 */
import { describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router-dom'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { mockModuleScoped } from './helpers/scoped-module-mock'

await mockModuleScoped('../src/components/drive-layout', import.meta.dir, {
  DriveLayout: ({ children }: { children: unknown }) => createElement('div', null, children as never),
})

const { SharedFolderScreen } = await import('../src/pages/shared-folder')
const { rejectMessage } = await import('../src/lib/guest-upload')
const { uploadProblem } = await import('../src/lib/member-uploads')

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
  rootName: 'Lisbon trip',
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

const source = readFileSync(join(import.meta.dir, '../src/pages/shared-folder.tsx'), 'utf8')

describe("a folder in its owner's Trash", () => {
  test('says so, keeps the name in the head, and shows no list and no Upload', () => {
    const html = screen({ inTrash: true, level: 'edit', rootName: 'Lisbon trip' })
    const text = plain(html)
    expect(text).toContain("In its owner's Trash. It comes back when the owner restores it.")
    expect(text).toContain('Lisbon trip')
    expect(html).not.toContain('note.txt')
    expect(html).not.toContain('Photos')
    expect(text).not.toContain('Empty folder')
    expect(html).not.toContain('data-testid="member-upload"')
    expect(text).not.toContain('2 items')
  })

  test('an older server still shows the line without the folder list', () => {
    const html = screen({ inTrash: true, rootName: 'Shared folder', rows: [] })
    expect(plain(html)).toContain("In its owner's Trash. It comes back when the owner restores it.")
    expect(plain(html)).not.toContain('Empty folder')
  })

  test('a real failure of the line stays loadFailed', () => {
    const html = screen({ inTrash: true, loadFailed: true })
    expect(plain(html)).toContain('This folder could not be loaded')
    expect(plain(html)).not.toContain("In its owner's Trash.")
  })

  test('the page asks with in_trash=1 once and reads no list while it is in the Trash', () => {
    expect(source).toContain('getSharedFolder(folderId, { inTrash: true })')
    expect(source.indexOf('listSharedFolderFiles(folderId, parentId)')).toBeGreaterThan(
      source.indexOf('askInTrashOnce'),
    )
  })
})

describe('a member without a display name of their own', () => {
  test('edit says what they can do, not "editing as"', () => {
    const text = plain(screen({ displayName: null, level: 'edit' }))
    expect(text).toContain('You can edit this folder.')
    expect(text).not.toContain("You're editing as")
  })

  test('add says what they can do, not "adding files as"', () => {
    const text = plain(screen({ displayName: null, level: 'add' }))
    expect(text).toContain('You can add files to this folder.')
    expect(text).not.toContain("You're adding files as")
  })

  test('view keeps its line', () => {
    expect(plain(screen({ displayName: null, level: 'view' }))).toContain('You can only view this folder.')
  })

})

describe('a refused file says why', () => {
  test('the reason stands behind the sentence of today', () => {
    const problem = uploadProblem(
      { added: 0, failed: [{ relativePath: 'a.txt' }] as never, reason: 'The folder is full.' },
      [],
    )
    expect(problem).toBe('1 file could not be uploaded: a.txt. The folder is full.')
  })

  test('member-write gives a reason with failed files', () => {
    const write = readFileSync(join(import.meta.dir, '../src/lib/member-write.ts'), 'utf8')
    expect(write).toContain('reason?: string')
    expect(write).toContain('uploadRefusal(firstError)')
  })
})

describe('a guest at the quota', () => {
  test('reads the owner has no room left', () => {
    expect(rejectMessage('quota')).toBe('The owner of this folder has no room left. Ask them to free up space.')
  })
})

describe('after the owner restored it', () => {
  test('the list shows again and the live event reads the folder again', () => {
    expect(plain(screen({ inTrash: true }))).not.toContain('note.txt')
    const restored = plain(screen({ inTrash: false }))
    expect(restored).toContain('note.txt')
    expect(restored).not.toContain("In its owner's Trash.")
    expect(source).toContain("useCoalescedWsEvent(['share_invite.changed', 'share_invite.ended', 'share.revoked'], 300, () => {")
    expect(source).toContain('void loadFiles(openParent.current)')
  })

  test('the fourth Renamed uses the name in quotes', () => {
    expect(source).toContain('title: \'Renamed\', description: `"${newName}"`')
    expect(source).not.toContain('Renamed to "${newName}"')
  })
})
