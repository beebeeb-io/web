// `hasPreview` answers exactly what `pickRenderer` can show: nothing else is fetched for a file.
import { describe, expect, test } from 'bun:test'
import { isValidElement, type ReactNode } from 'react'
import {
  CODE_MIME_TYPES,
  EXT_LANGUAGE,
  HEIC_IMAGE_EXTS,
  HEIC_IMAGE_MIMES,
  IMAGE_EXTENSIONS_SET,
  PPTX_EXTS,
  PPTX_MIMES,
  RAW_IMAGE_EXTS,
  RAW_IMAGE_MIMES,
  TEXT_EXTENSIONS,
  TEXT_MIME_TYPES,
  TIFF_EXTS,
  TIFF_MIMES,
  ZIP_EXTS,
  hasPreview,
} from '../src/components/preview/file-kinds'
import { pickRenderer } from '../src/components/preview/pick-renderer'
import { UnsupportedPreview } from '../src/components/preview/unsupported-preview'
import { AUDIO_EXTENSIONS_SET, VIDEO_EXTENSIONS_SET } from '../src/lib/preview-load-policy'

const blob = new Blob([new Uint8Array([1])])

/** True when pickRenderer has nothing to show: null, or the honest "no preview" card. */
function showsNothing(mimeType: string | null | undefined, filename: string): boolean {
  const el: ReactNode = pickRenderer(mimeType, blob, filename)
  if (el === null || el === undefined) return true
  return isValidElement(el) && el.type === UnsupportedPreview
}

function check(mimeType: string | null | undefined, filename: string): void {
  expect(hasPreview(mimeType, filename)).toBe(!showsNothing(mimeType, filename))
}

const EXTS = new Set([
  ...IMAGE_EXTENSIONS_SET,
  ...TEXT_EXTENSIONS,
  ...Object.keys(EXT_LANGUAGE),
  ...HEIC_IMAGE_EXTS,
  ...RAW_IMAGE_EXTS,
  ...PPTX_EXTS,
  ...TIFF_EXTS,
  ...ZIP_EXTS,
  ...VIDEO_EXTENSIONS_SET,
  ...AUDIO_EXTENSIONS_SET,
  'doc', 'xls', 'mdx', 'docx', 'xlsx', 'pdf',
])

const MIMES = new Set([
  ...TEXT_MIME_TYPES,
  ...Object.keys(CODE_MIME_TYPES),
  ...HEIC_IMAGE_MIMES,
  ...RAW_IMAGE_MIMES,
  ...PPTX_MIMES,
  ...TIFF_MIMES,
  'image/png',
  'image/jpeg',
  'application/pdf',
  'video/mp4',
  'audio/mpeg',
  'text/markdown',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
])

describe('hasPreview agrees with pickRenderer', () => {
  test('every extension in the kind tables', () => {
    for (const ext of EXTS) check(null, `file.${ext}`)
  })

  test('every MIME type in the kind tables', () => {
    for (const mime of MIMES) check(mime, 'file.x')
  })

  test('names that look like no preview at all', () => {
    for (const name of ['x.bin', 'x.tar', 'x.gz', 'x.key', 'Dockerfile', 'README']) {
      check(null, name)
      expect(hasPreview('application/octet-stream', name)).toBe(hasPreview(null, name))
    }
    for (const name of ['x.bin', 'x.tar', 'x.gz', 'x.key', 'README']) {
      expect(hasPreview(null, name)).toBe(false)
    }
  })

  test('a known type still wins over a plain extension', () => {
    check('application/pdf', 'x.bin')
    check('image/png', 'x.bin')
    check('text/plain', 'x.bin')
    check('application/vnd.ms-powerpoint', 'x.pptx')
    check(null, 'x.pptx')
  })
})
