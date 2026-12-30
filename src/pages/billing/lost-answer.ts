import { ApiError } from '../../lib/api'

/** No answer, or one from a server in trouble: the change may have gone through. */
export function answerLost(err: unknown): boolean {
  return err instanceof ApiError && (err.status === 0 || err.status >= 500)
}

export const ANSWER_LOST_TOAST = {
  icon: 'info' as const,
  title: 'We did not get an answer',
  description: 'Your change may have gone through. Look at your plan on this page before you try again.',
}
