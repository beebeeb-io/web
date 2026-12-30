// Removing a passkey and signing out everywhere else, for Drive and the account page.
// The server may ask who is there first: its answer is `confirmation_required`, and the same
// call with the confirm token the step-up gave goes through.
import { ApiError, request } from '@beebeeb/shared'
import { userFriendlyError } from './user-friendly-error'

/** The server asks who is there first. */
export function needsConfirmation(err: unknown): boolean {
  return err instanceof ApiError && err.code === 'confirmation_required'
}

function confirmHeaders(confirmToken?: string): { headers: Record<string, string> } | Record<string, never> {
  return confirmToken ? { headers: { 'X-Confirm-Token': confirmToken } } : {}
}

/** No answer, or one from a server in trouble: the change may have gone through. */
const unanswered = (err: unknown): boolean => err instanceof ApiError && (err.status === 0 || err.status >= 500)

/** Removes one passkey. A 404 counts as removed: an earlier try went through and its answer was lost. */
export async function removePasskey(id: string, confirmToken?: string): Promise<void> {
  await request<void>(`/api/v1/auth/passkeys/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    once: confirmToken !== undefined,
    ...confirmHeaders(confirmToken),
  }).catch(async (err) => {
    if (err instanceof ApiError && err.status === 404) return
    // A confirmation counts for one call, so the list says whether that call arrived.
    if (confirmToken && unanswered(err)) {
      const now = await request<{ passkeys: { id: string }[] }>('/api/v1/auth/passkeys').catch(() => null)
      if (now && !now.passkeys.some((p) => p.id === id)) return
    }
    throw err
  })
}

/** Signs out every other session of this account. `revoked` is null when the answer was lost and the list shows none left. */
export async function signOutEverywhereElse(confirmToken?: string): Promise<{ revoked: number | null }> {
  try {
    return await request<{ revoked: number }>('/api/v1/account/sessions/revoke-all-others', {
      method: 'POST',
      once: confirmToken !== undefined,
      ...confirmHeaders(confirmToken),
    })
  } catch (err) {
    if (confirmToken && unanswered(err)) {
      const now = await request<{ sessions: { is_current: boolean }[] }>('/api/v1/account/sessions').catch(() => null)
      if (now && now.sessions.every((s) => s.is_current)) return { revoked: null }
    }
    throw err
  }
}

/** What to tell the person when a passkey could not be removed. */
export function passkeyRemovalMessage(err: unknown): string {
  if (err instanceof ApiError && err.status === 400 && err.message.includes('last way you can sign in')) {
    return 'This is the last way to sign in to your account. Add a password or another passkey first.'
  }
  return userFriendlyError(err)
}
