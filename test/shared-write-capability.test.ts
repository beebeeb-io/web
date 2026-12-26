/**
 * The declaration of a write into somebody else's folder is made per call: every step that is asked to
 * sends it, next to the words that step already sends, and no other call ever does.
 * Real api + real request(); only `fetch` is replaced.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test'

const { completeUpload, createFolder, initUpload, updateFile, uploadChunk } = await import('../src/lib/api')

const ID = '0b5c3a1e-7d2f-4c6a-9e8b-1f2a3b4c5d6e'
const file = {
  id: ID, name_encrypted: 'n', mime_type: null, size_bytes: 4, chunk_count: 1, is_folder: false,
  is_uploading: false, created_at: '2026-10-31T00:00:00Z', updated_at: '2026-10-31T00:00:00Z',
}
const init = {
  file_id: ID, tenant_id: 't', object_version_id: 'ov', upload_session_id: 'us-1', chunk_size_bytes: 4,
  chunk_count: 1, storage_format_version: 2, storage_pool_id: 'p', region: 'Europe',
}
const meta = { file_id: ID, name_encrypted: 'n', size_bytes: 4, chunk_count: 1, parent_id: null }
const originalFetch = globalThis.fetch
let words: string[][] = []
let bodies: unknown[] = []

beforeEach(() => {
  words = []
  bodies = []
  globalThis.fetch = (async (url: string, options?: RequestInit) => {
    const sent = new Headers(options?.headers).get('X-Beebeeb-Capabilities')
    words.push(sent ? sent.split(',').map((w) => w.trim()) : [])
    bodies.push(typeof options?.body === 'string' ? JSON.parse(options.body) : null)
    const path = new URL(String(url)).pathname
    const body = path.endsWith('/init') ? init : path.includes('/chunks/') ? { index: 0, size: 4 } : file
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof fetch
})
afterEach(() => {
  globalThis.fetch = originalFetch
})

async function everyStep(sharedWrite?: boolean) {
  await initUpload(meta, undefined, sharedWrite)
  await initUpload({ ...meta, version_metadata_encrypted: 'n' }, undefined, sharedWrite)
  await uploadChunk(ID, 0, new Uint8Array(4), 'us-1', undefined, sharedWrite)
  await completeUpload(ID, 'us-1', undefined, sharedWrite)
  await completeUpload(ID, 'us-1', 'n', sharedWrite)
  await updateFile(ID, { name_encrypted: 'n' }, undefined, sharedWrite)
  await createFolder('n', undefined, ID, sharedWrite)
}

test('asked to: every step declares it, a sealed version name next to its own words', async () => {
  await everyStep(true)
  expect(words).toHaveLength(7)
  for (const sent of words) expect(sent).toContain('shared-write-v1')
  for (const at of [1, 4]) expect(words[at]).toContain('file-write-v2')
})

test('not asked to: no step declares it', async () => {
  await everyStep()
  expect(words).toHaveLength(7)
  for (const sent of words) expect(sent).not.toContain('shared-write-v1')
})

test("a new folder's key goes in the body only when it is given", async () => {
  const folderKey = { shared_folder_id: 'root', encrypted_file_key: 'k', format: 'l7' as const }
  await createFolder('n', 'p', ID, true, folderKey)
  await createFolder('n', 'p', ID, true)
  expect(bodies).toEqual([
    { name_encrypted: 'n', parent_id: 'p', folder_id: ID, folder_key: folderKey },
    { name_encrypted: 'n', parent_id: 'p', folder_id: ID },
  ])
})
