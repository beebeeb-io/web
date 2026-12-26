// The file version-history panel.
import { useState, useEffect, useCallback } from 'react'
import { useNavigate } from 'react-router-dom'
import { BBButton } from '@beebeeb/shared'
import { formatBytes } from '../lib/format'
import { Icon } from '@beebeeb/shared'
import { useToast } from './toast'
import { useKeys } from '../lib/key-context'
import { useFocusTrap } from '../hooks/use-focus-trap'
import { useDriveData } from '../lib/drive-data-context'
import { decryptVersionToBlob } from '../lib/encrypted-download'
import { UpgradeNudge } from './upgrade-nudge'
import { shouldShowVersionHistoryUpsell } from '../lib/version-history-copy'
import {
  getFile,
  listVersions,
  type DriveFile,
  type FileVersion,
  type VersionListItem,
} from '../lib/api'
import { ownerWriteRefusal, restoreOwnerVersion } from '../lib/owner-write-guard'
import { canDeleteVersion, versionContentBytes, versionDeleteCopy } from '../lib/version-delete-copy'
import { useVersionDelete, VersionDeleteConfirm } from './version-delete'
import { formatDateTime } from '../lib/dates'

interface VersionHistoryProps {
  open: boolean
  onClose: () => void
  fileId: string
  fileName: string
  /** The file's current `name_encrypted`: every version is read with the pin it records (task 1943). */
  nameEncrypted: string
  /** Used to pick the right MIME for the decrypted version blob. */
  mimeType?: string
  /** The listed row, when the page has it: a restore runs the SF-0002 write check on it (fetched otherwise). */
  file?: DriveFile
  onVersionRestored?: () => void
}


function timeAgo(dateStr: string): string {
  const diff = Date.now() - new Date(dateStr).getTime()
  const mins = Math.floor(diff / 60000)
  if (mins < 1) return 'just now'
  if (mins < 60) return `${mins}m ago`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.floor(hours / 24)
  return `${days}d ago`
}

export function VersionHistory({
  open,
  onClose,
  fileId,
  fileName,
  nameEncrypted,
  mimeType,
  file,
  onVersionRestored,
}: VersionHistoryProps) {
  const [versions, setVersions] = useState<VersionListItem[]>([])
  const [currentVersion, setCurrentVersion] = useState(1)
  const [countsTowardQuota, setCountsTowardQuota] = useState(false)
  const [selectedIdx, setSelectedIdx] = useState(0)
  const [loading, setLoading] = useState(false)
  const [failed, setFailed] = useState(false)
  const { showToast } = useToast()
  const { getFileKeyForFile, getMasterKey, getResidentUserId, isUnlocked } = useKeys()
  const focusTrapRef = useFocusTrap<HTMLDivElement>(open)
  const navigate = useNavigate()
  const { planDetails } = useDriveData()
  const planSlug = planDetails.subscription?.plan
  const removeVersion = useCallback((versionId: string) => {
    setVersions((prev) => prev.filter((v) => v.id !== versionId))
    setSelectedIdx(0)
  }, [])
  const del = useVersionDelete(fileId, countsTowardQuota, removeVersion)

  const fetchVersions = useCallback(async () => {
    if (!fileId) return
    setLoading(true)
    setFailed(false)
    try {
      const data = await listVersions(fileId)
      setVersions(data.versions)
      setCurrentVersion(data.current_version)
      setCountsTowardQuota(data.versions_count_toward_quota === true)
    } catch (err) {
      console.error('[VersionHistory] Failed to load versions:', err)
      setVersions([])
      setFailed(true)
    } finally {
      setLoading(false)
    }
  }, [fileId])

  useEffect(() => {
    if (open) {
      setSelectedIdx(0)
      fetchVersions()
    }
  }, [open, fetchVersions])

  useEffect(() => {
    if (!open) return
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', handleKey)
    return () => document.removeEventListener('keydown', handleKey)
  }, [open, onClose])

  if (!open) return null

  async function handleDownload(version: VersionListItem) {
    try {
      const fileKey = await getFileKeyForFile(
        file && file.id === fileId ? file : await getFile(fileId),
        { plaintextChunk: true },
      )
      const plaintext = await decryptVersionToBlob(
        fileId,
        version.id,
        fileKey,
        nameEncrypted,
        mimeType ?? 'application/octet-stream',
        version.chunk_count,
        version.size_bytes,
        { masterKey: getMasterKey(), versionMetadataEncrypted: version.version_metadata_encrypted },
      )
      const url = URL.createObjectURL(plaintext)
      const a = document.createElement('a')
      a.href = url
      // Inject the version suffix before the extension so the file still
      // opens correctly: "report.pdf" → "report_v3.pdf".
      const dot = fileName.lastIndexOf('.')
      const base = dot > 0 ? fileName.slice(0, dot) : fileName
      const ext = dot > 0 ? fileName.slice(dot) : ''
      a.download = `${base}_v${version.version_number}${ext}`
      a.click()
      URL.revokeObjectURL(url)
    } catch {
      showToast({ icon: 'x', title: 'Download failed', danger: true })
    }
  }

  async function handleRestore(version: FileVersion) {
    if (!confirm(`Restore version ${version.version_number}? The current version will be saved as a previous version.`)) return
    try {
      // SF-0002 round 2 (W4): the write-time read-only check (the row, and the
      // version being restored) runs first; nothing is POSTed when refused.
      await restoreOwnerVersion({
        file: file && file.id === fileId ? file : await getFile(fileId),
        version,
        masterKey: isUnlocked ? getMasterKey() : undefined,
        residentUserId: getResidentUserId(),
        getFileKeyForFile,
      })
      showToast({ icon: 'check', title: `Restored to version ${version.version_number}` })
      fetchVersions()
      onVersionRestored?.()
    } catch (err) {
      const refusal = ownerWriteRefusal(err)
      showToast({ icon: 'x', title: 'Restore failed', ...(refusal ? { description: refusal } : {}), danger: true })
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex justify-end" onClick={onClose}>
      <div className="absolute inset-0 bg-ink/20" />

      <div
        ref={focusTrapRef}
        role="dialog"
        aria-modal="true"
        aria-label="Version history"
        onClick={(e) => e.stopPropagation()}
        className="relative w-full max-w-[540px] h-full bg-paper border-l border-line-2 shadow-3 overflow-hidden flex flex-col"
      >
        <div className="px-xl py-lg border-b border-line flex items-center gap-2.5">
          <Icon name="clock" size={14} className="text-amber-deep" />
          <div className="flex-1 min-w-0">
            <div className="text-sm font-semibold text-ink">Version history</div>
            <div className="text-[11px] text-ink-3 mt-0.5 truncate">
              {fileName}{!failed && ` — current v${currentVersion}`}
            </div>
          </div>
          <button
            onClick={onClose}
            aria-label="Close"
            className="w-7 h-7 rounded-md bg-paper-2 flex items-center justify-center text-ink-3 hover:text-ink transition-colors"
          >
            <Icon name="x" size={13} />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto">
          {shouldShowVersionHistoryUpsell(planSlug) && (
            <div className="px-xl pt-md">
              <UpgradeNudge
                surface="version-history"
                targetPlan="basic"
                heading="Free keeps the current version only."
                body="Basic keeps 30 days of version history per file."
                onUpgrade={() => navigate('/pricing?plan=basic')}
              />
            </div>
          )}
          {loading ? (
            <div className="px-xl py-12 text-center text-sm text-ink-3">Loading versions...</div>
          ) : failed ? (
            <div className="px-xl py-12 flex flex-col items-center text-center" role="alert">
              <div className="text-[15px] font-semibold text-ink mb-1">The versions could not be loaded</div>
              <div className="text-[13px] text-ink-3 mb-3">Check your connection and try again.</div>
              <BBButton size="sm" onClick={() => void fetchVersions()}>Try again</BBButton>
            </div>
          ) : versions.length === 0 ? (
            <div className="px-xl py-12 text-center">
              <div className="text-sm text-ink-3">No previous versions</div>
              <div className="text-[11px] text-ink-3 mt-1">
                Versions are created when you re-upload a file with the same name
              </div>
            </div>
          ) : (
            <div className="py-1 relative" role="listbox" aria-label="Version history" aria-orientation="vertical">
              <div
                className="absolute bg-line-2"
                style={{ left: 28, top: 14, bottom: 14, width: 1 }}
              />

              {versions.map((v, i) => {
                const isSelected = i === selectedIdx
                return (
                  <div
                    key={v.id}
                    role="option"
                    aria-selected={isSelected}
                    aria-label={`Version ${v.version_number}, ${timeAgo(v.created_at)}, ${formatBytes(versionContentBytes(v))}`}
                    className="w-full text-left relative cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-deep focus-visible:ring-inset"
                    style={{
                      padding: '12px 16px 12px 44px',
                      background: isSelected ? 'var(--color-paper-2)' : 'transparent',
                      borderLeft: isSelected
                        ? '3px solid var(--color-amber-deep)'
                        : '3px solid transparent',
                    }}
                    tabIndex={0}
                    onClick={() => setSelectedIdx(i)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        setSelectedIdx(i)
                      }
                    }}
                  >
                    <div
                      className="absolute rounded-full border-2"
                      style={{
                        left: 23,
                        top: 16,
                        width: 11,
                        height: 11,
                        background: isSelected ? 'var(--color-amber)' : 'var(--color-paper)',
                        borderColor: isSelected ? 'var(--color-amber-deep)' : 'var(--color-line-2)',
                      }}
                    />

                    <div className="flex items-center gap-2">
                      <span className="font-mono text-[12px] font-semibold text-ink">
                        v{v.version_number}
                      </span>
                      <span className="text-[11px] text-ink-3">{timeAgo(v.created_at)}</span>
                      <span className="text-[11px] font-mono text-ink-4">{formatBytes(versionContentBytes(v))}</span>
                    </div>

                    <div className="text-[11px] text-ink-4 mt-0.5 font-mono">
                      {formatDateTime(v.created_at)}
                    </div>

                    {isSelected && (
                      <div className="flex gap-1.5 mt-2">
                        <BBButton
                          size="sm"
                          variant="ghost"
                          onClick={(e) => {
                            e.stopPropagation()
                            handleDownload(v)
                          }}
                        >
                          Download
                        </BBButton>
                        <BBButton
                          size="sm"
                          variant="amber"
                          onClick={(e) => {
                            e.stopPropagation()
                            handleRestore(v)
                          }}
                        >
                          Restore
                        </BBButton>
                        {canDeleteVersion(v, currentVersion) && del.pendingId !== v.id && (
                          <BBButton
                            size="sm"
                            variant="danger"
                            onClick={(e) => {
                              e.stopPropagation()
                              del.request(v.id)
                            }}
                          >
                            Delete
                          </BBButton>
                        )}
                      </div>
                    )}

                    {isSelected && canDeleteVersion(v, currentVersion) && del.pendingId === v.id && (
                      <VersionDeleteConfirm
                        copy={versionDeleteCopy({
                          versionNumber: v.version_number,
                          contentBytes: versionContentBytes(v),
                          countsTowardQuota,
                        })}
                        busy={del.busy}
                        onConfirm={() => void del.confirm(v)}
                        onCancel={del.cancel}
                      />
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </div>

        <div className="px-xl py-sm border-t border-line bg-paper-2">
          <div className="flex items-center gap-1.5 text-[11px] text-ink-3">
            <Icon name="lock" size={10} className="text-amber" />
            Encrypted — versions stored with your file key
          </div>
        </div>
      </div>
    </div>
  )
}
