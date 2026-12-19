import { describe, expect, test } from 'bun:test'
import { memberRename, writeErrorAction, type MemberContext } from '../src/lib/member-write'
import { VersionUnreadableError } from '../src/lib/crypto'

// Deps are injected: mock.module is process-global in bun.
const ctx = { folderId: 'f', inviteId: 'i', folderKey: new Uint8Array(32), format: 'v1', level: 'edit', displayName: 'm', fileKeys: { a: 'wrapped' } } as unknown as MemberContext
const item = { id: 'a', name_encrypted: 'CURRENT', mime_type: 'text/plain', is_folder: false } as never

function deps(seal: (...a: unknown[]) => Promise<string>) {
  const sent: unknown[] = []
  const sealCalls: unknown[][] = []
  return {
    sent,
    sealCalls,
    d: {
      openKey: async (..._a: unknown[]) => new Uint8Array(32).fill(7),
      seal: (...a: unknown[]) => { sealCalls.push(a); return seal(...a) },
      update: async (id: string, u: unknown) => { sent.push([id, u]); return { id } as never },
    },
  }
}

describe('memberRename carries the version commitment', () => {
  test('protected name: sealed by core with the current name, sent via updateFile', async () => {
    const t = deps(async () => 'SEALED-PROTECTED')
    await memberRename(ctx, item, 'new.txt', t.d)
    expect(t.sealCalls[0].slice(1)).toEqual(['CURRENT', 'new.txt', 'text/plain'])
    expect(t.sent).toEqual([['a', { name_encrypted: 'SEALED-PROTECTED' }]])
  })
  test('legacy name stays plain (core returns a plain blob, sent as is)', async () => {
    const t = deps(async () => 'SEALED-PLAIN')
    await memberRename(ctx, item, 'x', t.d)
    expect(t.sent).toEqual([['a', { name_encrypted: 'SEALED-PLAIN' }]])
  })
  test('unreadable name: nothing sent, maps to report', async () => {
    const t = deps(async () => { throw new VersionUnreadableError() })
    let err: unknown
    try { await memberRename(ctx, item, 'x', t.d) } catch (e) { err = e }
    expect(err).toBeInstanceOf(VersionUnreadableError)
    expect(t.sent).toEqual([])
    expect(writeErrorAction(err)).toBe('report')
  })
})
