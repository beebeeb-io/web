// rc-fix C: after Restore inside the preview the open preview must read the file as the list now has it
// (size, chunk count, sealed name), not the snapshot taken when the preview opened.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import type { DriveFile } from '../src/lib/api'
import { freshPreviewFile } from '../src/hooks/use-file-preview'

const row = (over: Partial<DriveFile>): DriveFile =>
  ({ id: 'f1', size_bytes: 12500, chunk_count: 1, name_encrypted: 'name-v2', ...over }) as DriveFile

describe('the previewed file follows the list', () => {
  test('a refreshed row replaces the snapshot (size, chunk count, name)', () => {
    const snapshot = row({})
    const refreshed = row({ size_bytes: 10000, chunk_count: 1, name_encrypted: 'name-restored' })
    const out = freshPreviewFile(snapshot, [row({ id: 'other' }), refreshed])
    expect(out).toBe(refreshed)
    expect(out.size_bytes).toBe(10000)
    expect(out.name_encrypted).toBe('name-restored')
  })

  test('a file the list no longer holds keeps the snapshot', () => {
    const snapshot = row({})
    expect(freshPreviewFile(snapshot, [row({ id: 'other' })])).toBe(snapshot)
  })

  test('the Drive overlay passes the list row and refreshes the list on a restore', () => {
    const src = readFileSync(new URL('../src/pages/drive/drive-file-overlays.tsx', import.meta.url), 'utf8')
    const preview = src.slice(src.indexOf('<FilePreview'), src.indexOf('/>', src.indexOf('<FilePreview')))
    expect(preview).toContain('freshPreviewFile(previewFile, files)')
    expect(preview).toContain('onVersionRestored={onVersionRestored}')
  })

  test('the preview waits for the list refresh before it snaps back to the live version', () => {
    const src = readFileSync(new URL('../src/components/preview/file-preview.tsx', import.meta.url), 'utf8')
    const at = src.indexOf('const handleRestore')
    const body = src.slice(at, src.indexOf('}, [file, versions', at))
    expect(body.indexOf('await onVersionRestored?.()')).toBeGreaterThan(0)
    expect(body.indexOf('await onVersionRestored?.()')).toBeLessThan(body.indexOf('setSelectedVersionId(null)'))
  })
})
