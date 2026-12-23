// Around the whole app: the sign-in screens, and the sheets over it. Not written yet.
import type { AccountGateProps } from '../types'

export function AccountGate({ account, children }: AccountGateProps) {
  return account.state.kind === 'signedIn' ? <>{children}</> : null
}
