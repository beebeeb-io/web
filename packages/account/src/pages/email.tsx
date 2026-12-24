// Changing the email you sign in with: it needs the master key, so it is done at the account page.
import { AtAccountPage } from './password'
import type { PageProps } from './account-page'

export function EmailPage({ account, onPage }: PageProps) {
  return (
    <AtAccountPage
      account={account}
      onPage={onPage}
      page="email"
      title="Email"
      back="home"
      text="Changing the email you sign in with uses your account's master key, so it is done at the account page."
    />
  )
}
