// Asks the server once whether the session of this tab has really ended, before the tab acts on it.
interface Question {
  userId: string
  answer: Promise<'alive' | 'ended'>
}

let asking: Question | null = null

/**
 * `alive` only when the server names the same account; another account, a refusal or no answer is `ended`.
 * One question at a time: a second call for the account gets the same promise. That also covers a refusal of the
 * question itself, which can report the end of the session again while the question is still open.
 */
export function checkSessionEnd(ask: () => Promise<{ user_id: string }>, userId: string): Promise<'alive' | 'ended'> {
  if (asking?.userId === userId) return asking.answer
  // Kept before the question goes out, so that a report during the question finds it.
  const mine: Question = {
    userId,
    answer: Promise.resolve()
      .then(ask)
      .then(
        (user) => (user.user_id === userId ? ('alive' as const) : ('ended' as const)),
        () => 'ended' as const,
      )
      .finally(() => {
        if (asking === mine) asking = null
      }),
  }
  asking = mine
  return mine.answer
}

export interface SessionEndDeps {
  ask: () => Promise<{ user_id: string }>
  /** The account this tab is signed in as right now. */
  currentUserId: () => string | null
  /** True while a password change holds the end back; it then deals with the end itself. */
  held: () => boolean
  /** The address this tab shows right now. */
  pathname: () => string
  /** Stays on the sign-in page. */
  toSignIn: () => void
  /** Closes the key and signs this tab out. It never changes the address itself. */
  endSession: () => void
}

/** A refusal came for the signed-in account `userId`: ends its session in this tab when the server confirms it. */
export async function endSessionWhenOver(userId: string, deps: SessionEndDeps): Promise<void> {
  if ((await checkSessionEnd(deps.ask, userId)) === 'alive') return
  // Another account, or nobody, meanwhile: the answer says nothing about it.
  if (deps.currentUserId() !== userId) return
  if (deps.held()) return
  if (deps.pathname() === '/login') deps.toSignIn()
  else deps.endSession()
}
