// The zip archive listing preview.
import { useEffect, useState } from 'react'
import { Icon, BBButton } from '@beebeeb/shared'
import { readZipListing, type ZipListing } from '../../lib/zip-listing'
import { formatBinarySize as formatSize } from '../../lib/format'
import { saveBlobAs } from '../../lib/encrypted-download'
import { UnsupportedPreview } from './unsupported-preview'

interface ZipListingPreviewProps {
  filename: string
  blob?: Blob
  /** A listing already read: shown at once, nothing is read again. */
  listing?: ZipListing
  /** Called before the blob is saved. */
  onDownload?: () => void
}

/**
 * A file LISTING for `.zip` archives — names, sizes, folders — read from the
 * archive's own Central Directory (see `lib/zip-listing.ts`). No entry is
 * ever extracted or decompressed.
 */
export function ZipListingPreview({ filename, blob, listing: given, onDownload }: ZipListingPreviewProps) {
  const [listing, setListing] = useState<ZipListing | null>(given ?? null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    if (given) {
      setListing(given)
      setFailed(false)
      return
    }
    if (!blob) return
    let cancelled = false
    setListing(null)
    setFailed(false)

    async function load() {
      try {
        const result = await readZipListing(blob!)
        if (cancelled) return
        if (result) setListing(result)
        else setFailed(true)
      } catch {
        if (!cancelled) setFailed(true)
      }
    }

    load()
    return () => {
      cancelled = true
    }
  }, [blob, given])

  if (failed) {
    if (!blob) return null
    return <UnsupportedPreview blob={blob} filename={filename} />
  }

  if (!listing) {
    return (
      <div className="flex flex-col items-center gap-3">
        <div className="h-8 w-8 animate-spin rounded-full border-2 border-line border-t-amber" />
        <span className="text-sm text-ink-3">Reading archive...</span>
      </div>
    )
  }

  function handleDownload() {
    onDownload?.()
    if (blob) saveBlobAs(blob, filename)
  }

  const count = listing.totalEntries
  return (
    <div data-testid="zip-listing" className="flex h-full w-full flex-col gap-3 overflow-hidden px-4 py-4">
      <div className="flex shrink-0 items-center justify-between">
        <div className="flex items-center gap-2 text-sm text-ink-2">
          <Icon name="folder" size={16} />
          <span>
            {count} {count === 1 ? 'item' : 'items'}
            {listing.truncated ? `, showing the first ${listing.entries.length}` : ''}
          </span>
        </div>
        {blob && (
          <BBButton variant="amber" size="sm" onClick={handleDownload}>
            <Icon name="download" size={14} className="mr-2" />
            Download
          </BBButton>
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-auto rounded-md border border-line">
        <table className="w-full border-collapse text-left text-xs">
          <thead className="sticky top-0 bg-paper">
            <tr className="border-b border-line text-ink-3">
              <th className="px-3 py-2 font-medium">Name</th>
              <th className="px-3 py-2 font-medium">Size</th>
            </tr>
          </thead>
          <tbody>
            {listing.entries.map((entry, i) => (
              <tr key={`${entry.name}-${i}`} className="border-b border-line last:border-b-0">
                <td className="px-3 py-1.5 font-mono text-[11px] text-ink break-all">
                  {entry.isDirectory ? <Icon name="folder" size={12} className="mr-1.5 inline text-ink-3" /> : null}
                  {entry.name}
                </td>
                <td className="whitespace-nowrap px-3 py-1.5 font-mono text-[11px] text-ink-3">
                  {entry.isDirectory || entry.uncompressedSize === null
                    ? ''
                    : formatSize(entry.uncompressedSize)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {listing.truncated && (
        <p className="shrink-0 text-center text-[11px] text-ink-3">
          Not every file is shown. Download the archive to see them all.
        </p>
      )}
    </div>
  )
}
