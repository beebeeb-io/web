/**
 * A failed chunk PUT or a failed `complete` leaves the server's upload session pending for its whole
 * lease (3600 s). The web abandons ITS OWN session on such a failure, then rethrows the error.
 */
import { describe, expect, test } from 'bun:test'
import { ApiError } from '@beebeeb/shared'
import { installMocks, cap, echo, resetCaptures, resetEchoes } from './helpers/upload-share-mocks'

await installMocks()

const upload = async (signal?: AbortSignal) => {
  const { encryptedUpload } = await import('../src/lib/encrypted-upload')
  return encryptedUpload(new File(['data'], 'f.txt'), 'own-id', new Uint8Array([1]), new Uint8Array([9]),
    undefined, undefined, undefined, undefined, signal)
}

describe('a failed upload abandons its own session', () => {
  test('chunk 0 PUT answers 500: the session is abandoned, the error still reaches the caller', async () => {
    resetCaptures()
    resetEchoes()
    const gate = Promise.reject(new ApiError('Internal Server Error', 500)) as Promise<void>
    gate.catch(() => {})
    echo.chunkGate = gate
    const err = await upload().then(() => null, (e: unknown) => e)
    expect((err as ApiError).status).toBe(500)
    expect(cap.abandons).toEqual(['own-id'])
  })

  test('complete answers 500: the session is abandoned, the error still reaches the caller', async () => {
    resetCaptures()
    resetEchoes()
    echo.complete = () => { throw new ApiError('Internal Server Error', 500) }
    const err = await upload().then(() => null, (e: unknown) => e)
    expect((err as ApiError).status).toBe(500)
    expect(cap.abandons).toEqual(['own-id'])
  })

  test('a cancel is not abandoned here (the caller owns that)', async () => {
    resetCaptures()
    resetEchoes()
    const ac = new AbortController()
    ac.abort()
    await upload(ac.signal).then(() => null, () => null)
    expect(cap.abandons).toEqual([])
  })

  test('a success abandons nothing', async () => {
    resetCaptures()
    resetEchoes()
    await upload()
    expect(cap.abandons).toEqual([])
  })
})
