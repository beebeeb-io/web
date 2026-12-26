import { describe, expect, test } from 'bun:test'
import { memberRename, writeErrorAction, type MemberContext } from '../src/lib/member-write'
import { VersionUnreadableError, type readNameMetadata } from '../src/lib/crypto'

// Deps are injected: mock.module is process-global in bun.
const ctx = { folderId: 'f', inviteId: 'i', folderKey: new Uint8Array(32), format: 'v1', level: 'edit', displayName: 'm', fileKeys: { a: 'wrapped' } } as unknown as MemberContext
const item = { id: 'a', name_encrypted: 'CURRENT', is_folder: false } as never

const readable = (async () => ({ name: 'old.txt', mimeType: 'text/plain', pin: 0 })) as unknown as typeof readNameMetadata

function deps(seal: (...a: unknown[]) => Promise<string>, readName = readable, onServer: () => Promise<never> = async () => item) {
  const sent: unknown[] = []
  const sealCalls: unknown[][] = []
  return {
    sent,
    sealCalls,
    d: {
      openKey: async (..._a: unknown[]) => new Uint8Array(32).fill(7),
      readName,
      seal: (...a: unknown[]) => { sealCalls.push(a); return seal(...a) },
      update: async (id: string, u: unknown) => { sent.push([id, u]); return { id } as never },
      getFile: async () => onServer(),
    },
  }
}

describe('memberRename carries the version commitment', () => {
  test('protected name: sealed by core with the current name and the file type it carries, sent via updateFile', async () => {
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
  test('sealed from the record the server has now, and from the listed one when there is no answer', async () => {
    const newer = deps(async () => 'SEALED', readable, async () => ({ id: 'a', name_encrypted: 'NEWER', is_folder: false }) as never)
    await memberRename(ctx, item, 'new.txt', newer.d)
    expect(newer.sealCalls[0].slice(1)).toEqual(['NEWER', 'new.txt', 'text/plain'])

    const offline = deps(async () => 'SEALED', readable, async () => { throw new Error('no answer') })
    await memberRename(ctx, item, 'new.txt', offline.d)
    expect(offline.sealCalls[0].slice(1)).toEqual(['CURRENT', 'new.txt', 'text/plain'])
  })
  test('a name whose type cannot be read is not sealed again without it', async () => {
    const t = deps(async () => 'SEALED', async () => { throw new Error('does not open') })
    await expect(memberRename(ctx, item, 'x', t.d)).rejects.toBeInstanceOf(VersionUnreadableError)
    expect(t.sealCalls).toEqual([])
    expect(t.sent).toEqual([])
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
