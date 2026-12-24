/**
 * The store of paused uploads is one per browser. What one account left there is
 * never listed for another, and is still there when its own account is back.
 */
import { beforeEach, expect, test } from 'bun:test'
import { installFakeIndexedDB } from './helpers/fake-indexeddb'
import { findByFingerprint, getActiveUploads, saveUploadState, type UploadState } from '../src/lib/upload-resume'

const store = installFakeIndexedDB()
const DAY = 24 * 60 * 60 * 1000

const record = (over: Partial<UploadState>): UploadState => ({
  userId: 'a', fingerprint: 'same', fileId: 'file-a', fileName: 'a.txt', fileSize: 1, totalChunks: 1,
  parentId: null, createdAt: Date.now(), ...over,
})
const ids = async (userId: string | null | undefined) => (await getActiveUploads(userId)).map((u) => u.fileId)

beforeEach(() => store.reset())

test('only the records of the account that asks are returned', async () => {
  await saveUploadState(record({}))
  await saveUploadState(record({ userId: 'b', fileId: 'file-b' }))
  await saveUploadState(record({ userId: undefined, fileId: 'file-unknown' }))
  expect(await ids('a')).toEqual(['file-a'])
  expect(await ids('b')).toEqual(['file-b'])
  expect(await ids(null)).toEqual([])
  expect(await ids(undefined)).toEqual([])
})

test('the same file picked by another account does not match', async () => {
  await saveUploadState(record({}))
  expect(await findByFingerprint('same', 'b')).toBeNull()
  expect((await findByFingerprint('same', 'a'))?.fileId).toBe('file-a')
})

test('a record older than a week is not offered, and goes whoever it belongs to', async () => {
  await saveUploadState(record({ createdAt: Date.now() - 8 * DAY }))
  expect(await ids('b')).toEqual([])
  // Saved again under its own date it would be offered; the old one is gone.
  await saveUploadState(record({ fileId: 'file-new' }))
  expect(await ids('a')).toEqual(['file-new'])
})
