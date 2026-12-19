// Loads and decrypts the bytes a preview needs, with cancel and error state.
import { useCallback, useState } from 'react'
import type { DriveFile } from '../lib/api'

interface UseFilePreviewReturn {
  previewFile: DriveFile | null
  openPreview: (file: DriveFile) => void
  closePreview: () => void
}

/**
 * The file an open preview should read: the list's current row when it holds one, else the snapshot
 * taken when the preview opened. After a restore or an edit the row carries the new size, chunk count
 * and sealed name; the snapshot still carries the old ones.
 */
export function freshPreviewFile(previewFile: DriveFile, files: DriveFile[]): DriveFile {
  return files.find((f) => f.id === previewFile.id) ?? previewFile
}

export function useFilePreview(): UseFilePreviewReturn {
  const [previewFile, setPreviewFile] = useState<DriveFile | null>(null)

  const openPreview = useCallback((file: DriveFile) => {
    setPreviewFile(file)
  }, [])

  const closePreview = useCallback(() => {
    setPreviewFile(null)
  }, [])

  return { previewFile, openPreview, closePreview }
}
