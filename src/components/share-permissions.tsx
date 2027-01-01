// Who may do what for one person a folder is shared with, and the share settings beside it.
import { useState, useEffect, useRef } from 'react'
import { BBButton, BBToggle, Icon } from '@beebeeb/shared'
import type { ShareInvite } from '@beebeeb/shared'
import { useToast } from './toast'
import { cancelInvite, getSentInvites, patchInvite } from '../lib/api'
import { formatDateTime } from '../lib/dates'
import { userFriendlyError } from '../lib/user-friendly-error'

interface SharePermissionsProps {
  open: boolean
  x: number
  y: number
  inviteId: string
  recipientEmail: string
  canReshare: boolean
  expiresAt: string | null
  /** A folder shared with a person: only then there is a level to choose. */
  isFolder: boolean
  onClose: () => void
  onUpdated: () => void
}

const EXPIRY_PRESETS = [
  { label: '1 hour', hours: 1 },
  { label: '24 hours', hours: 24 },
  { label: '7 days', hours: 24 * 7 },
  { label: '30 days', hours: 24 * 30 },
  { label: 'Never', hours: null },
] as const

/** The three levels a person can have in a shared folder, in the server's words. */
export type ShareMemberLevel = 'read' | 'add' | 'write'

/** The menu of F7, word for word: "Can view", "Can add files", "Can edit". */
export const SHARE_LEVEL_OPTIONS: readonly { permission: ShareMemberLevel; label: string }[] = [
  { permission: 'read', label: 'Can view' },
  { permission: 'add', label: 'Can add files' },
  { permission: 'write', label: 'Can edit' },
]

/** What the person may do now. The server's "admin" counts as edit; anything else as view, the least. */
export function memberLevel(permission: string | null | undefined): ShareMemberLevel {
  if (permission === 'write' || permission === 'admin' || permission === 'edit') return 'write'
  if (permission === 'add') return 'add'
  return 'read'
}

export function memberLevelLabel(permission: string | null | undefined): string {
  const level = memberLevel(permission)
  const option = SHARE_LEVEL_OPTIONS.find((o) => o.permission === level)
  return option ? option.label : 'Can view'
}

/** F7 is for a folder shared with a person; never for a link or a single file. */
export function isFolderPersonShare(invite: Pick<ShareInvite, 'is_folder_share' | 'is_folder'> | null): boolean {
  if (!invite) return false
  return invite.is_folder_share === true || invite.is_folder === true
}

export interface LevelSaveResult {
  /** What the row shows now: the new level only after the server said yes. */
  level: ShareMemberLevel
  /** The reason when the server refused; null otherwise. */
  error: string | null
}

/**
 * Saves a level the way the end date is saved: one PATCH, and the new level
 * stands only after the server answered. A refusal keeps the old one and
 * gives its reason. `patch` is a port so the decision can be read without a server.
 */
export async function saveShareLevel(
  inviteId: string,
  next: ShareMemberLevel,
  current: ShareMemberLevel,
  patch: (inviteId: string, updates: { permission?: ShareMemberLevel }) => Promise<void> = patchInvite,
): Promise<LevelSaveResult> {
  if (next === current) return { level: current, error: null }
  try {
    await patch(inviteId, { permission: next })
    return { level: next, error: null }
  } catch (err) {
    return { level: current, error: userFriendlyError(err) }
  }
}

export interface ShareLevelMenuProps {
  level: ShareMemberLevel
  open: boolean
  saving: boolean
  onToggle: () => void
  onChoose: (level: ShareMemberLevel) => void
  onStop: () => void
}

/** The level button of one person and its menu: the three levels, a line, "Stop sharing". */
export function ShareLevelMenu({ level, open, saving, onToggle, onChoose, onStop }: ShareLevelMenuProps) {
  const boxRef = useRef<HTMLDivElement>(null)
  const toggleRef = useRef(onToggle)
  useEffect(() => { toggleRef.current = onToggle })

  // A click beside the open menu and Escape close the menu only, not the window around it.
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (!boxRef.current?.contains(e.target as Node)) toggleRef.current()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      toggleRef.current()
      boxRef.current?.querySelector('button')?.focus()
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey, true)
    }
  }, [open])

  return (
    <div ref={boxRef} className="relative flex justify-end">
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Who may do what: ${memberLevelLabel(level)}`}
        disabled={saving}
        onClick={onToggle}
        className={`inline-flex min-h-[44px] items-center gap-[5px] whitespace-nowrap rounded-md px-2 text-xs leading-[18px] mr-[-8px] md:min-h-0 md:py-[5px] md:px-2 ${
          open ? 'bg-paper-3 text-ink' : 'text-ink-2 hover:bg-paper-3'
        } disabled:opacity-50`}
      >
        {memberLevelLabel(level)}
        <Icon name="chevron-down" size={10} />
      </button>
      {open && (
        <div
          role="menu"
          className="absolute -right-2 top-[calc(100%-1px)] md:top-[calc(100%+3px)] z-20 min-w-[184px] rounded-md border border-line-2 bg-paper py-1 shadow-2"
        >
          {SHARE_LEVEL_OPTIONS.map((option) => {
            const current = option.permission === level
            return (
              <button
                key={option.permission}
                type="button"
                role="menuitemradio"
                aria-checked={current}
                disabled={saving}
                onClick={() => onChoose(option.permission)}
                className={`flex min-h-[44px] w-full items-center gap-2 px-3 text-left text-xs leading-[18px] md:min-h-0 md:py-[7px] ${
                  current ? 'font-medium text-ink' : 'text-ink-2'
                } disabled:opacity-50`}
              >
                {option.label}
                {current && <Icon name="check" size={12} className="ml-auto text-amber-deep" />}
              </button>
            )
          })}
          <hr className="my-1 border-line" />
          <button
            type="button"
            role="menuitem"
            disabled={saving}
            onClick={onStop}
            className="flex min-h-[44px] w-full items-center px-3 text-left text-xs leading-[18px] text-red-text md:min-h-0 md:py-[7px] disabled:opacity-50"
          >
            Stop sharing
          </button>
        </div>
      )}
    </div>
  )
}

export function SharePermissions({
  open,
  x,
  y,
  inviteId,
  recipientEmail,
  canReshare,
  expiresAt,
  isFolder,
  onClose,
  onUpdated,
}: SharePermissionsProps) {
  const panelRef = useRef<HTMLDivElement>(null)
  const { showToast } = useToast()

  const [reshare, setReshare] = useState(canReshare)
  const [saving, setSaving] = useState(false)
  const [invite, setInvite] = useState<ShareInvite | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [level, setLevel] = useState<ShareMemberLevel>('read')
  const [levelSaving, setLevelSaving] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)

  useEffect(() => {
    setReshare(canReshare)
  }, [open, canReshare])

  useEffect(() => {
    if (!open) return
    let cancelled = false
    setMenuOpen(false)
    setInvite(null)
    setLoading(true)
    setLoadError(null)
    getSentInvites()
      .then((rows) => {
        if (cancelled) return
        const found = rows.find((row) => row.id === inviteId) ?? null
        setInvite(found)
        if (found) setLevel(memberLevel(found.permission))
      })
      .catch((err) => {
        if (!cancelled) setLoadError(userFriendlyError(err))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [open, inviteId])

  useEffect(() => {
    if (!open || !panelRef.current) return
    const el = panelRef.current
    const rect = el.getBoundingClientRect()
    const vw = window.innerWidth
    const vh = window.innerHeight

    if (rect.right > vw) {
      el.style.left = `${x - rect.width}px`
    }
    if (rect.bottom > vh) {
      el.style.top = `${y - rect.height}px`
    }
  }, [open, x, y, loading, invite, loadError])

  useEffect(() => {
    if (!open) return
    const handleClick = (e: MouseEvent) => {
      if (panelRef.current && !panelRef.current.contains(e.target as Node)) {
        onClose()
      }
    }
    const handleScroll = () => onClose()
    document.addEventListener('mousedown', handleClick)
    document.addEventListener('scroll', handleScroll, true)
    return () => {
      document.removeEventListener('mousedown', handleClick)
      document.removeEventListener('scroll', handleScroll, true)
    }
  }, [open, onClose])

  useEffect(() => {
    if (!open) return
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', handleKey)
    return () => document.removeEventListener('keydown', handleKey)
  }, [open, onClose])

  if (!open) return null

  async function chooseLevel(next: ShareMemberLevel) {
    setMenuOpen(false)
    setLevelSaving(true)
    const result = await saveShareLevel(inviteId, next, level)
    setLevelSaving(false)
    if (result.error) {
      // The old level stays; the reason is said out loud.
      setLevel(result.level)
      showToast({
        icon: 'x',
        title: 'Could not change who may do what',
        description: result.error,
        danger: true,
      })
      return
    }
    if (result.level !== level) {
      setLevel(result.level)
      showToast({ icon: 'check', title: 'Access updated' })
      onUpdated()
    }
  }

  async function stopSharing() {
    setMenuOpen(false)
    if (!confirm(`Stop sharing with ${recipientEmail}?`)) return
    setLevelSaving(true)
    try {
      await cancelInvite(inviteId)
      showToast({ icon: 'check', title: 'Stopped sharing', description: recipientEmail })
      onUpdated()
      onClose()
    } catch (err) {
      showToast({
        icon: 'x',
        title: 'Could not stop sharing',
        description: userFriendlyError(err),
        danger: true,
      })
    } finally {
      setLevelSaving(false)
    }
  }

  async function savePermissions() {
    setSaving(true)
    try {
      await patchInvite(inviteId, { can_reshare: reshare })
      showToast({
        icon: 'check',
        title: 'Settings updated',
      })
      onUpdated()
      onClose()
    } catch {
      showToast({
        icon: 'x',
        title: 'Failed to update settings',
        danger: true,
      })
    } finally {
      setSaving(false)
    }
  }

  async function setExpiry(hours: number | null) {
    setSaving(true)
    try {
      const expiresValue =
        hours === null
          ? 'never'
          : new Date(Date.now() + hours * 60 * 60 * 1000).toISOString()
      await patchInvite(inviteId, { expires_at: expiresValue })
      showToast({
        icon: 'clock',
        title: hours === null ? 'Expiry removed' : 'Expiry set',
      })
      onUpdated()
      onClose()
    } catch {
      showToast({
        icon: 'x',
        title: 'Failed to update expiry',
        danger: true,
      })
    } finally {
      setSaving(false)
    }
  }

  // Also while the invite is on its way or could not be read: the row then says so.
  const folderShare = isFolder && (loading || loadError !== null || isFolderPersonShare(invite))

  return (
    <div
      ref={panelRef}
      className="fixed z-[60] w-[280px] bg-paper border border-line-2 rounded-lg shadow-3"
      style={{ left: x, top: y }}
    >
      {/* Header */}
      <div className="px-4 py-3 border-b border-line">
        <div className="text-[13px] font-semibold text-ink">Share settings</div>
        <div className="text-[11px] text-ink-3 font-mono truncate mt-0.5">
          {recipientEmail}
        </div>
      </div>

      {/* Who may do what, for a folder shared with a person only. */}
      {folderShare && (
        <div className="px-4 py-3 border-b border-line">
          {loading ? (
            <div className="text-[11px] text-ink-3">Loading…</div>
          ) : loadError ? (
            <div role="alert" className="text-[11px] text-red-text">
              {loadError}
            </div>
          ) : (
            <ShareLevelMenu
              level={level}
              open={menuOpen}
              saving={levelSaving}
              onToggle={() => setMenuOpen((v) => !v)}
              onChoose={(next) => void chooseLevel(next)}
              onStop={() => void stopSharing()}
            />
          )}
        </div>
      )}

      {/* Toggle rows */}
      <div className="px-4 py-3 space-y-3">
        <div className="flex items-center justify-between">
          <span className="text-[13px] text-ink">Can re-share</span>
          <BBToggle aria-label="Can re-share" on={reshare} onChange={setReshare} disabled={saving} />
        </div>

        <BBButton
          variant="amber"
          size="sm"
          className="w-full"
          disabled={saving}
          onClick={savePermissions}
        >
          {saving ? 'Saving...' : 'Save'}
        </BBButton>
      </div>

      {/* Divider */}
      <div className="mx-4 h-px bg-line" />

      {/* Expiry section */}
      <div className="px-4 py-3">
        <div className="text-[11px] font-medium uppercase tracking-wider text-ink-3 mb-2">
          Expiry
        </div>
        <div className="flex flex-wrap gap-1.5">
          {EXPIRY_PRESETS.map((preset) => (
            <button
              key={preset.label}
              type="button"
              disabled={saving}
              onClick={() => setExpiry(preset.hours)}
              className="px-2 py-1 text-[11px] font-medium rounded border border-line bg-paper-2 text-ink-2 hover:bg-paper-3 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
            >
              {preset.label}
            </button>
          ))}
        </div>
        {expiresAt && (
          <div className="text-[11px] text-ink-3 font-mono mt-2">
            Expires {formatDateTime(expiresAt)}
          </div>
        )}
      </div>
    </div>
  )
}
