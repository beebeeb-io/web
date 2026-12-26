/**
 * `photo-dates-move.ts`: the day of a file from an older app goes into its sealed record, a page at a time. Everything
 * a run needs is a stub here, the waits too: they are written down and end at once.
 */
import { beforeEach, describe, expect, test } from 'bun:test'
import { ApiError, type DriveFile, type SyncNode } from '../src/lib/api'
import type { ClientDateMove, ClientDateRow } from '../src/lib/api-library'
import { clearNameCache } from '../src/lib/name-cache'
import { clearOwnerRepairReadOnly, markOwnerRepairReadOnly } from '../src/lib/owner-repair'
import { movePhotoDates, startPhotoDatesMove, type PhotoDatesDeps } from '../src/lib/photo-dates-move'
import type { RequestContentSource } from '../src/lib/request-row'
import { preserveGlobals, setGlobal } from './helpers/scoped-global'

// Other files of the same run take the global navigator away.
preserveGlobals('localStorage', 'navigator')
if (typeof navigator === 'undefined') setGlobal('navigator', {})

const KEY = new Uint8Array(32).fill(7)

const row = (n: number): ClientDateRow => ({
  id: `00000000-0000-4000-8000-00000000000${n}`,
  name_encrypted: `{"sealed":${n}}`,
  created_at: `2019-05-0${n}T10:00:00.250000+00:00`,
})

const wasOf = (n: number) => new Bun.CryptoHasher('sha256').update(row(n).name_encrypted).digest('hex')

/** What goes to the server for a file that takes its day. */
const moved = (n: number): ClientDateMove => ({
  id: row(n).id,
  was: wasOf(n),
  name_encrypted: `${row(n).name_encrypted}+${Date.UTC(2019, 4, n, 10, 0, 0, 250)}`,
})

/** A run over these pages; `over` takes the place of a part. */
function stubs(pages: ClientDateRow[][], over: Partial<PhotoDatesDeps> = {}) {
  const asked: (string | undefined)[] = []
  const sent: ClientDateMove[][] = []
  const slept: number[] = []
  const deps: PhotoDatesDeps = {
    getClientDates: async (after) => {
      asked.push(after)
      return pages[asked.length - 1] ?? []
    },
    moveClientDates: async (rows) => {
      sent.push(rows)
      return { done: rows.map(({ id }) => id), skipped: [] }
    },
    getNode: (id) => ({ id, name_encrypted: 'an older text' }) as SyncNode,
    getFile: async (id) => ({ id, name_encrypted: 'an older text' }) as DriveFile,
    keyFor: async () => KEY,
    addNameDay: async (_key, name, takenMs) => `${name}+${takenMs}`,
    readNames: async () => new Map(),
    sleep: async (ms) => {
      slept.push(ms)
    },
    stillOpen: () => true,
    ...over,
  }
  return { deps, asked, sent, slept }
}

beforeEach(() => {
  // A new vault session, as after a lock.
  clearNameCache()
  clearOwnerRepairReadOnly()
  setGlobal('localStorage', { getItem: () => null })
})

describe('movePhotoDates', () => {
  test('goes through every page, five seconds apart, and an empty one is the end', async () => {
    const { deps, asked, sent, slept } = stubs([[row(1), row(2)], [row(3)]])
    await movePhotoDates(deps)
    expect(asked).toEqual([undefined, row(2).id, row(3).id])
    expect(sent).toEqual([[moved(1), moved(2)], [moved(3)]])
    expect(slept).toEqual([5_000, 5_000])
  })

  test('a row comes from the tree, or for a file in Trash from the server, with the name of the page', async () => {
    const keysFor: unknown[] = []
    const { deps, sent } = stubs([[row(1), row(2), row(3)]], {
      getNode: (id) => (id === row(1).id ? ({ id, name_encrypted: 'older', is_starred: true } as SyncNode) : undefined),
      getFile: async (id) => {
        if (id === row(3).id) throw new ApiError('Not found', 404)
        return { id, name_encrypted: 'older', is_trashed: true } as unknown as DriveFile
      },
      keyFor: async (asked) => {
        keysFor.push(asked)
        return KEY
      },
    })
    await movePhotoDates(deps)
    expect(keysFor).toEqual([
      { id: row(1).id, name_encrypted: row(1).name_encrypted, is_starred: true },
      { id: row(2).id, name_encrypted: row(2).name_encrypted, is_trashed: true },
    ])
    expect(sent).toEqual([[moved(1), moved(2)]])
  })

  test('a row without a key to seal with is left out, an empty list is not sent, and the next page follows', async () => {
    const reader = { name: 'a.jpg' } as RequestContentSource
    markOwnerRepairReadOnly(row(3).id)
    const { deps, asked, sent } = stubs([[row(1), row(2), row(3)], [row(4)]], {
      keyFor: async ({ id }) => {
        if (id === row(1).id) throw new Error('no key now')
        return id === row(2).id ? reader : KEY
      },
    })
    await movePhotoDates(deps)
    expect(asked).toEqual([undefined, row(3).id, row(4).id])
    expect(sent).toEqual([[moved(4)]])
  })

  test('a record with a day goes without a new name, and one that can take none is left out', async () => {
    const { deps, sent } = stubs([[row(1), row(2), row(3)]], {
      addNameDay: async (_key, name, takenMs) => (name === row(3).name_encrypted ? `${name}+${takenMs}` : name),
      // 1 January 1970 is a day too.
      readNames: async (rows) =>
        new Map(rows.map(({ id }) => [id, { name: 'a.jpg', mimeType: null, takenMs: id === row(1).id ? 0 : null }])),
    })
    await movePhotoDates(deps)
    expect(sent).toEqual([[{ id: row(1).id, was: wasOf(1) }, moved(3)]])
  })

  test.each([400, 404, 405])('a server without this list (%i) is asked once', async (status) => {
    let calls = 0
    const { deps, sent, slept } = stubs([], {
      getClientDates: async () => {
        calls += 1
        throw new ApiError('Not here', status)
      },
    })
    await movePhotoDates(deps)
    expect(calls).toBe(1)
    expect(sent).toEqual([])
    expect(slept).toEqual([])
  })

  test('an empty first page ends it at once', async () => {
    const { deps, asked, sent, slept } = stubs([])
    await movePhotoDates(deps)
    expect(asked).toEqual([undefined])
    expect(sent).toEqual([])
    expect(slept).toEqual([])
  })

  test('a failed call is made again after a minute, five times at most', async () => {
    let calls = 0
    const { deps, slept } = stubs([], {
      getClientDates: async () => {
        calls += 1
        throw new ApiError('Down', 503)
      },
    })
    await movePhotoDates(deps)
    expect(calls).toBe(6)
    expect(slept).toEqual([60_000, 60_000, 60_000, 60_000, 60_000])
  })

  test('goes on when a failed call is answered later', async () => {
    const tries: ClientDateMove[][] = []
    const { deps, asked, slept } = stubs([[row(1)], [row(2)]], {
      moveClientDates: async (rows) => {
        tries.push(rows)
        if (tries.length === 1) throw new ApiError('Could not reach the server', 0)
        return { done: [], skipped: [] }
      },
    })
    await movePhotoDates(deps)
    expect(tries).toEqual([[moved(1)], [moved(1)], [moved(2)]])
    expect(asked).toEqual([undefined, row(1).id, row(2).id])
    expect(slept).toEqual([60_000, 5_000, 5_000])
  })

  test('a connection that drops in the middle of a page: one failed call, and the page again later', async () => {
    let calls = 0
    const { deps, sent, slept } = stubs([[row(1), row(2)]], {
      getNode: () => undefined,
      getFile: async (id) => {
        calls += 1
        if (calls === 1) throw new ApiError('Could not reach the server', 0)
        return { id, name_encrypted: 'older' } as DriveFile
      },
    })
    await movePhotoDates(deps)
    expect(calls).toBe(3)
    expect(sent).toEqual([[moved(1), moved(2)]])
    expect(slept).toEqual([60_000, 5_000])
  })

  test('without a connection nothing is asked', async () => {
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false })
    try {
      const { deps, asked, slept } = stubs([[row(1)]])
      await movePhotoDates(deps)
      expect(asked).toEqual([])
      expect(slept).toEqual([60_000, 60_000, 60_000, 60_000, 60_000])
    } finally {
      delete (navigator as { onLine?: boolean }).onLine
    }
  })

  test('a lock in the middle of a page: nothing more is asked or sent', async () => {
    let open = true
    const { deps, asked, sent } = stubs([[row(1)], [row(2), row(3)], [row(4)]], {
      keyFor: async ({ id }) => {
        if (id === row(2).id) open = false
        return KEY
      },
      stillOpen: () => open,
    })
    await movePhotoDates(deps)
    expect(asked).toEqual([undefined, row(1).id])
    expect(sent).toEqual([[moved(1)]])
  })
})

describe('startPhotoDatesMove', () => {
  const settled = () => new Promise((done) => setTimeout(done, 20))

  test('begins half a minute after the call, and a second call does nothing', async () => {
    const { deps, asked, slept } = stubs([])
    startPhotoDatesMove('account-1', deps)
    startPhotoDatesMove('account-1', deps)
    await settled()
    expect(slept).toEqual([30_000])
    expect(asked).toEqual([undefined])
  })

  test('a lock ends the run, and the next call goes on with what is left', async () => {
    let locked = false
    const { deps, asked } = stubs([[row(1)], [row(2)]], {
      moveClientDates: async () => {
        // What a lock does.
        if (!locked) clearNameCache()
        locked = true
        return { done: [], skipped: [] }
      },
    })
    startPhotoDatesMove('account-1', deps)
    await settled()
    expect(asked).toEqual([undefined])
    startPhotoDatesMove('account-1', deps)
    await settled()
    expect(asked).toEqual([undefined, undefined, row(2).id])
  })

  test('one tab at a time: another tab that has it keeps it', async () => {
    const wanted: unknown[] = []
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: {
        request: async (name: string, options: LockOptions, run: (lock: Lock | null) => Promise<void>) => {
          wanted.push([name, options])
          return run(null)
        },
      },
    })
    try {
      const { deps, asked } = stubs([[row(1)]])
      startPhotoDatesMove('account-1', deps)
      await settled()
      expect(wanted).toEqual([['beebeeb-photo-dates', { ifAvailable: true }]])
      expect(asked).toEqual([])
    } finally {
      delete (navigator as { locks?: LockManager }).locks
    }
  })

  test('does not begin in a support view', async () => {
    setGlobal('localStorage', { getItem: () => '1' })
    const { deps, asked, slept } = stubs([[row(1)]])
    startPhotoDatesMove('account-1', deps)
    await settled()
    expect(slept).toEqual([])
    expect(asked).toEqual([])
  })
})
