// Task 2062 — the in-progress upload card names the COUNTRY the server chose at
// init ("Stored in Finland") instead of "Europe" until the transfer is done.
// Renders the real component; the positive control proves the data line renders.
import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { UploadCard, UploadCards, uploadPlaceLabel } from '../src/components/upload-progress-card'
import type { UploadItem } from '../src/components/upload-progress'

const base: UploadItem = {
  id: 'u1',
  name: 'a.pdf',
  size: 10_000_000,
  progress: 40,
  stage: 'Uploading',
  bytesUploaded: 4_000_000,
  chunkSizeBytes: 4_194_304,
  startedAt: Date.now() - 4000,
  storageRegion: 'europe',
}

function html(upload: UploadItem): string {
  return renderToStaticMarkup(<UploadCard upload={upload} onCancel={() => {}} onRetry={() => {}} />)
}

describe('upload card place (task 2062)', () => {
  test('the init country wins over the region while uploading', () => {
    const out = html({ ...base, storageCountry: 'Finland' })
    expect(out).toContain('Stored in Finland')
    expect(out).not.toContain('Stored in Europe')
  })

  test('without a country (older server) it falls back to Europe, and still renders the line', () => {
    expect(html(base)).toContain('Stored in Europe')
  })

  test('uploadPlaceLabel: country, else region, else nothing', () => {
    expect(uploadPlaceLabel({ storageCountry: 'Germany', storageRegion: 'europe' })).toBe('Germany')
    expect(uploadPlaceLabel({ storageRegion: 'europe' })).toBe('Europe')
    expect(uploadPlaceLabel({})).toBeNull()
  })
})

describe('upload card words and groups', () => {
  test('the phase says plain words and no chunk size', () => {
    expect(html({ ...base, stage: 'Preparing' })).toContain('Encrypting on this device')
    expect(html({ ...base, stage: 'Encrypting' })).toContain('Encrypting on this device')
    expect(html({ ...base, stage: 'Queued' })).toContain('>Waiting<')
    expect(html({ ...base, progress: 40 })).toContain('Uploading 40%')
    expect(html(base)).not.toContain('Preparing encrypted backup')
    expect(html(base)).not.toContain('Chunk size')
  })

  test('a card says when it waits for the connection, without speed or time', () => {
    const out = html({ ...base, waiting: true })
    expect(out).toContain('Waiting for connection')
    expect(out).not.toContain('MB/s')
    expect(out).not.toContain('remaining')
  })

  test('a group of 24 files shows 7 uploaded and can open', () => {
    const group = { id: 'g1', files: 24 }
    const uploads: UploadItem[] = Array.from({ length: 24 }, (_, i) => ({
      ...base,
      id: `u${i}`,
      name: `f${i}.jpg`,
      size: 1_000_000,
      bytesUploaded: i < 7 ? 1_000_000 : 300_000,
      stage: i < 7 ? 'Done' : i < 9 ? 'Uploading' : 'Queued',
      progress: i < 7 ? 100 : i < 9 ? 30 : 0,
      group,
    }))
    const out = renderToStaticMarkup(<UploadCards uploads={uploads} onCancel={() => {}} onRetry={() => {}} />)
    expect(out).toContain('24 files')
    expect(out).toContain('7 of 24 uploaded')
    expect(out).toContain('Show files')
    expect(out).toContain('aria-label="Cancel all uploads"')
  })
})
