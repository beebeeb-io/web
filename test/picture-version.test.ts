// The upload of a small picture names the version of the file it was made from, and nothing when that is not known.
import { afterEach, beforeEach, expect, test } from 'bun:test'

import { uploadThumbnail, uploadThumbnailLarge } from '../src/lib/api-files'

const realFetch = globalThis.fetch
let asked: string[] = []

beforeEach(() => {
  asked = []
  globalThis.fetch = (async (url: string | URL | Request) => {
    asked.push(String(url))
    return new Response('{}', { status: 200 })
  }) as typeof fetch
})
afterEach(() => {
  globalThis.fetch = realFetch
})

test('both sizes carry the version when it is known', async () => {
  await uploadThumbnail('f-1', new Blob(['x']), 3)
  await uploadThumbnailLarge('f-1', new Blob(['x']), 3)
  expect(asked.map((u) => u.slice(u.indexOf('/api/')))).toEqual([
    '/api/v1/files/f-1/thumbnail?version_number=3',
    '/api/v1/files/f-1/thumbnail/large?version_number=3',
  ])
})

test('without a known version the address stays as it is', async () => {
  await uploadThumbnail('f-1', new Blob(['x']))
  await uploadThumbnailLarge('f-1', new Blob(['x']))
  expect(asked.map((u) => u.slice(u.indexOf('/api/')))).toEqual([
    '/api/v1/files/f-1/thumbnail',
    '/api/v1/files/f-1/thumbnail/large',
  ])
})
