// The settings privacy page, including the data-export request.
import { ActivityTrackingSettings } from '../../components/settings/activity-tracking'
/**
 * Privacy tools page — GDPR Articles 15-22 self-service UI (spec 025).
 *
 * Sections:
 *   1. Your Data     — export request + status poll + download
 *   2. Activity Tracking — cross-link to account.tsx#privacy
 *   3. Restrict Processing — freeze / unfreeze account
 *   4. Delete Account — link to /settings/delete-account
 *   5. Your Rights  — plain-language GDPR summary
 */

import { useState, useCallback, useEffect } from 'react'
import { Link } from 'react-router-dom'
import { SettingsShell, SettingsHeader } from '../../components/settings-shell'
import {
  BBButton, BBToggle, getTelemetryConsent, setTelemetryConsent, isTelemetryConfigured, request,
} from '@beebeeb/shared'
import { Icon } from '@beebeeb/shared'
import { useToast } from '../../components/toast'
import { StepUpAuth } from '../../components/step-up-auth'
import { userFriendlyError } from '../../lib/user-friendly-error'
import { useAuth } from '../../lib/auth-context'
import { known, knownEpoch, readKnown, remember, useKnown } from '../../lib/account-known'
import { DELETE_AFTER_CONFIRM } from '../../lib/account-delete-link'
import { useFrozen } from '../../hooks/use-frozen'
import {
  dataExportDownloadFilename,
  markPendingExport,
} from '../../lib/export-intent'
import {
  freezeAccount,
  unfreezeAccount,
  getApiUrl,
  getDataExportStatus,
  getToken,
  requestDataExport,
  ApiError,
  type DataExportStatus,
} from '../../lib/api'
import { formatBytes } from '../../lib/format'

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * `RequestInit` for downloading the GDPR data-export blob — task 1471 sweep.
 * Used to build `{ headers: token ? {Authorization: ...} : {} }` with NO
 * `credentials: 'include'` at all, unlike every other raw-fetch call site in
 * this codebase (api.ts, thumbnail.ts, encrypted-download.ts all ship the
 * cookie AND an optional Bearer header). For a cookie-only user — the legacy
 * `bb_session` localStorage slot cleared post-migration (task 0447) — that
 * left the request with no auth at all: worse than the pricing.tsx bug,
 * since it isn't a wrong redirect, it's a silent 401 on "Download". This
 * page is behind `ProtectedRoute` so no auth-context gating is needed here,
 * unlike pricing.tsx/share-view.tsx/ws-context.tsx — the fix is just always
 * shipping the cookie, exactly like every other download call site.
 * `getTokenFn` is injectable (default: the real `getToken`) rather than
 * relying on `mock.module`-ing the shared token module in tests — that
 * mock is process-global and collides with every OTHER suite that mocks
 * the same module (see test/session-expiry-gate.test.ts's and
 * test/pricing-checkout-intent-1469.test.ts's header comments for the
 * exact hazard; discovered here when the full suite run left this file's
 * localStorage-backed test reading a leaked-in mocked `getToken` from a
 * different file). Exported so it's directly unit-testable without
 * rendering the page.
 */
export function buildDataExportRequestInit(getTokenFn: () => string | null = getToken): RequestInit {
  const token = getTokenFn()
  return {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    credentials: 'include',
  }
}

function formatExpiry(iso: string): string {
  const d = new Date(iso)
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })
}

// ── Card wrapper ──────────────────────────────────────────────────────────────

function Card({
  title,
  children,
  danger,
}: {
  title: string
  children: React.ReactNode
  danger?: boolean
}) {
  return (
    <div
      className={`mx-7 rounded-lg border overflow-hidden ${
        danger ? 'border-red/20 bg-red/5' : 'border-line bg-paper'
      }`}
    >
      <div className="px-5 py-3.5 border-b border-line bg-paper-2">
        <h3
          className={`text-[11px] font-semibold uppercase tracking-widest ${
            danger ? 'text-red-text' : 'text-ink-4'
          }`}
        >
          {title}
        </h3>
      </div>
      <div className="px-5 py-4">{children}</div>
    </div>
  )
}

// ── 1. Data export card ───────────────────────────────────────────────────────

const EXPORT_KEY = 'data-export'
const DAY_MS = 24 * 60 * 60 * 1000

type DataExport = DataExportStatus & { created_at?: string }

const onItsWay = (status: string | undefined) => status === 'pending' || status === 'processing'

/** True while the server refuses another request: one a day. */
function isFromToday(e: DataExport): boolean {
  return e.created_at !== undefined && Date.now() - new Date(e.created_at).getTime() < DAY_MS
}

/** The export to show, also one that was asked for on another visit or device: on its way or ready, else one that just failed. */
async function readExport(): Promise<DataExport | null> {
  const { exports } = await request<{ exports: DataExport[] }>('/api/v1/me/data-export')
  const shown =
    exports.find((e) => onItsWay(e.status) || e.status === 'ready') ??
    exports.slice(0, 1).find((e) => e.status === 'failed' && isFromToday(e))
  if (!shown) return null
  const url = shown.download_url
  return url && !url.startsWith('http') ? { ...shown, download_url: `${getApiUrl()}${url}` } : shown
}

const FIRST_LOOK_MS = 3_000
const LAST_LOOK_MS = 30_000

/** Follows an export that is on its way until it is ready or failed, less often the longer it takes. */
function useFollowExport(id: string | undefined, status: string | undefined) {
  useEffect(() => {
    if (!id || !onItsWay(status)) return
    let wait = FIRST_LOOK_MS
    let timer: ReturnType<typeof setTimeout> | undefined
    let stopped = false
    const look = async () => {
      if (!document.hidden) {
        const epoch = knownEpoch()
        const now = await getDataExportStatus(id).catch(() => null)
        if (stopped) return
        // The new status starts this anew, or ends it.
        if (now && now.status !== status) {
          remember(epoch, EXPORT_KEY, { ...known<DataExport>(EXPORT_KEY), ...now })
          return
        }
      }
      wait = Math.min(wait * 1.5, LAST_LOOK_MS)
      timer = setTimeout(look, wait)
    }
    timer = setTimeout(look, wait)
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [id, status])
}

function DataExportCard() {
  const { showToast } = useToast()
  const { value } = useKnown(EXPORT_KEY, readExport)
  const [dismissed, setDismissed] = useState<string | null>(null)
  const [asking, setAsking] = useState(false)
  const exportStatus = value && value.status !== 'expired' && value.export_id !== dismissed ? value : null
  useFollowExport(exportStatus?.export_id, exportStatus?.status)

  const handleExport = useCallback(async () => {
    setAsking(true)
    const epoch = knownEpoch()
    try {
      const result = await requestDataExport()
      remember<DataExport>(epoch, EXPORT_KEY, { ...result, created_at: new Date().toISOString() })
    } catch (err) {
      // Session expired mid-export → capture the intent so login resumes back
      // here instead of stranding the user at "/" (GDPR Art. 20, task 0720).
      // The global 401 handler bounces to /login; navigateAfterLogin consumes
      // this flag and returns the user to the export flow.
      if (err instanceof ApiError && err.status === 401) {
        markPendingExport()
        return
      }
      // One is on its way already (another device, or an answer that was lost): show that one.
      if (err instanceof ApiError && err.status === 409) {
        const running = await readKnown(EXPORT_KEY, readExport, 0).catch(() => null)
        if (running && running.status !== 'failed') return
      }
      showToast({ icon: 'x', title: 'Export request failed', description: userFriendlyError(err), danger: true })
    } finally {
      setAsking(false)
    }
  }, [showToast])

  const downloadExport = useCallback(async (url: string) => {
    try {
      const res = await fetch(url, buildDataExportRequestInit())
      if (!res.ok) {
        showToast({ icon: 'x', title: 'Download failed', danger: true })
        return
      }
      const blob = await res.blob()
      const objectUrl = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = objectUrl
      a.download = dataExportDownloadFilename()
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      URL.revokeObjectURL(objectUrl)
    } catch {
      showToast({ icon: 'x', title: 'Download failed', danger: true })
    }
  }, [showToast])

  const status = exportStatus?.status

  return (
    <Card title="Your data">
      <div className="flex flex-col gap-3">
        <p className="text-[13px] text-ink-2 leading-relaxed">
          Download a copy of everything Beebeeb holds about you: file metadata, share history, billing history, activity logs, and account settings — as a ZIP archive. File contents are exported encrypted.
        </p>

        {/* Status states */}
        {status === 'pending' || status === 'processing' ? (
          <div className="flex items-center gap-2.5 px-4 py-3 rounded-md bg-paper-2 border border-line">
            <span className="w-3.5 h-3.5 border-2 border-amber border-t-transparent rounded-full animate-spin shrink-0" />
            <span className="text-[13px] text-ink-2">
              {status === 'pending' ? 'Queued — preparing your export…' : 'Building your export…'}
            </span>
          </div>
        ) : status === 'ready' && exportStatus ? (
          <div className="flex items-center gap-3 px-4 py-3 rounded-md bg-green/5 border border-green/20">
            <Icon name="check" size={14} className="text-green-text shrink-0" />
            <div className="flex-1 min-w-0">
              <div className="text-[13px] font-medium text-ink">Export ready</div>
              <div className="text-[11px] text-ink-3 font-mono mt-0.5">
                {exportStatus.file_count != null && `${exportStatus.file_count} files · `}
                {exportStatus.total_bytes != null && `${formatBytes(exportStatus.total_bytes)} · `}
                {exportStatus.expires_at && `expires ${formatExpiry(exportStatus.expires_at)}`}
              </div>
            </div>
            {exportStatus.download_url && (
              <BBButton
                variant="default"
                size="sm"
                onClick={() => void downloadExport(exportStatus.download_url!)}
                className="shrink-0 gap-1.5"
              >
                <Icon name="download" size={12} />
                Download
              </BBButton>
            )}
          </div>
        ) : status === 'failed' ? (
          <div className="flex items-center gap-2.5 px-4 py-3 rounded-md bg-red/5 border border-red/20">
            <Icon name="x" size={13} className="text-red-text shrink-0" />
            <span className="text-[13px] text-ink-2">Export failed — please try again.</span>
          </div>
        ) : null}

        {/* Request button: also next to a finished export once a new one may be asked for */}
        {(!exportStatus || (status === 'ready' && !isFromToday(exportStatus))) && (
          <div>
            <BBButton
              variant="default"
              size="md"
              onClick={() => void handleExport()}
              disabled={asking}
              className="gap-1.5"
            >
              <Icon name="download" size={13} />
              Download my data
            </BBButton>
          </div>
        )}

        {/* Retry after failure */}
        {status === 'failed' && (
          <BBButton
            variant="ghost"
            size="sm"
            onClick={() => setDismissed(exportStatus?.export_id ?? null)}
          >
            Try again
          </BBButton>
        )}

        <div className="flex flex-col gap-1">
          <p className="text-[11px] text-ink-3 leading-relaxed">
            Your files are exported encrypted. Use your master key or any signed-in device to decrypt them.
          </p>
          <p className="text-[11px] text-ink-3">
            You can request one export per day. The download link stays available for 7 days. GDPR Article 15.
          </p>
        </div>
      </div>
    </Card>
  )
}

// ── 2b. Error reports card ────────────────────────────────────────────────────

/**
 * Rendered by the parent whenever `isTelemetryConfigured() || getTelemetryConsent()`
 * — i.e. either telemetry has a real DSN, or a user is already opted in from an
 * earlier window when it did (task 1369b, Codex P2 on this same PR). While
 * `configured` is false, the toggle can only turn CONSENT OFF, never back on:
 * offering a fresh opt-in here would recreate the original bug (an opt-in that
 * silently sends nothing), but a user who already said yes must still be able to
 * see that and revoke it — otherwise a later deploy that restores the DSN would
 * resume reporting before they ever got a chance to look at this setting again.
 */
function ErrorReportsCard({ configured }: { configured: boolean }) {
  const [on, setOn] = useState(getTelemetryConsent())
  return (
    <Card title="Error reports">
      <div className="flex items-start gap-4">
        <div className="flex-1 min-w-0">
          <div className="text-[13px] font-medium text-ink">Send error reports</div>
          <p className="text-[12px] text-ink-3 mt-1 leading-snug">
            Off by default. When on, this app sends us the technical details of a crash: the error
            message, where in our code it happened, your platform and app version, and a random ID
            for this install. It never sends file names, folder names, links, your email, your
            account ID, or anything from inside your files. Reports go to our own server in
            Germany and are deleted after 90 days.
          </p>
        </div>
        <BBToggle
          on={on}
          onChange={(next) => {
            if (next && !configured) return // no DSN to opt in to — revoke-only until it's back
            setTelemetryConsent(next)
            setOn(next)
          }}
          aria-label="Send error reports"
        />
      </div>
    </Card>
  )
}

// ── 3. Restrict processing card ───────────────────────────────────────────────

function RestrictProcessingCard() {
  const { showToast } = useToast()
  const { refreshUser } = useAuth()
  const { isFrozen } = useFrozen()
  const [loading, setLoading] = useState(false)
  const [endpointMissing, setEndpointMissing] = useState(false)
  /** Lifting the freeze asks for the password or a passkey first. */
  const [confirming, setConfirming] = useState(false)

  const handleFreeze = useCallback(async () => {
    if (!confirm(
      'Freeze your account? You can still view and download your files, but not upload, change, delete or share until you unfreeze.',
    )) return

    setLoading(true)
    try {
      await freezeAccount()
      // It is frozen from here on, whatever happens to reading the account again.
      await refreshUser().catch(() => {})
      showToast({ icon: 'shield', title: 'Account frozen', description: 'Processing suspended. Unfreeze anytime.' })
    } catch (err) {
      if (err instanceof ApiError && (err.status === 404 || err.status === 501)) {
        setEndpointMissing(true)
      } else {
        showToast({ icon: 'x', title: 'Failed to freeze account', description: userFriendlyError(err), danger: true })
      }
    } finally {
      setLoading(false)
    }
  }, [refreshUser, showToast])

  const handleUnfreeze = useCallback(async (confirmToken: string) => {
    setConfirming(false)
    setLoading(true)
    try {
      await unfreezeAccount(confirmToken)
      await refreshUser().catch(() => {})
      showToast({ icon: 'check', title: 'Account unfrozen', description: 'Processing resumed.' })
    } catch (err) {
      if (err instanceof ApiError && (err.status === 404 || err.status === 501)) {
        setEndpointMissing(true)
      } else {
        showToast({ icon: 'x', title: 'Failed to unfreeze account', description: userFriendlyError(err), danger: true })
      }
    } finally {
      setLoading(false)
    }
  }, [refreshUser, showToast])

  return (
    <Card title="Restrict processing">
      <div className="flex flex-col gap-3">
        {isFrozen ? (
          <div className="flex items-start gap-2.5 px-4 py-3 rounded-md bg-amber-bg border border-amber/20">
            <Icon name="shield" size={13} className="text-amber-deep shrink-0 mt-0.5" />
            <div>
              <div className="text-[13px] font-semibold text-ink">Account is frozen</div>
              <div className="text-[12px] text-ink-3 mt-0.5">
                You can view and download your files. Uploading, changing, deleting and sharing are paused.
              </div>
            </div>
          </div>
        ) : (
          <p className="text-[13px] text-ink-2 leading-relaxed">
            Pauses uploading, changing, deleting and new shares until you unfreeze. You can still sign in, view and download. Links you already shared keep working. GDPR Article 18.
          </p>
        )}

        {endpointMissing && (
          <div className="flex items-start gap-2 p-3 rounded-md bg-paper-2 border border-line">
            <Icon name="cloud" size={12} className="text-ink-4 shrink-0 mt-0.5" />
            <p className="text-[11.5px] text-ink-3 leading-relaxed">
              Account freeze requires the latest server update. Contact{' '}
              <a href="mailto:privacy@beebeeb.io" className="text-amber-deep hover:underline">
                privacy@beebeeb.io
              </a>{' '}
              to request restriction of processing manually.
            </p>
          </div>
        )}

        {isFrozen ? (
          <BBButton
            variant="default"
            size="md"
            onClick={() => setConfirming(true)}
            disabled={loading}
            className="gap-1.5 w-fit"
          >
            {loading ? 'Unfreezing…' : 'Unfreeze account'}
          </BBButton>
        ) : (
          <BBButton
            variant="ghost"
            size="md"
            onClick={() => void handleFreeze()}
            disabled={loading}
            className="gap-1.5 w-fit !text-ink-2 hover:!text-ink"
          >
            <Icon name="shield" size={13} />
            {loading ? 'Freezing…' : 'Freeze my account'}
          </BBButton>
        )}
      </div>
      <StepUpAuth
        open={confirming}
        description="Confirm that it is you to unfreeze your account."
        submitLabel="Unfreeze account"
        onConfirmed={(token) => void handleUnfreeze(token)}
        onClose={() => setConfirming(false)}
      />
    </Card>
  )
}

// ── 4. Delete account card ────────────────────────────────────────────────────

function DeleteAccountCard() {
  return (
    <Card title="Delete account" danger>
      <div className="flex items-start justify-between gap-4">
        <div className="flex-1 min-w-0">
          <p className="text-[13px] text-ink-2 leading-relaxed">
            We email you a link to confirm. Nothing is deleted until you confirm with that link. {DELETE_AFTER_CONFIRM}
          </p>
          <p className="text-[11px] text-ink-3 mt-2">GDPR Article 17 — right to erasure.</p>
        </div>
        <Link
          to="/settings/delete-account"
          className="shrink-0 inline-flex items-center gap-1.5 text-[12.5px] font-medium text-red-text hover:underline whitespace-nowrap"
        >
          Delete account
          <Icon name="chevron-right" size={11} />
        </Link>
      </div>
    </Card>
  )
}

// ── 5. Your rights card ───────────────────────────────────────────────────────

function YourRightsCard() {
  const rights: { article: string; text: string }[] = [
    { article: 'Art. 15', text: 'Access — you can download a copy of everything we hold about you.' },
    { article: 'Art. 16', text: 'Correction — contact us to fix inaccurate data.' },
    { article: 'Art. 17', text: 'Erasure — delete your account and we cannot recover your data.' },
    { article: 'Art. 18', text: 'Restriction — freeze your account to suspend all processing.' },
    { article: 'Art. 20', text: 'Portability — data export is available as a machine-readable ZIP archive.' },
    { article: 'Art. 21', text: 'Objection — we do not use your data for marketing or automated decisions.' },
  ]

  return (
    <Card title="Your rights">
      <div className="flex flex-col gap-2.5">
        {rights.map(({ article, text }) => (
          <div key={article} className="flex items-start gap-3">
            <span className="shrink-0 font-mono text-[10.5px] text-ink-4 bg-paper-2 border border-line rounded px-1.5 py-0.5 mt-0.5 tabular-nums">
              {article}
            </span>
            <span className="text-[12.5px] text-ink-2 leading-relaxed">{text}</span>
          </div>
        ))}
        <div className="mt-2 pt-3 border-t border-line">
          <p className="text-[12px] text-ink-3 leading-relaxed">
            For any privacy request not covered above, contact{' '}
            <a href="mailto:privacy@beebeeb.io" className="text-amber-deep hover:underline font-medium">
              privacy@beebeeb.io
            </a>
            . We respond within 72 hours. Operated by Initlabs B.V. (KvK 95157565), Wijchen, Netherlands.
          </p>
        </div>
      </div>
    </Card>
  )
}

// ── Page ──────────────────────────────────────────────────────────────────────

export function SettingsPrivacy() {
  const telemetryConfigured = isTelemetryConfigured()
  // Show the card once telemetry has a real DSN, OR whenever a user is already
  // opted in from an earlier window when it did — a stranded "on" must stay
  // visible and revocable (Codex P2, task 1369b), never just silently hidden.
  const showErrorReports = telemetryConfigured || getTelemetryConsent()

  return (
    <SettingsShell activeSection="privacy">
      <SettingsHeader
        title="Privacy & data"
        subtitle="Manage your data, rights, and how we process your information."
      />

      <div className="flex flex-col gap-5 py-4">
        <DataExportCard />
        <ActivityTrackingSettings />
        {showErrorReports && <ErrorReportsCard configured={telemetryConfigured} />}
        <RestrictProcessingCard />
        <DeleteAccountCard />
        <YourRightsCard />
      </div>
    </SettingsShell>
  )
}
