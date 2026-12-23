// The sheet that asks the password again. Not written yet.
import type { AccountClient, ConfirmQuestion } from '../types'

export function ConfirmSheet(_: { account: AccountClient; question: ConfirmQuestion; onDone: (token: string | null) => void }) {
  return null
}
