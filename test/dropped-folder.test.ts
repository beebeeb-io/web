/** Dropping a folder ends, and names what this browser could not read. */
import { expect, test } from 'bun:test'
import { extractDroppedItems } from '../src/components/upload-zone'

type Entry = Record<string, unknown>
const file = (fullPath: string, readable = true): Entry => ({
  isFile: true, isDirectory: false, fullPath,
  file: (ok: (f: File) => void, fail: (e: Error) => void) =>
    readable ? ok(new File(['x'], fullPath.split('/').pop()!)) : fail(new Error('NotReadableError')),
})
/** Each part is one `readEntries` answer; `null` is an error. */
const folder = (fullPath: string, parts: (Entry[] | null)[]): Entry => ({
  isFile: false, isDirectory: true, fullPath,
  createReader: () => {
    let at = 0
    return {
      readEntries: (ok: (e: Entry[]) => void, fail: (e: Error) => void) => {
        const part = at < parts.length ? parts[at++] : []
        if (part) ok(part)
        else fail(new Error('NotReadableError'))
      },
    }
  },
})
const drop = (...entries: Entry[]) =>
  ({ items: entries.map((e) => ({ webkitGetAsEntry: () => e })) }) as unknown as DataTransfer

test('an unreadable file or folder is named and the rest is read', async () => {
  const result = await extractDroppedItems(drop(
    folder('/trip', [
      [file('/trip/a.jpg'), file('/trip/locked.jpg', false)],
      [folder('/trip/deep', [[file('/trip/deep/b.jpg')], null])],
    ]),
    file('/loose.txt'),
  ))
  expect(result!.folderFiles.map((f) => f.relativePath)).toEqual(['trip/a.jpg', 'trip/deep/b.jpg', 'loose.txt'])
  expect(result!.unreadable).toEqual(['trip/locked.jpg', 'trip/deep'])
})

test('a folder with nothing in it is kept, on its own or in another folder', async () => {
  const nested = await extractDroppedItems(drop(
    folder('/trip', [[file('/trip/a.jpg'), folder('/trip/later', [[folder('/trip/later/empty', [])]])]]),
  ))
  expect(nested!.folderFiles.map((f) => f.relativePath)).toEqual(['trip/a.jpg'])
  // `trip/later` is made with the folder in it.
  expect(nested!.emptyFolders).toEqual(['trip/later/empty'])
  expect(nested!.unreadable).toEqual([])

  expect(await extractDroppedItems(drop(folder('/new', [])))).toEqual({
    folderFiles: [], unreadable: [], emptyFolders: ['new'],
  })
})

test('a folder that cannot be read does not count as empty', async () => {
  expect(await extractDroppedItems(drop(folder('/locked', [null])))).toEqual({
    folderFiles: [], unreadable: ['locked'], emptyFolders: [],
  })
})

test('only files: not a folder drop', async () => {
  expect(await extractDroppedItems(drop(file('/a.txt')))).toBeNull()
})
