/**
 * The abandon the server offers is file-wide, so a 409 on a resumed upload's init may only abandon when it
 * proves the open session is ours or stale. Another client's live session is never abandoned.
 */
import { describe, expect, test } from 'bun:test'
import { ApiError } from '@beebeeb/shared'
import { FileChangedElsewhereError, initOverOwnSession } from '../src/lib/upload-resume'

/** The server model: a file holds at most one session; init 409s while a live one is open; abandon is file-wide. */
function server(open: { id: string; expired: boolean } | null, body: 'bare' | 'named' = 'bare') {
  const log: string[] = []
  return {
    log,
    get open() { return open },
    init: async () => {
      log.push('init')
      if (open && !open.expired) {
        throw new ApiError('upload is already in progress for this file', 409, undefined,
          body === 'named' ? { upload_session_id: open.id } : undefined)
      }
      open = { id: 'new', expired: false }
    },
    abandon: async () => { log.push('abandon'); open = null },
  }
}

describe('init over a stored session of ours', () => {
  test("another client's live session is not abandoned: a plain message, its upload survives", async () => {
    const s = server({ id: 'OTHER', expired: false })
    await expect(initOverOwnSession(s.init, s.abandon, 'MINE')).rejects.toBeInstanceOf(FileChangedElsewhereError)
    expect(s.log).toEqual(['init'])
    expect(s.open).toEqual({ id: 'OTHER', expired: false })
  })

  test("a 409 naming another client's session is not abandoned either", async () => {
    const s = server({ id: 'OTHER', expired: false }, 'named')
    await expect(initOverOwnSession(s.init, s.abandon, 'MINE')).rejects.toThrow(/changed somewhere else/)
    expect(s.log).toEqual(['init'])
    expect(s.open?.id).toBe('OTHER')
  })

  test('a 409 naming our own stored session: abandon it, retry succeeds', async () => {
    const s = server({ id: 'MINE', expired: false }, 'named')
    await initOverOwnSession(s.init, s.abandon, 'MINE')
    expect(s.log).toEqual(['init', 'abandon', 'init'])
    expect(s.open?.id).toBe('new')
  })

  test('a 409 saying the lease expired: abandon, retry succeeds', async () => {
    const s = server(null)
    let first = true
    const init = async () => {
      s.log.push('init')
      if (first) { first = false; throw new ApiError('in progress', 409, undefined, { lease_expired: true }) }
    }
    await initOverOwnSession(init, s.abandon, 'MINE')
    expect(s.log).toEqual(['init', 'abandon', 'init'])
  })

  test('a 409 about the replaced version keeps its own reason, nothing abandoned', async () => {
    const s = server(null)
    const stale = async () => { throw new ApiError('stale base version for replacement upload', 409) }
    await expect(initOverOwnSession(stale, s.abandon, 'MINE')).rejects.toThrow('stale base version')
    expect(s.log).toEqual([])
  })

  test('a non-409 error passes through untouched', async () => {
    const s = server(null)
    const boom = async () => { throw new ApiError('nope', 500) }
    await expect(initOverOwnSession(boom, s.abandon, 'MINE')).rejects.toThrow('nope')
    expect(s.log).toEqual([])
  })
})
