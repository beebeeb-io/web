import { describe, expect, test } from 'bun:test'
import { editorSaveFailure, saveTargetFor } from '../src/lib/owner-save-target'
import { VersionUnreadableError } from '../src/lib/crypto'

const file = { id: 'f1', name_encrypted: 'NAME-CT', file_request_id: null, sender_ephemeral_pubkey: null, wrapped_content_key: null } as never
const mint = async () => ({ idText: 'new-id', tag: new Uint8Array([1]) }) as never

describe('editor save target', () => {
  test('same-file save replaces with the current name', async () => {
    const t = await saveTargetFor({ file, targetFileId: 'f1', masterKey: new Uint8Array(32), mint })
    expect(t.replaceOf).toEqual({ nameEncrypted: 'NAME-CT' })
    expect(t.uploadFileId).toBe('f1')
    expect(t.isNewItem).toBe(false)
  })
  test('keep-both is a new item with no replaceOf', async () => {
    const t = await saveTargetFor({ file, masterKey: new Uint8Array(32), mint })
    expect(t.replaceOf).toBeUndefined()
    expect(t.isNewItem).toBe(true)
    expect(t.uploadFileId).toBe('new-id')
  })
  test('VersionUnreadableError is shown plainly and not retried', () => {
    const f = editorSaveFailure(new VersionUnreadableError())
    expect(f.retryable).toBe(false)
    expect(f.message.length).toBeGreaterThan(0)
    expect(f.message).not.toContain('VersionUnreadableError')
  })
  test('a worker-copied VersionUnreadableError (name only) is not retried', () => {
    const e = new Error('x'); e.name = 'VersionUnreadableError'
    expect(editorSaveFailure(e).retryable).toBe(false)
  })
  test('other errors stay retryable', () => {
    expect(editorSaveFailure(new Error('boom')).retryable).toBe(true)
  })
})
