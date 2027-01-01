// A Download of a chosen version decides with that version's own size: a
// 3 GiB version of a 1 MB file goes to disk, never into the page.
import { describe, expect, test } from 'bun:test'
import type { FileVersion } from '../src/lib/api'
import { chooseDownloadAction } from '../src/lib/preview-load-policy'
import { versionDownloadOverCap, waitForVersionRow } from '../src/components/preview/file-preview'

const GiB = 1024 * 1024 * 1024
const MiB = 1024 * 1024

const version = (id: string, sizeBytes: number): FileVersion =>
  ({ id, chunk_count: Math.max(1, Math.ceil(sizeBytes / (4 * MiB))), size_bytes: sizeBytes }) as FileVersion

describe('version download size', () => {
  test('a version of 3 GiB beside a file of 1 MB goes to disk', () => {
    const file = { chunk_count: 1, size_bytes: 1 * MiB }
    const chosen = version('v-old', 3 * GiB)
    const overCap = versionDownloadOverCap(null, chosen, file)
    expect(overCap).toBe(true)
    const action = chooseDownloadAction({
      hasOriginalBlob: false,
      overCap,
      selectedVersionId: 'v-old',
      file,
      version: chosen,
    })
    expect(action).toEqual({
      kind: 'stream-to-disk',
      versionId: 'v-old',
      chunkCount: chosen.chunk_count,
      sizeBytes: 3 * GiB,
    })
  })

  test('a version of 1 MB beside a file of 3 GiB opens in the page', () => {
    const file = { chunk_count: 768, size_bytes: 3 * GiB }
    const chosen = version('v-old', 1 * MiB)
    const overCap = versionDownloadOverCap(null, chosen, file)
    expect(overCap).toBe(false)
    const action = chooseDownloadAction({
      hasOriginalBlob: false,
      overCap,
      selectedVersionId: 'v-old',
      file,
      version: chosen,
    })
    expect(action.kind).toBe('decrypt-version')
  })

  test('the live file uses its row size, and a card of the preview is always over the cap', () => {
    expect(versionDownloadOverCap(null, null, { size_bytes: 3 * GiB })).toBe(true)
    expect(versionDownloadOverCap(null, null, { size_bytes: 1 * MiB })).toBe(false)
    expect(versionDownloadOverCap('This file is too large to show here.', version('v1', 10), { size_bytes: 10 })).toBe(true)
  })

  test('a chosen version whose row is missing waits for the request under way', async () => {
    const list = [version('v-old', 3 * GiB)]
    let asked = 0
    const pending = Promise.resolve(list)
    const out = await waitForVersionRow('v-old', null, pending, async () => { asked += 1; return list })
    expect(out).toEqual(list)
    expect(asked).toBe(0)
  })

  test('without a request under way one more is made', async () => {
    const list = [version('v-old', 3 * GiB)]
    let asked = 0
    const out = await waitForVersionRow('v-old', null, null, async () => { asked += 1; return list })
    expect(out).toEqual(list)
    expect(asked).toBe(1)
  })

  test('a row already here or no chosen version asks for nothing', async () => {
    const list = [version('v-old', 3 * GiB)]
    let asked = 0
    const fetchList = async () => { asked += 1; return list }
    expect(await waitForVersionRow('v-old', list, null, fetchList)).toEqual(list)
    expect(await waitForVersionRow(null, null, null, fetchList)).toBeNull()
    expect(asked).toBe(0)
  })
})
