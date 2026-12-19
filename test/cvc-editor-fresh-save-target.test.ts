import { expect, test } from 'bun:test'
import { freshSaveTargetFor } from '../src/lib/owner-save-target'

const stale: any = { id: 'f1', name_encrypted: 'OLD', file_request_id: null, sender_ephemeral_pubkey: null, wrapped_content_key: null }
const fresh: any = { ...stale, name_encrypted: 'NEW-N2' }

test('same-row save takes replaceOf.nameEncrypted from a fresh row, not the stale prop', async () => {
  let fetched = 0
  const { target, current } = await freshSaveTargetFor({
    file: stale, targetFileId: 'f1', masterKey: new Uint8Array(32),
    fetchFile: async (id: string) => { fetched++; expect(id).toBe('f1'); return fresh },
  })
  expect(fetched).toBe(1)
  expect(target.replaceOf?.nameEncrypted).toBe('NEW-N2')
  expect(current).toBe(fresh)
})

test('Keep Both does not fetch', async () => {
  const { target, current } = await freshSaveTargetFor({
    file: stale, targetFileId: undefined, masterKey: new Uint8Array(32),
    mint: async () => ({ idText: 'n1', tag: new Uint8Array(1) }) as any,
    fetchFile: async () => { throw new Error('no fetch') },
  })
  expect(target.replaceOf).toBeUndefined()
  expect(current).toBe(stale)
})
