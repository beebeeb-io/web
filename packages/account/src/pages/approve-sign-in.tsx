// Approving another device: it receives the keys, so it is done at the account page.
import { AtAccountPage } from './password'
import type { PageProps } from './account-page'

export function ApproveSignInPage({ account, onPage }: PageProps) {
  return (
    <AtAccountPage
      account={account}
      onPage={onPage}
      page="approve-sign-in"
      title="Approve a sign-in"
      back="sign-in-and-security"
      text="Approving a phone or computer gives it your keys, which only the account page holds. Scan its code or type its code there."
    />
  )
}
