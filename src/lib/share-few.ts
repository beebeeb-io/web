/**
 * Do `work` for every item, at most `lanes` at a time, and hand the answers back
 * in the items' own order. A walk over many rows then spends its time on the
 * answers, not on waiting for them one by one. After a failure nothing new
 * starts; what is under way ends first, then that failure is thrown.
 */
export async function fewAtOnce<T, R>(
  items: readonly T[],
  lanes: number,
  work: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const answers = new Array<R>(items.length)
  const failures: unknown[] = []
  let next = 0
  async function lane(): Promise<void> {
    while (next < items.length && failures.length === 0) {
      const index = next++
      try {
        answers[index] = await work(items[index], index)
      } catch (error) {
        failures.push(error)
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(lanes, items.length) }, lane))
  if (failures.length > 0) throw failures[0]
  return answers
}
