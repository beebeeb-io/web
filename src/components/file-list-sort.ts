// ─── File list sort catalog ─────────────────────────
// The one place the list's sort options, their persisted key prefix and the
// type-group rank live (moved out of file-list.tsx unchanged).

import type { DriveFile } from '../lib/api'
import { backupsRootFirst } from '../lib/backups-root'

// ─── Sort types ─────────────────────────────────────

export type SortKey =
  | 'name-asc' | 'name-desc'
  | 'modified-desc' | 'modified-asc'
  | 'size-desc' | 'size-asc'
  | 'type-asc'
  | 'starred-first'

export const SORT_OPTIONS: { key: SortKey; label: string }[] = [
  { key: 'name-asc',      label: 'Name (A → Z)' },
  { key: 'name-desc',     label: 'Name (Z → A)' },
  { key: 'modified-desc', label: 'Modified (newest)' },
  { key: 'modified-asc',  label: 'Modified (oldest)' },
  { key: 'size-desc',     label: 'Size (largest)' },
  { key: 'size-asc',      label: 'Size (smallest)' },
  { key: 'type-asc',      label: 'Type' },
  { key: 'starred-first', label: 'Starred first' },
]

// Type-group rank: lower = earlier in the list
export function typeGroupRank(file: DriveFile, name: string): number {
  if (file.is_folder) return 0
  const ext = name.split('.').pop()?.toLowerCase() ?? ''
  if (['jpg', 'jpeg', 'png', 'gif', 'heic', 'webp', 'svg', 'ico', 'bmp', 'tiff', 'tif', 'avif'].includes(ext)) return 1
  if (['mp4', 'mov', 'avi', 'mkv', 'webm', 'flv', 'wmv', 'm4v'].includes(ext)) return 2
  if (['mp3', 'wav', 'flac', 'aac', 'ogg', 'wma', 'm4a', 'aiff', 'opus'].includes(ext)) return 3
  if (['pdf', 'doc', 'docx', 'odt', 'rtf', 'txt', 'pages', 'md', 'mdx', 'xls', 'xlsx', 'ods', 'numbers', 'ppt', 'pptx', 'odp', 'key'].includes(ext)) return 4
  if (['zip', 'tar', 'gz', 'rar', '7z', 'bz2', 'xz', 'zst', 'dmg', 'iso'].includes(ext)) return 5
  if (['js', 'jsx', 'ts', 'tsx', 'py', 'rs', 'go', 'rb', 'java', 'kt', 'swift', 'c', 'cpp', 'h', 'cs', 'php', 'sh', 'html', 'css', 'json', 'yaml', 'yml', 'toml', 'sql'].includes(ext)) return 6
  return 7
}

export const SORT_KEY_PREFIX = 'beebeeb.sort.'

/** The order the person chose for a folder; the old key for all folders counts until then. */
export function readSortKey(storageKey: string): SortKey {
  try {
    const raw = localStorage.getItem(storageKey) ?? localStorage.getItem('bb_drive_sort')
    if (raw) {
      const parsed = JSON.parse(raw) as { key?: string }
      if (SORT_OPTIONS.some((o) => o.key === parsed.key)) return parsed.key as SortKey
    }
  } catch { /* fall through */ }
  return 'name-asc'
}

// The same order as `localeCompare` without arguments, which looks its rules up on every call.
const byName = new Intl.Collator().compare

/** A name that is not read yet stands after every name that is, in both directions. */
function byOpenName(x: { name: string }, y: { name: string }, turn: 1 | -1): number {
  if (x.name === '' && y.name === '') return 0
  if (x.name === '') return 1
  if (y.name === '') return -1
  return turn * byName(x.name, y.name)
}

/** The type group of a row whose name is not read yet, read from its MIME type instead. */
function typeRankFromMime(file: DriveFile): number {
  if (file.is_folder) return 0
  const mime = (file.mime_type ?? '').toLowerCase()
  if (mime.startsWith('image/')) return 1
  if (mime.startsWith('video/')) return 2
  if (mime.startsWith('audio/')) return 3
  if (
    mime.includes('javascript') || mime.includes('ecmascript') || mime.includes('json') ||
    mime.includes('xml') || mime.includes('yaml') || mime.includes('toml') ||
    mime.includes('sql') || mime.includes('html') || mime.includes('css') ||
    mime.includes('python') || mime.includes('x-sh') || mime.includes('x-httpd-php') ||
    mime.includes('java') || mime.includes('rust') || mime.includes('csharp')
  ) return 6
  if (
    mime === 'application/pdf' || mime.startsWith('text/') || mime === 'application/rtf' ||
    mime.includes('msword') || mime.includes('officedocument') || mime.includes('opendocument') ||
    mime.includes('odt') || mime.includes('ods') || mime.includes('odp') || mime.includes('epub')
  ) return 4
  if (
    mime.includes('zip') || mime.includes('compressed') || mime.includes('gzip') ||
    mime.includes('x-tar') || mime.includes('bzip') || mime.includes('x-xz') ||
    mime.includes('zstd') || mime.includes('x-7z') || mime.includes('x-rar') ||
    mime.includes('iso9660') || mime.includes('diskimage')
  ) return 5
  return 7
}

/**
 * The rows in the order of `sortKey`. What a row is compared on is read once
 * per row, not once per comparison: a folder of thousands sorts within a frame.
 * `nameOf` answers '' while a name is not open yet.
 */
export function sortFiles(files: DriveFile[], sortKey: SortKey, nameOf: (file: DriveFile) => string): DriveFile[] {
  const byTime = sortKey === 'modified-desc' || sortKey === 'modified-asc'
  const rows = files.map((file) => {
    const name = nameOf(file)
    return {
      file,
      name,
      time: byTime ? new Date(file.updated_at).getTime() : 0,
      type: sortKey === 'type-asc' ? (name !== '' ? typeGroupRank(file, name) : typeRankFromMime(file)) : 0,
    }
  })
  rows.sort((x, y) => {
    const a = x.file
    const b = y.file
    // LD-0113: the Backups root stays on top in every sort.
    const backupsFirst = backupsRootFirst(a, b)
    if (backupsFirst !== 0) return backupsFirst
    // starred-first: starred items come before non-starred across the board
    if (sortKey === 'starred-first') {
      const starA = a.is_starred ? 0 : 1
      const starB = b.is_starred ? 0 : 1
      if (starA !== starB) return starA - starB
      // Within same star group: folders first, then name
      if (a.is_folder && !b.is_folder) return -1
      if (!a.is_folder && b.is_folder) return 1
      return byOpenName(x, y, 1)
    }
    // type-asc: grouped by meaningful category (image, video, doc, …), no folder pinning override
    if (sortKey === 'type-asc') {
      if (x.type !== y.type) return x.type - y.type
      return byOpenName(x, y, 1)
    }
    // All other sorts: folders always come first
    if (a.is_folder && !b.is_folder) return -1
    if (!a.is_folder && b.is_folder) return 1
    switch (sortKey) {
      case 'name-asc':      return byOpenName(x, y, 1)
      case 'name-desc':     return byOpenName(x, y, -1)
      case 'modified-desc': return y.time - x.time
      case 'modified-asc':  return x.time - y.time
      case 'size-desc':     return b.size_bytes - a.size_bytes
      case 'size-asc':      return a.size_bytes - b.size_bytes
    }
  })
  return rows.map((row) => row.file)
}
