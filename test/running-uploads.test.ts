/** An upload counts as running while some tab holds it, and as paused once nobody does. */
import { afterEach, describe, expect, test } from 'bun:test'
import { preserveGlobals, setGlobal } from './helpers/scoped-global'
import { failedCount, holdFailed, holdUpload, releaseAllFailed, releaseFailed, runningUploads } from '../src/lib/running-uploads'

// Other files of the same run take the global navigator away.
preserveGlobals('navigator')
if (typeof navigator === 'undefined') setGlobal('navigator', {})

const original = Object.getOwnPropertyDescriptor(navigator, 'locks')
const setLocks = (value: unknown) => Object.defineProperty(navigator, 'locks', { value, configurable: true })
afterEach(() => {
  releaseAllFailed()
  if (original) Object.defineProperty(navigator, 'locks', original)
  else delete (navigator as { locks?: unknown }).locks
})

describe('running uploads', () => {
  test('without Web Locks the uploads of this tab are known', async () => {
    setLocks(undefined)
    const release = holdUpload('f')
    const again = holdUpload('f')
    release()
    release()
    expect(await runningUploads()).toEqual(new Set(['f']))
    again()
    expect(await runningUploads()).toEqual(new Set())
  })

  test('another tab\'s upload is seen through its lock, and the lock is held until release', async () => {
    let settled = false
    setLocks({
      request: async (_name: string, _options: unknown, run: () => Promise<void>) => { await run(); settled = true },
      query: async () => ({ held: [{ name: 'beebeeb-upload:other' }, { name: 'something-else' }] }),
    })
    expect(await runningUploads()).toEqual(new Set(['other']))
    const release = holdUpload('f')
    await Promise.resolve()
    expect(settled).toBe(false)
    release()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(settled).toBe(true)
  })
})

describe('failed uploads', () => {
  test('a failed card stays held until it is released', async () => {
    setLocks(undefined)
    holdFailed('card', ['a', 'b'])
    expect(await runningUploads()).toEqual(new Set(['a', 'b']))
    releaseFailed('card')
    expect(await runningUploads()).toEqual(new Set())
    expect(failedCount()).toBe(0)
  })

  test('a second failure of a card takes the place of the first', async () => {
    setLocks(undefined)
    holdFailed('card', ['a'])
    holdFailed('card', ['b'])
    expect(await runningUploads()).toEqual(new Set(['b']))
    expect(failedCount()).toBe(1)
    releaseFailed('card')
    expect(await runningUploads()).toEqual(new Set())
  })

  test('every failed card counts, also one that never got a file id', async () => {
    setLocks(undefined)
    holdFailed('one', ['a'])
    holdFailed('two', [])
    expect(failedCount()).toBe(2)
    releaseFailed('unknown')
    expect(failedCount()).toBe(2)
    releaseAllFailed()
    expect(failedCount()).toBe(0)
    expect(await runningUploads()).toEqual(new Set())
  })

  test('a running attempt of the same file stays held when the card is released', async () => {
    setLocks(undefined)
    holdFailed('card', ['a'])
    const release = holdUpload('a')
    releaseFailed('card')
    expect(await runningUploads()).toEqual(new Set(['a']))
    release()
    expect(await runningUploads()).toEqual(new Set())
  })
})
