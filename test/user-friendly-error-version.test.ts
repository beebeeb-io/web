import { describe, expect, test } from 'bun:test'
import { ApiError } from '../src/lib/api'
import { VersionUnreadableError } from '../src/lib/crypto'
import { userFriendlyError } from '../src/lib/user-friendly-error'
import { ownerWriteRefusal } from '../src/lib/owner-write-guard'

const NEWER = 'This file was changed by a newer Beebeeb app. Reload Beebeeb to get the latest version, then try again.'
const UNREADABLE =
  "Beebeeb can't read this file's details on this device, so it left the file unchanged. Open it in the desktop app or the CLI."

describe('version commitment error copy', () => {
  test('426 client_upgrade_required', () => {
    const err = new ApiError('client_upgrade_required', 426, 'client_upgrade_required')
    expect(userFriendlyError(err)).toBe(NEWER)
    expect(ownerWriteRefusal(err)).toBe(NEWER)
  })
  test('400 version_metadata_required', () => {
    const err = new ApiError('version_metadata_required', 400, 'version_metadata_required')
    expect(userFriendlyError(err)).toBe(NEWER)
    expect(ownerWriteRefusal(err)).toBe(NEWER)
  })
  test('VersionUnreadableError', () => {
    const err = new VersionUnreadableError()
    expect(userFriendlyError(err)).toBe(UNREADABLE)
    expect(ownerWriteRefusal(err)).toBe(UNREADABLE)
    expect(ownerWriteRefusal(new Error('other'))).toBeNull()
  })
})
