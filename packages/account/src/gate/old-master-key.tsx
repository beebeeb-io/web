// The sheet that asks the 12 words from before a recovery. Not written yet.
import type { AccountClient, OldMasterKeyQuestion } from '../types'

export function OldMasterKeySheet(_: { account: AccountClient; question: OldMasterKeyQuestion; onDone: (worked: boolean) => void }) {
  return null
}
