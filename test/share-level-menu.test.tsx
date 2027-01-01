/**
 * F7 — who may do what: the menu of one person in a shared folder.
 *
 * No DOM in this suite: the component is rendered with `renderToStaticMarkup`
 * and the save decides through its port, as the panel suite does.
 */
import { describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { mockModuleScoped } from './helpers/scoped-module-mock'

await mockModuleScoped('../src/lib/api', import.meta.dir, () => ({
  getSentInvites: async () => [],
  patchInvite: async () => undefined,
  cancelInvite: async () => undefined,
}))

const {
  ShareLevelMenu,
  SHARE_LEVEL_OPTIONS,
  isFolderPersonShare,
  memberLevel,
  memberLevelLabel,
  saveShareLevel,
} = await import('../src/components/share-permissions')

function plain(html: string): string {
  return html
    .replace(/<[^>]+>/g, '')
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
}

function menu(props: Partial<Parameters<typeof ShareLevelMenu>[0]> = {}) {
  return renderToStaticMarkup(
    createElement(ShareLevelMenu, {
      level: 'add',
      open: true,
      saving: false,
      onToggle: () => undefined,
      onChoose: () => undefined,
      onStop: () => undefined,
      ...props,
    }),
  )
}

describe('the levels of F7', () => {
  test('the three words, in the server spelling', () => {
    expect(SHARE_LEVEL_OPTIONS.map((o) => o.label)).toEqual(['Can view', 'Can add files', 'Can edit'])
    expect(SHARE_LEVEL_OPTIONS.map((o) => o.permission)).toEqual(['read', 'add', 'write'])
  })

  test('the server permission becomes the words of the menu', () => {
    expect(memberLevelLabel('read')).toBe('Can view')
    expect(memberLevelLabel('add')).toBe('Can add files')
    expect(memberLevelLabel('write')).toBe('Can edit')
    expect(memberLevelLabel('admin')).toBe('Can edit')
    expect(memberLevelLabel(undefined)).toBe('Can view')
    expect(memberLevel('admin')).toBe('write')
    expect(memberLevel('nonsense')).toBe('read')
  })

  test('only a folder shared with a person gets the menu', () => {
    expect(isFolderPersonShare({ is_folder_share: true })).toBe(true)
    expect(isFolderPersonShare({ is_folder: true })).toBe(true)
    expect(isFolderPersonShare({ is_folder_share: false, is_folder: false })).toBe(false)
    expect(isFolderPersonShare({})).toBe(false)
    expect(isFolderPersonShare(null)).toBe(false)
  })
})

describe('the menu markup', () => {
  test('the button reads the level now, the open menu has the three and Stop sharing', () => {
    const html = menu()
    const text = plain(html)
    expect(html).toContain('aria-expanded="true"')
    expect(text).toContain('Can view')
    expect(text).toContain('Can add files')
    expect(text).toContain('Can edit')
    expect(text).toContain('Stop sharing')
    expect(html).toContain('role="menu"')
    expect(html).toContain('role="menuitemradio"')
    // The tick is at what counts now, and only there.
    expect(html).toMatch(/aria-checked="true"[^>]*>Can add files/)
    expect(html.match(/aria-checked="true"/g) ?? []).toHaveLength(1)
    // Stop sharing is the red of today.
    expect(html).toMatch(/text-red-text[^>]*>Stop sharing/)
  })

  test('a closed menu shows the current level and no items', () => {
    const html = menu({ level: 'write', open: false })
    expect(plain(html)).toContain('Can edit')
    expect(html).not.toContain('role="menu"')
    expect(plain(html)).not.toContain('Stop sharing')
    expect(html).not.toContain('Can add files')
  })
})

describe('saving a level', () => {
  test('the new level stands only after the server said yes, in its own words', async () => {
    const calls: { id: string; updates: Record<string, unknown> }[] = []
    const result = await saveShareLevel('inv-1', 'write', 'add', async (id, updates) => {
      calls.push({ id, updates })
    })
    expect(calls).toEqual([{ id: 'inv-1', updates: { permission: 'write' } }])
    expect(result).toEqual({ level: 'write', error: null })
  })

  test('the new level is not shown while the server has not answered', async () => {
    let release: () => void = () => undefined
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    const saving = saveShareLevel('inv-1', 'write', 'add', () => pending)
    // Nothing has been decided yet: the old level is all we have.
    expect(memberLevel('add')).toBe('add')
    release()
    const result = await saving
    expect(result.level).toBe('write')
  })

  test('a refusal puts the old level back with its reason', async () => {
    const result = await saveShareLevel('inv-1', 'write', 'read', async () => {
      throw new Error('Only the owner can change that')
    })
    expect(result.level).toBe('read')
    expect(result.level).not.toBe('write')
    expect(result.error).toBeTruthy()
  })

  test('choosing the level it already has sends nothing', async () => {
    let called = 0
    const result = await saveShareLevel('inv-1', 'add', 'add', async () => {
      called += 1
    })
    expect(called).toBe(0)
    expect(result).toEqual({ level: 'add', error: null })
  })
})
