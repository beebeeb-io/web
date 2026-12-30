// The rows of a shared folder: virtualised, tappable, with pictures and locked lines.
import { memo, useEffect, useState, type KeyboardEvent, type RefObject } from 'react'
import { BBButton, Icon } from '@beebeeb/shared'
import { WindowedRows } from './windowed-rows'
import type { DriveFile } from '../lib/api'
import type { FolderAccessLevel } from '../lib/folder-link-types'
import { formatBytes } from '../lib/format'
import { zeroize } from '../lib/crypto'
import { fetchAndDecryptThumbnail, listedPictureBytes } from '../lib/thumbnail'

export interface SharedFolderRow {
  file: DriveFile
  name: string
  mime: string | null
  /** No name could be read yet; the line shows a lock and opens nothing. */
  locked?: true
}

/** A key press on a row: Enter or Space opens what the row stands for. */
export function onSharedRowKey(
  e: { key: string; preventDefault?: () => void },
  row: Pick<SharedFolderRow, 'locked'>,
  open: () => void,
): void {
  if (e.key !== 'Enter' && e.key !== ' ') return
  e.preventDefault?.()
  if (row.locked) return
  open()
}

export interface SharedFolderRowActions {
  level: FolderAccessLevel
  /** Key for a file in this folder; used for its small picture. */
  keyOf?: (file: DriveFile) => Promise<Uint8Array>
  onSelect: (id: string) => void
  onNavigate: (row: SharedFolderRow) => void
  onOpen: (row: SharedFolderRow) => void
  onDownload: (row: SharedFolderRow) => void
}

/** The column header, with Type and Size hidden on small screens. */
export function SharedFolderColumnHeader() {
  return (
    <div className="px-[18px] py-2.5 border-b border-line bg-paper-2 grid grid-cols-[32px_minmax(0,1fr)_44px] md:grid-cols-[32px_1.4fr_1fr_100px_80px] gap-3.5">
      <span />
      <span className="text-[10px] font-medium uppercase tracking-wider text-ink-3">Name</span>
      <span className="hidden md:inline text-[10px] font-medium uppercase tracking-wider text-ink-3">Type</span>
      <span className="hidden md:inline text-[10px] font-medium uppercase tracking-wider text-ink-3">Size</span>
      <span />
    </div>
  )
}

/** One line of the list; what is far outside the window is not laid out. */
const SharedRow = memo(function SharedRow({
  row,
  selected,
  last,
  level,
  keyOf,
  onSelect,
  onNavigate,
  onOpen,
  onDownload,
}: { row: SharedFolderRow; selected: boolean; last: boolean } & SharedFolderRowActions) {
  const locked = row.locked === true
  const [thumb, setThumb] = useState<string | null>(null)

  useEffect(() => {
    if (locked || !row.file.has_thumbnail || !keyOf) {
      setThumb(null)
      return
    }
    const controller = new AbortController()
    let key: Uint8Array | null = null
    void (async () => {
      try {
        key = await keyOf(row.file)
        const url = await fetchAndDecryptThumbnail(row.file.id, key, {
          listed: listedPictureBytes(row.file),
          signal: controller.signal,
        })
        if (!controller.signal.aborted) setThumb(url)
      } catch {
        if (!controller.signal.aborted) setThumb(null)
      } finally {
        if (key) zeroize(key)
      }
    })()
    return () => {
      controller.abort()
      setThumb(null)
    }
  }, [locked, row.file.id, row.file.has_thumbnail, keyOf, row.file.size_bytes])

  const open = () => {
    if (locked) return
    onSelect(row.file.id)
    if (row.file.is_folder) onNavigate(row)
    else onOpen(row)
  }

  const click = () => {
    if (locked) return
    if (level === 'edit') {
      onSelect(row.file.id)
      if (selected) open()
      return
    }
    open()
  }

  const keyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    // A key on the Download button belongs to that button.
    if (e.target !== e.currentTarget) return
    onSharedRowKey(e, row, open)
  }

  const sizeText = row.file.is_folder ? '--' : formatBytes(row.file.size_bytes)

  return (
    <div
      role="button"
      tabIndex={0}
      aria-label={row.name}
      className={`group transition-colors [content-visibility:auto] [contain-intrinsic-size:auto_50px] outline-none focus-visible:ring-2 focus-visible:ring-amber-deep grid grid-cols-[32px_minmax(0,1fr)_44px] md:grid-cols-[32px_1.4fr_1fr_100px_80px] gap-3.5 px-[18px] py-[11px] ${
        locked ? 'cursor-default' : 'cursor-pointer'
      } ${selected ? 'bg-amber-bg/40' : 'hover:bg-paper-2'}`}
      style={{ borderBottom: last ? 'none' : '1px solid var(--color-line)' }}
      onClick={click}
      onDoubleClick={() => {
        if (!locked) open()
      }}
      onKeyDown={keyDown}
    >
      <span className={`w-7 h-7 shrink-0 self-center rounded-md overflow-hidden grid place-items-center ${locked ? 'text-ink-3' : row.file.is_folder ? 'text-amber-deep' : 'text-ink-2'}`}>
        {thumb && !locked
          ? <img src={thumb} alt="" className="w-full h-full object-cover" />
          : <Icon name={locked ? 'lock' : row.file.is_folder ? 'folder' : 'file'} size={14} />}
      </span>
      <span className="flex flex-col self-center min-w-0">
        <span className={`text-[13px] font-medium truncate ${locked ? 'text-ink-3' : ''}`}>{row.name}</span>
        <span className="md:hidden font-mono text-[11px] text-ink-3">
          {row.file.is_folder ? 'Folder' : sizeText}
        </span>
      </span>
      <span className="hidden md:block text-[11px] text-ink-3 self-center font-mono truncate">
        {row.file.is_folder ? 'Folder' : (row.mime ?? row.file.mime_type ?? '--')}
      </span>
      <span className="hidden md:block font-mono text-[11px] text-ink-3 self-center">{sizeText}</span>
      <div className="flex justify-end self-center">
        {!row.file.is_folder && !locked && (
          <BBButton
            size="sm"
            variant="ghost"
            aria-label="Download"
            className="md:opacity-0 md:group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity"
            onClick={(e) => {
              e.stopPropagation()
              onDownload(row)
            }}
          >
            <Icon name="download" size={13} />
          </BBButton>
        )}
      </div>
    </div>
  )
})

/** The lines; an upload reports its progress many times a second and leaves them alone. */
export const SharedRows = memo(function SharedRows({
  rows,
  selectedId,
  scrollRef,
  ...actions
}: {
  rows: SharedFolderRow[]
  selectedId: string | null
  scrollRef: RefObject<HTMLElement | null>
} & SharedFolderRowActions) {
  return (
    <WindowedRows rows={rows} keyOf={(row) => row.file.id} scrollRef={scrollRef} estimate={50}>
      {(row, _index, last) => (
        <SharedRow row={row} selected={selectedId === row.file.id} last={last} {...actions} />
      )}
    </WindowedRows>
  )
})
