// The events the activity page shows, with the label, icon and colour of each.
import type { IconName } from '@beebeeb/shared'
import { FILE_ACTIVITY_EVENT_TYPES } from './account-activity-names'

/** Account and security events shown on the activity page. The names are the
 *  ones the server writes to its audit log. */
export const SECURITY_EVENT_TYPES = new Set([
  // Sign-in / account creation
  'user.login',
  'auth.login.success',
  'auth.signin',
  'auth.login',
  'user.signup',
  'user.signup.passkey',
  'auth.opaque_silent_upgrade',
  'auth.signin',
  'auth.login',
  'auth.signin.passkey',
  'auth.signin_request.session_create',
  'auth.device_link.session_create',
  'auth.app_session.create',
  // Sign-out
  'user.logout',
  'auth.logout',
  'user.logout_all',
  // Session revocation
  'auth.session.revoke',
  'auth.sessions.revoke_all',
  // Password change
  'user.password_change',
  'auth.password.changed',
  'account.password_change',
  'user.password_reset_completed',
  // Account security
  'account.email_changed',
  'account.data_export_requested',
  'account.frozen',
  'account.unfrozen',
  // Devices
  'auth.cli_session.authorize',
  'auth.cli_session.denied',
  'auth.signin_request.deny',
  'auth.device.revoke',
  'auth.device.rename',
  // Two-factor
  'auth.2fa.enabled',
  'auth.mfa.setup',
  'auth.2fa.disabled',
  'auth.2fa.recovered',
  'auth.2fa.backup_codes_regenerated',
  // Passkeys
  'account.passkey_added',
  'account.passkey_renamed',
  'account.passkey_removed',
  // Email, export and deletion
  'account.email_change',
  'account.email_recovered',
  'account.export_requested',
  'account.delete_requested',
  'account.delete_confirmed',
  'account.delete_cancelled',
  // Erase all files
  'account.erase_request.created',
  'account.erase_request.executed',
  'account.erase_request.cancelled',
  'account.erase_request.restore',
  // Share links
  'share.create',
  'share.revoke',
  'share.update',
  'invite.leave',
  // Admin impersonation
  'admin.user.impersonation_start',
  'admin.user.impersonation_session_created',
])

export const ACTIVITY_EVENT_TYPES = new Set([
  ...SECURITY_EVENT_TYPES,
  ...FILE_ACTIVITY_EVENT_TYPES,
  // One row for several files, so there is no single file name to show
  'file.trash.bulk',
  'file.permanent_delete.bulk',
  // The server sends no file name with it
  'file.version_delete',
])

/** Events that warrant visual warning (amber highlight). */
export const ALARMING_EVENTS = new Set([
  'user.login',
  'auth.login.success',
  'auth.signin',
  'auth.login',
  'user.signup',
  'user.signup.passkey',
  'auth.signin.passkey',
  'auth.signin_request.session_create',
  'auth.device_link.session_create',
  'auth.app_session.create',
  'auth.cli_session.authorize',
  'auth.2fa.disabled',
  'auth.2fa.recovered',
  'account.passkey_added',
  'account.email_changed',
  'account.email_change',
  'account.email_recovered',
  'account.delete_requested',
  'account.delete_confirmed',
  'account.erase_request.created',
  'account.erase_request.executed',
  'account.frozen',
  'admin.user.impersonation_start',
  'admin.user.impersonation_session_created',
])

export type ActionMeta = {
  label: string
  icon: IconName
  badgeClass: string
}

export function actionMeta(type: string): ActionMeta {
  switch (type) {
    case 'user.login':
    case 'auth.login.success':
    case 'auth.opaque_silent_upgrade':
    case 'auth.signin':
    case 'auth.login':
    case 'auth.signin.passkey':
    case 'auth.signin_request.session_create':
    case 'auth.device_link.session_create':
    case 'auth.app_session.create':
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
    case 'auth.device.revoke':
      return { label: 'Device signed out', icon: 'lock', badgeClass: 'bg-paper-2 text-ink-2 border border-line' }
    case 'auth.sessions.revoke_all':
      return { label: 'Signed out everywhere else', icon: 'lock', badgeClass: 'bg-paper-2 text-ink-2 border border-line' }
    case 'user.password_change':
    case 'auth.password.changed':
    case 'account.password_change':
      return { label: 'Password changed', icon: 'key', badgeClass: 'bg-amber-bg text-amber-deep' }
    case 'account.email_changed':
    case 'account.email_change':
    case 'account.email_recovered':
      return { label: 'Email changed', icon: 'shield', badgeClass: 'bg-amber-bg text-amber-deep' }
    case 'account.data_export_requested':
    case 'account.export_requested':
      return { label: 'Export requested', icon: 'download', badgeClass: 'bg-amber-bg text-amber-deep' }
    case 'account.frozen':
      return { label: 'Account frozen', icon: 'lock', badgeClass: 'bg-red/10 text-red-text' }
    case 'account.unfrozen':
      return { label: 'Account unfrozen', icon: 'shield', badgeClass: 'bg-green/10 text-green-text' }
    case 'admin.user.impersonation_start':
    case 'admin.user.impersonation_session_created':
      return { label: 'Admin access', icon: 'eye', badgeClass: 'bg-red/10 text-red-text' }
    case 'auth.cli_session.authorize':
      return { label: 'Device approved', icon: 'shield', badgeClass: 'bg-amber-bg text-amber-deep' }
    case 'auth.cli_session.denied':
    case 'auth.signin_request.deny':
      return { label: 'Device refused', icon: 'shield', badgeClass: 'bg-paper-2 text-ink-2 border border-line' }
    case 'auth.device.rename':
      return { label: 'Device renamed', icon: 'file', badgeClass: 'bg-paper-2 text-ink-2 border border-line' }
    case 'user.password_reset_completed':
      return { label: 'Password reset', icon: 'key', badgeClass: 'bg-amber-bg text-amber-deep' }
    case 'auth.2fa.enabled':
      return { label: 'Two-factor on', icon: 'shield', badgeClass: 'bg-green/10 text-green-text' }
    case 'auth.mfa.setup':
      return { label: 'Authenticator app set up', icon: 'shield', badgeClass: 'bg-green/10 text-green-text' }
    case 'auth.2fa.disabled':
      return { label: 'Two-factor off', icon: 'shield', badgeClass: 'bg-amber-bg text-amber-deep' }
    case 'auth.2fa.recovered':
      return { label: 'Two-factor reset', icon: 'shield', badgeClass: 'bg-amber-bg text-amber-deep' }
    case 'auth.2fa.backup_codes_regenerated':
      return { label: 'New backup codes', icon: 'key', badgeClass: 'bg-amber-bg text-amber-deep' }
    case 'account.passkey_added':
      return { label: 'Passkey added', icon: 'key', badgeClass: 'bg-green/10 text-green-text' }
    case 'account.passkey_renamed':
      return { label: 'Passkey renamed', icon: 'key', badgeClass: 'bg-paper-2 text-ink-2 border border-line' }
    case 'account.passkey_removed':
      return { label: 'Passkey removed', icon: 'key', badgeClass: 'bg-amber-bg text-amber-deep' }
    case 'account.delete_requested':
      return { label: 'Deletion requested', icon: 'trash', badgeClass: 'bg-red/10 text-red-text' }
    case 'account.delete_confirmed':
      return { label: 'Deletion scheduled', icon: 'trash', badgeClass: 'bg-red/10 text-red-text' }
    case 'account.delete_cancelled':
      return { label: 'Deletion stopped', icon: 'shield', badgeClass: 'bg-green/10 text-green-text' }
    case 'account.erase_request.created':
      return { label: 'Erase requested', icon: 'trash', badgeClass: 'bg-red/10 text-red-text' }
    case 'account.erase_request.executed':
      return { label: 'All files moved to Trash', icon: 'trash', badgeClass: 'bg-red/10 text-red-text' }
    case 'account.erase_request.cancelled':
      return { label: 'Erase stopped', icon: 'shield', badgeClass: 'bg-green/10 text-green-text' }
    case 'account.erase_request.restore':
      return { label: 'Erase undone', icon: 'file', badgeClass: 'bg-green/10 text-green-text' }
    case 'share.create':
      return { label: 'Share link created', icon: 'link', badgeClass: 'bg-paper-2 text-ink-2 border border-line' }
    case 'share.revoke':
      return { label: 'Share link revoked', icon: 'link', badgeClass: 'bg-paper-2 text-ink-2 border border-line' }
    case 'share.update':
      return { label: 'Share link changed', icon: 'link', badgeClass: 'bg-paper-2 text-ink-2 border border-line' }
    case 'invite.leave':
      return { label: 'Left a shared item', icon: 'users', badgeClass: 'bg-paper-2 text-ink-2 border border-line' }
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
      return { label: 'Moved to Trash', icon: 'trash', badgeClass: 'bg-amber-bg text-amber-deep border border-amber-deep/20' }
    case 'file.restore':
      return { label: 'Restored', icon: 'file', badgeClass: 'bg-green/10 text-green-text border border-green/20' }
    case 'file.delete':
    case 'file.permanent_delete':
    case 'file.permanent_delete.bulk':
      return { label: 'Deleted', icon: 'trash', badgeClass: 'bg-red/10 text-red-text border border-red/20' }
    case 'file.version_delete':
      return { label: 'Version deleted', icon: 'trash', badgeClass: 'bg-red/10 text-red-text border border-red/20' }
    case 'file.conflict_created':
      return { label: 'Conflict copy', icon: 'copy', badgeClass: 'bg-paper-2 text-ink-2 border border-line' }
    default:
      return { label: type.replace(/[._]/g, ' '), icon: 'clock', badgeClass: 'bg-paper-2 text-ink-2 border border-line' }
  }
}
