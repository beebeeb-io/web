/** The one way to say what an action on several items did: "3 of 5 moved", and which ones did not. */
import type { Toast } from '../components/toast'
import { listNames, UNREADABLE_FILE, type BulkFailure, type BulkOutcome } from './bulk-outcome'
import { MOVED_BUT_UNPUBLISHED, unpublishedNotice, type MoveOutcome } from './owner-upload-key'
import { userFriendlyError } from './user-friendly-error'

type ToastInput = Omit<Toast, 'id'>

function failureReason(failure: BulkFailure<unknown>): string {
  if (failure.reason) return failure.reason
  const name = (failure.error as { name?: string } | null | undefined)?.name
  if (name === 'NotReadableError' || name === 'NotFoundError') return UNREADABLE_FILE
  return userFriendlyError(failure.error)
}

export function bulkToast<T>(
  outcome: BulkOutcome<T>,
  copy: {
    icon: ToastInput['icon']
    /** Everything worked. */
    all: { title: string; description?: string }
    /** Title when nothing worked and nothing is still going on. */
    none: string
    /** What was done, for "3 of 5 moved" and "Not moved: ...". */
    did: string
    nameOf: (item: T) => string | null | undefined
    /** Added after the failures. */
    note?: string
    /** How many were asked for, when some are still going on. */
    total?: number
  },
): ToastInput {
  const { done, failed } = outcome
  if (failed.length === 0) return { icon: copy.icon, ...copy.all }
  const reasons = [...new Set(failed.map(failureReason))].slice(0, 2)
  const settled = done.length + failed.length
  const total = copy.total ?? settled
  const nothing = done.length === 0 && total === settled
  const title = nothing ? copy.none : `${done.length} of ${total} ${copy.did}`
  const which = nothing ? [] : [`Not ${copy.did}: ${listNames(failed.map((f) => copy.nameOf(f.item)))}.`]
  return {
    icon: 'x',
    title,
    description: [...which, ...reasons, ...(copy.note ? [copy.note] : [])].join(' '),
    danger: true,
    names: true,
  }
}

export function trashToast(outcome: BulkOutcome, nameOf: (id: string) => string | null | undefined): ToastInput {
  const count = outcome.done.length
  return bulkToast(outcome, {
    icon: 'trash',
    all: { title: 'Moved to Trash', description: `${count} file${count !== 1 ? 's' : ''} moved to Trash` },
    none: 'Could not move to Trash',
    did: 'moved to Trash',
    nameOf,
  })
}

/** Also says so when the moved items cannot be opened in the shared folder yet. */
export function moveToast(
  outcome: MoveOutcome,
  copy: {
    all: { title: string; description?: string }
    nameOf: (id: string) => string | null | undefined
  },
): ToastInput {
  const notice = outcome.notOpenable && unpublishedNotice(outcome.notOpenable)
  const toast = bulkToast(outcome, {
    icon: 'folder',
    none: 'Move failed',
    did: 'moved',
    ...copy,
    ...(notice ? { icon: notice.icon, all: { title: copy.all.title, description: notice.description }, note: notice.description } : {}),
  })
  if (!outcome.unpublished) return toast
  const unpublished = outcome.done.length === 1 && outcome.failed.length === 0
    ? MOVED_BUT_UNPUBLISHED
    : "What was moved isn't readable in the shared folder yet. Try moving it again."
  return {
    ...toast,
    icon: 'x',
    danger: true,
    names: true,
    description: outcome.failed.length > 0 ? `${toast.description} ${unpublished}` : unpublished,
  }
}
