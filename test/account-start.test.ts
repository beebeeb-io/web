/** Who is signed in at the start: asked until the server answers, without locking or emptying this browser. */
import { describe, expect, test } from 'bun:test'
import { ApiError } from '@beebeeb/shared'
import { askWhoIsSignedIn, START_WAITS_MS, startProblemOf, type StartProblem } from '../src/lib/account-start'

describe('startProblemOf', () => {
  test('an ApiError with status 0 is offline, 429 and 500 and up are the server', () => {
    expect(startProblemOf(new ApiError('no line', 0))).toBe('offline')
    expect(startProblemOf(new ApiError('slow down', 429))).toBe('server')
    expect(startProblemOf(new ApiError('down', 500))).toBe('server')
    expect(startProblemOf(new ApiError('bad gateway', 502))).toBe('server')
    expect(startProblemOf(new ApiError('unavailable', 503))).toBe('server')
  })

  test('any other ApiError means the server answered, a plain error counts as offline', () => {
    expect(startProblemOf(new ApiError('unauthorized', 401))).toBeNull()
    expect(startProblemOf(new ApiError('forbidden', 403, 'account_suspended'))).toBeNull()
    expect(startProblemOf(new ApiError('not found', 404))).toBeNull()
    expect(startProblemOf(new TypeError('failed to fetch'))).toBe('offline')
    expect(startProblemOf('boom')).toBe('offline')
  })
})

describe('askWhoIsSignedIn', () => {
  test('an answer at once: no wait, no problem told', async () => {
    let asks = 0
    const problems: (StartProblem | null)[] = []
    let waits = 0
    const answer = await askWhoIsSignedIn({
      ask: async () => {
        asks++
        return { user_id: 'u1' }
      },
      wait: async () => {
        waits++
      },
      onProblem: (p) => problems.push(p),
      wanted: () => true,
    })
    expect(answer).toEqual({ user: { user_id: 'u1' } })
    expect(asks).toBe(1)
    expect(waits).toBe(0)
    expect(problems).toEqual([])
  })

  test('401 gives no user, no problem and no second ask', async () => {
    let asks = 0
    const problems: (StartProblem | null)[] = []
    const err = new ApiError('unauthorized', 401)
    const answer = await askWhoIsSignedIn({
      ask: async () => {
        asks++
        throw err
      },
      wait: async () => {
        throw new Error('no wait expected')
      },
      onProblem: (p) => problems.push(p),
      wanted: () => true,
    })
    expect(answer).toEqual({ user: null, error: err })
    expect(asks).toBe(1)
    expect(problems).toEqual([])
  })

  test('offline twice and then a user: that user, one offline problem and a last null', async () => {
    let asks = 0
    const problems: (StartProblem | null)[] = []
    const waits: number[] = []
    const answer = await askWhoIsSignedIn({
      ask: async () => {
        asks++
        if (asks <= 2) throw new ApiError('no line', 0)
        return { user_id: 'u2' }
      },
      wait: async (ms) => {
        waits.push(ms)
      },
      onProblem: (p) => problems.push(p),
      wanted: () => true,
    })
    expect(answer).toEqual({ user: { user_id: 'u2' } })
    expect(asks).toBe(3)
    expect(waits).toEqual([START_WAITS_MS[0], START_WAITS_MS[1]])
    expect(problems).toEqual(['offline', null])
  })

  test('one failed ask is not told', async () => {
    let asks = 0
    const problems: (StartProblem | null)[] = []
    const answer = await askWhoIsSignedIn({
      ask: async () => {
        asks++
        if (asks === 1) throw new ApiError('down', 503)
        return { user_id: 'u3' }
      },
      wait: async () => {},
      onProblem: (p) => problems.push(p),
      wanted: () => true,
    })
    expect(answer).toEqual({ user: { user_id: 'u3' } })
    expect(problems).toEqual([])
  })

  test('503 twice is told as the server', async () => {
    let asks = 0
    const problems: (StartProblem | null)[] = []
    const answer = await askWhoIsSignedIn({
      ask: async () => {
        asks++
        if (asks <= 2) throw new ApiError('down', 503)
        return { user_id: 'u3' }
      },
      wait: async () => {},
      onProblem: (p) => problems.push(p),
      wanted: () => true,
    })
    expect(answer).toEqual({ user: { user_id: 'u3' } })
    expect(problems).toEqual(['server', null])
  })

  test('the waits follow START_WAITS_MS and the last one repeats', async () => {
    const seen: number[] = []
    let asks = 0
    const answer = await askWhoIsSignedIn({
      ask: async () => {
        asks++
        if (asks <= 8) throw new ApiError('down', 500)
        return { user_id: 'u4' }
      },
      wait: async (ms) => {
        seen.push(ms)
      },
      onProblem: () => {},
      wanted: () => true,
    })
    expect(answer).toEqual({ user: { user_id: 'u4' } })
    expect(seen).toEqual([
      ...START_WAITS_MS,
      START_WAITS_MS[START_WAITS_MS.length - 1],
      START_WAITS_MS[START_WAITS_MS.length - 1],
      START_WAITS_MS[START_WAITS_MS.length - 1],
    ])
  })

  test('wanted false after a wait returns null without asking again', async () => {
    let asks = 0
    let wanted = true
    const answer = await askWhoIsSignedIn({
      ask: async () => {
        asks++
        throw new ApiError('no line', 0)
      },
      wait: async () => {
        wanted = false
      },
      onProblem: () => {},
      wanted: () => wanted,
    })
    expect(answer).toBeNull()
    expect(asks).toBe(1)
  })
})
