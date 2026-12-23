import type { ComponentType } from 'react'
import type { AccountClient, AccountPageName, AccountPageProps } from '../types'
import { AppLockPage } from './app-lock'
import { ApproveSignInPage } from './approve-sign-in'
import { DeleteAccountPage } from './delete-account'
import { DevicesPage } from './devices'
import { EmailPage } from './email'
import { ExportPage } from './export'
import { HomePage } from './home'
import { PasskeysPage } from './passkeys'
import { PasswordPage } from './password'
import { PlanPage } from './plan'
import { SignInAndSecurityPage } from './sign-in-and-security'
import { TwoFactorPage } from './two-factor'

/** What every page gets. */
export interface PageProps {
  account: AccountClient
  onPage: (page: AccountPageName) => void
}

const PAGES: Record<AccountPageName, ComponentType<PageProps>> = {
  home: HomePage,
  'sign-in-and-security': SignInAndSecurityPage,
  password: PasswordPage,
  email: EmailPage,
  'two-factor': TwoFactorPage,
  passkeys: PasskeysPage,
  devices: DevicesPage,
  'approve-sign-in': ApproveSignInPage,
  'app-lock': AppLockPage,
  plan: PlanPage,
  export: ExportPage,
  'delete-account': DeleteAccountPage,
}

/** One page of the account, without a window or a side bar around it. */
export function AccountPage({ account, page, onPage }: AccountPageProps) {
  const Page = PAGES[page]
  return <Page account={account} onPage={onPage} />
}
