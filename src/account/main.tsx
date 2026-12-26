// The account.beebeeb.io entry: no service worker, no Drive providers.
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { getApiUrl, initTelemetry, setClientInfo, setApiUrl } from '@beebeeb/shared'
import { installDeviceRevokedWatch } from '../lib/device-revoked'
import { installRateLimitBackoff } from '../lib/rate-limit-backoff'
import { API_URL } from './api'
import { AccountApp } from './app'
import '../index.css'

// Runs after every import, so it wins over any module that set the web client's values.
setApiUrl(API_URL)
// The server's name for this page (routes/signin/clients.rs).
setClientInfo('account-web', __APP_VERSION__)

// Same opt-in reporting as Drive: an empty DSN keeps it off. The shared reporter only knows
// the clients 'web' and 'admin', so this app reports as 'web' with an account@ release.
initTelemetry({
  dsn: import.meta.env.VITE_ERROR_REPORTING_DSN ?? '',
  client: 'web',
  release: `account@${__APP_VERSION__}`,
  environment: import.meta.env.PROD ? 'production' : 'development',
})

const apiOrigin = new URL(getApiUrl(), window.location.href).origin
installRateLimitBackoff(apiOrigin)
installDeviceRevokedWatch(apiOrigin)

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AccountApp />
  </StrictMode>,
)
