// The words and shapes of the activity and sign-in lists: which events belong in them, and how each one reads.
// File names in events arrive encrypted and this package has no file keys: the server's description stands as it is.
import type { IconName, MyActivityEvent, MySignIn } from '@beebeeb/shared'

export const FILE_ACTIVITY_EVENT_TYPES = new Set([
  'file.create',
  'file.upload',
  'file.uploaded',
  'file.downloaded',
  'file.delete',
  'file.trash',
  'file.trash.bulk',
  'file.permanent_delete',
  'file.permanent_delete.bulk',
  'file.restore',
  'file.rename',
  'file.conflict_created',
])

/** The event types the server writes for security changes (`audit_log`, `log_chained`). */
export const SECURITY_EVENT_TYPES = new Set([
  'user.login',
  'auth.login',
  'auth.login.success',
  'auth.signin',
  'auth.signin.passkey',
  'auth.signin_request.session_create',
  'auth.device_link.session_create',
  'user.signup',
  'user.signup.passkey',
  'auth.opaque_silent_upgrade',
  'user.logout',
  'auth.logout',
  'user.logout_all',
  'auth.session.revoke',
  'auth.sessions.revoke_all',
  'auth.device.revoke',
  'user.password_change',
  'auth.password.changed',
  'account.password_change',
  'user.password_reset_completed',
  'auth.2fa.enabled',
  'auth.2fa.disabled',
  'auth.2fa.backup_codes_regenerated',
  'auth.2fa.recovered',
  'account.passkey_added',
  'account.passkey_renamed',
  'account.passkey_removed',
  'account.email_changed',
  'account.email_change',
  'account.data_export_requested',
  'account.export_requested',
  'account.recovery_pdf_download',
  'account.phrase_verified',
  'account.frozen',
  'account.unfrozen',
  'account.delete_requested',
  'account.delete_confirmed',
  'account.delete_cancelled',
  'share.create',
  'share.revoke',
  'admin.user.impersonation_start',
  'admin.user.impersonation_session_created',
])

export const ACTIVITY_EVENT_TYPES = new Set([...SECURITY_EVENT_TYPES, ...FILE_ACTIVITY_EVENT_TYPES])

/** Events that warrant the amber highlight in the list. */
export const ALARMING_EVENTS = new Set([
  'user.login',
  'auth.login.success',
  'user.signup',
  'user.signup.passkey',
  'account.frozen',
  'admin.user.impersonation_start',
  'admin.user.impersonation_session_created',
])

export interface ActionMeta {
  label: string
  icon: IconName
  badgeClass: string
}

/** The badge of one event type, as on Drive's activity page. */
export function actionMeta(type: string): ActionMeta {
  switch (type) {
    case 'user.login':
    case 'auth.login':
    case 'auth.login.success':
    case 'auth.signin':
    case 'auth.signin.passkey':
    case 'auth.signin_request.session_create':
    case 'auth.device_link.session_create':
    case 'auth.opaque_silent_upgrade':
      return { label: 'Sign-in', icon: 'shield', badgeClass: 'bg-amber-bg text-amber-deep' }
    case 'user.signup':
    case 'user.signup.passkey':
      return { label: 'Account created', icon: 'shield', badgeClass: 'bg-amber-bg text-amber-deep' }
    case 'user.logout':
    case 'auth.logout':
      return { label: 'Sign-out', icon: 'lock', badgeClass: 'bg-paper-2 text-ink-2 border border-line' }
    case 'user.logout_all':
      return { label: 'Signed out everywhere', icon: 'lock', badgeClass: 'bg-paper-2 text-ink-2 border border-line' }
    case 'auth.session.revoke':
      return { label: 'Session revoked', icon: 'lock', badgeClass: 'bg-paper-2 text-ink-2 border border-line' }
    case 'auth.sessions.revoke_all':
      return { label: 'All sessions revoked', icon: 'lock', badgeClass: 'bg-paper-2 text-ink-2 border border-line' }
    case 'auth.device.revoke':
      return { label: 'Device signed out', icon: 'lock', badgeClass: 'bg-paper-2 text-ink-2 border border-line' }
    case 'user.password_change':
    case 'auth.password.changed':
    case 'account.password_change':
      return { label: 'Password changed', icon: 'key', badgeClass: 'bg-amber-bg text-amber-deep' }
    case 'user.password_reset_completed':
      return { label: 'Password reset', icon: 'key', badgeClass: 'bg-amber-bg text-amber-deep' }
    case 'auth.2fa.enabled':
      return { label: 'Two-factor on', icon: 'shield', badgeClass: 'bg-green/10 text-green-text' }
    case 'auth.2fa.disabled':
      return { label: 'Two-factor off', icon: 'shield', badgeClass: 'bg-amber-bg text-amber-deep' }
    case 'auth.2fa.recovered':
      return { label: 'Two-factor recovered', icon: 'shield', badgeClass: 'bg-amber-bg text-amber-deep' }
    case 'auth.2fa.backup_codes_regenerated':
      return { label: 'New backup codes', icon: 'key', badgeClass: 'bg-amber-bg text-amber-deep' }
    case 'account.passkey_added':
      return { label: 'Passkey added', icon: 'key', badgeClass: 'bg-green/10 text-green-text' }
    case 'account.passkey_renamed':
      return { label: 'Passkey renamed', icon: 'key', badgeClass: 'bg-paper-2 text-ink-2 border border-line' }
    case 'account.passkey_removed':
      return { label: 'Passkey removed', icon: 'key', badgeClass: 'bg-amber-bg text-amber-deep' }
    case 'account.email_changed':
    case 'account.email_change':
      return { label: 'Email changed', icon: 'shield', badgeClass: 'bg-amber-bg text-amber-deep' }
    case 'account.data_export_requested':
    case 'account.export_requested':
      return { label: 'Export requested', icon: 'download', badgeClass: 'bg-amber-bg text-amber-deep' }
    case 'account.recovery_pdf_download':
      return { label: 'Recovery phrase downloaded', icon: 'download', badgeClass: 'bg-amber-bg text-amber-deep' }
    case 'account.phrase_verified':
      return { label: 'Recovery phrase verified', icon: 'shield', badgeClass: 'bg-green/10 text-green-text' }
    case 'share.create':
      return { label: 'Share link created', icon: 'link', badgeClass: 'bg-paper-2 text-ink-2 border border-line' }
    case 'share.revoke':
      return { label: 'Share link revoked', icon: 'link', badgeClass: 'bg-paper-2 text-ink-2 border border-line' }
    case 'account.frozen':
      return { label: 'Account frozen', icon: 'lock', badgeClass: 'bg-red/10 text-red-text' }
    case 'account.unfrozen':
      return { label: 'Account unfrozen', icon: 'shield', badgeClass: 'bg-green/10 text-green-text' }
    case 'account.delete_requested':
      return { label: 'Deletion requested', icon: 'trash', badgeClass: 'bg-red/10 text-red-text' }
    case 'account.delete_confirmed':
      return { label: 'Deletion scheduled', icon: 'trash', badgeClass: 'bg-red/10 text-red-text' }
    case 'account.delete_cancelled':
      return { label: 'Deletion stopped', icon: 'shield', badgeClass: 'bg-green/10 text-green-text' }
    case 'admin.user.impersonation_start':
    case 'admin.user.impersonation_session_created':
      return { label: 'Admin access', icon: 'eye', badgeClass: 'bg-red/10 text-red-text' }
    case 'file.create':
      return { label: 'Folder created', icon: 'folder', badgeClass: 'bg-paper-2 text-ink-2 border border-line' }
    case 'file.upload':
    case 'file.uploaded':
      return { label: 'Upload', icon: 'upload', badgeClass: 'bg-green/10 text-green-text border border-green/20' }
    case 'file.downloaded':
      return { label: 'Download', icon: 'download', badgeClass: 'bg-paper-2 text-ink-2 border border-line' }
    case 'file.rename':
      return { label: 'Renamed', icon: 'file', badgeClass: 'bg-paper-2 text-ink-2 border border-line' }
    case 'file.trash':
    case 'file.trash.bulk':
      return { label: 'Moved to trash', icon: 'trash', badgeClass: 'bg-amber-bg text-amber-deep border border-amber-deep/20' }
    case 'file.restore':
      return { label: 'Restored', icon: 'file', badgeClass: 'bg-green/10 text-green-text border border-green/20' }
    case 'file.delete':
    case 'file.permanent_delete':
    case 'file.permanent_delete.bulk':
      return { label: 'Deleted', icon: 'trash', badgeClass: 'bg-red/10 text-red-text border border-red/20' }
    case 'file.conflict_created':
      return { label: 'Conflict copy', icon: 'copy', badgeClass: 'bg-paper-2 text-ink-2 border border-line' }
    default:
      return { label: type.replace(/[._]/g, ' '), icon: 'clock', badgeClass: 'bg-paper-2 text-ink-2 border border-line' }
  }
}

/** The description of one event as the list shows it. */
export function describeActivity(event: MyActivityEvent): string | null {
  const text = event.description?.trim()
  return text ? text : null
}

/** "Browser on OS", out of the user agent string of a sign-in. */
export function deviceLabel(ua: string | null): string {
  if (!ua) return 'Unknown device'
  if (!/^Mozilla\//.test(ua)) return ua.trim().slice(0, 80)
  const browser = /\bEdg(A|iOS)?\//.test(ua) ? 'Edge' : /\bOPR\/|\bOpera\//.test(ua) ? 'Opera' : /\b(Firefox|FxiOS)\//.test(ua) ? 'Firefox' : /\b(Chrome|CriOS)\//.test(ua) ? 'Chrome' : /\bSafari\//.test(ua) ? 'Safari' : 'Browser'
  if (/iphone|ipad|ios/i.test(ua)) return `${browser} on iOS`
  if (/android/i.test(ua)) return `${browser} on Android`
  if (/mac os|macintosh/i.test(ua)) return `${browser} on macOS`
  if (/windows/i.test(ua)) return `${browser} on Windows`
  if (/linux/i.test(ua)) return `${browser} on Linux`
  return browser
}

/** "23 December, 14:05", in the words of the browser. */
export function formatSignInTime(iso: string): string {
  return new Date(iso).toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}

/** "just now", "5 min ago", "yesterday", else the day. */
export function relativeTime(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime()
  const mins = Math.floor(diff / 60_000)
  if (mins < 1) return 'just now'
  if (mins < 60) return `${mins} min ago`
  const hrs = Math.floor(mins / 60)
  if (hrs < 24) return hrs === 1 ? '1 hour ago' : `${hrs} hours ago`
  const days = Math.floor(hrs / 24)
  if (days === 1) return 'yesterday'
  if (days < 30) return `${days} days ago`
  return new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
}

/** One sign-in as two lines: the device, and when and where. */
export function signInDevice(s: MySignIn): string {
  return deviceLabel(s.user_agent)
}
