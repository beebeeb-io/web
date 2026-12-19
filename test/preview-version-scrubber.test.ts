// The server's version list has `current_version` at the top and `version_number` per item; Drive rows carry no
// version_number. The preview used to skip the list for such rows, so the scrubber and Restore never showed.
import { describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { shouldFetchVersions } from '../src/components/preview/file-preview'
import { VersionScrubber } from '../src/components/preview/version-scrubber'

// Shape of GET /files/:id/versions (server versions/list.rs), newest first.
const realList = {
  file_id: 'f1',
  current_version: 3,
  versions: [
    { id: 'v3', version_number: 3, size_bytes: 3, created_at: '2026-12-19T10:00:00Z' },
    { id: 'v2', version_number: 2, size_bytes: 2, created_at: '2026-12-19T09:00:00Z' },
    { id: 'v1', version_number: 1, size_bytes: 1, created_at: '2026-12-19T08:00:00Z' },
  ],
}

describe('preview version history from a Drive row', () => {
  test('a row without version_number still fetches the list', () => {
    expect(shouldFetchVersions({})).toBe(true)
    expect(shouldFetchVersions({ version_number: null })).toBe(true)
    expect(shouldFetchVersions({ version_number: 3 })).toBe(true)
    expect(shouldFetchVersions({ version_number: 1 })).toBe(false)
  })

  test('the real list shape shows the scrubber with Restore on an older version', () => {
    const html = renderToStaticMarkup(
      createElement(VersionScrubber, {
        versions: realList.versions,
        currentVersionNumber: realList.current_version,
        selectedVersionId: 'v2',
        onSelect: () => {},
        onRestore: () => {},
      }),
    )
    expect(html).toContain('Restore this version')
  })
})

