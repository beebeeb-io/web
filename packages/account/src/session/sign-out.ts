// Signing out: which session ends is never guessed from what stands in the browser, because `onForget` runs for that account.
import { ApiError, readErrorResponse } from '@beebeeb/shared'
import type { Http, Refusal } from './inner'
import { readMe } from './who'

export interface SignOutDeps {
  http: Http
  before?: () => Promise<boolean>
  /** The account of this tab. */
  meant(): string | null
  refused(why: Refusal): Promise<void>
  /** The session is over: everything here goes. */
  gone(userId: string | null): Promise<void>
}

export async function endSession(deps: SignOutDeps): Promise<boolean> {
  if (deps.before && !(await deps.before())) return false
  let userId = deps.meant()
  if (userId === null) {
    const who = await readMe(deps.http)
    if (who.kind === 'error') throw new ApiError('No connection.', 0)
    userId = who.kind === 'ok' ? who.me.userId : null
  }
  const headers: Record<string, string> = userId === null ? {} : { 'X-Beebeeb-Expected-User': userId }
  let res: Response
  try {
    res = await deps.http.bare('/api/v1/auth/logout', { method: 'POST', body: '{}', credentials: 'include', headers }, null)
  } catch {
    throw new ApiError('No connection.', 0)
  }
  if (!res.ok && res.status !== 401) {
    const err = await readErrorResponse(res)
    if (err.code === 'account_mismatch' || err.code === 'account_suspended' || err.code === 'account_deleted') {
      await deps.refused(err.code)
      return err.code !== 'account_mismatch'
    }
    throw new ApiError(err.message, res.status, err.code)
  }
  await deps.gone(userId)
  return true
}
