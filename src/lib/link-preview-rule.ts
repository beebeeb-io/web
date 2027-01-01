/**
 * What a share link shows above the file's name: a photo, a PDF's first page,
 * a film with a play button, or the sign of today. The rule says whether the
 * picture starts on its own (`show`), waits for `Show it here` (`ask`), or is
 * not shown (`none`). Pure: no DOM, no fetch.
 */
import { VIDEO_EXTENSIONS_SET, getExtension } from './preview-load-policy'

/** A picture that starts on its own stays at this size and under. */
export const LINK_SHOW_MAX_BYTES = 25 * 1024 * 1024
/** The most a picture may ever be; above it the sign of today stays. */
export const LINK_ASK_MAX_BYTES = 200 * 1024 * 1024

export type LinkPreviewChoice = 'show' | 'ask' | 'none'

/** Which renderer the picture needs; null when the link shows the sign of today. */
export type LinkMediaKind = 'photo' | 'heic' | 'raw' | 'pdf' | 'film'

export interface LinkPreviewFacts {
  /** The decrypted file name (the extension decides when the MIME says nothing). */
  name?: string | null
  mime?: string | null
  sizeBytes?: number | null
  /**
   * Opens left on a limited link, `null` when the server says opens are not
   * limited, `undefined` when the answer does not say whether they are.
   */
  opensLeft?: number | null
  /** True on a line that is counted (Save-Data). */
  saveData?: boolean
}

const PHOTO_EXTS = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'bmp', 'ico'])
const HEIC_MIMES = new Set(['image/heic', 'image/heif', 'image/heic-sequence', 'image/heif-sequence'])
const HEIC_EXTS = new Set(['heic', 'heif'])
const RAW_MIMES = new Set([
  'image/x-adobe-dng', 'image/x-canon-cr2', 'image/x-canon-cr3', 'image/x-nikon-nef',
  'image/x-sony-arw', 'image/x-olympus-orf', 'image/x-panasonic-rw2', 'image/x-fuji-raf',
])
const RAW_EXTS = new Set(['dng', 'cr2', 'cr3', 'nef', 'arw', 'orf', 'rw2', 'raf'])
// Content that can run a script is never drawn, whatever the name or size says.
const NEVER_EXTS = new Set(['svg', 'svgz', 'html', 'htm', 'xhtml'])
const NEVER_MIMES = new Set(['image/svg+xml', 'text/html', 'application/xhtml+xml'])

/** Which renderer draws the file, or null when the link shows the sign of today. */
export function linkMediaKind(
  name: string | null | undefined,
  mime: string | null | undefined,
): LinkMediaKind | null {
  const m = (mime ?? '').split(';')[0]!.trim().toLowerCase()
  const ext = name ? getExtension(name) : ''
  if (NEVER_MIMES.has(m) || NEVER_EXTS.has(ext)) return null
  if (m.startsWith('image/')) {
    if (m === 'image/tiff') return null
    if (HEIC_MIMES.has(m)) return 'heic'
    if (RAW_MIMES.has(m)) return 'raw'
    return 'photo'
  }
  if (HEIC_MIMES.has(m)) return 'heic'
  if (RAW_MIMES.has(m)) return 'raw'
  if (HEIC_EXTS.has(ext)) return 'heic'
  if (RAW_EXTS.has(ext)) return 'raw'
  if (PHOTO_EXTS.has(ext)) return 'photo'
  if (m === 'application/pdf' || ext === 'pdf') return 'pdf'
  if (m.startsWith('video/') || VIDEO_EXTENSIONS_SET.has(ext)) return 'film'
  return null
}

/**
 * `show` for a photo or PDF up to 25 MB on a link that is not limited,
 * `ask` when it is limited or the answer does not say, above 25 MB up to
 * 200 MB, for a film, or on a counted line, `none` for everything else.
 */
export function linkPreviewRule(facts: LinkPreviewFacts): LinkPreviewChoice {
  const kind = linkMediaKind(facts.name, facts.mime)
  if (kind === null) return 'none'
  const size = facts.sizeBytes
  if (size != null && size > LINK_ASK_MAX_BYTES) return 'none'
  if (facts.opensLeft === undefined) return 'ask'
  if (facts.opensLeft !== null) return 'ask'
  if (facts.saveData) return 'ask'
  if (kind === 'film') return 'ask'
  if (size == null || size > LINK_SHOW_MAX_BYTES) return 'ask'
  return 'show'
}

/**
 * Opens left for the rule, from the share answer: a number when the link is
 * limited, `null` when `max_opens` is null, `undefined` when the answer did
 * not carry it.
 */
export function linkOpensLeft(
  maxOpens: number | null | undefined,
  openCount: number | null | undefined,
): number | null | undefined {
  if (maxOpens === undefined) return undefined
  if (maxOpens === null) return null
  return Math.max(0, maxOpens - (openCount ?? 0))
}

export interface LinkOpen<T> {
  /** The one open of this link, started by the picture or by Download; the second caller shares it. */
  load: (report?: boolean) => Promise<T | null>
  /** Drops the kept bytes and their address (the link changed or the page closed). */
  clear: () => void
}

/**
 * One open per link: what the picture fetched is kept for Download, so there
 * is no second fetch and no second open. A refused or failed open opens
 * nothing, so the next try starts fresh.
 */
export function createLinkOpen<T>(open: (shouldReport: () => boolean) => Promise<T | null>): LinkOpen<T> {
  let kept: Promise<T | null> | null = null
  let report = false
  return {
    load(wantReport = false) {
      if (wantReport) report = true
      if (!kept) {
        kept = open(() => report).then(
          (value) => {
            report = false
            if (value === null) kept = null
            return value
          },
          (err) => {
            report = false
            kept = null
            throw err
          },
        )
      }
      return kept
    },
    clear() {
      kept = null
      report = false
    },
  }
}
