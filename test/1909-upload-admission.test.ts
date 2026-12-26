import { afterEach, expect, test } from 'bun:test'
import { setExpectedUserProvider } from '@beebeeb/shared'
import { installMocks, cap, echo, resetCaptures, resetEchoes } from './helpers/upload-share-mocks'
await installMocks()
afterEach(() => setExpectedUserProvider(null))

for (const nextOwner of ['user-b', null]) {
  test(`1909: queued upload without a signal rejects when vault owner becomes ${nextOwner}`, async () => {
    resetCaptures()
    resetEchoes()
    let owner: string | null = 'user-a'
    setExpectedUserProvider(() => owner)
    const { encryptedUpload } = await import('../src/lib/encrypted-upload')
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    // Hold the first PUTs so the admission queue is observable without a signal.
    echo.chunkGate = gate
    const jobs = Array.from({ length: 5 }, (_, i) => encryptedUpload(
      new File([new Uint8Array([1, 2, 3, 4])], `${i}.txt`), `${i}`,
      new Uint8Array([1]), new Uint8Array([9]), undefined, undefined, undefined, undefined,
    ))
    const done = Promise.allSettled(jobs)
    try {
      await new Promise(r => setTimeout(r, 30))
      expect(cap.initCalls.length).toBe(4)
      owner = nextOwner
    } finally { release(); echo.chunkGate = null }
    const results = await done
    expect(results[4].status).toBe('rejected')
    if (results[4].status === 'rejected') expect(results[4].reason.name).toBe('AbortError')
    expect(cap.initCalls.length).toBe(4)
  })
}

test('1909: upload admission is shared and cancels a queued file before init', async () => {
  resetCaptures()
  resetEchoes()
  const { encryptedUpload } = await import('../src/lib/encrypted-upload')
  let release!: () => void
  const gate = new Promise<void>(r => { release = r })
  echo.chunkGate = gate
  const abort = new AbortController()
  const jobs = Array.from({ length: 7 }, (_, i) => encryptedUpload(
    new File([new Uint8Array([1,2,3,4])], `${i}.txt`), `${i}`,
    new Uint8Array([1]), new Uint8Array([9]), undefined, undefined, undefined, undefined,
    i === 5 ? abort.signal : undefined,
  ))
  const done = Promise.allSettled(jobs)
  try {
    await new Promise(r => setTimeout(r, 30))
    expect(cap.initCalls.length).toBe(4)
    abort.abort()
    await new Promise(r => setTimeout(r, 0))
  } finally { abort.abort(); release(); echo.chunkGate = null }
  const results = await done
  expect(results.filter(r => r.status === 'fulfilled').length).toBe(6)
  expect(results[5].status).toBe('rejected')
  expect(cap.initCalls.length).toBe(6)
})
