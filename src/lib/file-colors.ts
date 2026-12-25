/**
 * Badge color styles for file type indicators in the file list.
 *
 * Returns an object with `color` and `background` CSS values so callers can
 * apply them via inline `style`. The tag has the colour of the file's icon.
 */

import { FILE_COLORS, type FileType } from '../components/file-icon'

export interface BadgeStyle {
  color: string
  background: string
}

const NEUTRAL: BadgeStyle = { color: 'var(--color-ink-3)', background: 'var(--color-paper-3)' }

export function getBadgeStyle(type: FileType): BadgeStyle {
  // Grey types keep the neutral tag; a folder has no extension to colour.
  if (type === 'folder' || type === 'data' || type === 'default') return NEUTRAL
  const color = FILE_COLORS[type]
  return { color, background: `color-mix(in srgb, ${color} 8%, transparent)` }
}
