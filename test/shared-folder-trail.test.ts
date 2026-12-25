/** A pinned subfolder opens on the shared folder's page with the whole path to it. */
import { expect, test } from 'bun:test'
import { mockModuleScoped } from './helpers/scoped-module-mock'

const parents: Record<string, string | null> = { sub: 'mid', mid: 'root', root: 'above' }
await mockModuleScoped('../src/lib/api', import.meta.dir, {
  getFile: async (id: string) => ({ id, parent_id: parents[id] ?? null }),
})
const { sharedFolderTrail } = await import('../src/lib/shared-folder-trail')

test('the path runs from below the shared folder to the subfolder; an unreadable name gets a placeholder', async () => {
  const trail = await sharedFolderTrail({
    rootId: 'root',
    folderId: 'sub',
    nameOf: async (row) => {
      if (row.id === 'mid') throw new Error('no key')
      return `name of ${row.id}`
    },
  })
  expect(trail).toEqual([{ id: 'mid', name: 'Folder' }, { id: 'sub', name: 'name of sub' }])
})

test('a chain that loops ends in an error', async () => {
  parents.a = 'b'
  parents.b = 'a'
  await expect(sharedFolderTrail({ rootId: 'root', folderId: 'a', nameOf: async () => 'x' })).rejects.toThrow('too deep')
})
