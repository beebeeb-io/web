/**
 * The rule of the picture behind a share link: when it starts on its own,
 * when it waits for `Show it here`, and when it is not shown; and the one
 * open that its bytes and Download share.
 */
import { describe, expect, test } from 'bun:test'
import {
  createLinkOpen,
  linkMediaKind,
  linkOpensLeft,
  linkPreviewRule,
} from '../src/lib/link-preview-rule'

const MB = 1024 * 1024

describe('linkPreviewRule()', () => {
  test('a photo up to 25 MB on an open link is shown', () => {
    expect(linkPreviewRule({ name: 'photo.jpg', mime: 'image/jpeg', sizeBytes: 3 * MB, opensLeft: null, saveData: false })).toBe('show')
    expect(linkPreviewRule({ name: 'scan.pdf', mime: 'application/pdf', sizeBytes: 25 * MB, opensLeft: null, saveData: false })).toBe('show')
  })

  test('a photo or PDF on a limited link asks', () => {
    expect(linkPreviewRule({ name: 'photo.png', mime: 'image/png', sizeBytes: MB, opensLeft: 2, saveData: false })).toBe('ask')
    expect(linkPreviewRule({ name: 'scan.pdf', mime: 'application/pdf', sizeBytes: MB, opensLeft: 1, saveData: false })).toBe('ask')
  })

  test('when the answer does not say whether opens are limited, it asks', () => {
    expect(linkPreviewRule({ name: 'photo.jpg', mime: 'image/jpeg', sizeBytes: MB, opensLeft: undefined, saveData: false })).toBe('ask')
  })

  test('above 25 MB up to 200 MB asks; above 200 MB is none', () => {
    expect(linkPreviewRule({ name: 'photo.jpg', mime: 'image/jpeg', sizeBytes: 25 * MB + 1, opensLeft: null, saveData: false })).toBe('ask')
    expect(linkPreviewRule({ name: 'scan.pdf', mime: 'application/pdf', sizeBytes: 200 * MB, opensLeft: null, saveData: false })).toBe('ask')
    expect(linkPreviewRule({ name: 'scan.pdf', mime: 'application/pdf', sizeBytes: 200 * MB + 1, opensLeft: null, saveData: false })).toBe('none')
  })

  test('a film asks, up to 200 MB', () => {
    expect(linkPreviewRule({ name: 'clip.mp4', mime: 'video/mp4', sizeBytes: 5 * MB, opensLeft: null, saveData: false })).toBe('ask')
    expect(linkPreviewRule({ name: 'clip.mp4', mime: 'video/mp4', sizeBytes: 201 * MB, opensLeft: null, saveData: false })).toBe('none')
  })

  test('a line that is counted asks', () => {
    expect(linkPreviewRule({ name: 'photo.jpg', mime: 'image/jpeg', sizeBytes: MB, opensLeft: null, saveData: true })).toBe('ask')
  })

  test('anything else is none', () => {
    expect(linkPreviewRule({ name: 'notes.txt', mime: 'text/plain', sizeBytes: 10, opensLeft: null })).toBe('none')
    expect(linkPreviewRule({ name: 'song.mp3', mime: 'audio/mpeg', sizeBytes: MB, opensLeft: null })).toBe('none')
    expect(linkPreviewRule({ name: 'doc.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', sizeBytes: MB, opensLeft: null })).toBe('none')
    expect(linkPreviewRule({ name: 'archive.zip', mime: 'application/zip', sizeBytes: MB, opensLeft: null })).toBe('none')
  })

  test('SVG and HTML are never drawn, whatever the name or size says', () => {
    expect(linkPreviewRule({ name: 'logo.svg', mime: 'image/svg+xml', sizeBytes: 1024, opensLeft: null })).toBe('none')
    expect(linkPreviewRule({ name: 'page.html', mime: 'text/html', sizeBytes: 1024, opensLeft: null })).toBe('none')
    expect(linkPreviewRule({ name: 'page.pdf', mime: 'text/html', sizeBytes: 1024, opensLeft: null })).toBe('none')
    expect(linkPreviewRule({ name: 'logo.svg', mime: 'image/png', sizeBytes: 1024, opensLeft: null })).toBe('none')
    expect(linkMediaKind('logo.svg', 'image/svg+xml')).toBeNull()
    expect(linkMediaKind('page.htm', '')).toBeNull()
  })

  test('HEIC and RAW go the way the preview has for them', () => {
    expect(linkMediaKind('IMG_0001.HEIC', 'image/heic')).toBe('heic')
    expect(linkMediaKind('DSC_0001.dng', '')).toBe('raw')
    expect(linkPreviewRule({ name: 'IMG_0001.HEIC', mime: 'image/heic', sizeBytes: 2 * MB, opensLeft: null })).toBe('show')
    expect(linkPreviewRule({ name: 'DSC_0001.dng', mime: '', sizeBytes: 18 * MB, opensLeft: null })).toBe('show')
    expect(linkPreviewRule({ name: 'DSC_0001.dng', mime: '', sizeBytes: 30 * MB, opensLeft: null })).toBe('ask')
  })

  test('an unknown size asks, never starts on its own', () => {
    expect(linkPreviewRule({ name: 'photo.jpg', mime: 'image/jpeg', sizeBytes: null, opensLeft: null })).toBe('ask')
    expect(linkPreviewRule({ name: 'photo.jpg', mime: 'image/jpeg', sizeBytes: undefined, opensLeft: null })).toBe('ask')
  })
})

describe('linkMediaKind()', () => {
  test('photo, PDF and film are told apart', () => {
    expect(linkMediaKind('a.jpeg', null)).toBe('photo')
    expect(linkMediaKind('a.pdf', 'application/octet-stream')).toBe('pdf')
    expect(linkMediaKind('a.mov', 'video/quicktime')).toBe('film')
    expect(linkMediaKind('a.webm', '')).toBe('film')
    expect(linkMediaKind('', 'application/pdf')).toBe('pdf')
    expect(linkMediaKind('a.tiff', 'image/tiff')).toBeNull()
  })
})

describe('linkOpensLeft()', () => {
  test('opens left, null when unlimited, undefined when the answer did not say', () => {
    expect(linkOpensLeft(3, 1)).toBe(2)
    expect(linkOpensLeft(1, 1)).toBe(0)
    expect(linkOpensLeft(null, 5)).toBeNull()
    expect(linkOpensLeft(undefined, 5)).toBeUndefined()
  })
})

describe('one open for show and download together', () => {
  test('the second caller gets the same bytes and no second open is made', async () => {
    let opens = 0
    const link = createLinkOpen<string>(async () => {
      opens += 1
      return 'bytes'
    })
    const [forPicture, forDownload] = await Promise.all([link.load(false), link.load(true)])
    expect(opens).toBe(1)
    expect(forDownload).toBe(forPicture)
    expect(await link.load(true)).toBe('bytes')
    expect(opens).toBe(1)
  })

  test('a refused open is not kept, so the next try opens again', async () => {
    let opens = 0
    const link = createLinkOpen<string>(async () => {
      opens += 1
      return opens === 1 ? null : 'bytes'
    })
    expect(await link.load(false)).toBeNull()
    expect(await link.load(true)).toBe('bytes')
    expect(opens).toBe(2)
  })

  test('a failed open is not kept, so Download can try again', async () => {
    let opens = 0
    const link = createLinkOpen<string>(async () => {
      opens += 1
      if (opens === 1) throw new Error('dropped')
      return 'bytes'
    })
    await expect(link.load(false)).rejects.toThrow('dropped')
    expect(await link.load(true)).toBe('bytes')
    expect(opens).toBe(2)
  })

  test('clear() lets the next load open again (the page closed)', async () => {
    let opens = 0
    const link = createLinkOpen<number>(async () => {
      opens += 1
      return opens
    })
    expect(await link.load(false)).toBe(1)
    link.clear()
    expect(await link.load(true)).toBe(2)
    expect(opens).toBe(2)
  })

  test('a Download that joins the picture keeps its error reported', async () => {
    let answer: (value: string | null) => void = () => {}
    let shouldReport: () => boolean = () => false
    const link = createLinkOpen<string>((report) => {
      shouldReport = report
      return new Promise((resolve) => { answer = resolve })
    })
    const fromPicture = link.load(false)
    const fromDownload = link.load(true)
    expect(shouldReport()).toBe(true)
    answer('bytes')
    expect(await fromPicture).toBe('bytes')
    expect(await fromDownload).toBe('bytes')
  })
})
