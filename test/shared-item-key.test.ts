// The key of one item in a folder that somebody else shared comes from one place,
// and an item whose wrap has not arrived says so plainly.
import { describe, expect, test } from 'bun:test'
import { mockModuleScoped } from './helpers/scoped-module-mock'
import type { OpenSharedFolder } from '../src/lib/shared-folder-name'

const calls: Array<{ format: string; folderKey: Uint8Array; ref: unknown; wrap: string }> = []
const CHILD_KEY = new Uint8Array(32).fill(9)

await mockModuleScoped('../src/lib/folder-share-crypto', import.meta.dir, (r) => ({
  ...r,
  openFolderChild: async (format: string, folderKey: Uint8Array, ref: unknown, wrap: string) => {
    calls.push({ format, folderKey, ref, wrap })
    return CHILD_KEY
  },
}))

const { sharedItemKey, SharedItemNotReadyError } = await import('../src/lib/shared-item-key')

const folder = (): OpenSharedFolder => ({
  rootId: 'root-1',
  format: 'l7',
  folderKey: new Uint8Array(32).fill(3),
  wraps: { 'item-1': 'wrap-b64' },
})

describe('sharedItemKey', () => {
  test('an item without a wrap gives SharedItemNotReadyError', async () => {
    await expect(sharedItemKey({ ...folder(), wraps: {} }, { id: 'item-1', is_folder: false })).rejects.toBeInstanceOf(SharedItemNotReadyError)
    await expect(sharedItemKey({ ...folder(), wraps: {} }, { id: 'item-1', is_folder: false })).rejects.toThrow(
      "This file can't be opened yet. It opens once its owner has been online.",
    )
  })

  test('the reference handed to openFolderChild has the root, the item and whether it is a folder', async () => {
    calls.length = 0
    const f = folder()
    const key = await sharedItemKey(f, { id: 'item-1', is_folder: true })
    expect(key).toBe(CHILD_KEY)
    expect(calls.length).toBe(1)
    expect(calls[0].format).toBe('l7')
    expect(calls[0].folderKey).toBe(f.folderKey)
    expect(calls[0].wrap).toBe('wrap-b64')
    expect(calls[0].ref).toEqual({ rootId: 'root-1', itemId: 'item-1', isFolder: true })
  })
})
