/**
 * closedForOthers: the count behind the bar in a shared folder. Null whenever
 * there is nobody else, no list, or nothing to say.
 */
import { beforeEach, describe, expect, test } from 'bun:test'
import type { DriveFile } from '../src/lib/api'
import { mockModuleScoped } from './helpers/scoped-module-mock'

const ROOT = 'root-1'
const FOLDER = 'folder-1'

let flagOn = true
let root: string | null = ROOT
let invites: Record<string, unknown>[] = []
let links: { revoked_at: string | null }[] = []
let pages: string[][] = []
let keysError: unknown = null
let uploading = new Set<string>()
let calls: string[] = []

await mockModuleScoped('../src/lib/use-feature-flag', import.meta.dir, {
  sharedFoldersEnabled: async () => flagOn,
})
await mockModuleScoped('../src/lib/owner-adoption', import.meta.dir, {
  sharedRootFor: async () => {
    calls.push('root')
    return root
  },
})
await mockModuleScoped('../src/lib/running-uploads', import.meta.dir, {
  runningUploads: async () => uploading,
})
await mockModuleScoped('../src/lib/api', import.meta.dir, {
  getSentInvites: async () => invites,
  listFolderLinks: async () => links,
  listSharedFolderKeys: async (_id: string, opts: { cursor?: string }) => {
    calls.push('keys')
    if (keysError) throw keysError
    const at = Number(opts.cursor ?? 0)
    return {
      keys: (pages[at] ?? []).map((file_id) => ({ file_id, encrypted_file_key: '' })),
      next_cursor: at + 1 < pages.length ? String(at + 1) : null,
    }
  },
})

const { closedForOthers } = await import('../src/lib/closed-for-others')

const row = (id: string, more: Partial<DriveFile> = {}) =>
  ({ id, parent_id: FOLDER, is_folder: false, is_trashed: false, name_encrypted: '{}', ...more }) as DriveFile
const invite = (status: string) => ({ is_folder_share: true, file_id: ROOT, status, created_at: '2026-12-25' })

beforeEach(() => {
  flagOn = true
  root = ROOT
  invites = [invite('approved')]
  links = []
  pages = [['a']]
  keysError = null
  uploading = new Set()
  calls = []
})

describe('closedForOthers', () => {
  test('counts the rows without an entry, over all pages', async () => {
    pages = [['a'], ['b']]
    expect(await closedForOthers(FOLDER, [row('a'), row('b'), row('c'), row('d', { is_folder: true })]))
      .toEqual({ rootId: ROOT, count: 2 })
  })

  test('leaves out the trash, file requests and what is still uploading', async () => {
    uploading = new Set(['u'])
    expect(await closedForOthers(FOLDER, [
      row('t', { is_trashed: true }), row('p', { name_encrypted: 'old.txt' }), row('r', { file_request_id: 'q' }), row('u'), row('c'),
    ])).toEqual({ rootId: ROOT, count: 1 })
  })

  test('null when everything can be opened', async () => {
    expect(await closedForOthers(FOLDER, [row('a')])).toBeNull()
  })

  test('null with the flag off or outside a shared folder', async () => {
    flagOn = false
    expect(await closedForOthers(FOLDER, [row('c')])).toBeNull()
    expect(calls).toEqual([])
    flagOn = true
    root = null
    expect(await closedForOthers(FOLDER, [row('c')])).toBeNull()
    expect(calls).toEqual(['root'])
  })

  test('null when nobody else has access any more', async () => {
    invites = [invite('denied')]
    links = [{ revoked_at: '2026-12-25' }]
    expect(await closedForOthers(FOLDER, [row('c')])).toBeNull()
    expect(calls).toEqual(['root'])
  })

  test('a live link alone is somebody else', async () => {
    invites = []
    links = [{ revoked_at: null }]
    expect(await closedForOthers(FOLDER, [row('c')])).toEqual({ rootId: ROOT, count: 1 })
  })

  test('404 and 403 give null, any other failure is thrown', async () => {
    for (const status of [404, 403]) {
      keysError = Object.assign(new Error('refused'), { status })
      expect(await closedForOthers(FOLDER, [row('c')])).toBeNull()
    }
    keysError = Object.assign(new Error('down'), { status: 503 })
    await expect(closedForOthers(FOLDER, [row('c')])).rejects.toThrow('down')
  })
})
