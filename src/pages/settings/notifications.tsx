// The settings notifications page.
import { useCallback, useMemo, useRef, useState } from 'react'
import { SettingsShell, SettingsHeader } from '../../components/settings-shell'
import { BBButton, BBToggle, Icon } from '@beebeeb/shared'
import type { IconName } from '@beebeeb/shared'
import { useToast } from '../../components/toast'
import { known, knownEpoch, remember, sameAccount, useKnown } from '../../lib/account-known'
import { userFriendlyError } from '../../lib/user-friendly-error'
import {
  getNotificationPreferences,
  setNotificationPreferences,
  ApiError,
  type NotificationPreferences,
  type NotificationType,
  type LegacyNotificationPreferences,
} from '../../lib/api'

// ── Constants ────────────────────────────────────────────────────────────────

/**
 * Events the server emails today — unconditionally, with no per-user opt-out.
 *
 * This is the ONLY source of truth for the Email column. It mirrors the
 * senders that exist in beebeeb-api's EmailService and are called on main:
 *   - password_changed      -> send_password_changed (routes/password.rs)
 *   - recovery_phrase_used  -> send_recovery_attempt (routes/recovery.rs)
 *   - payment_failed        -> dunning flow: send_billing_confirm_payment /
 *                              send_billing_grace_reminder (billing_lifecycle.rs)
 *   - plan_expiring         -> send_no_card_trial_reminder (trial.rs) /
 *                              send_coupon_ending_soon (coupon.rs)
 * Every other event has no email sender (new sign-ins are push-only via
 * push_delivery::notify_new_login; turning two-factor on or off is not
 * emailed), and the server never reads a per-type `email` preference. So the
 * Email switch is read-only: ON + locked for these, OFF + locked for the rest.
 * Add a type here only in the same change that ships its server sender.
 */
const EMAILED_ALWAYS: ReadonlySet<NotificationType> = new Set([
  'password_changed',
  'recovery_phrase_used',
  'payment_failed',
  'plan_expiring',
])

/**
 * The events whose in-app choice the server keeps (`PUT /notifications/preferences`,
 * beebeeb-api routes/notifications.rs). Only these can be switched. For every other
 * event the In-app switch is locked like the Email one, and shows what the server
 * does: on when it always sends, off when it sends nothing.
 */
const IN_APP_KEPT: ReadonlySet<NotificationType> = new Set([
  'new_device_login',
  'share_received',
  'storage_warning',
  'backup_complete',
])

/**
 * Locked events the server always puts in the app: starting a recovery with the
 * master key does (routes/recovery_flow). Add a type here only in the same change
 * that ships its server sender.
 */
const IN_APP_ALWAYS: ReadonlySet<NotificationType> = new Set(['recovery_phrase_used'])

/** Default channel state for a notification type. */
function ch(inApp: boolean, email: boolean) {
  return { in_app: inApp, email }
}

const DEFAULTS: NotificationPreferences = {
  // `email` below is never sent to or read by the server as a preference;
  // the Email column renders from EMAILED_ALWAYS instead.
  // Security
  new_device_login: ch(true, true),
  password_changed: ch(true, true),
  two_fa_changes: ch(true, true),
  recovery_phrase_used: ch(true, true),
  // Sharing
  share_received: ch(true, true),
  share_link_opened: ch(true, false),
  share_access_revoked: ch(true, true),
  // Storage
  storage_warning: ch(true, true),
  storage_critical: ch(true, true),
  storage_full: ch(true, true),
  // Backup
  backup_complete: ch(false, false),
  backup_failed: ch(true, true),
  // Account
  payment_failed: ch(true, true),
  plan_expiring: ch(true, true),
  data_export_ready: ch(true, true),
}

// ── Section definitions ──────────────────────────────────────────────────────

interface NotificationRow {
  key: NotificationType
  label: string
  description: string
}

interface NotificationSection {
  title: string
  icon: IconName
  note?: string
  rows: NotificationRow[]
}

const SECTIONS: NotificationSection[] = [
  {
    title: 'Security',
    icon: 'shield',
    note:
      'We always email you when your password changes, when somebody starts to recover this account with your master key, and when your backup codes are replaced. New sign-ins arrive as a push notification on devices with the Beebeeb app. Turning two-factor on or off is not emailed.',
    rows: [
      {
        key: 'new_device_login',
        label: 'New device sign-in',
        description: 'A new device or browser accessed your account.',
      },
      {
        key: 'password_changed',
        label: 'Password changed',
        description: 'Your account password was updated.',
      },
      {
        key: 'two_fa_changes',
        label: 'Two-factor changes',
        description: 'Two-factor authentication was enabled or disabled.',
      },
      {
        key: 'recovery_phrase_used',
        label: 'Master key used',
        description: 'Somebody started to recover this account with your master key.',
      },
    ],
  },
  {
    title: 'Sharing',
    icon: 'share',
    rows: [
      {
        key: 'share_received',
        label: 'Shared with you',
        description: 'Someone shared a file or folder with your account.',
      },
      {
        key: 'share_link_opened',
        label: 'Share link opened',
        description: 'A recipient opened one of your share links.',
      },
      {
        key: 'share_access_revoked',
        label: 'Share access revoked',
        description: 'Your access to a shared file or folder was removed.',
      },
    ],
  },
  {
    title: 'Storage',
    icon: 'cloud',
    rows: [
      {
        key: 'storage_warning',
        label: 'Storage warnings',
        description: 'You are close to your account storage limit.',
      },
      {
        key: 'storage_critical',
        label: 'Storage critical',
        description: 'You have used 95% of your storage quota.',
      },
      {
        key: 'storage_full',
        label: 'Storage full',
        description: 'Your storage is completely full. Uploads will fail.',
      },
    ],
  },
  {
    title: 'Backup',
    icon: 'camera',
    rows: [
      {
        key: 'backup_complete',
        label: 'Backup complete',
        description: 'A photo or device backup finished successfully.',
      },
      {
        key: 'backup_failed',
        label: 'Backup failed',
        description: 'A backup could not complete and needs attention.',
      },
    ],
  },
  {
    title: 'Account',
    icon: 'settings',
    note: 'Payment and plan emails are always sent.',
    rows: [
      {
        key: 'payment_failed',
        label: 'Payment failed',
        description: 'A subscription payment could not be processed.',
      },
      {
        key: 'plan_expiring',
        label: 'Plan expiring',
        description: 'Your current plan is about to expire.',
      },
      {
        key: 'data_export_ready',
        label: 'Data export ready',
        description: 'Your requested data export is ready for download.',
      },
    ],
  },
]

// ── Migration from legacy format ─────────────────────────────────────────────

/**
 * The server answers with one boolean per event it keeps; a per-channel object is read as well.
 * An event missing from the answer keeps its default, so every row always has a value.
 */
function migratePreferences(
  data: NotificationPreferences | LegacyNotificationPreferences,
): NotificationPreferences {
  const answer = (data ?? {}) as Partial<Record<NotificationType, unknown>>
  const out = { ...DEFAULTS }
  for (const key of Object.keys(DEFAULTS) as NotificationType[]) {
    const value = answer[key]
    if (typeof value === 'boolean') out[key] = ch(value, DEFAULTS[key].email)
    else if (value !== null && typeof value === 'object' && 'in_app' in value) out[key] = value as NotificationPreferences[NotificationType]
  }
  return out
}

// ── Page ─────────────────────────────────────────────────────────────────────

const PREFS_KEY = 'notification-preferences'

export function SettingsNotifications() {
  const { showToast } = useToast()
  const { value: answer, loading, error, reload } = useKnown(PREFS_KEY, getNotificationPreferences)
  const saved = useMemo(() => migratePreferences(answer ?? DEFAULTS), [answer])
  /** Switches moved here whose answer is still on its way. */
  const [moved, setMoved] = useState<Partial<Record<NotificationType, boolean>>>({})
  /** true when the server endpoint is not yet deployed (404) */
  const [saveMissing, setSaveMissing] = useState(false)
  const endpointMissing = saveMissing || (error instanceof ApiError && error.status === 404)
  // One save at a time: the server reads the stored set, changes one event and writes the set back.
  const queue = useRef<Promise<void>>(Promise.resolve())
  const lastMove = useRef<Partial<Record<NotificationType, number>>>({})

  const handleToggle = useCallback(
    (key: NotificationType, value: boolean) => {
      // Only the in-app channel is user-controlled. The Email column is a
      // read-only statement of what the server sends (see EMAILED_ALWAYS).
      setMoved((m) => ({ ...m, [key]: value }))
      if (endpointMissing) return

      const move = (lastMove.current[key] ?? 0) + 1
      lastMove.current[key] = move
      const mine = sameAccount()
      queue.current = queue.current.then(async () => {
        // Moved again meanwhile: only the last position is saved.
        if (lastMove.current[key] !== move || !mine()) return
        const epoch = knownEpoch()
        try {
          // Only this event goes out: the server leaves the others as they are.
          const result = await setNotificationPreferences({ [key]: value } as unknown as NotificationPreferences)
          remember(epoch, PREFS_KEY, { ...known<NotificationPreferences>(PREFS_KEY), ...result })
          // The answer lists every event the server keeps; one it does not list was not saved.
          if (!(key in result)) throw new Error('Please try again.')
        } catch (err) {
          if (err instanceof ApiError && err.status === 404) {
            setSaveMissing(true)
          } else if (lastMove.current[key] === move) {
            showToast({
              icon: 'x',
              title: 'Failed to save preferences',
              description: userFriendlyError(err),
              danger: true,
            })
          }
        }
        // The stored answer decides from here on.
        if (lastMove.current[key] === move) {
          setMoved((m) => {
            const { [key]: _done, ...rest } = m
            return rest
          })
        }
      })
    },
    [endpointMissing, showToast],
  )

  return (
    <SettingsShell activeSection="notifications">
      <SettingsHeader
        title="Notifications"
        subtitle="Choose which events you are notified about in the app. The Email column shows what we email today; those emails can't be switched off."
      />

      {/* Endpoint-not-deployed notice */}
      {endpointMissing && (
        <div className="mx-7 mt-4 flex items-start gap-2.5 px-4 py-3 rounded-lg border border-line bg-paper-2">
          <Icon name="cloud" size={13} className="text-ink-3 shrink-0 mt-0.5" />
          <p className="text-[12px] text-ink-3 leading-relaxed">
            Saving preferences requires the latest server update.
            Changes will apply once the server is updated.
          </p>
        </div>
      )}

      {loading ? (
        <div className="px-7 py-6 flex items-center gap-2 text-ink-3">
          <span className="w-3.5 h-3.5 border-2 border-line-2 border-t-ink-3 rounded-full animate-spin shrink-0" />
          <span className="text-[13px]">Loading preferences...</span>
        </div>
      ) : !answer && !endpointMissing ? (
        <div className="px-7 py-6 flex flex-col items-start gap-2">
          <p className="text-[13px] text-ink-2">Could not load your choices.</p>
          <BBButton variant="ghost" size="sm" onClick={() => void reload()}>Try again</BBButton>
        </div>
      ) : (
        <div className="pb-6">
          {/* Column headers — only visible on wider screens */}
          <div className="hidden sm:flex items-center justify-end gap-2 px-7 pt-5 pb-2">
            <span className="text-[11px] font-medium text-ink-4 uppercase tracking-wider w-[52px] text-center">
              In-app
            </span>
            <span className="text-[11px] font-medium text-ink-4 uppercase tracking-wider w-[52px] text-center">
              Email
            </span>
          </div>

          {SECTIONS.map((section) => (
            <div key={section.title} className="mt-2">
              {/* Section header */}
              <div className="flex items-center gap-2 px-7 py-3">
                <Icon name={section.icon} size={13} className="text-ink-3 shrink-0" />
                <h2 className="text-[11px] font-semibold uppercase tracking-widest text-ink-4">
                  {section.title}
                </h2>
              </div>

              {/* Rows */}
              <div className="divide-y divide-line border-t border-b border-line mx-7 rounded-lg overflow-hidden">
                {section.rows.map(({ key, label, description }) => {
                  const emailed = EMAILED_ALWAYS.has(key)
                  const kept = IN_APP_KEPT.has(key)
                  const on = kept ? moved[key] ?? saved[key].in_app : IN_APP_ALWAYS.has(key)

                  return (
                    <div
                      key={key}
                      className="flex items-center gap-4 px-5 py-4 bg-paper hover:bg-paper-2 transition-colors"
                    >
                      {/* Label + description */}
                      <div className="flex-1 min-w-0">
                        <div className="text-[13px] font-medium text-ink">{label}</div>
                        <div className="text-[12px] text-ink-3 mt-0.5 leading-snug">
                          {description}
                        </div>
                      </div>

                      {/* Channel toggles */}
                      <div className="flex items-center gap-2 shrink-0">
                        {/* In-app toggle */}
                        <div className="flex flex-col items-center w-[52px]">
                          <span className="sm:hidden text-[10px] text-ink-4 mb-1">In-app</span>
                          <BBToggle
                            on={on}
                            onChange={(val) => handleToggle(key, val)}
                            disabled={!kept}
                            aria-label={`${label} in-app notifications${kept ? '' : on ? ' (always sent)' : ' (not sent)'}`}
                          />
                        </div>

                        {/* Email toggle */}
                        <div className="flex flex-col items-center w-[52px]">
                          <span className="sm:hidden text-[10px] text-ink-4 mb-1">Email</span>
                          <BBToggle
                            on={emailed}
                            disabled
                            aria-label={`${label} email notifications ${emailed ? '(always sent)' : '(not emailed)'}`}
                          />
                        </div>
                      </div>
                    </div>
                  )
                })}
              </div>

              {/* Section note (what is and is not emailed) */}
              {section.note && (
                <div className="px-7 mt-2">
                  <p className="text-[11px] text-ink-3 leading-relaxed flex items-center gap-1.5">
                    <Icon name="lock" size={10} className="text-ink-4 shrink-0" />
                    {section.note}
                  </p>
                </div>
              )}
            </div>
          ))}

        </div>
      )}
    </SettingsShell>
  )
}
