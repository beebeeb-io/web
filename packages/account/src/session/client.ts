// The client. Not written yet: only its shape, so that apps can be written against it.
import type { AccountClient, AccountOptions } from '../types'

export function createAccount(options: AccountOptions): AccountClient {
  throw new Error(`@beebeeb/account is not written yet (${options.product.id})`)
}
