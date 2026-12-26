/**
 * Task W-P2-1 — the drive page's extracted presentational pieces. One render
 * test per component that draws without a provider; the containers that call
 * the page's hooks stay covered by the page's Playwright snapshot pair.
 */
import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { DriveTopBar, type DriveTopBarProps } from '../src/pages/drive/drive-top-bar'
import { DriveBanners, type DriveBannersProps } from '../src/pages/drive/drive-banners'

const html = (el: React.ReactElement) => renderToStaticMarkup(el)

const topBar: DriveTopBarProps = {
  breadcrumbs: [
    { id: null, name: 'My files' },
    { id: 'd1', name: 'Photos' },
  ],
  onNavigate: () => {},
  folderId: 'd1',
  sharedFolderIds: new Set<string>(),
  currentUserId: null,
  officeAvailable: false,
  frozen: false,
  uploadMenuOpen: false,
  onToggleUploadMenu: () => {},
  onNewFolder: () => {},
  onNewDocument: () => {},
  onUpload: () => {},
  onUploadFolder: () => {},
}

const banners: DriveBannersProps = {
  pausedUploads: [],
  onResumeSelect: () => {},
  onDismissPaused: () => {},
  loadError: null,
  onRetryLoad: () => {},
  checking: 0,
  dedupWarnings: [],
  onDedupAnswer: () => {},
  storageUsage: null,
  accountState: 'ok',
  subscription: null,
  onUpgrade: () => {},
  incomingInviteCount: 0,
  pendingApprovalCount: 0,
  pendingSharesDismissed: true,
  onDismissPendingShares: () => {},
  onViewPendingShares: () => {},
  closedForOthersCount: 0,
  onShareClosed: () => {},
  onDismissClosed: () => {},
  folderSuggestion: null,
  suggestionCreating: false,
  isRoot: true,
  onAcceptSuggestion: () => {},
  onDismissSuggestion: () => {},
}

describe('DriveTopBar', () => {
  test('draws every breadcrumb and the New/Upload controls', () => {
    const out = html(<DriveTopBar {...topBar} />)
    expect(out).toContain('My files')
    expect(out).toContain('Photos')
    expect(out).toContain('New')
    expect(out).toContain('Upload')
  })

  test('the upload menu only renders when it is open', () => {
    const closed = html(<DriveTopBar {...topBar} />)
    const open = html(<DriveTopBar {...topBar} uploadMenuOpen />)
    expect(closed.length).toBeLessThan(open.length)
  })
})

describe('DriveBanners', () => {
  test('draws nothing when there is nothing to say', () => {
    expect(html(<DriveBanners {...banners} />)).toBe('')
  })

  test('items the others cannot open yet draw one bar with Share and Not now', () => {
    const one = html(<DriveBanners {...banners} closedForOthersCount={1} />)
    expect(one).toContain('1 item in this folder can&#x27;t be opened by the others yet.')
    expect(one).toContain('Share')
    expect(one).toContain('aria-label="Not now"')
    const more = html(<DriveBanners {...banners} closedForOthersCount={3} />)
    expect(more).toContain('3 items in this folder can&#x27;t be opened by the others yet.')
  })

  test('a load error draws the retry banner', () => {
    const out = html(<DriveBanners {...banners} loadError="Network down" />)
    expect(out).toContain('Network down')
  })

  test('paused uploads draw the resume banner with their count', () => {
    const out = html(
      <DriveBanners
        {...banners}
        pausedUploads={[
          { id: 'u1' } as unknown as DriveBannersProps['pausedUploads'][number],
          { id: 'u2' } as unknown as DriveBannersProps['pausedUploads'][number],
        ]}
      />,
    )
    expect(out).toContain('2')
  })

  test('a dedup warning names the existing file', () => {
    const out = html(
      <DriveBanners
        {...banners}
        dedupWarnings={[{ file: new File([], 'a.txt'), existingName: 'a (1).txt', place: { parentId: undefined, path: '/', anchor: { trail: [], proven: new Set() }, names: new Set<string>() }, folderName: 'All files' }]}
      />,
    )
    expect(out).toContain('a (1).txt')
  })

  test('every waiting dedup question is shown, with the folder its file goes to', () => {
    const question = (name: string, folderName: string) => ({
      file: new File([], name), existingName: name, place: { parentId: folderName, path: `/${folderName}`, anchor: { trail: [folderName], proven: new Set() }, names: new Set<string>() }, folderName,
    })
    const out = html(<DriveBanners {...banners} dedupWarnings={[question('a.txt', 'Holiday'), question('b.txt', 'Work')]} />)
    for (const text of ['a.txt', 'Holiday', 'b.txt', 'Work']) expect(out).toContain(text)
  })

  test('says how many files are still being checked', () => {
    expect(html(<DriveBanners {...banners} checking={1} />)).toContain('Checking 1 file before it uploads')
    expect(html(<DriveBanners {...banners} checking={3} />)).toContain('Checking 3 files before they upload')
  })

  test('the folder suggestion only appears at the root', () => {
    const sug = { type: 'images' as const, count: 4 }
    expect(html(<DriveBanners {...banners} folderSuggestion={sug} />)).toContain('4')
    expect(html(<DriveBanners {...banners} folderSuggestion={sug} isRoot={false} />)).toBe('')
  })
})
