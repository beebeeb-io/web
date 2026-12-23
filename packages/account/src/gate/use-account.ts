import { useSyncExternalStore } from 'react'
import type { AccountClient, AccountState } from '../types'

/** The state of the account; the component renders again when it changes. */
export function useAccount(account: AccountClient): AccountState {
  return useSyncExternalStore(
    (listener) => account.subscribe(listener),
    () => account.state,
  )
}

/** The profile, inside `AccountGate`. Throws outside it. */
export function useProfile(account: AccountClient) {
  const state = useAccount(account)
  if (state.kind !== 'signedIn') throw new Error('useProfile outside AccountGate')
  return state.profile
}
