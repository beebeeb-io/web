import { getPlans, type Plan } from './api'
import { readKnown } from './account-known'

/** The list of plans is the same for every page and rarely changes: it is read once in ten minutes. */
export function readPlans(): Promise<Plan[]> {
  return readKnown('plans', getPlans, 10 * 60_000)
}
