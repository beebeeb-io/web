/** What a person reads about a member's upload that did not end well. */
import { describe, expect, test } from 'bun:test'
import type { MemberUploadTask } from '../src/lib/member-write'

const { uploadProblem } = await import('../src/lib/member-uploads')

const task = (relativePath: string, unsure = false) => ({ relativePath, unsure }) as MemberUploadTask

describe('uploadProblem', () => {
  test('nothing went wrong: nothing to read', () => {
    expect(uploadProblem({ added: 2, failed: [] }, [])).toBeNull()
  })

  test('names the files that are not there, also those the browser could not read', () => {
    expect(uploadProblem({ added: 1, failed: [task('Trip/a.jpg')] }, ['Trip/b.jpg'])).toBe(
      '2 files could not be uploaded: Trip/a.jpg, Trip/b.jpg.',
    )
  })

  test('a file without an answer is not reported as missing', () => {
    const text = uploadProblem({ added: 0, failed: [task('a.jpg', true)] }, [])
    expect(text).toContain("it isn't clear whether this file arrived: a.jpg.")
    expect(text).not.toContain('could not be uploaded')
  })
})
