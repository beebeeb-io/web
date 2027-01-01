/**
 * Inline upload progress cards — appear at the top of the file list during
 * upload, replacing the fixed corner-toast UploadProgress.
 *
 * A selection of more than three files is one group card; its items open
 * under it, and a group that failed shows the reason of each failed file.
 *
 * Spec 024 §4.
 */
import { memo, useEffect, useRef, useState, type ReactNode } from 'react'
import type { UploadItem } from './upload-progress'
import { Icon } from '@beebeeb/shared'

// ── Helpers ───────────────────────────────────────────────────────────────────

function formatSpeed(bytesPerSecond: number): string {
  if (bytesPerSecond < 1024) return `${bytesPerSecond.toFixed(0)} B/s`
  if (bytesPerSecond < 1024 * 1024) return `${(bytesPerSecond / 1024).toFixed(1)} KB/s`
  return `${(bytesPerSecond / (1024 * 1024)).toFixed(1)} MB/s`
}

function formatEta(seconds: number): string {
  if (!isFinite(seconds) || seconds <= 0) return '--'
  if (seconds < 60) return `${Math.ceil(seconds)}s`
  if (seconds < 3600) {
    const m = Math.floor(seconds / 60)
    const s = Math.ceil(seconds % 60)
    return s > 0 ? `${m}m ${s}s` : `${m}m`
  }
  const h = Math.floor(seconds / 3600)
  const m = Math.ceil((seconds % 3600) / 60)
  return m > 0 ? `${h}h ${m}m` : `${h}h`
}

function computeSpeed(upload: Pick<UploadItem, 'startedAt' | 'bytesUploaded'>): number {
  if (!upload.startedAt || !upload.bytesUploaded || upload.bytesUploaded === 0) return 0
  const elapsed = (Date.now() - upload.startedAt) / 1000
  if (elapsed <= 0) return 0
  return upload.bytesUploaded / elapsed
}

function computeEta(upload: Pick<UploadItem, 'size' | 'bytesUploaded'>, speed: number): number {
  if (speed <= 0) return Infinity
  const remaining = upload.size - (upload.bytesUploaded ?? 0)
  return remaining / speed
}

/**
 * Task 2062 — where the card says the bytes are going: the COUNTRY the server
 * named at init, else the region ("Europe") until it does (an older server).
 * Never a city.
 */
export function uploadPlaceLabel(upload: Pick<UploadItem, 'storageCountry' | 'storageRegion'>): string | null {
  return upload.storageCountry ?? regionLabel(upload.storageRegion)
}

function regionLabel(region?: string | null): string | null {
  if (!region) return null
  return region
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map(part => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join(' ')
}

/**
 * The card never names a city: the upload init only says "europe" (the pool's
 * public region), not which data center took the bytes. The file's own
 * `storage_location` names the country once it is stored (task 1919, 2050).
 */
function phaseLabel(item: UploadItem): string {
  if (item.waiting) return 'Waiting for connection'
  if (item.stage === 'Done') return 'done'
  if (item.stage === 'Error') return 'failed'
  if (item.paused) return 'paused'
  if (item.stage === 'Queued') return 'Waiting'
  if (item.stage === 'Uploading') return `Uploading ${Math.round(item.progress)}%`
  return 'Encrypting on this device'
}

function borderColor(item: UploadItem): string {
  if (item.stage === 'Error') return 'border-l-red'
  if (item.waiting) return 'border-l-amber'
  if (item.stage === 'Uploading') return 'border-l-amber-deep'
  return 'border-l-amber'
}

function barColor(item: UploadItem): string {
  if (item.stage === 'Uploading' && !item.waiting) return 'bg-amber-deep'
  return 'bg-amber'
}

// ── Single card ───────────────────────────────────────────────────────────────

interface UploadCardProps {
  upload: UploadItem
  onCancel: (id: string) => void
  onRetry: (id: string) => void
  /** Under a group card: moved in, and a failed one has no buttons of its own. */
  inner?: boolean
}

export function UploadCard({ upload, onCancel, onRetry, inner = false }: UploadCardProps) {
  const { stage, progress } = upload
  const isError = stage === 'Error'
  const waiting = !!upload.waiting
  const region = uploadPlaceLabel(upload)
  const speed = computeSpeed(upload)
  const eta = computeEta(upload, speed)

  // Done cards are removed from the list by the parent; nothing to show.
  if (stage === 'Done') return null

  return (
    <div
      data-testid="upload-card"
      className={`${inner ? 'mt-0 mb-0.5 pl-[41px] pr-4' : 'my-0.5 px-4'} mx-px py-3 flex items-start gap-3 border-l-2 bg-paper-2 ${borderColor(upload)}`}
    >
      {/* Phase icon */}
      <div className="mt-[1px] shrink-0">
        {isError ? (
          <Icon name="x" size={13} className="text-red-text" />
        ) : (
          <Icon name="lock" size={13} className="text-amber-deep" />
        )}
      </div>

      {/* Body */}
      <div className="flex-1 min-w-0">
        <div className="flex items-baseline gap-2">
          <span className="text-[13px] font-medium text-ink truncate">{upload.name}</span>
          <span className="text-[11px] text-ink-3 font-mono shrink-0 ml-auto">{phaseLabel(upload)}</span>
        </div>

        {/* Progress bar */}
        {!isError && (
          <div className="mt-1.5 h-[3px] rounded-full bg-line overflow-hidden">
            <div
              className={`h-full rounded-full transition-all duration-300 ${barColor(upload)}`}
              style={{ width: `${Math.max(2, progress)}%` }}
            />
          </div>
        )}

        {!isError && (stage === 'Uploading' || waiting) && (
          <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[10.5px] text-ink-3 leading-tight">
            {region && <span>Stored in {region}</span>}
            {!waiting && speed > 0 && (
              <span className="font-mono tabular-nums">
                {formatSpeed(speed)} · {formatEta(eta)} remaining
              </span>
            )}
          </div>
        )}

        {/* Error: inline message + retry/cancel */}
        {isError && !inner && (
          <div className="flex flex-wrap items-center gap-2 mt-1">
            <span className="text-[11px] text-red-text leading-tight">
              {upload.errorMessage ?? 'Upload failed.'}
            </span>
            <button
              onClick={() => onRetry(upload.id)}
              className="text-[11px] text-amber-deep hover:underline leading-tight"
            >
              Retry
            </button>
            <button
              onClick={() => onCancel(upload.id)}
              className="text-[11px] text-ink-3 hover:text-ink leading-tight"
            >
              Cancel
            </button>
          </div>
        )}
        {isError && inner && upload.errorMessage && (
          <p className="mt-2 text-[11px] text-red-text leading-tight">{upload.errorMessage}</p>
        )}
      </div>

      {/* Cancel for in-progress */}
      {!isError && (
        <button
          onClick={() => onCancel(upload.id)}
          className="shrink-0 p-0.5 text-ink-4 hover:text-ink transition-colors mt-0.5"
          aria-label="Cancel upload"
          title="Cancel upload"
        >
          <Icon name="x" size={12} />
        </button>
      )}
    </div>
  )
}

// ── Done card (F5) ────────────────────────────────────────────────────────────

interface DoneUploadCardProps {
  upload: UploadItem
  onSend: (id: string) => void
  onClose: (id: string) => void
}

/**
 * The card a single finished upload leaves behind while the first link is not
 * made yet: name, done, a full bar, where it is stored and the way to send it.
 */
export function DoneUploadCard({ upload, onSend, onClose }: DoneUploadCardProps) {
  const place = uploadPlaceLabel(upload)
  return (
    <div
      data-testid="upload-done-card"
      className="mx-px my-0.5 flex items-start gap-3 border-l-2 border-l-amber bg-paper-2 px-4 py-3"
    >
      <div className="mt-1 shrink-0">
        <Icon name="lock" size={13} className="text-amber-deep" />
      </div>
      <div className="flex-1 min-w-0">
        <div className="flex items-baseline gap-2">
          <span className="text-[13px] font-medium leading-5 text-ink truncate">{upload.name}</span>
          <span className="ml-auto shrink-0 font-mono text-[11px] font-normal text-ink-3">done</span>
        </div>
        <div className="mt-1.5 h-[3px] rounded-full bg-line overflow-hidden">
          <div className="h-full w-full rounded-full bg-amber" />
        </div>
        {place && (
          <div className="mt-[5px] flex flex-wrap gap-x-3 gap-y-0.5 text-[10.5px] leading-[14px] text-ink-3">
            <span>Stored in {place}</span>
          </div>
        )}
        <button
          type="button"
          onClick={() => onSend(upload.id)}
          className="mt-0.5 -mb-2.5 inline-flex min-h-[44px] items-center gap-[7px] rounded text-[13px] leading-[18px] font-medium text-amber-deep hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber md:mt-[9px] md:mb-0 md:min-h-0"
        >
          <Icon name="link" size={14} />
          Send it to somebody
        </button>
      </div>
      <button
        type="button"
        onClick={() => onClose(upload.id)}
        aria-label="Close"
        className="-mt-2 -mr-3 -mb-2 -ml-2 shrink-0 p-3 text-ink-4 transition-colors hover:text-ink md:m-0 md:mt-0.5 md:p-0.5"
      >
        <Icon name="x" size={12} />
      </button>
    </div>
  )
}

// ── Group card ────────────────────────────────────────────────────────────────

interface GroupCardProps {
  groupId: string
  files: number
  /** Every item of this group, Done ones included. */
  items: UploadItem[]
  onCancel: (id: string) => void
  onRetry: (id: string) => void
}

const SHOWN_FAILED = 20

function GroupCard({ groupId, files, items, onCancel, onRetry }: GroupCardProps) {
  const [open, setOpen] = useState(false)
  const active = items.filter(u => u.stage !== 'Done')
  if (active.length === 0) return null

  const done = items.filter(u => u.stage === 'Done').length
  const totalBytes = items.reduce((sum, u) => sum + u.size, 0)
  const sentBytes = items.reduce((sum, u) => sum + (u.bytesUploaded ?? 0), 0)
  const percent = totalBytes > 0 ? Math.min(100, Math.round((sentBytes / totalBytes) * 100)) : 0
  const place = items.map(uploadPlaceLabel).find(Boolean) ?? null

  const onTheWay = active.filter(u => u.stage !== 'Error')
  const failed = active.filter(u => u.stage === 'Error')
  const failedOnly = failed.length > 0 && onTheWay.length === 0

  const startedAt = items.reduce<number | undefined>(
    (earliest, u) => (u.startedAt && (earliest === undefined || u.startedAt < earliest) ? u.startedAt : earliest),
    undefined,
  )
  const speed = computeSpeed({ startedAt, bytesUploaded: sentBytes })
  const eta = computeEta({ size: totalBytes, bytesUploaded: sentBytes }, speed)

  const sending = active.filter(u => u.stage !== 'Queued' && u.stage !== 'Error')
  const waiting = sending.length > 0 && sending.every(u => u.waiting)

  // The files still going (or failed) in full, then how many wait for their turn.
  const listed = active.filter(u => u.stage !== 'Queued')
  const queued = active.length - listed.length

  return (
    <>
      <div
        data-testid="upload-group"
        data-group={groupId}
        className={`mx-px my-0.5 flex items-start gap-3 px-4 py-3 border-l-2 bg-paper-2 ${failedOnly ? 'border-l-red' : waiting ? 'border-l-amber' : percent > 0 ? 'border-l-amber-deep' : 'border-l-amber'}`}
      >
        <div className="mt-[1px] shrink-0">
          {failedOnly ? (
            <Icon name="x" size={13} className="text-red-text" />
          ) : (
            <Icon name="lock" size={13} className="text-amber-deep" />
          )}
        </div>

        <div className="flex-1 min-w-0">
          {!failedOnly && (
            <div className="flex items-baseline gap-2">
              <span className="text-[13px] font-medium text-ink truncate">{files} files</span>
              {waiting ? (
                <span className="text-[11px] text-ink-3 font-mono shrink-0 ml-auto">Waiting for connection</span>
              ) : (
                <span className="text-[11px] text-ink-3 font-mono shrink-0 ml-auto">{done} of {files} uploaded</span>
              )}
            </div>
          )}

          {failedOnly ? (
            <>
              <div className="text-[13px] font-medium leading-5 text-ink">{failed.length} of {files} files were not uploaded</div>
              <div className="mt-2 grid gap-2">
                {failed.slice(0, SHOWN_FAILED).map(u => (
                  <div key={u.id} className="md:grid md:grid-cols-[240px_1fr] md:items-baseline md:gap-3">
                    <div className="text-[12px] leading-[17px] text-ink truncate">{u.name}</div>
                    <p className="text-[11px] text-red-text leading-[15px]">{u.errorMessage ?? 'Upload failed.'}</p>
                  </div>
                ))}
                {failed.length > SHOWN_FAILED && (
                  <div className="text-[11px] text-ink-3">and {failed.length - SHOWN_FAILED} more</div>
                )}
              </div>
              <div className="flex gap-4 mt-2.5">
                <button
                  onClick={() => failed.forEach(u => onRetry(u.id))}
                  className="text-[11px] text-amber-deep hover:underline leading-tight"
                >
                  Retry
                </button>
                <button
                  onClick={() => active.forEach(u => onCancel(u.id))}
                  className="text-[11px] text-ink-3 hover:text-ink leading-tight"
                >
                  Cancel
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="mt-1.5 h-[3px] rounded-full bg-line overflow-hidden">
                <div
                  className={`h-full rounded-full transition-all duration-300 ${waiting ? 'bg-amber' : 'bg-amber-deep'}`}
                  style={{ width: `${Math.max(2, percent)}%` }}
                />
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[10.5px] text-ink-3 leading-tight">
                {waiting && <span>{done} of {files} uploaded</span>}
                {place && <span>Stored in {place}</span>}
                {!waiting && speed > 0 && (
                  <span className="font-mono tabular-nums">
                    {formatSpeed(speed)} · {formatEta(eta)} remaining
                  </span>
                )}
                <button
                  onClick={() => setOpen(v => !v)}
                  className="basis-full text-left md:basis-auto md:ml-auto text-[11px] text-amber-deep hover:underline leading-tight"
                >
                  {open ? 'Hide files' : 'Show files'}
                </button>
              </div>
            </>
          )}
        </div>

        {!failedOnly && (
          <button
            onClick={() => active.forEach(u => onCancel(u.id))}
            className="shrink-0 p-0.5 text-ink-4 hover:text-ink transition-colors mt-0.5"
            aria-label="Cancel all uploads"
            title="Cancel all uploads"
          >
            <Icon name="x" size={12} />
          </button>
        )}
      </div>
      {open && !failedOnly && listed.map(u => (
        <StillCard key={u.id} upload={u} onCancel={onCancel} onRetry={onRetry} inner />
      ))}
      {open && !failedOnly && queued > 0 && (
        <div className="mx-px mb-0.5 border-l-2 border-l-transparent bg-paper-2 pl-[41px] pr-4 py-2 text-[11px] text-ink-3">{queued} more waiting</div>
      )}
    </>
  )
}

// ── Stacked list ──────────────────────────────────────────────────────────────

interface UploadCardsProps {
  uploads: UploadItem[]
  onCancel: (id: string) => void
  onRetry: (id: string) => void
}

/** With hundreds of files only the cards that moved are drawn again. */
const StillCard = memo(UploadCard)

/**
 * Renders all active (non-Done) upload cards stacked together, with one card
 * per group of files chosen together. Returns null when there's nothing to show.
 */
export function UploadCards({ uploads, onCancel, onRetry }: UploadCardsProps) {
  // The page makes new handlers at every render; the cards get one that calls the newest.
  const newest = useRef({ onCancel, onRetry })
  useEffect(() => { newest.current = { onCancel, onRetry } }, [onCancel, onRetry])
  const [cancel] = useState(() => (id: string) => newest.current.onCancel(id))
  const [retry] = useState(() => (id: string) => newest.current.onRetry(id))

  const active = uploads.filter(u => u.stage !== 'Done')
  if (active.length === 0) return null

  const rows: ReactNode[] = []
  const drawn = new Set<string>()
  for (const upload of active) {
    const group = upload.group
    if (!group) {
      rows.push(
        <StillCard key={upload.id} upload={upload} onCancel={cancel} onRetry={retry} />,
      )
      continue
    }
    if (drawn.has(group.id)) continue
    drawn.add(group.id)
    const items = uploads.filter(u => u.group?.id === group.id)
    rows.push(
      <GroupCard
        key={`group-${group.id}`}
        groupId={group.id}
        files={group.files}
        items={items}
        onCancel={cancel}
        onRetry={retry}
      />,
    )
  }

  return <div className="border-b border-line">{rows}</div>
}
