import { describe, expect, test } from 'bun:test'
import { ApiError } from '../src/lib/api'
import { FILE_CHANGED_ELSEWHERE_COPY, initOverOwnSession } from '../src/lib/upload-resume'
import { userFriendlyError } from '../src/lib/user-friendly-error'

describe('paused-resume meets another client\'s live session (409)', () => {
  test('the toast text is the "changed somewhere else" copy, nothing abandoned', async () => {
    let abandoned = 0
    const other = new ApiError('upload is already in progress for this file', 409)
    let thrown: unknown
    try {
      await initOverOwnSession(
        async () => { throw other },
        async () => { abandoned++ },
        'our-session',
      )
    } catch (e) {
      thrown = e
    }
    expect(abandoned).toBe(0)
    expect(userFriendlyError(thrown)).toBe(FILE_CHANGED_ELSEWHERE_COPY)
  })
})
