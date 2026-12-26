// The drag-and-drop upload zone and browse-file/folder hooks.
import { useState, useRef, useCallback, useEffect, type ReactNode } from 'react'
import { Icon } from '@beebeeb/shared'

// ─── Folder traversal helpers ─────────────────────

/** A file with its relative path within the dropped/selected folder. */
export interface FolderFile {
  file: File
  /** Relative path from the root folder, e.g. "photos/2024/img.jpg" */
  relativePath: string
}

/** What a drop held: its files, the paths this browser could not read, and the folders with nothing in them. */
export interface DroppedFolderFiles {
  folderFiles: FolderFile[]
  unreadable: string[]
  emptyFolders: string[]
}

const entryPath = (entry: FileSystemEntry) => entry.fullPath.replace(/^\//, '')

/** Everything in a folder. `readEntries` gives a part at a time; an empty part is the end. */
async function readFolder(entry: FileSystemDirectoryEntry, into: DroppedFolderFiles): Promise<void> {
  const reader = entry.createReader()
  const children: FileSystemEntry[] = []
  try {
    for (;;) {
      const part = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject))
      if (part.length === 0) break
      children.push(...part)
    }
    // A folder that holds only folders is made with its deepest one.
    if (children.length === 0) into.emptyFolders.push(entryPath(entry))
  } catch {
    // What was read before the error still counts; the folder itself is named.
    into.unreadable.push(entryPath(entry))
  }
  await readEntriesInto(children, into)
}

async function readEntriesInto(entries: FileSystemEntry[], into: DroppedFolderFiles): Promise<void> {
  // The files of a folder are asked for together; one that can't be read is null.
  const files = entries.map((entry) => (entry.isFile
    ? new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject)).catch(() => null)
    : null))
  for (const [i, entry] of entries.entries()) {
    if (entry.isDirectory) {
      await readFolder(entry as FileSystemDirectoryEntry, into)
    } else if (entry.isFile) {
      const file = await files[i]
      if (file) into.folderFiles.push({ file, relativePath: entryPath(entry) })
      else into.unreadable.push(entryPath(entry))
    }
  }
}

/** Reads a drop that holds a folder, with every file's path; null when it holds only files. */
export async function extractDroppedItems(dataTransfer: DataTransfer): Promise<DroppedFolderFiles | null> {
  const entries = Array.from(dataTransfer.items)
    .map((item) => item.webkitGetAsEntry?.())
    .filter((e): e is FileSystemEntry => e != null)
  if (!entries.some((e) => e.isDirectory)) return null

  const dropped: DroppedFolderFiles = { folderFiles: [], unreadable: [], emptyFolders: [] }
  await readEntriesInto(entries, dropped)
  return dropped
}

// ─── UploadZone ───────────────────────────────────

interface UploadZoneProps {
  onFiles: (files: File[]) => void
  /** Also called when nothing in the dropped folder could be read, or it was empty. */
  onFolderFiles?: (folderFiles: FolderFile[], unreadable: string[], emptyFolders: string[]) => void
  children: ReactNode
}

export function UploadZone({ onFiles, onFolderFiles, children }: UploadZoneProps) {
  const [dragging, setDragging] = useState(false)
  // Separate state to allow CSS exit transitions before unmounting
  const [visible, setVisible] = useState(false)
  const dragCounter = useRef(0)

  // Sync dragging → visible with a small delay on exit for the fade-out
  useEffect(() => {
    if (dragging) {
      setVisible(true)
    } else {
      const id = setTimeout(() => setVisible(false), 220)
      return () => clearTimeout(id)
    }
  }, [dragging])

  const handleDragEnter = useCallback((e: React.DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
    dragCounter.current++
    if (e.dataTransfer.types.includes('Files')) {
      setDragging(true)
    }
  }, [])

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
    dragCounter.current--
    if (dragCounter.current === 0) {
      setDragging(false)
    }
  }, [])

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
  }, [])

  const handleDrop = useCallback(
    async (e: React.DragEvent) => {
      e.preventDefault()
      e.stopPropagation()
      dragCounter.current = 0
      setDragging(false)

      // Read before the first await: the browser empties the drop after it.
      const files = Array.from(e.dataTransfer.files)

      // Try folder-aware extraction first
      if (onFolderFiles) {
        const result = await extractDroppedItems(e.dataTransfer)
        if (result) {
          onFolderFiles(result.folderFiles, result.unreadable, result.emptyFolders)
          return
        }
      }

      // Plain file drop fallback
      if (files.length > 0) onFiles(files)
    },
    [onFiles, onFolderFiles],
  )

  return (
    <div
      role="region"
      aria-label="Drop files here to upload"
      className="relative flex-1 flex flex-col min-h-0"
      onDragEnter={handleDragEnter}
      onDragLeave={handleDragLeave}
      onDragOver={handleDragOver}
      onDrop={handleDrop}
    >
      {children}

      {/* Drag overlay — always mounted while visible, uses opacity for smooth transitions */}
      {visible && (
        <div
          className="absolute inset-0 z-30 flex items-center justify-center backdrop-blur-sm transition-all duration-200 ease-out"
          style={{
            opacity: dragging ? 1 : 0,
            background: 'color-mix(in oklch, var(--color-paper) 92%, transparent)',
          }}
        >
          {/* Animated dashed border inset */}
          <div
            className="absolute inset-3 rounded-xl pointer-events-none"
            style={{
              border: '2px dashed var(--color-amber)',
              opacity: dragging ? 0.6 : 0,
              transition: 'opacity 0.3s ease',
              animation: dragging ? 'upload-border-pulse 2s ease-in-out infinite' : 'none',
            }}
          />

          {/* Honeycomb pattern overlay with drift animation */}
          <div
            className="absolute inset-0 rounded-xl overflow-hidden pointer-events-none"
            style={{
              opacity: dragging ? 0.07 : 0,
              transition: 'opacity 0.4s ease',
            }}
          >
            <div
              className="absolute inset-0"
              style={{
                backgroundImage: `url("data:image/svg+xml,%3Csvg width='28' height='49' viewBox='0 0 28 49' xmlns='http://www.w3.org/2000/svg'%3E%3Cg fill-rule='evenodd'%3E%3Cg fill='%23f5b800' fill-opacity='1'%3E%3Cpath d='M13.99 9.25l13 7.5v15l-13 7.5L1 31.75v-15l12.99-7.5zM3 17.9v12.7l10.99 6.34 11-6.35V17.9l-11-6.34L3 17.9z'/%3E%3C/g%3E%3C/g%3E%3C/svg%3E")`,
                animation: dragging ? 'upload-honeycomb-drift 12s linear infinite' : 'none',
              }}
            />
          </div>

          {/* Center content with staggered entrance */}
          <div
            className="relative text-center transition-all duration-300 ease-out"
            style={{
              opacity: dragging ? 1 : 0,
              transform: dragging ? 'translateY(0) scale(1)' : 'translateY(8px) scale(0.96)',
            }}
          >
            {/* Upload icon with glow */}
            <div
              className="w-12 h-12 mx-auto mb-3 rounded-xl flex items-center justify-center transition-transform duration-300 ease-out"
              style={{
                background: 'var(--color-amber)',
                boxShadow: '0 6px 20px -4px oklch(0.82 0.17 84 / 0.45), inset 0 1px 0 rgba(255,255,255,0.35)',
                transform: dragging ? 'scale(1)' : 'scale(0.8)',
                animation: dragging ? 'upload-icon-bob 2.4s ease-in-out infinite' : 'none',
              }}
            >
              <Icon name="shield" size={20} className="text-on-amber" />
            </div>

            <div
              className="text-[15px] font-semibold mb-1 transition-all duration-300 delay-75"
              style={{
                opacity: dragging ? 1 : 0,
                transform: dragging ? 'translateY(0)' : 'translateY(4px)',
              }}
            >
              Drop to encrypt &amp; upload
            </div>

            <div
              className="font-mono text-[10.5px] text-ink-3 transition-all duration-300 delay-100"
              style={{
                opacity: dragging ? 1 : 0,
                transform: dragging ? 'translateY(0)' : 'translateY(4px)',
              }}
            >
              AES-256-GCM · chunked client-side · stored in Europe
            </div>

            {/* Lock indicator */}
            <div
              className="flex items-center justify-center gap-1 mt-2 transition-all duration-300 delay-150"
              style={{
                opacity: dragging ? 0.5 : 0,
                transform: dragging ? 'translateY(0)' : 'translateY(4px)',
              }}
            >
              <Icon name="lock" size={10} className="text-ink-4" />
              <span className="font-mono text-[9px] text-ink-4 tracking-wider uppercase">
                Zero-knowledge encryption
              </span>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

// Separate browse button for toolbar use
export function useBrowseFiles(onFiles: (files: File[]) => void) {
  const inputRef = useRef<HTMLInputElement>(null)
  // Stabilize the callback via a ref so HiddenInput doesn't get a new
  // function identity on every parent render — otherwise React unmounts
  // and remounts the <input>, detaching it from any open file picker
  // before the change event can fire.
  const onFilesRef = useRef(onFiles)
  useEffect(() => {
    onFilesRef.current = onFiles
  }, [onFiles])

  const browse = useCallback(() => {
    inputRef.current?.click()
  }, [])

  const handleChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(e.target.files ?? [])
      if (files.length > 0) onFilesRef.current(files)
      e.target.value = ''
    },
    [],
  )

  const HiddenInput = useCallback(
    () => (
      <input
        ref={inputRef}
        type="file"
        multiple
        className="hidden"
        onChange={handleChange}
      />
    ),
    [handleChange],
  )

  return { browse, HiddenInput }
}

// Browse folders via hidden input with webkitdirectory
export function useBrowseFolders(onFolderFiles: (files: FolderFile[]) => void) {
  const inputRef = useRef<HTMLInputElement>(null)
  const onFolderFilesRef = useRef(onFolderFiles)
  useEffect(() => {
    onFolderFilesRef.current = onFolderFiles
  }, [onFolderFiles])

  const browseFolder = useCallback(() => {
    inputRef.current?.click()
  }, [])

  const handleChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const fileList = Array.from(e.target.files ?? [])
      if (fileList.length === 0) return

      const folderFiles: FolderFile[] = fileList.map((f) => ({
        file: f,
        // webkitRelativePath gives "rootFolder/subfolder/file.txt"
        relativePath: f.webkitRelativePath || f.name,
      }))

      onFolderFilesRef.current(folderFiles)
      e.target.value = ''
    },
    [],
  )

  const HiddenFolderInput = useCallback(
    () => (
      <input
        ref={inputRef}
        type="file"
        className="hidden"
        onChange={handleChange}
        {...({ webkitdirectory: '', directory: '' } as Record<string, string>)}
      />
    ),
    [handleChange],
  )

  return { browseFolder, HiddenFolderInput }
}
