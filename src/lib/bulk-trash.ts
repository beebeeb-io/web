/** Moves many items to Trash and reports, from the server's own lists, which ones did not get there. */
import { bulkTrashFiles } from './api'
import type { BulkOutcome } from './bulk-outcome'

/** The server takes at most this many ids per request. */
export const TRASH_BATCH = 500

/**
 * An item trashed together with its folder, or trashed before, is in the trash
 * and counts as done; only `missing` ones are not. Throws when the first
 * request is refused (nothing was trashed); a later refusal is a failure of the
 * items that were left.
 */
export async function trashItems(ids: string[], confirmToken?: string): Promise<BulkOutcome> {
  const outcome: BulkOutcome = { done: [], failed: [] }
  for (let i = 0; i < ids.length; i += TRASH_BATCH) {
    const batch = ids.slice(i, i + TRASH_BATCH)
    try {
      const missing = new Set((await bulkTrashFiles(batch, confirmToken)).missing)
      for (const id of batch) {
        if (missing.has(id)) outcome.failed.push({ item: id, reason: 'Not found.' })
        else outcome.done.push(id)
      }
    } catch (error) {
      if (i === 0) throw error
      for (const id of ids.slice(i)) outcome.failed.push({ item: id, error })
      break
    }
  }
  return outcome
}
