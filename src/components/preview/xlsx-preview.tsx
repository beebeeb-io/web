/**
 * XLSX preview — client-side rendering via SheetJS (lazy-loaded).
 * Sheets are converted to HTML tables and rendered with sheet tab navigation.
 */

import { useEffect, useMemo, useState } from 'react'
import DOMPurify from 'dompurify'
import { Icon } from '@beebeeb/shared'
import { BBButton } from '@beebeeb/shared'
import { saveBlobAs } from '../../lib/encrypted-download'

// ── Preview banner ────────────────────────────────────────────────────────────

function PreviewBanner({ onDownload }: { onDownload: () => void }) {
  return (
    <div className="flex items-center gap-3 px-4 py-2 bg-paper-2 border-b border-line shrink-0">
      <Icon name="eye" size={12} className="text-ink-3 shrink-0" />
      <span className="text-[11.5px] text-ink-3 flex-1">
        Some formatting may differ from the original.
      </span>
      <button
        onClick={onDownload}
        className="shrink-0 inline-flex items-center gap-1.5 text-[11.5px] font-medium text-amber-deep hover:underline"
      >
        <Icon name="download" size={11} />
        Download for full fidelity
      </button>
    </div>
  )
}

// ── Sheet tab bar ─────────────────────────────────────────────────────────────

function SheetTabs({
  names,
  active,
  onChange,
}: {
  names: string[]
  active: number
  onChange: (i: number) => void
}) {
  if (names.length <= 1) return null
  return (
    <div className="flex gap-0 border-t border-line bg-paper-2 shrink-0 overflow-x-auto">
      {names.map((name, i) => (
        <button
          key={i}
          onClick={() => onChange(i)}
          className={`px-3.5 py-2 text-[12px] border-r border-line whitespace-nowrap transition-colors ${
            i === active
              ? 'bg-paper font-semibold text-ink border-b-2 border-b-amber -mb-px'
              : 'text-ink-3 hover:text-ink-2 hover:bg-paper'
          }`}
        >
          {name}
        </button>
      ))}
    </div>
  )
}

// ── Spreadsheet styles injected into table iframe ─────────────────────────────

const TABLE_STYLES = `
  body { margin: 0; padding: 0; background: #fff; }
  table {
    border-collapse: collapse;
    width: 100%;
    font-family: 'JetBrains Mono', monospace;
    font-size: 12px;
  }
  th {
    background: #f5f4f2;
    font-weight: 600;
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: #888;
    position: sticky;
    top: 0;
    z-index: 1;
  }
  th, td {
    border: 1px solid #e8e6e3;
    padding: 5px 8px;
    white-space: nowrap;
    max-width: 320px;
    overflow: hidden;
    text-overflow: ellipsis;
    color: #1a1714;
  }
  tr:nth-child(even) td { background: #faf9f7; }
  tr:hover td { background: #fff4da; }
`.trim()

// ── Component ─────────────────────────────────────────────────────────────────

const SHEET_ROWS = 2000
const EMPTY_SHEET = '<p style="padding:16px">This sheet is empty.</p>'

interface SheetView {
  html: string
  more: boolean
  /** This sheet cannot be drawn; the others still can. */
  failed?: boolean
}

interface SheetData {
  names: string[]
  sheet(at: number): SheetView
}

type XlsxModule = typeof import('@e965/xlsx')

function sheetsOf(XLSX: XlsxModule, workbook: import('@e965/xlsx').WorkBook): SheetData {
  const cache = new Map<number, SheetView>()
  const names = workbook.SheetNames
  return {
    names,
    sheet(at: number) {
      const had = cache.get(at)
      if (had) return had
      const sheet = workbook.Sheets[names[at] ?? '']
      let view: SheetView
      try {
        view = {
          html: sheet?.['!ref']
            ? DOMPurify.sanitize(XLSX.utils.sheet_to_html(sheet))
            : EMPTY_SHEET,
          more: Boolean(sheet && sheet['!fullref'] && sheet['!fullref'] !== sheet['!ref']),
        }
      } catch {
        view = { html: '', more: false, failed: true }
      }
      cache.set(at, view)
      return view
    },
  }
}

interface XlsxPreviewProps {
  blob: Blob
  filename: string
}

export function XlsxPreview({ blob, filename }: XlsxPreviewProps) {
  const [sheets, setSheets] = useState<SheetData | null>(null)
  const [activeSheet, setActiveSheet] = useState(0)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let cancelled = false
    setSheets(null)
    setFailed(false)

    async function render() {
      try {
        const arrayBuffer = await blob.arrayBuffer()
        // Lazy-load xlsx (community-maintained @e965/xlsx fork) — only fetched when a spreadsheet is opened
        const XLSX = await import('@e965/xlsx')
        const workbook = XLSX.read(new Uint8Array(arrayBuffer), { type: 'array', sheetRows: SHEET_ROWS })
        const parsed = sheetsOf(XLSX, workbook)

        if (!cancelled) {
          setSheets(parsed)
          setActiveSheet(0)
        }
      } catch {
        if (!cancelled) setFailed(true)
      }
    }

    render()
    return () => { cancelled = true }
  }, [blob])

  const current = useMemo(
    () => (sheets ? sheets.sheet(activeSheet) : null),
    [sheets, activeSheet],
  )
  const currentName = sheets?.names[activeSheet] ?? 'Sheet'

  function handleDownload() {
    saveBlobAs(blob, filename)
  }

  const cannotShow = (
    <div className="flex flex-col items-center gap-4 text-center py-16">
      <Icon name="file-spreadsheet" size={36} className="text-ink-3" />
      <p className="text-sm text-ink-2">Could not render this spreadsheet.</p>
      <BBButton variant="amber" size="md" onClick={handleDownload}>
        <Icon name="download" size={14} className="mr-1.5" />
        Download
      </BBButton>
    </div>
  )

  if (failed) return cannotShow

  if (!sheets || !current) {
    return (
      <div className="flex flex-col items-center gap-3 py-16">
        <div className="h-6 w-6 animate-spin rounded-full border-2 border-line border-t-amber" />
        <span className="text-sm text-ink-3">Rendering spreadsheet…</span>
      </div>
    )
  }

  const srcDoc = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>${TABLE_STYLES}</style></head><body>${current.html}</body></html>`

  return (
    <div className="flex flex-col h-full w-full">
      <PreviewBanner onDownload={handleDownload} />

      {/* Sheet iframe — scrollable */}
      <div className="flex-1 overflow-hidden">
        {/* No allow-same-origin: static srcDoc HTML does not need origin access. */}
        {current.failed ? cannotShow : (
          <iframe
            key={activeSheet}
            srcDoc={srcDoc}
            sandbox="allow-popups"
            className="w-full h-full border-0 bg-white"
            title={`${currentName}, ${filename}`}
          />
        )}
      </div>

      {current.more && (
        <div className="flex items-center gap-3 px-4 py-2 bg-paper-2 border-t border-line shrink-0">
          <Icon name="eye" size={12} className="text-ink-3 shrink-0" />
          <span className="text-[11.5px] text-ink-3 flex-1">
            Showing the first {SHEET_ROWS.toLocaleString('en-US')} rows. Download the file to see them all.
          </span>
        </div>
      )}

      {/* Sheet tabs at bottom */}
      <SheetTabs
        names={sheets.names}
        active={activeSheet}
        onChange={setActiveSheet}
      />
    </div>
  )
}
