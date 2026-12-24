// The export page: ask for a copy of the data of the account, watch it being built, and download it.
// The calls live here: `POST /api/v1/me/data-export`, `GET /api/v1/me/data-export/{id}`, and the list for what is there.
import { useEffect, useState } from 'react'
import { ApiError } from '@beebeeb/shared'
import type { PageProps } from './account-page'
import { Note, NotReady, PageHead, WorkButton, errorText, useLoaded } from './parts'
import { formatBytes } from '../api/plan'

export interface ExportJob {
  export_id?: string
  id?: string
  status?: string | null
  estimated_seconds?: number | null
  resumed?: boolean
  file_count?: number | null
  total_bytes?: number | null
  download_url?: string | null
  expires_at?: string | null
}

type ExportState = 'pending' | 'processing' | 'ready' | 'failed' | 'expired'

function jobId(job: ExportJob): string | null {
  return job.export_id ?? job.id ?? null
}

function exportState(job: ExportJob): ExportState {
  const raw = (job.status ?? '').toLowerCase()
  if (raw === 'failed' || raw === 'error') return 'failed'
  if (raw === 'expired') return 'expired'
  if (raw === 'ready' || raw === 'complete' || raw === 'completed') {
    if (job.expires_at && new Date(job.expires_at).getTime() < Date.now()) return 'expired'
    return 'ready'
  }
  if (raw === 'processing' || raw === 'building') return 'processing'
  return 'pending'
}

/** The file name the download is saved under: `beebeeb-export-2026-12-24.zip`. */
function downloadFilename(now = new Date()): string {
  return `beebeeb-export-${now.toISOString().slice(0, 10)}.zip`
}

/** The download link goes through the account's own API; another host is never followed. */
function exportPath(account: PageProps['account'], url: string): string | null {
  const origin = account.server.apiOrigin.replace(/\/$/, '')
  const trimmed = url.trim()
  if (trimmed.startsWith('/api/')) return trimmed
  if (trimmed.startsWith(`${origin}/api/`)) return trimmed.slice(origin.length)
  return null
}

function readyLine(job: ExportJob): string {
  const bits: string[] = []
  if (typeof job.file_count === 'number') bits.push(`${job.file_count} ${job.file_count === 1 ? 'file' : 'files'}`)
  if (typeof job.total_bytes === 'number') bits.push(formatBytes(job.total_bytes))
  if (job.expires_at) bits.push(`expires ${new Date(job.expires_at).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' })}`)
  return bits.join(' · ')
}

export function ExportPage({ account, onPage }: PageProps) {
  const { state, again } = useLoaded(async () => {
    const data = await account.json<{ exports?: ExportJob[] }>('/api/v1/me/data-export')
    return data.exports?.[0] ?? null
  })
  const [requested, setRequested] = useState<ExportJob | null | undefined>(undefined)
  const [busy, setBusy] = useState<'request' | 'download' | null>(null)
  const [notice, setNotice] = useState<{ kind: 'info' | 'error'; text: string } | null>(null)

  const job: ExportJob | null = requested !== undefined ? requested : state.kind === 'ready' ? state.value : null
  const st = job ? exportState(job) : null
  const activeId = job && (st === 'pending' || st === 'processing') ? jobId(job) : null

  useEffect(() => {
    if (!activeId) return
    let stopped = false
    const timer = setInterval(async () => {
      try {
        const next = await account.json<ExportJob>(`/api/v1/me/data-export/${encodeURIComponent(activeId)}`)
        if (stopped) return
        setRequested((prev) => (next.export_id || next.id ? next : { ...(prev ?? next), ...next }))
        setNotice(null)
      } catch (e) {
        if (!stopped) setNotice({ kind: 'error', text: errorText(e) })
      }
    }, 3000)
    return () => {
      stopped = true
      clearInterval(timer)
    }
  }, [activeId, account])

  async function startRequest() {
    setNotice(null)
    setBusy('request')
    try {
      const next = await account.json<ExportJob>('/api/v1/me/data-export', { method: 'POST' })
      setRequested(next)
    } catch (e) {
      if (e instanceof ApiError && (e.status === 409 || e.code === 'export_too_soon')) {
        setNotice({ kind: 'error', text: 'You can request one export per day. Try again tomorrow.' })
      } else {
        setNotice({ kind: 'error', text: errorText(e) })
      }
    } finally {
      setBusy(null)
    }
  }

  async function download() {
    if (!job) return
    setNotice(null)
    const raw = job.download_url
    if (!raw) {
      setNotice({ kind: 'error', text: 'The download link is not there yet. Wait a moment and try again.' })
      return
    }
    const path = exportPath(account, raw)
    if (!path) {
      setNotice({ kind: 'error', text: 'The download link is not valid. Request a new copy of your data.' })
      return
    }
    setBusy('download')
    try {
      const response = await account.fetch(path)
      if (!response.ok) {
        const text = response.status === 400 || response.status === 401 ? await response.text().catch(() => '') : ''
        if (response.status === 410 || response.status === 404 || response.status === 401 || /expired/i.test(text)) {
          setRequested({ ...job, status: 'expired' })
          setNotice({ kind: 'error', text: 'That export has expired. Request a new copy of your data.' })
        } else if (/not ready \(status: failed\)/i.test(text)) {
          setRequested({ ...job, status: 'failed' })
          setNotice({ kind: 'error', text: 'The export failed. Request a new copy of your data.' })
        } else if (/not ready/i.test(text)) {
          setNotice({ kind: 'info', text: 'The export is still being prepared. Wait a moment and try again.' })
        } else if (response.status >= 500) {
          setNotice({ kind: 'error', text: 'Something went wrong on our side. Try again in a moment.' })
        } else {
          setNotice({ kind: 'error', text: 'That did not work. Try again.' })
        }
        return
      }
      const blob = await response.blob()
      const href = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = href
      link.download = downloadFilename()
      link.rel = 'noopener'
      document.body.appendChild(link)
      link.click()
      link.remove()
      setTimeout(() => URL.revokeObjectURL(href), 10_000)
    } catch {
      setNotice({ kind: 'error', text: 'No connection. Check your internet and try again.' })
    } finally {
      setBusy(null)
    }
  }

  const ready = st === 'ready'

  return (
    <>
      <PageHead
        title="Your data"
        text="Download a copy of everything Beebeeb holds about you: file metadata, share history, billing history, activity logs, and account settings — as a ZIP archive. File contents are exported encrypted."
        back="home"
        onPage={onPage}
      />
      <NotReady state={state} again={again} rows={3} />
      {state.kind === 'ready' && (
        <div className="px-4 md:px-7 py-4 flex flex-col gap-3.5">
          {notice && <Note kind={notice.kind}>{notice.text}</Note>}
          {st === 'pending' && (
            <>
              <Note>Queued — preparing your export…</Note>
              <div className="h-4 rounded-sm bg-paper-3 animate-pulse w-2/3" aria-busy="true" aria-label="Preparing your export" />
            </>
          )}
          {st === 'processing' && (
            <>
              <Note>Building your export…</Note>
              <div className="h-4 rounded-sm bg-paper-3 animate-pulse w-2/3" aria-busy="true" aria-label="Building your export" />
            </>
          )}
          {ready && job && (
            <div className="px-3.5 py-3 rounded-md bg-paper-2 border border-line flex flex-col gap-2 items-start">
              <span className="text-[13px] font-medium text-ink">Export ready</span>
              {readyLine(job) && <span className="text-[12px] text-ink-3">{readyLine(job)}</span>}
              <WorkButton busy={busy === 'download'} busyText="Downloading…" variant="amber" size="sm" onClick={() => void download()}>
                Download
              </WorkButton>
            </div>
          )}
          {st === 'failed' && (
            <>
              <Note kind="error">Export failed — please try again.</Note>
              <div>
                <WorkButton busy={busy === 'request'} busyText="Requesting…" variant="default" onClick={() => void startRequest()}>
                  Try again
                </WorkButton>
              </div>
            </>
          )}
          {st === 'expired' && (
            <>
              <Note>That export has expired. Request a new copy of your data.</Note>
              <div>
                <WorkButton busy={busy === 'request'} busyText="Requesting…" variant="amber" onClick={() => void startRequest()}>
                  Download my data
                </WorkButton>
              </div>
            </>
          )}
          {st === null && (
            <>
              <Note>You have not asked for a copy of your data yet.</Note>
              <div>
                <WorkButton busy={busy === 'request'} busyText="Requesting…" variant="amber" onClick={() => void startRequest()}>
                  Download my data
                </WorkButton>
              </div>
            </>
          )}
          <Note>Your files are exported encrypted. Use your master key or any logged-in device to decrypt them.</Note>
          <Note>You can request one export per day. The download link stays available for 7 days. GDPR Article 15.</Note>
        </div>
      )}
    </>
  )
}
