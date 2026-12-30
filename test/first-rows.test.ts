import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { setAuthIdentity } from '@beebeeb/shared'
import { mockModuleScoped } from './helpers/scoped-module-mock'

let token: string | null = null
let requests: Array<{ path: string; folder: string | null }> = []
let fail = false

const FILES = [{ id: 'f1' }]

await mockModuleScoped('../src/lib/api', import.meta.dir, {
  getToken: () => token,
  listFilesPage: async (opts: { parentId?: string } = {}) => {
    requests.push({ path: '/', folder: opts.parentId ?? null })
    if (fail) throw new Error('network down')
    return { files: FILES as never[], next_cursor: null }
  },
  getMediaFiles: async () => {
    requests.push({ path: '/photos', folder: null })
    if (fail) throw new Error('network down')
    return FILES as never[]
  },
})

const { askFirstRows, takeFirstRows, forgetFirstRows } = await import('../src/lib/first-rows')

const realNow = Date.now
let now = 1_000_000

function settle() {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

beforeEach(() => {
  token = null
  requests = []
  fail = false
  now = 1_000_000
  Date.now = () => now
  forgetFirstRows()
  setAuthIdentity(null)
})

afterEach(() => {
  Date.now = realNow
  forgetFirstRows()
  setAuthIdentity(null)
})

describe('keep the first list beside who is signed in', () => {
  test('the kept answer is given once', async () => {
    askFirstRows('/', '')
    const first = takeFirstRows('folder:')
    expect(first).not.toBeNull()
    const rows = await first!.answer
    expect(rows?.files).toEqual(FILES as never[])
    expect(rows?.nextCursor).toBeNull()
    expect(takeFirstRows('folder:')).toBeNull()
  })

  test('a folder id opens its own list under its own key', async () => {
    const id = '12345678-1234-1234-1234-123456789abc'
    askFirstRows('/', `?folder=${id}`)
    expect(requests).toEqual([{ path: '/', folder: id }])
    expect(await takeFirstRows(`folder:${id}`)!.answer).not.toBeNull()
  })

  test('photos keeps its list under the media key', async () => {
    askFirstRows('/photos', '')
    expect(requests).toEqual([{ path: '/photos', folder: null }])
    expect((await takeFirstRows('media')!.answer)?.files).toEqual(FILES as never[])
  })

  test('another key gives null', () => {
    askFirstRows('/', '')
    expect(takeFirstRows('media')).toBeNull()
  })

  test('a second login gives null', () => {
    setAuthIdentity('user-a')
    askFirstRows('/', '')
    setAuthIdentity('user-b')
    expect(takeFirstRows('folder:')).toBeNull()
  })

  test('61 seconds later gives null', () => {
    askFirstRows('/', '')
    now += 61_000
    expect(takeFirstRows('folder:')).toBeNull()
  })

  test('a failed request gives null', async () => {
    fail = true
    askFirstRows('/', '')
    const answer = takeFirstRows('folder:')
    expect(answer).not.toBeNull()
    expect(await answer!.answer).toBeNull()
  })

  test('a token asks nothing', () => {
    token = 'legacy'
    askFirstRows('/', '')
    expect(requests).toEqual([])
    expect(takeFirstRows('folder:')).toBeNull()
  })

  test('a folder that is no id asks nothing', () => {
    askFirstRows('/', '?folder=../../etc')
    expect(requests).toEqual([])
    expect(takeFirstRows('folder:../../etc')).toBeNull()
  })

  test('the first answer of /auth/me keeps the list', async () => {
    setAuthIdentity(null)
    askFirstRows('/', '')
    setAuthIdentity('user-new')
    const answer = takeFirstRows('folder:')
    expect(answer).not.toBeNull()
    expect((await answer!.answer)?.files).toEqual(FILES as never[])
  })

  test('another key leaves the kept one for its own caller', () => {
    askFirstRows('/', '')
    expect(takeFirstRows('media')).toBeNull()
    expect(takeFirstRows('folder:')).not.toBeNull()
  })

  test('other addresses ask nothing', async () => {
    askFirstRows('/starred', '')
    await settle()
    expect(requests).toEqual([])
  })
})
