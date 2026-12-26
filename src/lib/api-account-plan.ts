// API client for `GET /api/v1/account/plan`: which plan the account holds and who bills it.
import { request } from '@beebeeb/shared'

export interface AccountPlan {
  plan?: string
  billing_source?: 'apple' | 'web' | 'none'
  /** True exactly when nobody bills the account. An older server leaves it out. */
  can_buy?: boolean
  /** Only with `billing_source: 'apple'`. */
  apple?: {
    status?: string
    /** Apple could not collect the renewal and still tries. */
    billing_retry?: boolean
  }
}

export async function getAccountPlan(): Promise<AccountPlan> {
  return request<AccountPlan>('/api/v1/account/plan')
}
