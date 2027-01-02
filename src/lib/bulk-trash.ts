/** Moves many items to Trash and reports, from the server's own lists, which ones did not get there. */
import { bulkTrashFiles } from './api'
import type { BulkOutcome } from './bulk-outcome'

/** The server takes at most this many ids per request. */
export const TRASH_BATCH = 500

export interface TrashOutcome extends BulkOutcome {
  /** Of `done`: what this action put in the Trash. What was there before is left out, so Undo never brings it back. */
  moved: string[]
}

/**
 * An item trashed together with its folder, or trashed before, is in the trash
 * and counts as done; only `missing` ones are not. Throws when the first
 * request is refused (nothing was trashed); a later refusal is a failure of the
 * items that were left.
 */
export async function trashItems(ids: string[], confirmToken?: string): Promise<TrashOutcome> {
  const outcome: TrashOutcome = { done: [], failed: [], moved: [] }
  for (let i = 0; i < ids.length; i += TRASH_BATCH) {
    const batch = ids.slice(i, i + TRASH_BATCH)
    try {
      const answer = await bulkTrashFiles(batch, confirmToken)
      const missing = new Set(answer.missing)
      const before = new Set(answer.already_trashed)
      for (const id of batch) {
        if (missing.has(id)) {
          outcome.failed.push({ item: id, reason: 'Not found.' })
          continue
        }
        outcome.done.push(id)
        if (!before.has(id)) outcome.moved.push(id)
      }
    } catch (error) {
      if (i === 0) throw error
      for (const id of ids.slice(i)) outcome.failed.push({ item: id, error })
      break
    }
  }
  return outcome
}
