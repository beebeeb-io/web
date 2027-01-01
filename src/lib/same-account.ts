// Asks the server who is signed in now, for a page that acts on the account it shows.
import { getMe } from './api'

export const OTHER_ACCOUNT_TEXT = 'Another account signed in on this browser. Reload the page.'

/**
 * Resolves only when the signed-in account is `userId`, the account the page shows. Another account,
 * or a page that no longer knows its own, throws the sentence above; a question that failed throws
 * its own error.
 */
export async function sameAccountOrThrow(
  userId: string | null | undefined,
  ask: () => Promise<{ user_id: string }> = getMe,
): Promise<void> {
  const signedIn = await ask()
  if (!userId || signedIn.user_id !== userId) throw new Error(OTHER_ACCOUNT_TEXT)
}
