import { describe, expect, test } from 'bun:test'
import { bumpAuthGeneration, setAuthIdentity } from '@beebeeb/shared'
import { clearNameCache } from '../src/lib/name-cache'
import {
  UNDO_DONE_TITLE,
  UNDO_PARTIAL_DESCRIPTION,
  UNDO_PARTIAL_TITLE,
  UNDO_RESTORE_LANES,
  UNDO_SELECTION_MAX,
  SHARED_TRASH_SENTENCE,
  capturePlaces,
  captureUndoIdentity,
  createUndoTrash,
  isInBackups,
  isUndoIdentityCurrent,
  placesInTree,
  putRowsAt,
  trashDescription,
  undoGuard,
  undoTrash,
  withSharedNotice,
  type UndoTrashPorts,
} from '../src/pages/drive/undo-trash'

interface Row { id: string; name: string }
interface Node { parent_id: string | null; is_trashed: boolean }

function row(id: string, name = id): Row { return { id, name } }

function portsFor(options: {
  restore?: (id: string) => Promise<unknown>
  allowed?: () => boolean
} = {}) {
  const calls = {
    putBack: [] as string[][],
    takeOut: [] as string[][],
    restored: [] as string[],
    toasts: [] as { title?: string; description?: string; danger?: boolean }[],
    after: [] as { restored: string[]; failed: string[] }[],
  }
  const ports: UndoTrashPorts = {
    isStillAllowed: options.allowed ?? (() => true),
    putBack: (ids) => { calls.putBack.push([...ids]) },
    takeOut: (ids) => { calls.takeOut.push([...ids]) },
    restore: async (id) => {
      calls.restored.push(id)
      return options.restore ? options.restore(id) : { complete: true, remaining: null }
    },
    showToast: (toast) => { calls.toasts.push(toast) },
    afterRestore: (restored, failed) => { calls.after.push({ restored: [...restored], failed: [...failed] }) },
  }
  return { calls, ports }
}

describe('undo trash', () => {
  test('one: puts the row back and restores it', async () => {
    const { calls, ports } = portsFor()
    const result = await undoTrash(['a'], ports)
    expect(calls.putBack).toEqual([['a']])
    expect(calls.restored).toEqual(['a'])
    expect(calls.takeOut).toEqual([])
    expect(calls.toasts).toEqual([{ icon: 'check', title: UNDO_DONE_TITLE }])
    expect(calls.after).toEqual([{ restored: ['a'], failed: [] }])
    expect(result).toEqual({ restored: ['a'], failed: [], skipped: false })
  })

  test('many: at most four restore at once and all come back', async () => {
    const ids = Array.from({ length: 12 }, (_, i) => `f${i}`)
    let active = 0
    let peak = 0
    const { calls, ports } = portsFor({
      restore: async () => {
        active += 1
        peak = Math.max(peak, active)
        await new Promise((resolve) => setTimeout(resolve, 4))
        active -= 1
        return { complete: true, remaining: null }
      },
    })
    const result = await undoTrash(ids, ports)
    expect(peak).toBeLessThanOrEqual(UNDO_RESTORE_LANES)
    expect(result.restored.length).toBe(12)
    expect(result.failed).toEqual([])
    expect(calls.putBack).toEqual([ids])
    expect(calls.takeOut).toEqual([])
    expect(calls.toasts).toEqual([{ icon: 'check', title: UNDO_DONE_TITLE }])
  })

  test('one that is gone counts as restored and is no error', async () => {
    const { calls, ports } = portsFor({
      restore: async (id) => {
        if (id === 'gone') {
          const err = Object.assign(new Error('Not found'), { status: 404 })
          throw err
        }
        return { complete: true, remaining: null }
      },
    })
    const result = await undoTrash(['here', 'gone'], ports)
    expect(result.restored.sort()).toEqual(['gone', 'here'])
    expect(result.failed).toEqual([])
    expect(calls.takeOut).toEqual([])
    expect(calls.toasts).toEqual([{ icon: 'check', title: UNDO_DONE_TITLE }])
  })

  test('a large folder that comes back in parts counts as done', async () => {
    const { calls, ports } = portsFor({
      restore: async () => ({ complete: false, remaining: 120 }),
    })
    const result = await undoTrash(['big'], ports)
    expect(result.restored).toEqual(['big'])
    expect(result.failed).toEqual([])
    expect(calls.toasts).toEqual([{ icon: 'check', title: UNDO_DONE_TITLE }])
  })

  test('a failure takes the failed row out again and says the rest is in the Trash', async () => {
    const { calls, ports } = portsFor({
      restore: async (id) => {
        if (id === 'bad') throw Object.assign(new Error('Server error'), { status: 500 })
        return { complete: true, remaining: null }
      },
    })
    const result = await undoTrash(['good', 'bad'], ports)
    expect(result.restored).toEqual(['good'])
    expect(result.failed).toEqual(['bad'])
    expect(calls.putBack).toEqual([['good', 'bad']])
    expect(calls.takeOut).toEqual([['bad']])
    expect(calls.toasts).toEqual([{
      icon: 'x',
      title: UNDO_PARTIAL_TITLE,
      description: UNDO_PARTIAL_DESCRIPTION,
      danger: true,
    }])
    expect(calls.after).toEqual([{ restored: ['good'], failed: ['bad'] }])
  })

  test('a file whose folder is in the Trash by now stays there with it', async () => {
    const tree = new Map<string, Node>([
      ['folder', { parent_id: null, is_trashed: false }],
      ['file', { parent_id: 'folder', is_trashed: false }],
    ])
    const place = placesInTree([{ id: 'file', parent_id: 'folder' }], (id) => tree.get(id))
    // A fresh list of the account no longer names what is in the Trash.
    tree.clear()
    const { calls, ports } = portsFor()
    const result = await undoTrash(['file'], { ...ports, ...place })
    expect(calls.restored).toEqual([])
    expect(result.failed).toEqual(['file'])
    expect(calls.takeOut).toEqual([['file']])
  })

  test('a folder comes back before the file in it', async () => {
    const tree = new Map<string, Node>([
      ['folder', { parent_id: null, is_trashed: false }],
      ['between', { parent_id: 'folder', is_trashed: false }],
      ['file', { parent_id: 'between', is_trashed: false }],
    ])
    const place = placesInTree([{ id: 'file' }, { id: 'folder' }], (id) => tree.get(id))
    tree.clear()
    const { calls, ports } = portsFor()
    const result = await undoTrash(['file', 'folder'], { ...ports, ...place })
    expect(calls.restored).toEqual(['folder', 'file'])
    expect(result.failed).toEqual([])
  })

  test('undo works once', async () => {
    const { calls, ports } = portsFor()
    const undo = createUndoTrash(['a'], ports)
    undo()
    undo()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(calls.restored).toEqual(['a'])
    expect(calls.putBack.length).toBe(1)
    expect(calls.toasts.length).toBe(1)
  })

  test('another account makes the undo invalid', async () => {
    setAuthIdentity('account-a')
    try {
      const identity = captureUndoIdentity('account-a')
      const unlocked = (userId: string) => userId === 'account-a'
      expect(isUndoIdentityCurrent(identity, unlocked)).toBe(true)
      const undone = portsFor({ allowed: undoGuard(identity, unlocked) })
      setAuthIdentity('account-b')
      expect(isUndoIdentityCurrent(identity, unlocked)).toBe(false)
      await undoTrash(['a'], undone.ports)
      expect(undone.calls.restored).toEqual([])
      expect(undone.calls.putBack).toEqual([])
      expect(undone.calls.restored).toEqual([])
      expect(undone.calls.toasts).toEqual([])
    } finally {
      setAuthIdentity(null)
    }
  })

  test('a sign-in or a lock makes the undo invalid', async () => {
    setAuthIdentity('account-a')
    try {
      const identity = captureUndoIdentity('account-a')
      expect(isUndoIdentityCurrent(identity, () => true)).toBe(true)
      bumpAuthGeneration()
      expect(isUndoIdentityCurrent(identity, () => true)).toBe(false)

      const again = captureUndoIdentity('account-a')
      expect(isUndoIdentityCurrent(again, () => true)).toBe(true)
      clearNameCache()
      expect(isUndoIdentityCurrent(again, () => true)).toBe(false)

      const locked = captureUndoIdentity('account-a')
      expect(isUndoIdentityCurrent(locked, () => false)).toBe(false)
    } finally {
      setAuthIdentity(null)
    }
  })

  test('rows go back at the place they had', () => {
    const rows = [row('a'), row('b'), row('c'), row('d')]
    const places = capturePlaces(rows, ['b', 'd'])
    expect(places.map((p) => [p.row.id, p.index])).toEqual([['b', 1], ['d', 3]])
    const left = [row('a'), row('c')]
    const back = putRowsAt(left, places)
    expect(back.map((r) => r.id)).toEqual(['a', 'b', 'c', 'd'])
    expect(putRowsAt(back, places).map((r) => r.id)).toEqual(['a', 'b', 'c', 'd'])
  })

  test('shared folder words', () => {
    expect(trashDescription('Holiday', false)).toBe('Holiday')
    expect(trashDescription('Holiday', true)).toBe(`Holiday. ${SHARED_TRASH_SENTENCE}`)
    expect(withSharedNotice('2 files moved to Trash', true)).toBe(`2 files moved to Trash. ${SHARED_TRASH_SENTENCE}`)
    expect(withSharedNotice('2 files moved to Trash', false)).toBe('2 files moved to Trash')
  })

  test('backups and what lies in it is never undoable', () => {
    const nodes: Record<string, { parent_id: string | null; system_role?: string | null }> = {
      root: { parent_id: null, system_role: 'backups_root' },
      device: { parent_id: 'root' },
      file: { parent_id: 'device' },
    }
    const getNode = (id: string) => nodes[id]
    expect(isInBackups('root', { is_folder: true, parent_id: null, system_role: 'backups_root' }, getNode)).toBe(true)
    expect(isInBackups('file', { is_folder: false, parent_id: 'device' }, getNode)).toBe(true)
    expect(isInBackups('other', { is_folder: false, parent_id: null }, getNode)).toBe(false)
    expect(UNDO_SELECTION_MAX).toBe(500)
  })
})
