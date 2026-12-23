/**
 * What an action on several items did, item by item. One item that fails never
 * hides what happened to the others; `bulk-toast.ts` turns this into words.
 */
export interface BulkFailure<T = string> {
  item: T
  error?: unknown
  /** Said as it is, instead of the words for `error`. */
  reason?: string
}

export interface BulkOutcome<T = string> {
  done: T[]
  failed: BulkFailure<T>[]
}

/** Runs `run` for every item, at most `lanes` at a time, in order; never throws. */
export async function runEach<T>(
  items: readonly T[],
  run: (item: T) => Promise<unknown>,
  lanes = 8,
): Promise<BulkOutcome<T>> {
  const results: ({ ok: true } | { ok: false; error: unknown })[] = []
  let next = 0
  const lane = async () => {
    while (next < items.length) {
      const at = next++
      try {
        await run(items[at])
        results[at] = { ok: true }
      } catch (error) {
        results[at] = { ok: false, error }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(lanes, items.length) }, lane))

  const outcome: BulkOutcome<T> = { done: [], failed: [] }
  items.forEach((item, i) => {
    const result = results[i]
    if (result.ok) outcome.done.push(item)
    else outcome.failed.push({ item, error: result.error })
  })
  return outcome
}

export const UNREADABLE_FILE = 'Could not be read on this device.'
const NAMES_SHOWN = 3

/** "a.txt, b.txt and 2 more"; an item without a readable name is only counted. */
export function listNames(names: (string | null | undefined)[]): string {
  const shown = names.filter((n): n is string => !!n && n !== 'Encrypted file').slice(0, NAMES_SHOWN)
  const rest = names.length - shown.length
  if (shown.length === 0) return `${rest} item${rest !== 1 ? 's' : ''}`
  return rest > 0 ? `${shown.join(', ')} and ${rest} more` : shown.join(', ')
}
