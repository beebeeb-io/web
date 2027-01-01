/**
 * Task 2237b — owner folder share panel.
 *
 * No DOM in this suite: the panel's decisions are exported pure functions and
 * its markup is rendered with `renderToStaticMarkup`. The live paths (create,
 * pause, copy, two-step revoke against the API) are exercised in the Task 17
 * Playwright spec.
 */
import { afterAll, describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { mockModuleScoped } from './helpers/scoped-module-mock'
import type { FolderLink } from '../src/lib/folder-link-types'

const apiCalls: string[] = []

await mockModuleScoped('../src/lib/api', import.meta.dir, () => ({
  listFolderLinks: async () => {
    apiCalls.push('listFolderLinks')
    return []
  },
  getFolderMembers: async () => {
    apiCalls.push('getFolderMembers')
    return { members: [], owner_id: 'u-owner' }
  },
  getSharedFolder: async () => {
    apiCalls.push('getSharedFolder')
    throw new Error('not found')
  },
  getEvaluateFlags: async () => ({ flags: {} }),
  getSentInvites: async () => [],
  patchInvite: async () => undefined,
  cancelInvite: async () => undefined,
}))

let flagOn = false
await mockModuleScoped('../src/lib/use-feature-flag', import.meta.dir, () => ({
  useFeatureFlag: () => ({ enabled: flagOn, loading: false }),
}))
await mockModuleScoped('../src/lib/key-context', import.meta.dir, (real) => ({
  ...real,
  useKeys: () => ({
    getMasterKey: () => new Uint8Array(32),
    getFileKey: async () => new Uint8Array(32),
    getFileKeyForFile: async () => new Uint8Array(32),
  }),
}))

const {
  FolderSharePanel,
  FolderSharePanelBody,
  memberRows,
  memberLabel,
  missingMembersFallback,
} = await import('../src/components/folder-share/folder-share-panel')
const { createDisabledReason } = await import('../src/components/folder-share/create-link-form')
const {
  expiryLabel,
  levelChipLabel,
  linkTitle,
  capProgressLabel,
  usageLabel,
  revokeReducer,
  revokeLabel,
  pauseActionLabel,
} = await import('../src/components/folder-share/folder-link-row')

afterAll(() => {
  apiCalls.length = 0
})

function plain(html: string): string {
  return html
    .replace(/<[^>]+>/g, '')
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
}

function link(overrides: Partial<FolderLink> = {}): FolderLink {
  return {
    id: 'l1',
    folder_id: 'folder-1',
    access_level: 'view',
    label_encrypted: null,
    expires_at: null,
    max_opens: null,
    open_count: 0,
    download_count: 4,
    paused: false,
    cap_bytes: null,
    cap_used_bytes: 0,
    passphrase_protected: false,
    created_at: '2026-10-20T00:00:00Z',
    revoked_at: null,
    wrapped_folder_key: null,
    owner_wrapped_key: null,
    owner_wrapped_token: null,
    ...overrides,
  }
}

function body(props: Record<string, unknown> = {}) {
  return createElement(FolderSharePanelBody, {
    folderName: 'Design',
    members: [],
    links: [],
    labels: {},
    urls: {},
    copiedId: null,
    confirmingRevokeId: null,
    onTogglePause: () => undefined,
    onCopy: () => undefined,
    onRevoke: () => undefined,
    ...props,
  } as never)
}

describe('the flag decides the body (2237b)', () => {
  test('flag off renders the untouched bundle fallback and asks for no links', () => {
    apiCalls.length = 0
    let fallbackRendered = 0
    const html = renderToStaticMarkup(
      createElement(FolderSharePanel, {
        open: true,
        folderId: 'folder-1',
        folderName: 'Design',
        onClose: () => undefined,
        bundleFallback: () => {
          fallbackRendered += 1
          return createElement('div', null, 'Shares the 3 files in this folder as they are now.')
        },
      }),
    )
    expect(html).toContain('Shares the 3 files in this folder as they are now.')
    expect(fallbackRendered).toBe(1)
    expect(apiCalls).not.toContain('listFolderLinks')
  })

  test('flag on renders the panel with the invite form and its Access choice', () => {
    flagOn = true
    try {
      const html = renderToStaticMarkup(
        createElement(FolderSharePanel, {
          open: true,
          folderId: 'folder-1',
          folderName: 'Design',
          onClose: () => undefined,
          bundleFallback: () => createElement('div', null, 'fallback'),
        }),
      )
      const text = plain(html)
      expect(text).toContain('Recipient email or handle')
      expect(text).toContain('Access')
      expect(html).toContain('for="share-recipient"')
      expect(html).toContain('for="share-access"')
      expect(html).toMatch(/<option value="read" selected="">Can view<\/option>/)
      expect(html).toContain('<option value="add">Can add files</option>')
      expect(html).toContain('<option value="write">Can edit</option>')
      // Between the people and the links.
      expect(text.indexOf('Send invite')).toBeLessThan(text.indexOf('Loading links'))
      expect(text).not.toContain('fallback')
    } finally {
      flagOn = false
    }
  })

  test('a closed panel renders nothing', () => {
    const html = renderToStaticMarkup(
      createElement(FolderSharePanel, {
        open: false,
        folderId: 'folder-1',
        folderName: 'Design',
        onClose: () => undefined,
        bundleFallback: () => createElement('div', null, 'fallback'),
      }),
    )
    expect(html).toBe('')
  })
})

describe('the list (2237b)', () => {
  test('the owner row reads the e-mail address with (you) and comes before members', () => {
    const rows = memberRows(
      [
        { user_id: 'u-b', email: 'b@example.com' },
        { user_id: 'u-owner', email: 'me@example.com', is_owner: true },
      ],
      'u-owner',
    )
    expect(rows[0].isOwner).toBe(true)
    expect(memberLabel(rows[0])).toBe(`${rows[0].email} (you)`)
    expect(rows[1].email).toBe('b@example.com')

    const html = plain(
      renderToStaticMarkup(body({ members: rows, links: [link(), link({ id: 'l2' })] })),
    )
    expect(html).toContain(`${rows[0].email} (you)`)
    expect(html).toContain('b@example.com')
    expect(html.match(/Untitled link/g) ?? []).toHaveLength(2)
  })

  test('F7: a member row carries the invite id and level from the member list and the sent invite', () => {
    const invites = [
      {
        id: 'inv-anna',
        file_id: 'folder-1',
        sender_id: 'u-owner',
        recipient_email: 'anna@example.com',
        status: 'approved',
        created_at: '2026-10-20T00:00:00Z',
        is_folder_share: true,
        permission: 'write',
      },
      {
        id: 'inv-ben',
        file_id: 'folder-1',
        sender_id: 'u-owner',
        recipient_email: 'ben@example.com',
        status: 'approved',
        created_at: '2026-10-20T00:00:00Z',
        is_folder_share: true,
        permission: 'read',
      },
    ] as never
    const rows = memberRows(
      [
        { user_id: 'u-owner', email: 'me@example.com', is_owner: true },
        { user_id: 'u-anna', email: 'anna@example.com', access_level: 'add' },
        { user_id: 'u-ben', email: 'ben@example.com' },
      ],
      'u-owner',
      invites,
    )
    expect(rows[0].isOwner).toBe(true)
    expect(rows[0].inviteId).toBeNull()
    const anna = rows.find((r) => r.email === 'anna@example.com')
    const ben = rows.find((r) => r.email === 'ben@example.com')
    expect(anna?.inviteId).toBe('inv-anna')
    expect(anna?.level).toBe('add')
    expect(ben?.inviteId).toBe('inv-ben')
    expect(ben?.level).toBe('read')
  })

  test('a person invited twice has one row with the widest level', () => {
    const twice = ['read', 'write'].map((permission, n) => ({
      id: `inv-${n}`, file_id: 'f1', is_folder_share: true, status: 'approved',
      recipient_email: 'anna@example.com', permission, created_at: `2026-12-0${n + 1}T00:00:00Z`,
    })) as never
    const rows = memberRows(
      [
        { user_id: 'u-anna', email: 'anna@example.com', access_level: 'view' },
        { user_id: 'u-anna', email: 'anna@example.com', access_level: 'edit' },
      ],
      'u-owner',
      twice,
    )
    expect(rows.length).toBe(1)
    expect(rows[0].level).toBe('write')
  })

  test('F7: non-owner rows with an invite render the level menu and the owner stays plain', () => {
    const rows = memberRows(
      [
        { user_id: 'u-owner', email: 'me@example.com', is_owner: true },
        { user_id: 'u-anna', email: 'anna@example.com', access_level: 'add' },
      ],
      'u-owner',
      [
        {
          id: 'inv-anna',
          file_id: 'folder-1',
          sender_id: 'u-owner',
          recipient_email: 'anna@example.com',
          status: 'approved',
          created_at: '2026-10-20T00:00:00Z',
          is_folder_share: true,
          permission: 'add',
        },
      ] as never,
    )
    const html = plain(renderToStaticMarkup(body({ members: rows })))
    expect(html).toContain('me@example.com (you)')
    expect(html).toContain('Owner')
    expect(html).toContain('anna@example.com')
    expect(html).toContain('Can add files')
  })

  test('a person who is in the list twice gets one row', () => {
    const rows = memberRows([
      { user_id: 'u-b', email: 'b@example.com' },
      { user_id: 'u-c', email: 'c@example.com' },
      { user_id: 'u-b', email: 'b@example.com' },
    ])
    expect(rows.map((row) => row.user_id)).toEqual(['u-b', 'u-c'])
  })

  test('level chips map view/add/edit', () => {
    expect(levelChipLabel('view')).toBe('Can view')
    expect(levelChipLabel('add')).toBe('Can add files')
    expect(levelChipLabel('edit')).toBe('Can edit')
    const html = plain(renderToStaticMarkup(body({ links: [link({ access_level: 'add' })] })))
    expect(html).toContain('Can add files')
  })

  test('expiry and usage copy', () => {
    const now = Date.parse('2026-10-28T12:00:00Z')
    expect(expiryLabel(null, now)).toBe('Never expires')
    expect(expiryLabel('2026-10-31T12:00:00Z', now)).toBe('Expires in 3 days')
    expect(expiryLabel('2026-10-28T17:00:00Z', now)).toBe('Expires in 5 hours')
    expect(expiryLabel('2026-10-27T12:00:00Z', now)).toBe('Expired')
    expect(usageLabel({ download_count: 4 })).toBe('4 downloads')
    expect(usageLabel({ download_count: 1 })).toBe('1 download')
  })

  test('a capped link shows used of cap', () => {
    // formatBytes is SI (1 GB = 1e9), so the copy reads like the product copy.
    expect(capProgressLabel({ cap_bytes: 5_000_000_000, cap_used_bytes: 1_200_000_000 })).toBe(
      '1.2 GB of 5 GB used',
    )
    expect(capProgressLabel({ cap_bytes: null, cap_used_bytes: 0 })).toBeNull()
  })

  test('a paused link renders Resume, a live one renders Pause', () => {
    expect(pauseActionLabel(true)).toBe('Resume')
    expect(pauseActionLabel(false)).toBe('Pause')
    const paused = plain(renderToStaticMarkup(body({ links: [link({ paused: true })] })))
    expect(paused).toContain('Resume')
    expect(paused).toContain('Paused')
    const live = plain(renderToStaticMarkup(body({ links: [link({ paused: false })] })))
    expect(live).toContain('Pause')
    expect(live).not.toContain('Resume')
  })

  test('a label wins over "Untitled link"', () => {
    expect(linkTitle('Design team')).toBe('Design team')
    expect(linkTitle('   ')).toBe('Untitled link')
  })

  test('revoke needs two clicks and the second one is the revoke', () => {
    const first = revokeReducer({ confirming: false }, 'click')
    expect(first).toEqual({ next: { confirming: true }, revoke: false })
    expect(revokeLabel(first.next.confirming)).toBe('Revoke link?')
    const second = revokeReducer(first.next, 'click')
    expect(second).toEqual({ next: { confirming: false }, revoke: true })
    expect(revokeReducer({ confirming: true }, 'cancel').revoke).toBe(false)
  })

  test('copy confirmation is per link', () => {
    const html = plain(renderToStaticMarkup(body({ links: [link()], copiedId: 'l1' })))
    expect(html).toContain('Link copied.')
    expect(html).not.toContain('Copy link')
  })

  test('20 links disables creating with the server limit spelled out', () => {
    expect(createDisabledReason(19)).toBeNull()
    expect(createDisabledReason(20)).toBe('A folder can have at most 20 links.')
    const links = Array.from({ length: 20 }, (_, i) => link({ id: `l${i}` }))
    const html = plain(
      renderToStaticMarkup(
        body({
          links,
          createSlot: createElement(
            'div',
            null,
            createElement('button', { disabled: true }, 'Create link'),
            createElement('p', null, createDisabledReason(links.length)),
          ),
        }),
      ),
    )
    expect(html).toContain('Create link')
    expect(html).toContain('20 links')
  })
})

describe('a folder with no invites yet', () => {
  test('treats the member-list 404 as "nobody yet" and keeps any other error', () => {
    // Task 17 caught this in the browser: the member list 404s until the
    // folder has one approved invite, and the panel was dying on it before the
    // create form could render, so the owner could never mint the first link.
    expect(missingMembersFallback({ status: 404 })).toEqual({ members: [], owner_id: '' })
    expect(missingMembersFallback(new Error('not found'))).toBeNull()
    expect(missingMembersFallback({ status: 500 })).toBeNull()
    expect(missingMembersFallback(null)).toBeNull()
  })
})
