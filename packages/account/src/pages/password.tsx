// Changing the password: it needs the master key, which lives only at the account page.
import { useEffect, useState } from 'react'
import type { AccountClient, AccountPageName } from '../types'
import { PageHead, Note, WorkButton } from './parts'
import type { PageProps } from './account-page'

/**
 * One sentence on why it is done elsewhere, and "Open the account page" in a new tab. When the person comes back,
 * the account is looked at again.
 */
export function AtAccountPage({
  account,
  onPage,
  page,
  title,
  text,
  back,
}: {
  account: AccountClient
  onPage: (page: AccountPageName) => void
  page: AccountPageName
  title: string
  text: string
  back: AccountPageName
}) {
  const [opened, setOpened] = useState(false)
  const [blocked, setBlocked] = useState(false)

  useEffect(() => {
    if (!opened) return
    const look = () => {
      if (document.visibilityState === 'visible') void account.refresh()
    }
    document.addEventListener('visibilitychange', look)
    window.addEventListener('focus', look)
    return () => {
      document.removeEventListener('visibilitychange', look)
      window.removeEventListener('focus', look)
    }
  }, [opened, account])

  return (
    <>
      <PageHead title={title} back={back} onPage={onPage} />
      <div className="px-4 md:px-7 py-5 flex flex-col items-start gap-4 max-w-[620px]">
        <p className="text-[13px] text-ink-2 leading-relaxed">{text}</p>
        <WorkButton
          busy={false}
          variant="amber"
          onClick={() => {
            const tab = window.open(account.accountPageUrl(page), '_blank')
            if (tab !== null) { try { tab.opener = null } catch { /* noopener not assignable */ } }
            setBlocked(tab === null)
            setOpened(tab !== null)
          }}
        >
          Open the account page
        </WorkButton>
        {opened && !blocked && <Note>Finish in the tab that opens. When you come back here, this page looks again.</Note>}
        {blocked && (
          <Note kind="error">
            Your browser blocked the new tab. Allow this page to open a tab, or open the account page yourself.
          </Note>
        )}
      </div>
    </>
  )
}

export function PasswordPage({ account, onPage }: PageProps) {
  return (
    <AtAccountPage
      account={account}
      onPage={onPage}
      page="password"
      title="Password"
      back="sign-in-and-security"
      text="Your password is changed at the account page, where your account's master key is. This app never has it."
    />
  )
}
