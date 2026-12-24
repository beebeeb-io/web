// Where the server and the pages of the account are.
import type { AccountServer } from '../product'
import type { AccountPageName } from '../types'

const PAGE_PATHS: Partial<Record<AccountPageName, string>> = {
  home: '/', password: '/password', email: '/email', passkeys: '/passkeys',
  'approve-sign-in': '/device', devices: '/sessions',
}
const strip = (url: string) => url.replace(/\/+$/, '')

export const serverOf = (raw: AccountServer): Required<AccountServer> => ({
  apiOrigin: strip(raw.apiOrigin),
  accountOrigin: strip(raw.accountOrigin ?? 'https://account.beebeeb.io'),
  signUpUrl: raw.signUpUrl ?? 'https://app.beebeeb.io/signup',
  planUrl: raw.planUrl ?? 'https://app.beebeeb.io/settings/billing',
})

export const accountPageUrl = (server: Required<AccountServer>, page: AccountPageName = 'home'): string =>
  `${server.accountOrigin}${PAGE_PATHS[page] ?? '/security'}`
